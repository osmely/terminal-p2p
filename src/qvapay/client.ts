import { logger } from '../log.ts'
import { QVAPAY_BUCKETS, RateLimiter, type BucketName, type Priority } from '../ratelimit.ts'
import type {
	Attachment,
	AttachmentLimits,
	Averages,
	ChatMessage,
	CoinCategory,
	CompletedRates,
	CreateOfferBody,
	EditOfferBody,
	ListParams,
	Me,
	MeExtended,
	P2POffer,
	Paginated,
	SavedMethod,
	StockPortfolio,
} from './types.ts'

const log = logger('qvapay')

export const API_BASE = 'https://api.qvapay.com'

const proMark = () => (globalThis as { TPProMark?: unknown }).TPProMark as string | undefined

export class QvaPayError extends Error {
	readonly status: number
	readonly code?: string
	readonly body: unknown

	constructor(status: number, message: string, code?: string, body?: unknown) {
		super(`${status}${code ? ` ${code}` : ''}: ${message}`)
		this.status = status
		this.code = code
		this.body = body
	}
}

interface RequestOpts {
	bucket: BucketName
	query?: Record<string, string | number | boolean | undefined>
	body?: unknown
	// Un formulario con archivo (imagen del chat): va tal cual y el navegador pone su Content-Type
	form?: FormData
	// Las escrituras solo se reintentan ante 429 (no se ejecutaron), salvo `idempotent`
	write?: boolean
	idempotent?: boolean
	// Mercado, lado y monto de la operación para las métricas anónimas del relé de Terminal P2P
	// (cabecera X-TP-Meta: el relé no la reenvía a QvaPay)
	meta?: OpMeta
	// Pasa delante de las lecturas de fondo en su bucket (una toma del radar y lo que la sigue)
	urgent?: Priority
	// Cuánto se espera la respuesta (REQUEST_TIMEOUT_MS si no se dice)
	timeoutMs?: number
}

const REQUEST_TIMEOUT_MS = 20_000
// Subir una imagen con la conexión lenta de la noche puede pasar de 20 s: se le da un minuto
export const CHAT_IMAGE_TIMEOUT_MS = 60_000
// Un comprobante llega a 4 MB: subirlo o bajarlo con la conexión lenta tiene dos minutos
export const PROOF_TIMEOUT_MS = 120_000

export interface OpMeta {
	coin?: string
	side?: string
	usd?: number
	// Desde qué parte del terminal se hizo (p. ej. 'swap' para «Vender ya»)
	via?: string
	// Tomas del radar: ms desde que el terminal vio la oferta, cuándo mandó el servidor ese libro y cuándo publicó o
	// cambió QvaPay la oferta (epoch ms): para ver de dónde sale el tiempo de cada toma (worker/metrics.ts)
	ms?: number
	sent?: number
	pub?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Lee un flujo SSE a trozos: cada evento completo (línea en blanco al final) va a onEvent con su nombre
// («message» si no trae) y sus líneas data: unidas. Los comentarios (: keepalive) y retry: se ignoran
export class SseParser {
	private buf = ''
	private onEvent: (event: string, data: string) => void

	constructor(onEvent: (event: string, data: string) => void) {
		this.onEvent = onEvent
	}

	push(chunk: string) {
		this.buf += chunk.replace(/\r\n?/g, '\n')
		let end: number
		while ((end = this.buf.indexOf('\n\n')) >= 0) {
			const block = this.buf.slice(0, end)
			this.buf = this.buf.slice(end + 2)
			let event = 'message'
			const data: string[] = []
			for (const line of block.split('\n')) {
				const i = line.indexOf(':')
				if (i === 0) continue
				const field = i < 0 ? line : line.slice(0, i)
				const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
				if (field === 'event') event = value
				else if (field === 'data') data.push(value)
			}
			if (data.length) this.onEvent(event, data.join('\n'))
		}
	}
}

export class QvaPayClient {
	readonly dryRun: boolean
	// Sin token solo funcionan los endpoints públicos (/coins, /p2p/averages…)
	private readonly token: string | undefined
	// En el navegador las peticiones pasan por el relé del propio dominio (/qp),
	// porque QvaPay no permite CORS desde otros orígenes
	private readonly baseUrl: string
	private readonly limiter = new RateLimiter(QVAPAY_BUCKETS)

	constructor(opts: { token?: string; dryRun: boolean; baseUrl?: string }) {
		this.baseUrl = (opts.baseUrl ?? API_BASE).replace(/\/$/, '')
		this.token = opts.token
		this.dryRun = opts.dryRun
	}

	// ── Lectura ────────────────────────────────────────────────────────────

	me(urgent: Priority = false) {
		return this.request<Me>('GET', '/user', { bucket: 'general', urgent })
	}

	extended() {
		return this.request<MeExtended>('GET', '/user/extended', { bucket: 'general' })
	}

	averages() {
		return this.request<Averages>('GET', '/p2p/averages', { bucket: 'averages' })
	}

	completedRates(coin: string) {
		return this.request<CompletedRates>('GET', '/p2p/completed_pairs_average', { bucket: 'completed', query: { coin } })
	}

	listOffers(params: ListParams, urgent: Priority = false) {
		const query: RequestOpts['query'] = { ...params, my: params.my ? 'true' : undefined }
		return this.request<Paginated<P2POffer>>('GET', '/p2p', { bucket: 'list', query, urgent })
	}

	// Tus acciones en QvaPay: posiciones, resumen e historial de compras y ventas (solo lectura)
	stocksPortfolio(page = 1, take = 20) {
		return this.request<{ success?: boolean; data?: StockPortfolio }>('GET', '/stocks/portfolio', { bucket: 'general', query: { page, take } })
	}

	// Los métodos de pago que el usuario guardó en QvaPay (solo lectura)
	paymentMethods() {
		return this.request<SavedMethod[]>('GET', '/user/payment-methods', { bucket: 'general' })
	}

	async getOffer(uuid: string, urgent: Priority = false) {
		const res = await this.request<{ p2p: P2POffer }>('GET', `/p2p/${uuid}`, { bucket: 'general', urgent })
		return res.p2p
	}

	async getChat(uuid: string, order?: string, urgent: Priority = false) {
		const res = await this.request<{ chat: ChatMessage[] }>('GET', `/p2p/${uuid}/chat`, {
			bucket: 'chat',
			urgent,
			query: { order },
		})
		// QvaPay los devuelve del más nuevo al más antiguo: se ordenan cronológicamente para que
		// el último del array sea el último mensaje (chat de abajo arriba, avisos de mensaje nuevo)
		return [...(res.chat ?? [])].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || Number(a.id) - Number(b.id))
	}

	// Los mensajes nuevos del chat según llegan (SSE). Termina cuando QvaPay cierra la conexión (lo hace cada pocos
	// minutos) o al abortar `signal`; quien llama vuelve a conectar. Sin cola: lo que llegue mientras tanto se lee con getChat.
	// onOpen avisa en cuanto QvaPay acepta el flujo (desde ahí los mensajes llegan solos)
	async chatStream(uuid: string, order: string | undefined, onMessage: (m: ChatMessage) => void, signal: AbortSignal, onOpen?: () => void) {
		const url = new URL(`${this.baseUrl}/p2p/${uuid}/chat/stream`)
		if (order) url.searchParams.set('order', order)
		const res = await fetch(url, {
			headers: { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), Accept: 'text/event-stream' },
			cache: 'no-store',
			signal,
		})
		if (!res.ok || !res.body) {
			const data = (await res.json().catch(() => null)) as { error?: string; message?: string; code?: string } | null
			throw new QvaPayError(res.status, String(data?.error ?? data?.message ?? res.statusText), data?.code, data)
		}
		onOpen?.()
		const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
		const sse = new SseParser((event, data) => {
			if (event !== 'message') return
			try {
				const m = JSON.parse(data) as ChatMessage
				if (m?.id) onMessage(m)
			} catch {}
		})
		for (;;) {
			const { value, done } = await reader.read()
			if (done) return
			sse.push(value)
		}
	}

	// Los comprobantes de pago de una operación y lo que te queda por subir (en una por rango, los de esa orden)
	async attachments(uuid: string, order?: string, urgent: Priority = false) {
		const res = await this.request<{ attachments?: Attachment[]; limits?: AttachmentLimits }>('GET', `/p2p/${uuid}/attachments`, { bucket: 'general', query: { order }, urgent })
		return { attachments: res?.attachments ?? [], limits: res?.limits ?? null }
	}

	// El archivo de un comprobante, tal cual (imagen o PDF). No pasa por request(): la respuesta no es JSON
	async attachmentFile(uuid: string, id: string, order?: string, urgent: Priority = false) {
		const url = new URL(`${this.baseUrl}/p2p/${uuid}/attachments/${id}`)
		if (order) url.searchParams.set('order', order)
		const res = await this.limiter.run('general', () =>
			fetch(url, {
				headers: { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), Accept: '*/*' },
				cache: 'no-store',
				signal: AbortSignal.timeout(PROOF_TIMEOUT_MS),
			}),
			urgent,
		)
		if (!res.ok) {
			const data = (await res.json().catch(() => null)) as { error?: string; message?: string; code?: string } | null
			throw new QvaPayError(res.status, String(data?.error ?? data?.message ?? res.statusText), data?.code, data)
		}
		return res.blob()
	}

	// Monedas y sus campos de pago (público)
	coins() {
		return this.request<CoinCategory[]>('GET', '/coins', { bucket: 'coins' })
	}

	// ── Escritura (en simulación no se envían) ───────────────────────────────────────

	// Publicar una oferta. Con idempotency_key se puede reintentar sin duplicarla
	async createOffer(body: CreateOfferBody) {
		if (this.dryRun) {
			log.info('[DRY] POST /p2p/create', body)
			return { p2p: { uuid: 'dry-run', ...body, status: 'open' } as unknown as P2POffer, duplicate: false }
		}
		return this.request<{ p2p: P2POffer; duplicate?: boolean }>('POST', '/p2p/create', {
			bucket: 'create',
			body,
			write: true,
			idempotent: !!body.idempotency_key,
		})
	}

	async editOffer(uuid: string, body: EditOfferBody) {
		if (this.dryRun) return void log.info(`[DRY] POST /p2p/${uuid}/edit`, body)
		await this.request('POST', `/p2p/${uuid}/edit`, { bucket: 'edit', body, write: true })
	}

	// Pausar es idempotente: repetirlo deja el mismo estado
	async pauseOffer(uuid: string, paused: boolean) {
		if (this.dryRun) return void log.info(`[DRY] POST /p2p/${uuid}/pause`, { paused })
		await this.request('POST', `/p2p/${uuid}/pause`, { bucket: 'pause', body: { paused }, write: true, idempotent: true })
	}

	// Tomar una oferta ajena (en las de rango, una parte entre el mínimo y el máximo)
	async applyOffer(uuid: string, amount?: number, meta?: OpMeta) {
		if (this.dryRun) {
			log.info(`[DRY] POST /p2p/${uuid}/apply`, { amount })
			return { order: null as string | null }
		}
		return this.request<{ message: string; order?: string | null }>('POST', `/p2p/${uuid}/apply`, {
			bucket: 'apply',
			body: amount === undefined ? {} : { amount },
			write: true,
			meta,
		})
	}

	// Sin referencia (txId vacío) solo vale si ya subiste un comprobante en esta operación y QvaPay lo admite
	async markPaid(uuid: string, txId: string, order?: string) {
		if (this.dryRun) return void log.info(`[DRY] POST /p2p/${uuid}/paid${order ? `?order=${order}` : ''}`)
		await this.request('POST', `/p2p/${uuid}/paid`, { bucket: 'paid', query: { order }, body: txId ? { tx_id: txId } : {}, write: true })
	}

	async markReceived(uuid: string, order?: string, meta?: OpMeta) {
		if (this.dryRun) {
			log.info(`[DRY] POST /p2p/${uuid}/received${order ? `?order=${order}` : ''}`)
			return { amount: 0, fee: 0, gross_amount: 0 }
		}
		return this.request<{ amount: number; fee: number; gross_amount: number }>('POST', `/p2p/${uuid}/received`, {
			bucket: 'received',
			query: { order },
			write: true,
			meta,
		})
	}

	async cancelOrder(uuid: string, order?: string) {
		if (this.dryRun) {
			log.info(`[DRY] POST /p2p/${uuid}/cancel${order ? `?order=${order}` : ''}`)
			return { message: 'dry-run' }
		}
		return this.request<{ message: string; status?: string }>('POST', `/p2p/${uuid}/cancel`, {
			bucket: 'cancel',
			query: { order },
			write: true,
		})
	}

	// Calificar; si ya calificaste, QvaPay pide PATCH para cambiarla (dentro de su plazo de 72 h). Con edit (el
	// terminal ya ve tu nota) va directo al PATCH: una llamada por cambio en vez de dos. Si el PATCH no vale porque
	// aún no había nota, se califica con POST
	async rate(uuid: string, order: string | undefined, rating: number, comment?: string, edit = false, urgent: Priority = false) {
		if (this.dryRun) return void log.info(`[DRY] ${edit ? 'PATCH' : 'POST'} /p2p/${uuid}/rate`, { order, rating })
		// Sin etiquetas automáticas: "rápido" o "confiable" no valen para una mala nota
		const opts = { bucket: 'rate' as const, body: { order, rating, comment }, write: true, urgent }
		if (edit)
			try {
				return void (await this.request('PATCH', `/p2p/${uuid}/rate`, opts))
			} catch (err) {
				if (!(err instanceof QvaPayError) || err.status === 429 || err.status >= 500) throw err
				// Si tampoco se puede calificar de nuevo, el motivo que vale es el del cambio (p. ej. plazo vencido)
				return void (await this.request('POST', `/p2p/${uuid}/rate`, opts).catch((e) => {
					throw e instanceof QvaPayError && e.code === 'ALREADY_RATED' ? err : e
				}))
			}
		try {
			await this.request('POST', `/p2p/${uuid}/rate`, opts)
		} catch (err) {
			if (!(err instanceof QvaPayError && err.code === 'ALREADY_RATED')) throw err
			await this.request('PATCH', `/p2p/${uuid}/rate`, opts)
		}
	}

	// Imagen al chat (JPG, PNG o GIF; QvaPay la reduce a 1000×1000 como mucho), con un texto opcional
	async sendChatImage(uuid: string, file: Blob, name: string, message?: string, order?: string, urgent: Priority = false) {
		if (this.dryRun) return void log.info(`[DRY] POST /p2p/${uuid}/chat (imagen)${order ? `?order=${order}` : ''}`)
		const form = new FormData()
		form.append('file', file, name)
		if (message) form.append('message', message)
		await this.request('POST', `/p2p/${uuid}/chat`, { bucket: 'chatImage', query: { order }, form, write: true, urgent, timeoutMs: CHAT_IMAGE_TIMEOUT_MS })
	}

	// Comprobante del pago (JPG, PNG, WEBP o PDF, hasta 4 MB). Solo quien paga; no se puede borrar ni reemplazar
	async uploadAttachment(uuid: string, file: Blob, name: string, order?: string, urgent: Priority = false) {
		if (this.dryRun) {
			log.info(`[DRY] POST /p2p/${uuid}/attachments${order ? `?order=${order}` : ''}`)
			return { attachment: null as Attachment | null }
		}
		const form = new FormData()
		form.append('file', file, name)
		return this.request<{ attachment?: Attachment }>('POST', `/p2p/${uuid}/attachments`, { bucket: 'proof', query: { order }, form, write: true, urgent, timeoutMs: PROOF_TIMEOUT_MS })
	}

	async sendChat(uuid: string, message: string, order?: string, urgent: Priority = false) {
		if (this.dryRun) return void log.info(`[DRY] POST /p2p/${uuid}/chat${order ? `?order=${order}` : ''}`)
		await this.request('POST', `/p2p/${uuid}/chat`, { bucket: 'chatSend', query: { order }, body: { message }, write: true, urgent })
	}

	// Lo que esperaría ahora una llamada del bucket (0 si hay cupo)
	waitMs(bucket: BucketName) {
		return this.limiter.waitMs(bucket)
	}

	// Cuántas llamadas del bucket van en su ventana
	used(bucket: BucketName) {
		return this.limiter.used(bucket)
	}

	// ── Transporte ─────────────────────────────────────────────────────────

	private async request<T = unknown>(method: string, path: string, opts: RequestOpts): Promise<T> {
		const url = new URL(this.baseUrl + path)
		for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v))

		const maxAttempts = 4
		for (let attempt = 1; ; attempt++) {
			let res: Response
			try {
				res = await this.limiter.run(opts.bucket, () =>
					fetch(url, {
						method,
						// Las lecturas siempre preguntan al servidor: una copia vieja del navegador congelaría precios
						cache: method === 'GET' ? 'no-cache' : undefined,
						headers: {
							...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
							Accept: 'application/json',
							...(opts.body !== undefined && !opts.form ? { 'Content-Type': 'application/json' } : {}),
							...(opts.meta ? { 'X-TP-Meta': new URLSearchParams(Object.entries(opts.meta).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString() } : {}),
							// Con el módulo Pro cargado, la licencia con que se descargó (el relé reconoce así las copias; no llega a QvaPay)
							...(proMark() ? { 'X-TP-Pro': proMark() } : {}),
						},
						body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
						signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
					}),
					opts.urgent,
				)
			} catch (err) {
				// Error de red: no sabemos si la escritura llegó, así que solo reintentamos si es idempotente
				if ((!opts.write || opts.idempotent) && attempt < maxAttempts) {
					await sleep(1000 * 2 ** attempt)
					continue
				}
				throw err
			}

			const text = await res.text()
			let data: any = undefined
			try {
				data = text ? JSON.parse(text) : undefined
			} catch {
				data = text
			}

			if (res.ok) return data as T

			const retryable = res.status === 429 || (res.status >= 500 && (!opts.write || opts.idempotent))
			if (retryable && attempt < maxAttempts) {
				const retryAfter = Number(res.headers.get('retry-after')) * 1000 || 2000 * 2 ** attempt
				if (res.status === 429) this.limiter.penalize(opts.bucket, retryAfter)
				log.warn(`${method} ${path} → ${res.status}, reintento ${attempt}/${maxAttempts - 1} en ${retryAfter} ms`)
				await sleep(retryAfter)
				continue
			}

			const message = (data && typeof data === 'object' && (data.error || data.message)) || res.statusText
			throw new QvaPayError(res.status, String(message), data?.code, data)
		}
	}
}
