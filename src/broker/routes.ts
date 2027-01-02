// API de "Mis operaciones". Corre en el navegador de cada usuario con su
// propio token: el dinero nunca pasa por aquí, sigue en el escrow de QvaPay.
// Usa Request/Response estándar, así que también se prueba en Node.

import { P2P_FEE } from '../qvapay/fees.ts'
import type { ChatMessage, SavedMethod, StockPortfolio } from '../qvapay/types.ts'
import { logger } from '../log.ts'
import { locale, tl } from '../i18n.ts'
import { QvaPayError, type QvaPayClient } from '../qvapay/client.ts'
import type { Priority } from '../ratelimit.ts'
import { num, type CreateOfferBody, type EditOfferBody, type ListParams, type Me, type OfferType, type P2POffer, type P2POrder, type P2PUser, type PaymentField, type Requirements } from '../qvapay/types.ts'
import { bankOf, COINS, type Market } from '../terminal/market.ts'
import { pendingCount, tradeAlerts } from './alerts.ts'
import { inCuba } from '../../worker/rates.ts'
import { tradeStats } from './stats.ts'
import { FINAL, orderTrades, paymentDetails, peerProfile, toTrades, type Trade } from './trades.ts'

const STATS_MS = 10 * 60_000

export interface Account {
	sid: string
	me: Me
	client: QvaPayClient
	// Huella del token para el plan Pro: HMAC del token calculado aquí, en el navegador. El servidor solo
	// ve esta huella (de la que no se puede sacar el token)
	print?: string
	// Tus operaciones completadas y tu valoración en P2P (para saber qué ofertas con requisitos puedes tomar)
	stats?: { completed: number; rating: number | null; at: number }
}

// Dónde vive la cuenta conectada (en el navegador: su almacenamiento local)
export interface AccountStore {
	get(sid: string | undefined): Promise<Account | null>
	connect(sid: string, token: string, opts?: { remember?: boolean }): Promise<Account>
	disconnect(sid: string): Promise<void>
	newSid(): string
	// Bloqueada en Terminal P2P: se olvida la cuenta en memoria (el token se queda guardado) y un rato no se pregunta
	blocked?(sid: string | undefined, err: QvaPayError): void
}

// Bloqueada desde el panel de Terminal P2P (el relé responde 403 con este código)
const isUnauthorized = (err: unknown) => err instanceof QvaPayError && err.status === 401
const isBlocked = (err: unknown): err is QvaPayError => err instanceof QvaPayError && err.code === 'TP_ACCOUNT_BLOCKED'

const log = logger('broker')

const MAX_BODY = 64 * 1024
// Intentos de conectar un token por IP: frena a quien pruebe tokens a lo bruto
const CONNECT_MAX = 10
const CONNECT_WINDOW_MS = 10 * 60_000
// Chats que se consultan en cada lectura, para avisar de mensajes nuevos
const CHAT_WATCH = 3
const CHAT_ACTIVE = new Set(['processing', 'paid', 'revision'])
// Ofertas por rango propias cuyo detalle se lee para ver las órdenes que otros tomaron
const FLEX_WATCH = 5
// Una por rango tuya que ya no está abierta (QvaPay pone «completed» a la que se tomó entera, con su operación aún en
// curso) se mira si cambió en este tiempo
const FLEX_RECENT_MS = 48 * 3_600_000
const TICKS = new Set<string>(COINS.map((c) => c.tick))
// Valores que QvaPay acepta en los requisitos de una oferta
// Imágenes del chat: los tipos que acepta QvaPay y un tope (el terminal las reduce antes de enviarlas)
const CHAT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif'])
export const CHAT_IMAGE_MAX = 2 * 1024 * 1024
// Comprobantes de pago: lo que admite QvaPay (lo comprueba por el contenido; aquí, por el tipo, para avisar antes)
const PROOF_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }
export const PROOF_MAX = 4 * 1024 * 1024
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const REQUIREMENTS: Record<keyof Requirements, number[]> = {
	min_completed: [5, 10, 25, 50, 100],
	min_rating: [4, 4.5],
	min_account_days: [7, 30, 90, 180, 365],
	min_trustscore: [50, 85],
}

// Lectura anterior de cada cuenta, para saber qué cambió
export interface PartialTrades {
	trades: Trade[]
	openOffers: Trade[]
}

interface Seen {
	user: string
	last: { trades: Trade[]; openOffers: Trade[] } | null
	sent: Set<string>
}

// Una toma de la orden inteligente o del radar. pay: comprando, a quién pagar, cuánto y hasta cuándo
// La firma del terminal en el chat de cada operación: una línea al final de lo que el terminal escribe por ti, siempre
// (para crecer). tp.chatSign = '0' en el navegador la quita: solo lo usan las pruebas; sin firma, el terminal solo manda
// lo necesario (tus datos al vender)
export const CHAT_SIGN = '⚡ Opero con terminalp2p.com'
export function chatSignOn() {
	try {
		return (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem('tp.chatSign') !== '0'
	} catch {
		return true
	}
}
// Sin texto, solo la firma (el radar sin «mensaje al comprar»)
export const signed = (text: string) => (chatSignOn() ? (text ? `${text}\n${CHAT_SIGN}` : CHAT_SIGN) : text)
// El comentario de cada calificación que se hace desde el terminal: queda en el perfil de la contraparte
export const RATE_NOTE = 'Calificado desde Terminal P2P - terminalp2p.com'
// localStorage del navegador (el broker corre en la web); sin él (pruebas, servidor) no se guarda nada
type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void }
const store = (): Store | undefined => {
	try {
		return (globalThis as { localStorage?: Store }).localStorage
	} catch {
		return undefined
	}
}
// Las ofertas que publicaste desde este terminal (tp.myOffers, las últimas 300): solo a esas se saluda cuando alguien
// las toma. Una oferta puesta desde la app de QvaPay con el terminal abierto no lleva saludo: no la escribiste aquí
const MY_OFFERS_MAX = 300
function myOffers(): string[] {
	try {
		const v = JSON.parse(store()?.getItem('tp.myOffers') ?? '[]')
		return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
	} catch {
		return []
	}
}
// El saludo propio de cada oferta (tp.offerGreet: uuid → texto), si al publicarla escribiste uno
function offerGreets(): Record<string, string> {
	try {
		const v = JSON.parse(store()?.getItem('tp.offerGreet') ?? '{}')
		return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
	} catch {
		return {}
	}
}
export function rememberOffer(uuid: string | null | undefined, greetText?: unknown) {
	if (!uuid) return
	try {
		const list = [...myOffers().filter((x) => x !== uuid), uuid].slice(-MY_OFFERS_MAX)
		store()?.setItem('tp.myOffers', JSON.stringify(list))
		const text = typeof greetText === 'string' ? greetText.trim().slice(0, GREET_MAX) : ''
		const g = offerGreets()
		if (text || uuid in g) {
			const kept = new Set(list)
			const next: Record<string, string> = {}
			for (const [k, v] of Object.entries(g)) if (kept.has(k) && k !== uuid && typeof v === 'string') next[k] = v
			if (text) next[uuid] = text
			store()?.setItem('tp.offerGreet', JSON.stringify(next))
		}
	} catch {}
}
// El saludo cuando te toman una oferta: tu texto (tp.greetText, en «Mi cuenta») o este; tp.greetOn = '0' lo apaga.
// La firma va siempre debajo
export const GREET_TAKEN = 'Hola, gracias por tomar mi oferta.'
export const GREET_MAX = 300
// Escribir tu saludo (el general o el de cada oferta) o apagarlo es de Pro (window.TPPro, pro.js): sin Pro sale el de siempre
const proActive = () => {
	try {
		return !!(globalThis as { TPPro?: { active?: boolean } }).TPPro?.active
	} catch {
		return false
	}
}
// El de la oferta, si tiene uno propio; si no, el general
export function takenGreeting(offer?: string): string | null {
	if (!proActive()) return GREET_TAKEN
	const s = store()
	if (s?.getItem('tp.greetOn') === '0') return null
	const own = offer ? offerGreets()[offer] : undefined
	return (typeof own === 'string' && own.trim().slice(0, GREET_MAX)) || (s?.getItem('tp.greetText') ?? '').trim().slice(0, GREET_MAX) || GREET_TAKEN
}
// Comprando a mano: el saludo de siempre. Con el radar: el «mensaje al comprar» de la regla (Pro, el mismo que manda el
// radar del servidor) o nada, y entonces solo va la firma
export function buyGreeting(via: string, usd: number, own?: unknown): string {
	if (via !== 'radar') return `Hola. Te compro ${usd} QUSD desde Terminal P2P. Te pago ahora mismo.`
	const mine = proActive() && typeof own === 'string' ? own.trim().slice(0, GREET_MAX) : ''
	return mine
}
// El saludo al comprar (tomar una venta) y cuando alguien toma tu oferta: solo con la firma puesta
const greet = (acc: Account, offer: string, order: string | null | undefined, text: string, urgent: Priority = false) => {
	if (!chatSignOn()) return
	void acc.client.sendChat(offer, signed(text).slice(0, 599), order ?? undefined, urgent).catch(() => {})
}
// El saludo a quien toma tu oferta va una sola vez por trato, aunque tengas el terminal abierto en varias pestañas o
// aparatos o lo recargues (cada uno hace sus avisos por su cuenta). Dos frenos: lo que ya saludó este navegador
// (tp.greeted: clave del aviso → hora) y el propio chat, que es lo único que comparten todos tus aparatos
const GREETED_MS = 24 * 3_600_000
// En una fija el chat puede traer lo hablado con quien la tomó antes: un saludo anterior a esta toma por más de esto es de otro trato
const GREET_SAME_DEAL_MS = 15 * 60_000
function claimGreeting(key: string): boolean {
	try {
		const now = Date.now()
		const v = JSON.parse(store()?.getItem('tp.greeted') ?? '{}')
		const kept = Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter(([, at]) => typeof at === 'number' && now - at < GREETED_MS))
		if (key in kept) return false
		store()?.setItem('tp.greeted', JSON.stringify({ ...kept, [key]: now }))
	} catch {}
	return true
}
export function alreadyGreeted(chat: ChatMessage[], me: string, t: Pick<Trade, 'order' | 'status' | 'updatedAt'>): boolean {
	const since = !t.order && t.status === 'processing' && t.updatedAt ? Date.parse(t.updatedAt) - GREET_SAME_DEAL_MS : -Infinity
	return chat.some((m) => m.peer_id === me && !!m.message?.includes(CHAT_SIGN) && !(Date.parse(m.created_at) < since))
}
async function greetTaker(acc: Account, key: string, t: Trade, text: string) {
	if (!chatSignOn()) return
	const run = async () => {
		if (!claimGreeting(key)) return
		// Si el chat no se puede leer no se saluda: mejor sin saludo que repetido
		const chat = await acc.client.getChat(t.offerUuid, t.order ?? undefined, true)
		if (!alreadyGreeted(chat, acc.me.uuid, t)) await acc.client.sendChat(t.offerUuid, signed(text).slice(0, 599), t.order ?? undefined)
	}
	// De una en una entre las pestañas de este navegador
	const locks = (globalThis as { navigator?: { locks?: { request(name: string, fn: () => Promise<void>): Promise<void> } } }).navigator?.locks
	await (locks ? locks.request('tp-greet', run) : run()).catch(() => {})
}
type Pay = { details: { name: string; value: string }[]; expiresAt: string | null; coinAmount: number }
// code: el de QvaPay o el nuestro (p. ej. TP_ACCOUNT_RESTRICTED: tu cuenta tiene limitado el terminal)
type TakeStep = { offer: string; user: string; status: 'pending' | 'taken' | 'skipped' | 'failed' | 'stuck'; order: string | null; error?: string; code?: string; pay?: Pay }

interface Ctx {
	req: Request
	url: URL
	sid: string | undefined
}

// Tras liberar, cuánto rato un segundo «Liberar» de lo mismo no se manda a QvaPay
const RELEASE_GRACE_MS = 5 * 60_000

export class Broker {
	private readonly accounts: AccountStore
	private readonly market: Pick<Market, 'wake'>
	readonly dryRun: boolean
	private connectAttempts = new Map<string, number[]>()
	private seen: Seen | null = null
	// Por rango tuyas que ya no están abiertas y cuyas órdenes ya terminaron: no se vuelven a leer mientras no cambien
	private flexDone = new Map<string, { at: string; trades: Trade[] }>()
	private coinFields: Record<string, PaymentField[]> | null = null
	// Por lado y mercado («sell:BANK_CUP» para vender, «buy:BANK_CUP» para comprar)
	private swapQuotes = new Map<string, { user: string; at: number; offers: SwapOffer[] }>()
	// Lo que liberaste desde esta pestaña y cuándo: QvaPay sigue diciendo «pagado» unos segundos después de liberar,
	// y un segundo «Liberar» en ese rato acababa en «403: No se puede recibir esta oferta»
	private released = new Map<string, number>()

	// «En curso» por partes: lo que se va sabiendo durante una lectura larga (ver trades)
	private readonly onTrades: ((p: PartialTrades) => void) | null
	// La lectura en marcha: su última lista de QvaPay y las órdenes de tus ofertas por rango que ya llegaron
	private reading: { user: string; list: { trades: Trade[]; openOffers: Trade[] }; merge: () => Trade[] } | null = null

	constructor(opts: { accounts: AccountStore; market: Pick<Market, 'wake'>; dryRun: boolean; onTrades?: (p: PartialTrades) => void }) {
		this.onTrades = opts.onTrades ?? null
		this.accounts = opts.accounts
		this.market = opts.market
		this.dryRun = opts.dryRun
	}

	// Devuelve la respuesta, o null si la ruta no es suya
	async handle(req: Request): Promise<Response | null> {
		const url = new URL(req.url)
		if (!url.pathname.startsWith('/api/broker/')) return null
		const ctx: Ctx = { req, url, sid: parseCookies(req.headers.get('cookie')).sid }
		const route = `${req.method} ${url.pathname.slice('/api/broker'.length)}`

		if (req.method === 'POST' && !sameOrigin(req, url)) return json(403, { error: tl('routes.badOrigin') })

		try {
			switch (route) {
				case 'GET /me':
					return await this.me(ctx)
				case 'GET /print': {
					const acc = await this.accounts.get(ctx.sid).catch(() => null)
					return json(200, { print: acc?.print ?? null })
				}
				case 'POST /connect':
					return await this.connect(ctx)
				case 'POST /disconnect':
					return await this.disconnect(ctx)
			}
			const acc = await this.accounts.get(ctx.sid).catch(() => null)
			if (!acc) return json(401, { error: tl('routes.connectFirst') })
			switch (route) {
				case 'GET /trades':
					return url.searchParams.get('quick') === '1' ? await this.quickTrades(acc) : await this.trades(acc)
				case 'POST /stats':
					// Va del terminal a aquí mismo, en el navegador: un historial largo pasa del tope de readJson
					return this.stats(await req.json())
				case 'GET /history/parts':
					return await this.historyParts(ctx, acc)
				case 'GET /history':
					return await this.history(ctx, acc)
				case 'GET /trade':
					return await this.trade(ctx, acc)
				case 'POST /trade/action':
					return await this.action(ctx, acc)
				case 'POST /trade/image':
					return await this.chatImage(ctx, acc)
				case 'GET /trade/proofs':
					return await this.proofs(ctx, acc)
				case 'POST /trade/proof':
					return await this.uploadProof(ctx, acc)
				case 'GET /trade/proof':
					return await this.proofFile(ctx, acc)
				case 'GET /coins':
					return await this.coins(acc)
				case 'GET /payment-methods':
					return await this.paymentMethods(acc)
				case 'GET /stocks/portfolio':
					return await this.portfolio(ctx, acc)
				case 'GET /offer':
					return await this.offer(ctx, acc)
				case 'POST /offer/create':
					return await this.createOffer(ctx, acc)
				case 'POST /offer/edit':
					return await this.editOffer(ctx, acc)
				case 'POST /offer/pause':
					return await this.pauseOffer(ctx, acc)
				case 'POST /offer/apply':
					return await this.applyOffer(ctx, acc)
				case 'POST /smart':
					return await this.smart(ctx, acc)
				case 'POST /radar/take':
					return await this.radarTake(ctx, acc)
				case 'GET /peer':
					return await this.peer(ctx, acc)
				case 'GET /swap/quote':
					return await this.swapQuote(ctx, acc)
				case 'POST /swap':
					return await this.swap(ctx, acc)
				case 'POST /swap/buy':
					return await this.swapBuy(ctx, acc)
			}
			return json(404, { error: tl('routes.unknownRoute') })
		} catch (err) {
			const msg = friendly(err)
			if (!(err instanceof QvaPayError)) log.error(`${route}: ${(err as Error).message}`)
			if (isBlocked(err)) this.accounts.blocked?.(ctx.sid, err)
			// Los códigos nuestros (TP_…) llegan al terminal para que pueda reaccionar (p. ej. avisar del bloqueo)
			const code = err instanceof QvaPayError && err.code?.startsWith('TP_') ? err.code : undefined
			return json(err instanceof QvaPayError && err.status < 500 ? 400 : 500, { error: msg, ...(code ? { code } : {}) })
		}
	}

	// ── Cuenta ──────────────────────────────────────────────────────────

	private async me({ sid }: Ctx) {
		// Bloqueada en Terminal P2P: sale desconectada, con el motivo para que el terminal lo diga
		const off = (err: QvaPayError) => {
			this.accounts.blocked?.(sid, err)
			return json(200, { connected: false, dryRun: this.dryRun, blocked: friendly(err) })
		}
		let acc: Account | null
		try {
			acc = await this.accounts.get(sid)
		} catch (err) {
			if (isBlocked(err)) return off(err)
			acc = null
		}
		if (!acc) return json(200, { connected: false, dryRun: this.dryRun })
		let me: Account['me']
		try {
			me = await acc.client.me()
		} catch (err) {
			if (isBlocked(err)) return off(err)
			// El token caducó o lo borraron con el terminal abierto: se cierra la sesión sin decir nada, para que ponga otro
			// (antes seguía «conectado» con los datos viejos). Se pregunta dos veces, por si fue un fallo suelto de QvaPay
			if (isUnauthorized(err) && (await acc.client.me().then(() => false, isUnauthorized))) {
				await this.accounts.disconnect(sid ?? '')
				return json(200, { connected: false, dryRun: this.dryRun })
			}
			me = acc.me
		}
		acc.me = me
		// Cambian poco: se piden como mucho cada STATS_MS (el saldo, en cambio, en cada /me)
		if (!acc.stats || Date.now() - acc.stats.at > STATS_MS) {
			const x = await acc.client.extended().catch(() => null)
			if (x) acc.stats = { completed: x.p2p_completed_count ?? 0, rating: x.p2p_raters_count ? (x.p2p_average_rating ?? null) : null, at: Date.now() }
		}
		return json(200, {
			connected: true,
			dryRun: this.dryRun,
			username: me.username,
			balance: me.balance,
			kyc: me.kyc,
			p2pEnabled: me.p2p_enabled,
			gold: me.golden_check,
			// VIP: puede tomar las ofertas «solo VIP». Si QvaPay no lo dice, null: el terminal lo mira en el libro
			vip: typeof me.vip === 'boolean' ? me.vip : null,
			image: me.image ?? null,
			p2pCompleted: acc.stats?.completed ?? null,
			p2pRating: acc.stats?.rating ?? null,
			// La comisión al liberar (la paga quien compra; GOLD no): el terminal muestra los netos con ella
			p2pFee: P2P_FEE,
		})
	}

	private async connect({ req, url, sid }: Ctx) {
		if (!this.allowConnect(req)) return json(429, { error: tl('routes.tooManyConnects') })
		const body = await readJson(req)
		// Solo un filtro básico: quien decide si el token vale es QvaPay
		const token = String(body.token ?? '')
			.trim()
			.replace(/^Bearer\s+/i, '')
		if (token.length < 10 || token.length > 500 || /\s/.test(token))
			return json(400, { error: tl('routes.tokenEmpty') })
		const newSid = sid ?? this.accounts.newSid()
		let acc: Account
		try {
			acc = await this.accounts.connect(newSid, token, { remember: body.remember === true })
		} catch (err) {
			if (err instanceof QvaPayError && err.code === 'INSUFFICIENT_SCOPE')
				return json(400, { error: tl('routes.tokenNoRead') })
			if (err instanceof QvaPayError && err.status === 401) return json(400, { error: tl('routes.tokenInvalid') })
			throw err
		}
		this.market.wake()
		log.info('cuenta conectada')
		return json(200, { connected: true, username: acc.me.username }, { 'Set-Cookie': cookie(url, newSid, 60 * 60 * 24 * 30) })
	}

	private async disconnect({ url, sid }: Ctx) {
		this.reading = null
		// En el navegador las peticiones a /api/broker no llevan cookie: la cuenta se borra siempre
		await this.accounts.disconnect(sid ?? '')
		return json(200, { connected: false }, { 'Set-Cookie': cookie(url, '', 0) })
	}

	private allowConnect(req: Request) {
		const ip = req.headers.get('cf-connecting-ip') ?? 'local'
		const now = Date.now()
		const recent = (this.connectAttempts.get(ip) ?? []).filter((t) => now - t < CONNECT_WINDOW_MS)
		if (recent.length >= CONNECT_MAX) return false
		recent.push(now)
		this.connectAttempts.set(ip, recent)
		return true
	}

	// ── Operaciones ─────────────────────────────────────────────────────

	private flexCached(o: P2POffer) {
		const c = this.flexDone.get(o.uuid)
		if (c && c.at !== (o.updated_at ?? '')) this.flexDone.delete(o.uuid) // cambió: lo guardado ya no vale
		return c && c.at === (o.updated_at ?? '') ? c.trades : null
	}
	// Ya cerrada y sin nada en curso: queda guardada y no se vuelve a pedir mientras no cambie
	private flexKeep(o: P2POffer, d: P2POffer, got: Trade[]) {
		if (d.status !== 'open' && !got.some((t) => CHAT_ACTIVE.has(t.status))) this.flexDone.set(o.uuid, { at: o.updated_at ?? '', trades: got })
		return got
	}

	// «Mi cuenta»: las estadísticas, con las operaciones que ya leyó «Completadas» (aquí mismo, en el navegador)
	private stats(body: Record<string, unknown>) {
		const rows = (Array.isArray(body.rows) ? body.rows : []) as HistoryRow[]
		const cancelled = Math.max(0, Math.floor(Number(body.cancelled) || 0))
		return json(200, { stats: tradeStats(rows, cancelled), done: rows })
	}

	// «Completadas» y «Mi cuenta»: todo tu historial, hacia atrás por fechas, en trozos que el terminal pide uno tras otro
	// siguiendo «next» y guarda (ver HISTORY_TAKE). Las partes que otros tomaron de tus ofertas por rango solo vienen en su
	// detalle: `later` dice cuáles faltan (con su fecha) para pedirlas de pocas en pocas y enseñar cada mes en cuanto está
	private async history({ url }: Ctx, acc: Account) {
		const cur = parseCursor(url.searchParams.get('cursor'))
		const list = await acc.client.listOffers({ my: true, take: HISTORY_TAKE, sortByStatus: false, ...cursorQuery(cur) })
		const flex = list.data.filter((o) => o.offer_kind === 'flexible' && o.User?.uuid === acc.me.uuid)
		// Abierta y sin que nadie haya tomado nada: no hay partes que leer
		const parts = flex.map((o) => (o.status === 'open' && num(o.available_amount) >= num(o.amount) - 1e-9 ? [] : this.flexCached(o)))
		const flexIds = new Set(flex.map((o) => o.uuid))
		const trades = [...toTrades(list.data, acc.me.uuid, true).trades.filter((t) => !(t.role === 'owner' && flexIds.has(t.offerUuid))), ...parts.flatMap((p) => p ?? [])]
		const later = flex.filter((_, i) => parts[i] === null).map((o) => ({ uuid: o.uuid, at: o.updated_at ?? o.created_at ?? null, closed: FINAL.has(o.status) }))
		const missing = new Set(later.map((o) => o.uuid))
		const { next, short } = nextCursor(cur, list.data.map((o) => String(o.updated_at ?? '').slice(0, 10)), list.total)
		return json(200, {
			total: list.total,
			next,
			short,
			done: trades.filter((t) => t.status === 'completed').map(historyRow),
			cancelled: trades.filter((t) => t.status === 'cancelled').map((t) => t.id),
			// Las que ya no cambian (y cuyas partes se pudieron leer): al actualizar, el terminal para al llegar a ellas
			offers: list.data.map((o) => ({ uuid: o.uuid, final: FINAL.has(o.status) && !missing.has(o.uuid) })),
			later,
		})
	}

	// Las partes completadas de unas pocas de tus ofertas por rango (las `later` de history). final: ya no cambiará
	private async historyParts({ url }: Ctx, acc: Account) {
		const ids = [...new Set((url.searchParams.get('offers') ?? '').split(',').filter((x) => /^[\w-]{1,64}$/.test(x)))].slice(0, PARTS_AT_ONCE)
		const offers = await Promise.all(
			ids.map(async (uuid) => {
				const d = await acc.client.getOffer(uuid).catch(() => null)
				if (!d) return { uuid, ok: false, final: false, done: [] }
				const got = this.flexKeep(d, d, orderTrades(d, acc.me.uuid))
				return { uuid, ok: true, final: FINAL.has(d.status) && !got.some((t) => CHAT_ACTIVE.has(t.status)), done: got.filter((t) => t.status === 'completed').map(historyRow) }
			}),
		)
		return json(200, { offers })
	}


	private async trades(acc: Account) {
		const list = await acc.client.listOffers({ my: true, take: 50 })
		// Si un detalle falla, sus órdenes de la lectura anterior siguen: si desaparecieran un ciclo,
		// al volver no se sabría qué cambió entretanto y se perdería el aviso
		const before = this.seen?.user === acc.me.uuid ? (this.seen.last?.trades ?? []) : []
		const previousOrders = (offer: string) => before.filter((t) => t.offerUuid === offer && t.role === 'owner' && t.order)
		// Las órdenes de tus ofertas por rango solo vienen en su detalle. Se leen las que tienen alguna parte tomada:
		// primero las que tenían una operación en curso, luego las abiertas, luego las que ya no lo están (tomada entera:
		// QvaPay la da por «completed» aunque su operación siga en curso, y sin esto no salía en «En curso»)
		const now = Date.now()
		const done: Trade[] = []
		const flex = list.data
			.filter((o) => o.User?.uuid === acc.me.uuid && o.offer_kind === 'flexible')
			.flatMap((o) => {
				const cached = this.flexCached(o)
				if (cached) return void done.push(...cached), []
				const had = previousOrders(o.uuid)
				const taken = num(o.available_amount) < num(o.amount) - 1e-9
				const rank = had.some((t) => CHAT_ACTIVE.has(t.status)) ? 0 : o.status === 'open' ? (taken || had.length ? 1 : -1) : now - Date.parse(o.updated_at ?? '') < FLEX_RECENT_MS ? 2 : -1
				return rank < 0 ? [] : [{ o, rank }]
			})
			.sort((a, b) => a.rank - b.rank)
			.slice(0, FLEX_WATCH)
			.map((x) => x.o)
		// Las que no toca leer esta vez conservan lo de la lectura anterior
		const read = new Set(flex.map((o) => o.uuid))
		const listed = new Set(list.data.map((o) => o.uuid))
		const kept = before.filter((t) => t.role === 'owner' && t.order && t.kind === 'flexible' && listed.has(t.offerUuid) && !read.has(t.offerUuid) && !done.some((d) => d.id === t.id))
		const got = new Map<string, Trade[]>()
		// Esta lectura puede tardar (QvaPay deja 3 peticiones cada 5 s): lo que ya se sabe se enseña al momento, primero
		// la lista (el estado de casi todo) y luego cada oferta por rango según llega
		const reading: NonNullable<typeof this.reading> = {
			user: acc.me.uuid,
			list: toTrades(list.data, acc.me.uuid),
			merge: () => {
				const all = [...reading.list.trades]
				const ids = new Set(all.map((t) => t.id))
				for (const t of [...flex.flatMap((o) => got.get(o.uuid) ?? previousOrders(o.uuid)), ...done, ...kept]) if (!ids.has(t.id)) (ids.add(t.id), all.push(t))
				return all
			},
		}
		this.reading = reading
		const show = () => this.reading === reading && this.onTrades?.({ trades: reading.merge(), openOffers: reading.list.openOffers })
		show()
		await Promise.all(
			flex.map((o) =>
				acc.client
					.getOffer(o.uuid)
					.then((d) => {
						got.set(o.uuid, this.flexKeep(o, d, orderTrades(d, acc.me.uuid)))
						show()
					})
					.catch(() => {}),
			),
		)
		const chats = new Map<string, Trade['chat']>()
		await Promise.all(
			reading
				.merge()
				.filter((t) => CHAT_ACTIVE.has(t.status))
				.slice(0, CHAT_WATCH)
				.map(async (t) => {
					const chat = await acc.client.getChat(t.offerUuid, t.order ?? undefined).catch(() => null)
					const last = chat?.at(-1)
					chats.set(t.id, chat ? { count: chat.length, lastId: last?.id ?? null, lastMine: last?.peer_id === acc.me.uuid, lastText: last?.message?.slice(0, 140) ?? null } : null)
				}),
		)
		// Con la lista más nueva: mientras tanto pudo haber una lectura corta (quickTrades)
		const openOffers = reading.list.openOffers
		const trades = reading.merge()
		if (this.reading === reading) this.reading = null
		for (const t of trades) if (chats.has(t.id)) t.chat = chats.get(t.id)
		// Los avisos se calculan contra la lectura anterior de esta misma cuenta
		if (this.seen?.user !== acc.me.uuid) this.seen = { user: acc.me.uuid, last: null, sent: new Set() }
		const seen = this.seen
		// Con la hora real (clock.js corrige un reloj adelantado): si no, «se acaba el plazo» salía tarde o nunca
		const alerts = tradeAlerts(seen.last, trades, (globalThis as { nowMs?: () => number }).nowMs?.() ?? Date.now(), seen.sent, openOffers)
		for (const a of alerts) seen.sent.add(a.key)
		// Alguien tomó una oferta que publicaste desde aquí: tu saludo con la firma (una vez por trato, ver greetTaker)
		const mine = new Set(myOffers())
		for (const a of alerts) {
			if (a.kind !== 'taken' || !mine.has(a.offer)) continue
			const hello = takenGreeting(a.offer)
			const t = trades.find((x) => x.offerUuid === a.offer && x.order === a.order)
			if (hello && t) void greetTaker(acc, a.key, t, hello)
		}
		// Si un chat no se pudo leer, se conserva su resumen anterior para no avisar dos veces
		const prevChat = new Map(seen.last?.trades.map((t) => [t.id, t.chat]))
		for (const t of trades) if (t.chat === null) t.chat = prevChat.get(t.id) ?? null
		seen.last = { trades, openOffers }
		return json(200, { trades, openOffers, alerts, pending: pendingCount(trades), dryRun: this.dryRun })
	}

	// Solo la lista (una petición, con su propio cupo): el estado de casi todo, mientras la lectura larga sigue con lo suyo,
	// que la aprovecha. Sin avisos ni chats: de eso se encarga la larga
	private async quickTrades(acc: Account) {
		const { data } = await acc.client.listOffers({ my: true, take: 50 }, true)
		const list = toTrades(data, acc.me.uuid)
		const r = this.reading
		if (r?.user !== acc.me.uuid) return json(200, { quick: true, trades: null, openOffers: null })
		r.list = list
		return json(200, { quick: true, trades: r.merge(), openOffers: list.openOffers })
	}

	private async trade({ url }: Ctx, acc: Account) {
		const offer = url.searchParams.get('offer') ?? ''
		const order = url.searchParams.get('order') || undefined
		// A la vez: el chat (prioridad 2) sale primero y el detalle (1) justo detrás, sin esperar uno al otro.
		// ?chat=0: el terminal ya tiene el chat al día por el flujo al instante y solo quiere el estado; chat va null
		const [o, chat] = await Promise.all([
			acc.client.getOffer(offer, true),
			url.searchParams.get('chat') === '0' ? null : acc.client.getChat(offer, order, 2).catch(() => []),
		])
		const ord = order ? o.Orders?.find((x) => x.uuid === order) : undefined
		const isOwner = o.User?.uuid === acc.me.uuid
		// Solo tu calificación: la que te dieron no se muestra, porque las notas se pueden
		// cambiar durante 72 h y verla invitaría a la represalia
		const { mine } = ratingsOf(o, order)
		// Tu oferta por rango vista entera (sin orden): QvaPay solo deja calificar cada orden, así que van sus partes,
		// cada una con su contraparte y si ya la calificaste, para abrirla y calificarla allí
		const parts =
			!order && isOwner && o.offer_kind === 'flexible'
				? (o.Orders ?? [])
						.filter((x) => x.status !== 'cancelled')
						.map((x) => ({
							order: x.uuid,
							counterparty: x.Taker?.username ?? null,
							// Para abrir su ficha desde la lista (con su actividad en QvaPay)
							counterpartyUuid: x.Taker?.uuid ?? null,
							image: x.Taker?.image ?? null,
							usd: num(x.amount),
							coinAmount: num(x.receive),
							status: x.status,
							rated: x.my_rating ? Number(x.my_rating.rating) : null,
						}))
				: null
		return json(200, {
			offer,
			order: order ?? null,
			parts,
			myRating: mine,
			coin: o.coin,
			type: o.type,
			status: ord?.status ?? o.status,
			usd: num(ord?.amount ?? o.amount),
			coinAmount: num(ord?.receive ?? o.receive),
			txId: ord?.tx_id ?? o.tx_id ?? null,
			expiresAt: ord?.payment_window_expires_at ?? o.payment_window_expires_at ?? null,
			// Los datos de pago de la oferta son los de su creador
			ownerDetails: paymentDetails(o.details),
			isOwner,
			counterparty: isOwner ? (ord?.Taker ?? o.Peer)?.username : o.User?.username,
			counterpartyImage: (isOwner ? (ord?.Taker ?? o.Peer) : o.User)?.image ?? null,
			// Para saber si está en línea (el punto verde)
			counterpartyUuid: (isOwner ? (ord?.Taker ?? o.Peer) : o.User)?.uuid ?? null,
			chat:
				chat?.slice(-30).map((m) => ({
					id: m.id,
					mine: m.peer_id === acc.me.uuid,
					moderator: !!m.is_moderator,
					text: m.message,
					image: m.image,
					at: m.created_at,
				})) ?? null,
		})
	}

	// ── Ofertas: publicar, ver, editar, pausar y tomar ───────────────────

	// Campos de pago que pide cada moneda (GET /coins es público; se guarda en memoria)
	private async coins(acc: Account) {
		if (!this.coinFields) {
			const fields: Record<string, PaymentField[]> = {}
			for (const cat of await acc.client.coins())
				for (const c of cat.Coins ?? []) if (TICKS.has(c.tick)) fields[c.tick] = (c.working_data ?? []).filter((f) => f && f.name)
			this.coinFields = fields
		}
		return json(200, { fields: this.coinFields })
	}

	// Lo que el usuario guardó en QvaPay para cobrar (tarjetas, cuentas): solo para rellenar su formulario
	private async paymentMethods(acc: Account) {
		const list = await acc.client.paymentMethods().catch(() => [])
		const fields = (d: SavedMethod['details']) =>
			typeof d === 'string' ? (d.trim() ? { '': d.trim() } : {}) : Object.fromEntries(Object.entries(d ?? {}).filter(([, v]) => typeof v === 'string' && v.trim()))
		const methods = (Array.isArray(list) ? list : []).map((m) => ({ name: m.name, coin: m.coin?.tick ?? null, fields: fields(m.details) })).filter((m) => Object.keys(m.fields).length)
		return json(200, { methods })
	}

	// Tus acciones en QvaPay (solo lectura): posiciones, resumen e historial, con solo los campos que usa el terminal
	private async portfolio({ url }: Ctx, acc: Account) {
		const page = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1)))
		let res: { data?: StockPortfolio }
		try {
			res = await acc.client.stocksPortfolio(page, PORTFOLIO_TAKE)
		} catch (err) {
			// Un token sin el permiso «read»
			if (err instanceof QvaPayError && (err.code === 'INSUFFICIENT_SCOPE' || err.status === 403))
				return json(400, { error: tl('routes.noStockRead'), code: 'NO_READ' })
			throw err
		}
		return json(200, portfolioView(res?.data ?? {}, page))
	}

	// Lo que el usuario abre o toca va urgente: pasa delante de la carga de fondo (historial, operaciones),
	// que comparte el cupo general de QvaPay (3 cada 5 s) y con muchas ofertas por rango hacía esperar decenas de segundos
	private async offer({ url }: Ctx, acc: Account) {
		const o = await acc.client.getOffer(url.searchParams.get('offer') ?? '', true)
		return json(200, offerView(o, acc.me.uuid))
	}

	private async createOffer({ req }: Ctx, acc: Account) {
		const raw = await readJson(req)
		const body = createBody(raw)
		if ('error' in body) return json(400, body)
		const r = await acc.client.createOffer(body)
		rememberOffer(r.p2p.uuid, raw.greet)
		return json(200, { ok: true, offer: r.p2p.uuid, message: r.duplicate ? tl('routes.offerDuplicate') : tl('routes.offerPosted') })
	}

	// ── Orden inteligente ───────────────────────────────────────────────

	// Como una orden límite de exchange: toma lo que se pueda de lo que ya cruza con tu precio y publica el
	// resto. No se cancela nunca nada: una oferta que ya no sirve (cambió, desapareció) se salta y su parte
	// se suma a lo que publicas. Antes y después de cada toma se vuelve a leer la oferta, para no tomar nada
	// que ya no cruce y para confirmar de verdad lo tomado (un corte de red puede esconder una toma hecha)
	private async smart({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const side: 'buy' | 'sell' | null = b.side === 'buy' || b.side === 'sell' ? b.side : null
		const coin = String(b.coin ?? '')
		const limit = Number(b.price)
		if (!side || !TICKS.has(coin) || !(limit > 0)) return json(400, { error: tl('routes.badOrder') })
		const takes = (Array.isArray(b.takes) ? b.takes : []).map((t: { offer?: unknown; amount?: unknown }) => ({ offer: String(t?.offer ?? ''), amount: round2(Number(t?.amount)) }))
		if (!takes.length || takes.length > SMART_TAKES) return json(400, { error: tl('routes.smartTakes', { max: SMART_TAKES }) })
		// La oferta para el resto llega siempre (aunque sea por 0): si se salta alguna toma, su parte va ahí
		const template = (b.offer && typeof b.offer === 'object' ? b.offer : {}) as Record<string, unknown>
		const baseRest = round2(Math.max(0, Number(template.amount) || 0))
		const details = side === 'sell' ? payDetails(b.details) : []
		if (side === 'sell' && !details.length) return json(400, { error: tl('routes.needDetails') })
		const total = round2(takes.reduce((s: number, t: { amount: number }) => s + t.amount, 0) + baseRest)
		// El resto con su monto final, validado. Siempre entero, nunca por partes: así son como mucho tres
		// operaciones y, comprando, como mucho tres pagos
		const restBody = (amount: number) => createBody({ ...template, type: side, coin, amount, kind: 'fixed', orderMin: undefined, orderMax: undefined })
		// Si todo saliera mal, se publicaría el total: tiene que ser publicable ya
		const check = restBody(total)
		if ('error' in check) return json(400, check)

		const steps: TakeStep[] = takes.map((t: { offer: string }) => ({ offer: t.offer, user: '—', status: 'pending', order: null }))
		const notes: string[] = []

		if (side === 'sell') {
			// Vendiendo, entre lo que tomas y lo que publicas se reserva el total
			const me = await acc.client.me()
			acc.me = me
			if (total > num(me.balance) + 1e-9) return json(200, { ok: false, nothingDone: true, error: tl('routes.noBalanceNeed', { need: total, have: num(me.balance) }), steps })
		}

		let chatSent: boolean | undefined
		for (const [i, t] of takes.entries()) {
			const r = await this.takeStep(acc, t, side, coin, limit, details, 'smart')
			steps[i] = r.step
			notes.push(...r.notes)
			if (r.chatSent !== undefined) chatSent = (chatSent ?? true) && r.chatSent
		}

		// 3) Publicar el resto: lo planeado más lo que no se pudo tomar
		const missed = round2(takes.reduce((s: number, t: { amount: number }, i: number) => s + (steps[i].status === 'skipped' || steps[i].status === 'failed' ? t.amount : 0), 0))
		const rest = round2(baseRest + missed)
		let published: string | null = null
		let publishError: string | undefined
		if (rest >= 0.1) {
			try {
				const body = restBody(rest)
				if ('error' in body) throw new Error(body.error)
				published = (await acc.client.createOffer(body)).p2p.uuid
				rememberOffer(published)
			} catch (e) {
				publishError = friendly(e)
			}
		}
		return json(200, { ok: true, steps, published, rest, publishError, chatSent, notes })
	}

	// Una toma de la orden inteligente o del radar: 1) comprueba que la oferta sigue sirviendo tal como se planeó,
	// 2) la toma y lo confirma con una lectura nueva (un corte de red puede esconder una toma hecha) y 3) vendiendo,
	// le manda tus datos de pago al comprador por el chat. Nunca cancela nada.
	// El radar comprando con el libro recién leído (`fast`) se salta la comprobación previa: llegar medio segundo antes
	// es lo que decide quién se la lleva. Lo que esa lectura habría parado se ve igual en la confirmación y se avisa
	// (comprando, la puedes cancelar sin disputa mientras no la pagues). `pre` es esa lectura previa ya pedida
	private async takeStep(
		acc: Account,
		t: { offer: string; amount: number },
		side: 'buy' | 'sell',
		coin: string,
		limit: number,
		details: { label: string; value: string }[],
		via: string,
		opts: { fast?: { kind: 'fixed' | 'flexible'; user: string }; pre?: Promise<P2POffer | null>; urgent?: boolean; seen?: number; timing?: { sent?: number; pub?: number }; greet?: unknown } = {},
	) {
		const step: TakeStep = { offer: t.offer, user: '—', status: 'pending', order: null }
		const notes: string[] = []
		// Tomar va por delante de todo (3); el chat de después, como el resto del chat (2)
		const take: Priority = 3
		const urgent: Priority = 2
		const fast = side === 'buy' ? opts.fast : undefined
		const o = fast ? null : await (opts.pre ?? acc.client.getOffer(t.offer, take)).catch(() => null)
		step.user = fast ? fast.user : (o?.User?.username ?? '—')
		const user = step.user
		if (!fast) {
			const problem = takeProblem(o, t.amount, side, coin, limit, acc.me.uuid, acc.me.vip === true)
			if (problem) return { step: { ...step, status: 'skipped' as const, error: problem }, notes }
		}
		const flexible = fast ? fast.kind === 'flexible' : o!.offer_kind === 'flexible'
		// Sin lectura previa no se saben las órdenes que ya tenía: vale la tuya más nueva de los últimos minutos
		const before: Set<string> | number = o ? new Set((o.Orders ?? []).map((x) => x.uuid)) : Date.now() - FAST_SINCE_MS
		let error: string | undefined
		let code: string | undefined
		let order: string | null = null
		const t0 = Date.now()
		try {
			order = (await acc.client.applyOffer(t.offer, flexible ? t.amount : undefined, { coin, side: side === 'buy' ? 'sell' : 'buy', usd: t.amount, via, ms: opts.seen ? Math.max(0, Date.now() - opts.seen) : undefined, ...opts.timing })).order ?? null
		} catch (e) {
			error = friendly(e)
			code = e instanceof QvaPayError ? e.code : undefined
		}
		const applyMs = Date.now() - t0
		const now = await acc.client.getOffer(t.offer, take).catch(() => null)
		if (now) step.user = now.User?.username ?? step.user
		const held = now ? heldTake(now, flexible, before, order, acc.me.uuid) : error ? 'unknown' : { order, price: null }
		if (held === 'unknown') {
			// No se sabe si quedó tomada: no se cuenta como tomada ni como libre (podrías comprar de más) y se avisa
			notes.push(tl('routes.notConfirmed', { user, usd: t.amount }))
			return { step: { ...step, status: 'stuck' as const, error: tl('routes.stepStuck', { error: String(error) }) }, notes }
		}
		if (!held) return { step: { ...step, status: 'failed' as const, error: error ?? tl('routes.stepNotTaken'), ...(code ? { code } : {}) }, notes, applyMs }
		step.status = 'taken'
		step.order = held.order
		// Una de monto fijo que su dueño cambió justo antes: te llevaste otro monto
		if (fast && !flexible && now && Math.abs(num(now.amount) - t.amount) > 0.005)
			notes.push(
				tl('routes.amountChangedJust', { user: step.user, got: num(now.amount), usd: t.amount }),
			)
		if (side === 'buy' && now) {
			const ord = held.order ? now.Orders?.find((x) => x.uuid === held.order) : undefined
			step.pay = {
				details: paymentDetails(now.details),
				expiresAt: ord?.payment_window_expires_at ?? now.payment_window_expires_at ?? null,
				coinAmount: round2((fast && !flexible && now ? num(now.amount) : t.amount) * (held.price ?? limit)),
			}
		}
		// Su dueño cambió el precio justo antes de tomarla: no se cancela, se avisa (comprando, la puedes
		// cancelar tú sin disputa mientras no la hayas pagado)
		if (held.price != null && (side === 'buy' ? held.price > limit * (1 + 1e-9) : held.price < limit * (1 - 1e-9)))
			notes.push(
				tl(side === 'buy' ? 'routes.priceChangedJustBuy' : 'routes.priceChangedJustSell', { user: step.user, price: held.price, limit }),
			)
		// Vendiendo, el comprador recibe tus datos por el chat
		let chatSent: boolean | undefined
		if (side === 'sell') {
			// Sin datos de cobro: solo la firma del terminal (y nada si la firma está apagada)
			const text = details.length ? signed(`Hola. Vendo ${t.amount} QUSD desde Terminal P2P. Págame aquí:\n${details.map((d) => `${d.label}: ${d.value}`).join('\n')}`) : chatSignOn() ? CHAT_SIGN : ''
			if (text) {
				chatSent = await acc.client
					.sendChat(t.offer, text.slice(0, 599), held.order ?? undefined, urgent)
					.then(() => true)
					.catch(() => false)
				if (!chatSent) notes.push(tl('routes.chatNotSent', { user }))
			}
		} else greet(acc, t.offer, held.order, buyGreeting(via, t.amount, opts.greet), urgent)
		return { step, notes, chatSent, applyMs }
	}

	// Radar de Pro: toma una oferta que cumplió tus reglas, con las mismas comprobaciones que la orden
	// inteligente (sigue igual, cruza con tu precio, su dueño tiene historial) y sin publicar nada
	private async radarTake({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const side: 'buy' | 'sell' | null = b.side === 'buy' || b.side === 'sell' ? b.side : null
		const coin = String(b.coin ?? '')
		const limit = Number(b.price)
		const t = { offer: String(b.offer ?? ''), amount: round2(Number(b.amount)) }
		if (!side || !TICKS.has(coin) || !(limit > 0) || !t.offer || !(t.amount >= 0.1)) return json(400, { error: tl('routes.badTake') })
		const details = side === 'sell' ? payDetails(b.details) : []
		// Una regla de venta «Sin datos de cobro» (noDetails): el chat solo lleva la firma; los datos los manda el vendedor
		if (side === 'sell' && !details.length && b.noDetails !== true) return json(400, { error: tl('routes.needDetails') })
		// El radar puede probar con otra oferta si pierde esta, pero solo si QvaPay deja tomar ya: si hubiera que esperar
		// al cupo de tomas, cuando llegue ya no estaría. Y como mucho RADAR_CHAIN al minuto: compra solo, sin nadie mirando
		if (b.noWait && (acc.client.used('apply') >= RADAR_CHAIN || acc.client.waitMs('apply') > 1500)) return json(200, { ok: false, busy: true, error: tl('routes.noSlot') })
		const t0 = Date.now()
		// Comprando con el libro recién leído (como mucho FAST_MS), sin la lectura previa
		const seen = Number(b.seen) > 0 && Number(b.seen) <= Date.now() + 1000 ? Number(b.seen) : undefined
		// Para medir la toma: cuándo mandó el servidor ese libro y cuándo publicó QvaPay la oferta
		const epoch = (v: unknown) => (Number.isInteger(v) && (v as number) > 1.6e12 ? (v as number) : undefined)
		const timing = { sent: epoch(b.sent), pub: epoch(b.pub) }
		const fresh = seen != null && Date.now() - seen <= FAST_MS
		const fast = side === 'buy' && fresh && (b.kind === 'fixed' || b.kind === 'flexible') ? { kind: b.kind as 'fixed' | 'flexible', user: String(b.user ?? '—').slice(0, 40) } : undefined
		// Vendiendo, el saldo y la oferta se leen a la vez
		let pre: Promise<P2POffer | null> | undefined
		if (side === 'sell') {
			pre = acc.client.getOffer(t.offer, 3).catch(() => null)
			const me = await acc.client.me(3)
			acc.me = me
			if (t.amount > num(me.balance) + 1e-9) return json(200, { ok: false, error: tl('routes.noBalanceNeed', { need: t.amount, have: num(me.balance) }) })
		}
		const r = await this.takeStep(acc, t, side, coin, limit, details, 'radar', { fast, pre, urgent: true, seen, timing, greet: b.greet })
		return json(200, { ok: r.step.status === 'taken', ...r, fast: !!fast, ms: { apply: r.applyMs ?? null, total: Date.now() - t0 } })
	}

	private async editOffer({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const o = await acc.client.getOffer(String(b.offer ?? ''), 2)
		if (o.User?.uuid !== acc.me.uuid) return json(403, { error: tl('routes.onlyOwnEdit') })
		if (o.status !== 'open') return json(400, { error: tl('routes.editOnlyOpen') })
		const flexible = o.offer_kind === 'flexible'
		// Pasar una fija a por partes: lleva sus límites por orden y se valida como al publicarla (máximo ≤ monto)
		const toFlexible = !flexible && b.toFlexible === true
		const terms = offerTerms(b, flexible || toFlexible, flexible)
		if ('error' in terms) return json(400, terms)
		const body: EditOfferBody = flexible
			? { available_amount: terms.amount, receive: terms.receive, order_min: terms.orderMin, order_max: terms.orderMax }
			: toFlexible
				? { offer_kind: 'flexible', amount: terms.amount, receive: terms.receive, order_min: terms.orderMin, order_max: terms.orderMax }
				: { amount: terms.amount, receive: terms.receive }
		if (b.requirements !== undefined) body.requirements = terms.requirements ?? {}
		if (typeof b.onlyVip === 'boolean' && b.onlyVip !== !!o.only_vip) body.only_vip = b.onlyVip ? 1 : 0
		// QvaPay solo deja pasarla de privada a pública
		if (b.makePublic === true && o.private) body.private = false
		// El mensaje público lo guarda QvaPay solo a cuentas GOLD (a las demás lo ignora sin decir nada); vaciarlo, cualquiera
		if (typeof b.message === 'string') {
			const message = b.message.trim().slice(0, 79)
			if (message !== (o.message ?? '')) {
				if (message && !acc.me.golden_check) return json(400, { error: tl('routes.goldOnly') })
				body.message = message || null
			}
		}
		await acc.client.editOffer(o.uuid, body)
		return json(200, { ok: true, message: toFlexible ? tl('routes.offerUpdatedFlexible') : tl('routes.offerUpdated') })
	}

	private async pauseOffer({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const paused = b.paused === true
		await acc.client.pauseOffer(String(b.offer ?? ''), paused)
		return json(200, { ok: true, message: paused ? tl('routes.offerPaused') : tl('routes.offerResumed') })
	}

	private async applyOffer({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		// Estado fresco antes de comprometer nada (es una toma: va por delante de todo)
		const o = await acc.client.getOffer(String(b.offer ?? ''), 3)
		if (o.User?.uuid === acc.me.uuid) return json(400, { error: tl('routes.ownOffer') })
		if (o.status === 'open' && o.pause) return json(409, { error: pausedError(o.pause) })
		if (o.status !== 'open') return json(409, { error: tl('routes.offerGone') })
		// Lo que viste en la ventana: si su dueño cambió el precio (o el monto de una fija) mientras decidías, no se toma
		// a ciegas. Solo frena si te perjudica: comprando, que suba; vendiendo, que baje
		const cur = swapOffer(o)
		const seenPrice = Number(b.price)
		if (seenPrice > 0 && (o.type === 'sell' ? cur.price > seenPrice * (1 + 1e-6) : cur.price < seenPrice * (1 - 1e-6)))
			return json(409, { error: tl('routes.priceChangedWhile', { price: cur.price }), fresh: { price: cur.price, usd: cur.usd } })
		const seenUsd = Number(b.usd)
		if (o.offer_kind !== 'flexible' && seenUsd > 0 && Math.abs(round2(seenUsd) - round2(cur.usd)) >= 0.01)
			return json(409, { error: tl('routes.amountChangedWhile', { usd: cur.usd }), fresh: { price: cur.price, usd: cur.usd } })
		let amount: number | undefined
		if (o.offer_kind === 'flexible') {
			amount = Math.round(Number(b.amount) * 100) / 100
			const min = num(o.order_min ?? 0)
			const max = Math.min(num(o.order_max ?? Infinity), num(o.available_amount ?? o.amount))
			if (!(amount >= min && amount <= max)) return json(400, { error: tl('routes.amountBetween', { min: String(min), max: String(max) }) })
		}
		const r = await acc.client.applyOffer(o.uuid, amount, { coin: o.coin, side: o.type, usd: amount ?? num(o.amount) })
		// Comprando (tomas una venta): un saludo con la firma. Vendiendo, tus datos van luego en su propio mensaje
		if (o.type === 'sell') greet(acc, o.uuid, r.order, `Hola. Te compro ${amount ?? num(o.amount)} QUSD desde Terminal P2P. Te pago ahora mismo.`)
		return json(200, { ok: true, offer: o.uuid, order: r.order ?? null, message: tl('routes.taken') })
	}

	// Imagen al chat de una operación (un comprobante, una captura del banco)
	private async chatImage({ req }: Ctx, acc: Account) {
		const form = await req.formData()
		const file = form.get('file')
		const offer = String(form.get('offer') ?? '')
		const order = form.get('order') ? String(form.get('order')) : undefined
		const message = String(form.get('message') ?? '').trim().slice(0, 599)
		if (!(file instanceof Blob) || !CHAT_IMAGE_TYPES.has(file.type)) return json(400, { error: tl('routes.imageType') })
		if (file.size > CHAT_IMAGE_MAX) return json(413, { error: tl('routes.imageTooBig') })
		const ext = file.type === 'image/png' ? 'png' : file.type === 'image/gif' ? 'gif' : 'jpg'
		try {
			await acc.client.sendChatImage(offer, file, `imagen.${ext}`, message || undefined, order, 2)
		} catch (err) {
			// Sin respuesta (se cortó la conexión o pasó el minuto): la imagen pudo llegar igual, y mandarla otra vez la repetiría
			if (err instanceof QvaPayError) throw err
			return json(504, { error: tl('routes.imageSlow') })
		}
		return json(200, { ok: true })
	}

	// ── Comprobantes de pago ────────────────────────────────────────────
	// Los guarda QvaPay, privados entre las dos partes y soporte. Aquí solo se piden con el token de quien mira:
	// el terminal no los guarda en ningún sitio

	private async proofs({ url }: Ctx, acc: Account) {
		const offer = url.searchParams.get('offer') ?? ''
		const order = url.searchParams.get('order') || undefined
		const { attachments, limits } = await acc.client.attachments(offer, order, 1)
		return json(200, {
			proofs: attachments
				.filter((a) => a && ID.test(String(a.uuid)))
				.map((a) => ({ id: a.uuid, pdf: a.kind === 'pdf' || a.mime === 'application/pdf', size: Number(a.size) || 0, mine: !!a.mine, at: a.created_at })),
			limits: limits && {
				maxBytes: Number(limits.max_bytes) || PROOF_MAX,
				maxPerParty: Number(limits.max_per_party) || 0,
				remaining: Number(limits.remaining) || 0,
				canUpload: !!limits.can_upload,
				proofReplacesTx: !!limits.proof_replaces_tx_id,
			},
		})
	}

	private async uploadProof({ req }: Ctx, acc: Account) {
		const form = await req.formData()
		const file = form.get('file')
		const offer = String(form.get('offer') ?? '')
		const order = form.get('order') ? String(form.get('order')) : undefined
		const ext = file instanceof Blob ? PROOF_TYPES[file.type] : undefined
		if (!(file instanceof Blob) || !ext) return json(400, { error: tl('routes.proofType') })
		if (file.size > PROOF_MAX) return json(413, { error: tl('routes.proofTooBig') })
		try {
			// Lo hace el usuario en la operación: pasa delante de lo de fondo (el historial), como el chat
			await acc.client.uploadAttachment(offer, file, `comprobante.${ext}`, order, 2)
		} catch (err) {
			// Sin respuesta: pudo subirse igual, y como no se puede borrar, mandarlo otra vez lo duplicaría
			if (err instanceof QvaPayError) throw err
			return json(504, { error: tl('routes.proofSlow') })
		}
		return json(200, { ok: true, message: tl('routes.proofSent') })
	}

	// El archivo, para verlo en el terminal (nunca con una URL pública ni con el token en la URL)
	private async proofFile({ url }: Ctx, acc: Account) {
		const offer = url.searchParams.get('offer') ?? ''
		const order = url.searchParams.get('order') || undefined
		const id = url.searchParams.get('id') ?? ''
		if (!ID.test(id)) return json(400, { error: tl('routes.proofGone') })
		let blob: Blob
		try {
			blob = await acc.client.attachmentFile(offer, id, order, 1)
		} catch (err) {
			if (err instanceof QvaPayError && err.status === 404) return json(404, { error: tl('routes.proofGone') })
			throw err
		}
		// Solo los tipos que admite QvaPay; cualquier otra cosa se baja como archivo, nunca se interpreta
		const type = (blob.type || '').split(';')[0].trim().toLowerCase()
		return new Response(blob, { status: 200, headers: { 'Content-Type': PROOF_TYPES[type] ? type : 'application/octet-stream', 'Cache-Control': 'no-store' } })
	}

	// ── Ficha de un usuario ─────────────────────────────────────────────

	// Su perfil y sus ofertas abiertas en todos los mercados. QvaPay no da el historial de otro
	// usuario: solo lo que tiene publicado ahora. El perfil llega con sus ofertas; sin ninguna
	// abierta, profile es null y el terminal usa la que vino con tus operaciones con él (o lo que sepa del libro)
	private async peer({ url }: Ctx, acc: Account) {
		const user = (url.searchParams.get('user') ?? '').replace(/^@/, '')
		if (!/^[A-Za-z0-9._-]{1,40}$/.test(user)) return json(400, { error: tl('routes.badUser') })
		const res = await acc.client.listOffers({ peer: user, take: PEER_TAKE })
		const mine = res.data.filter((o) => o.User?.username?.toLowerCase() === user.toLowerCase() && o.status === 'open')
		return json(200, { user, profile: peerProfile(mine[0]?.User), offers: mine.map(peerOffer), total: res.total })
	}

	// ── Vender ya: vender saldo a la oferta de compra que más paga ──

	// Ofertas de compra de un mercado (de cualquiera, VIP o no), de mejor a peor precio, y la mejor en la que cabe
	// ?amount. Sin las solo-VIP (no las puede tomar cualquiera), las propias, las de requisitos que no
	// cumples y las de precio atípico. Se leen de QvaPay como mucho cada SWAP_FRESH_MS (o con ?fresh=1)
	// Con ?side=buy, al revés: comprar USD a la oferta de venta más barata en la que cabe el monto, de cualquier
	// vendedor (sus USD ya están en el escrow de QvaPay y tú pagas después de tomarla)
	private async swapQuote({ url }: Ctx, acc: Account) {
		const coin = url.searchParams.get('coin') ?? ''
		if (!TICKS.has(coin)) return json(400, { error: tl('routes.badMarket') })
		const buying = url.searchParams.get('side') === 'buy'
		const key = `${buying ? 'buy' : 'sell'}:${coin}`
		let q = this.swapQuotes.get(key)
		if (!q || q.user !== acc.me.uuid || url.searchParams.get('fresh') === '1' || Date.now() - q.at > SWAP_FRESH_MS) {
			const res = await acc.client.listOffers(
				{ type: buying ? 'sell' : 'buy', coin, orderBy: 'best_rate', orderType: buying ? 'asc' : 'desc', take: SWAP_TAKE },
			)
			const offers = res.data
				.filter((o) => o.status === 'open' && !o.pause && (!o.only_vip || acc.me.vip === true) && o.User?.uuid !== acc.me.uuid && o.requirements_met !== false)
				.map(swapOffer)
				.filter((o) => o.usd > 0 && o.price > 0)
			q = { user: acc.me.uuid, at: Date.now(), offers: dropOutliers(offers).sort((a, b) => (buying ? a.price - b.price : b.price - a.price)) }
			this.swapQuotes.set(key, q)
		}
		return json(200, { coin, offers: q.offers, best: bestSwap(q.offers, round2(Number(url.searchParams.get('amount')))), at: q.at })
	}

	// Comprar ya: toma la oferta de venta. Antes comprueba con el estado fresco que sigue abierta y que el precio no
	// subió del que viste. Lo demás es una compra normal: el vendedor te da sus datos y le pagas desde «Mis operaciones»
	private async swapBuy({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const o = await acc.client.getOffer(String(b.offer ?? ''), 3)
		if (o.User?.uuid === acc.me.uuid) return json(400, { error: tl('routes.ownOffer') })
		if (o.type !== 'sell') return json(400, { error: tl('routes.buyOnlySell') })
		if (o.only_vip && acc.me.vip !== true) return json(400, { error: tl('routes.vipOnly') })
		if (o.status === 'open' && o.pause) return json(409, { error: tl('routes.pausedRefresh', { reason: pausedError(o.pause) }) })
		if (o.status !== 'open') return json(409, { error: tl('routes.thatOfferGone') })
		const q = swapOffer(o)
		const maxPrice = Number(b.maxPrice)
		if (maxPrice > 0 && q.price > maxPrice * (1 + 1e-9)) return json(409, { error: tl('routes.priceUp', { price: q.price }) })
		const amount = round2(Number(b.amount))
		if (q.kind === 'flexible' ? !(amount >= (q.orderMin ?? 0) && amount <= q.orderMax!) : amount !== q.usd)
			return json(409, { error: tl('routes.noFit') })
		const r = await acc.client.applyOffer(o.uuid, q.kind === 'flexible' ? amount : undefined, { coin: o.coin, side: o.type, usd: amount, via: 'swap-buy' })
		this.swapQuotes.delete(`buy:${o.coin}`)
		return json(200, { ok: true, offer: o.uuid, order: r.order ?? null })
	}

	// Toma la oferta y le pasa al comprador por el chat dónde pagarte. Antes comprueba con el estado
	// fresco que sigue abierta, que no es solo para VIP y que el precio no bajó del que viste
	private async swap({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const o = await acc.client.getOffer(String(b.offer ?? ''), 3)
		if (o.User?.uuid === acc.me.uuid) return json(400, { error: tl('routes.ownOffer') })
		if (o.type !== 'buy') return json(400, { error: tl('routes.sellOnlyBuy') })
		if (o.only_vip && acc.me.vip !== true) return json(400, { error: tl('routes.vipOnly') })
		if (o.status === 'open' && o.pause) return json(409, { error: tl('routes.pausedRefresh', { reason: pausedError(o.pause) }) })
		if (o.status !== 'open') return json(409, { error: tl('routes.thatOfferGone') })
		const q = swapOffer(o)
		const minPrice = Number(b.minPrice)
		if (minPrice > 0 && q.price < minPrice * (1 - 1e-9)) return json(409, { error: tl('routes.priceDown', { price: q.price }) })
		const amount = round2(Number(b.amount))
		if (q.kind === 'flexible' ? !(amount >= (q.orderMin ?? 0) && amount <= q.orderMax!) : amount !== q.usd)
			return json(409, { error: tl('routes.noFit') })
		const details = (Array.isArray(b.details) ? b.details : [])
			.map((d: { name?: unknown; label?: unknown; value?: unknown }) => ({ label: String(d?.label ?? d?.name ?? '').slice(0, 60), value: String(d?.value ?? '').trim().slice(0, 200) }))
			.filter((d: { label: string; value: string }) => d.label && d.value)
			.slice(0, 10)
		if (!details.length) return json(400, { error: tl('routes.needDetails') })
		// Saldo fresco: no se vende más de lo que tienes
		const me = await acc.client.me()
		acc.me = me
		if (amount > num(me.balance)) return json(400, { error: tl('routes.noBalanceHave', { have: num(me.balance) }) })
		const r = await acc.client.applyOffer(o.uuid, q.kind === 'flexible' ? amount : undefined, { coin: o.coin, side: o.type, usd: amount, via: 'swap' })
		this.swapQuotes.delete(`sell:${o.coin}`)
		const order = r.order ?? undefined
		// Si el chat falla, la orden ya está tomada: se avisa para que los mande a mano
		const text = signed(`Hola. Vendo ${amount} QUSD desde Terminal P2P. Págame aquí:\n${details.map((d: { label: string; value: string }) => `${d.label}: ${d.value}`).join('\n')}`)
		const chatSent = await acc.client
			.sendChat(o.uuid, text.slice(0, 599), order)
			.then(() => true)
			.catch(() => false)
		return json(200, { ok: true, offer: o.uuid, order: order ?? null, chatSent, message: tl('routes.saleStarted') })
	}

	private async action({ req }: Ctx, acc: Account) {
		const b = await readJson(req)
		const offer = String(b.offer ?? '')
		const order = b.order ? String(b.order) : undefined
		const c = acc.client
		switch (b.action) {
			case 'paid': {
				const tx = String(b.txId ?? '').trim()
				// Sin referencia solo con tu comprobante ya subido (QvaPay lo comprueba igual: si no, PAYMENT_PROOF_REQUIRED)
				if (!tx && b.proof !== true) return json(400, { error: tl('routes.needTx') })
				await c.markPaid(offer, tx.slice(0, 120), order)
				return json(200, { ok: true, message: tl('routes.markedPaid') })
			}
			case 'release': {
				const key = `${acc.me.uuid}:${offer}:${order ?? ''}`
				const already = json(200, { ok: true, message: tl('routes.alreadyReleased') })
				if (Date.now() - (this.released.get(key) ?? 0) < RELEASE_GRACE_MS) return already
				// Estado fresco: se libera lo que está en "pagado" y también lo que espera el pago (el dinero puede llegar sin
				// que el comprador marque «Pagué»; quien recibe decide, como en la web de QvaPay)
				// Lo pide el usuario: la lectura pasa delante de lo de fondo (si no, esperaba a que cargara el historial)
				const fresh = async () => {
					const o = await c.getOffer(offer, 2)
					return { o, status: order ? o.Orders?.find((x) => x.uuid === order)?.status : o.status }
				}
				const { o, status } = await fresh()
				if (status === 'completed') return already
				// En "esperando el pago" solo puede liberar quien recibe el dinero (en una venta, quien la publicó; en una compra,
				// quien la tomó), nunca quien tiene que pagar
				const order1 = order ? o.Orders?.find((x) => x.uuid === order) : undefined
				const receiver = o.type === 'sell' ? o.User?.uuid : order ? order1?.Taker?.uuid : o.Peer?.uuid
				const early = status === 'processing' && receiver === acc.me.uuid
				if (status !== 'paid' && !early) return json(400, { error: tl('routes.notPaidStatus', { status: status ?? tl('routes.unknownStatus') }) })
				const usd = num((order ? o.Orders?.find((x) => x.uuid === order)?.amount : undefined) ?? o.amount)
				let r: Awaited<ReturnType<typeof c.markReceived>>
				try {
					r = await c.markReceived(offer, order, { coin: o.coin, side: o.type, usd })
				} catch (e) {
					// Liberada entretanto (otra pestaña, la web de QvaPay): QvaPay contesta 403. Si ya está completada, no es un error
					if (e instanceof QvaPayError && e.status === 403 && (await fresh().catch(() => null))?.status === 'completed') return already
					throw e
				}
				this.released.set(key, Date.now())
				return json(200, { ok: true, message: r && r.amount != null ? tl('routes.releasedNet', { net: Number(r.amount), fee: Number(r.fee ?? 0) }) : tl('routes.released') })
			}
			case 'cancel_offer': {
				// Estado fresco: si alguien la tomó mientras la tenías abierta, cancelarla en QvaPay no la cancela,
				// abre una disputa con quien la tomó (venta) o la devuelve al mercado (compra). Solo se cancela
				// publicada; en una por partes QvaPay ya rechaza cancelarla entera con órdenes en curso
				const o = await c.getOffer(offer, 2)
				// Ya cancelada (desde otra pestaña, la web de QvaPay o un toque repetido): no hay nada que hacer
				if (o.status === 'cancelled') return json(200, { ok: true, message: tl('routes.alreadyCancelled') })
				if (o.offer_kind !== 'flexible' && o.status !== 'open')
					return json(409, { error: tl('routes.takenCantCancel'), status: o.status })
				const r = await c.cancelOrder(offer, order)
				return json(200, { ok: true, message: r.message })
			}
			case 'cancel':
			case 'dispute': {
				const r = await c.cancelOrder(offer, order)
				return json(200, { ok: true, message: r.message })
			}
			case 'chat': {
				const text = String(b.message ?? '').trim()
				if (!text) return json(400, { error: tl('routes.emptyMessage') })
				// Lo escribe el usuario: pasa delante de las consultas de fondo (si no, el mensaje esperaba varios segundos en la cola)
				await c.sendChat(offer, text.slice(0, 599), order, 2)
				return json(200, { ok: true })
			}
			case 'rate': {
				const rating = Math.min(5, Math.max(1, Math.round(Number(b.rating) || 5)))
				await c.rate(offer, order, rating, RATE_NOTE, b.edit === true, 2)
				return json(200, { ok: true, message: tl('routes.ratingSaved') })
			}
		}
		return json(400, { error: tl('routes.unknownAction') })
	}
}

// ── Ficha de un usuario ────────────────────────────────────────────────

const PEER_TAKE = 100

export function peerOffer(o: P2POffer) {
	const amount = num(o.amount)
	const flexible = o.offer_kind === 'flexible'
	const usd = flexible ? num(o.available_amount ?? o.amount) : amount
	return {
		offer: o.uuid,
		coin: o.coin,
		type: o.type,
		price: amount > 0 ? num(o.receive) / amount : 0,
		usd,
		kind: flexible ? ('flexible' as const) : ('fixed' as const),
		orderMin: flexible && o.order_min != null ? num(o.order_min) : null,
		orderMax: flexible ? Math.min(o.order_max != null ? num(o.order_max) : usd, usd) : null,
		vipOnly: !!o.only_vip,
		requirements: o.requirements ?? null,
		// Si los cumples (solo lo sabe el detalle, con tu cuenta): null cuando no pide nada
		requirementsMet: o.requirements_met ?? null,
		requirementsMissing: o.requirements_missing ?? [],
		paused: !!o.pause,
		createdAt: o.created_at ?? null,
		updatedAt: o.updated_at ?? null,
	}
}

// ── Vender ya ──────────────────────────────────────────────────────────

const SWAP_TAKE = 30
const SWAP_FRESH_MS = 15_000
// Lejos de la mediana de las ofertas: casi siempre un error de tipeo
const SWAP_OUTLIER_PCT = 0.35

export interface SwapOffer {
	offer: string
	price: number
	usd: number
	kind: 'fixed' | 'flexible'
	orderMin: number | null
	orderMax: number | null
	user: string
	ops: number | null
	rating: number | null
	gold: boolean
	vip: boolean
}

export function swapOffer(o: P2POffer): SwapOffer {
	const amount = num(o.amount)
	const flexible = o.offer_kind === 'flexible'
	const usd = flexible ? num(o.available_amount ?? o.amount) : amount
	const u = o.User
	return {
		offer: o.uuid,
		price: amount > 0 ? num(o.receive) / amount : 0,
		usd,
		kind: flexible ? 'flexible' : 'fixed',
		orderMin: flexible && o.order_min != null ? num(o.order_min) : null,
		// QvaPay toma el menor entre el máximo por orden y lo que queda
		orderMax: flexible ? Math.min(o.order_max != null ? num(o.order_max) : usd, usd) : null,
		user: u?.username ?? '—',
		ops: u?._count ? (u._count.P2P ?? 0) + (u._count.P2P_Peer ?? 0) : null,
		rating: u?.rating_count ? (u.rating_avg ?? null) : null,
		gold: !!u?.golden_check,
		vip: !!u?.vip,
	}
}

export function dropOutliers<T extends { price: number }>(offers: T[]): T[] {
	if (offers.length < 3) return offers
	const sorted = offers.map((o) => o.price).sort((a, b) => a - b)
	const mid = sorted[Math.floor(sorted.length / 2)]
	return offers.filter((o) => Math.abs(o.price / mid - 1) <= SWAP_OUTLIER_PCT)
}

// Mejor oferta en la que cabe un monto: las de rango aceptan cualquier monto entre su mínimo y
// su máximo; las fijas se toman enteras. offers viene ordenado de mejor a peor precio
export function bestSwap<T extends Pick<SwapOffer, 'usd' | 'kind' | 'orderMin' | 'orderMax'>>(offers: T[], amount: number): T | null {
	if (!(amount > 0)) return null
	return offers.find((o) => (o.kind === 'flexible' ? amount >= (o.orderMin ?? 0) && amount <= (o.orderMax ?? o.usd) : Math.abs(o.usd - amount) < 0.005)) ?? null
}

// ── Ofertas: validación y vista ────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100

// Cuerpo para publicar una oferta, validado (de /offer/create y del resto de una orden inteligente)
function createBody(b: Record<string, unknown>): CreateOfferBody | { error: string } {
	const type = b.type === 'buy' || b.type === 'sell' ? b.type : null
	const coin = String(b.coin ?? '')
	if (!type || !TICKS.has(coin)) return { error: tl('routes.chooseSideMarket') }
	const terms = offerTerms(b, b.kind === 'flexible')
	if (terms.error !== undefined) return { error: terms.error }
	const details = (Array.isArray(b.details) ? b.details : [])
		.map((d: { name?: unknown; value?: unknown }) => ({ name: String(d?.name ?? '').slice(0, 60), value: String(d?.value ?? '').trim().slice(0, 200) }))
		.filter((d: { name: string; value: string }) => d.name && d.value)
		.slice(0, 10)
	// Los datos de pago no son obligatorios, como en QvaPay: en una compra quien paga no los necesita, y en una venta
	// hay quien prefiere pasarlos por el chat. Van los que se rellenaron
	const key = String(b.idempotencyKey ?? '')
	return {
		type,
		coin,
		amount: terms.amount,
		receive: terms.receive,
		details,
		// Pública salvo que pidas lo contrario (como en QvaPay): se anuncia en su canal de Telegram
		private: b.private === true ? 1 : 0,
		only_vip: b.onlyVip ? 1 : 0,
		...(terms.kind === 'flexible' ? { offer_kind: 'flexible' as const, order_min: terms.orderMin, order_max: terms.orderMax } : {}),
		...(terms.requirements ? { requirements: terms.requirements } : {}),
		...(typeof b.message === 'string' && b.message.trim() ? { message: b.message.trim().slice(0, 79) } : {}),
		...(/^[A-Za-z0-9._-]{8,64}$/.test(key) ? { idempotency_key: key } : {}),
	}
}

// Tus datos para cobrar, tal como se le mandan al comprador por el chat
function payDetails(v: unknown) {
	return (Array.isArray(v) ? v : [])
		.map((d: { name?: unknown; label?: unknown; value?: unknown }) => ({ label: String(d?.label ?? d?.name ?? '').slice(0, 60), value: String(d?.value ?? '').trim().slice(0, 200) }))
		.filter((d) => d.label && d.value)
		.slice(0, 10)
}

// Una operación completada, como la guarda «Completadas»
export interface HistoryRow {
	id: string
	offer: string
	order: string | null
	at: string | null
	coin: string
	side: 'buy' | 'sell'
	offerType: OfferType
	role: 'owner' | 'taker'
	usd: number
	coinAmount: number
	price: number
	peer: string | null
}
const historyRow = (t: Trade): HistoryRow => ({ id: t.id, offer: t.offerUuid, order: t.order, at: t.updatedAt, coin: t.coin, side: t.side, offerType: t.offerType, role: t.role, usd: t.usd, coinAmount: t.coinAmount, price: t.price, peer: t.counterparty?.username ?? null })

// El historial se lee hacia atrás por fechas: QvaPay entrega como mucho 50 o 100 por consulta, y alguna vez la página 2 llegó
// vacía (24 dic 2026), pero deja pedir «hasta tal día». Cada trozo empieza en el día más viejo del anterior (ese día se
// repite: pudo quedar a medias). El cursor: «a:día» todas · «d:día:lado:orden» un día que no cabe entero, por lados y por
// los dos extremos. Las canceladas no vienen ni hacen falta: una por rango con algo ya liberado queda «completed», así que
// en una cancelada nunca se completó nada
const HISTORY_TAKE = 100
// Detalles que se piden de una vez (el cupo de QvaPay es de 3 cada 5 s)
const PARTS_AT_ONCE = 3
interface Cursor {
	kind: 'a' | 'd'
	day?: string
	type: OfferType
	order: 'desc' | 'asc'
}
function parseCursor(v: string | null): Cursor {
	const m = /^([ad])(?::(\d{4}-\d\d-\d\d)(?::(buy|sell):(desc|asc))?)?$/.exec(v ?? '')
	const kind = (m?.[1] ?? 'a') as Cursor['kind']
	if (kind === 'd' && !m?.[4]) return { kind: 'a', day: m?.[2], type: 'buy', order: 'desc' }
	return { kind, day: m?.[2], type: (m?.[3] ?? 'buy') as OfferType, order: (m?.[4] ?? 'desc') as Cursor['order'] }
}
function cursorQuery(c: Cursor): ListParams {
	if (c.kind === 'd') return { date_from: c.day, date_to: c.day, type: c.type, orderType: c.order }
	return c.day ? { date_to: c.day } : {}
}
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
// El trozo que sigue (null: ya está todo). short: hay operaciones que no se pudieron leer
function nextCursor(c: Cursor, days: string[], total: number): { next: string | null; short: boolean } {
	const more = days.length > 0 && days.length < total
	if (c.kind === 'd') {
		if (more && c.order === 'desc') return { next: `d:${c.day}:${c.type}:asc`, short: false }
		return { next: c.type === 'buy' ? `d:${c.day}:sell:desc` : `a:${dayBefore(c.day!)}`, short: more && days.length * 2 < total }
	}
	if (!more) return { next: null, short: false }
	const known = days.filter(Boolean).sort()
	// Sin fechas, o más nuevas de lo pedido (no hizo caso del filtro): por aquí no se puede seguir
	if (!known.length || (c.day && known.at(-1)! > c.day)) return { next: null, short: true }
	if (!c.day || known[0] < c.day) return { next: `a:${known[0]}`, short: false }
	// Todo el trozo es del mismo día y aún quedan
	return { next: `d:${c.day}:buy:desc`, short: false }
}

// El radar compra sin la lectura previa si vio la oferta hace como mucho FAST_MS
export const FAST_MS = 3000
// Sin la lectura previa, en una por rango sin número de orden vale la tuya más nueva desde FAST_SINCE_MS antes
const FAST_SINCE_MS = 5 * 60_000

// Tomas al minuto a partir de las que el radar ya no encadena otra (QvaPay deja 4)
const RADAR_CHAIN = 2
// Orden inteligente: hasta 2 tomas (QvaPay deja tomar 4 por minuto)
export const SMART_TAKES = 2
// Solo contrapartes con historial: el plan no elige por ti una cuenta nueva solo porque es la más barata
export const SMART_MIN_OPS = 10
export const SMART_MIN_RATING = 4.5

// Si la oferta, leída justo después de tomarla, quedó de verdad en tus manos: con qué orden (en las por
// rango, la tuya nueva) y a qué precio. null si no la tienes. `before`: las órdenes que ya tenía antes de tomarla o,
// sin esa lectura, desde cuándo cuenta una tuya como nueva (la más nueva)
export function heldTake(o: P2POffer, flexible: boolean, before: Set<string> | number, order: string | null, me: string): { order: string | null; price: number | null } | null {
	const offerPrice = num(o.amount) > 0 ? num(o.receive) / num(o.amount) : null
	if (flexible) {
		const isNew = (x: P2POrder) => (typeof before === 'number' ? Date.parse(x.created_at ?? '') >= before : !before.has(x.uuid))
		const mine = (o.Orders ?? [])
			.filter((x) => (order ? x.uuid === order : isNew(x) && x.Taker?.uuid === me) && x.status !== 'cancelled')
			.sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''))[0]
		if (!mine) return null
		return { order: mine.uuid, price: num(mine.amount) > 0 && num(mine.receive) > 0 ? num(mine.receive) / num(mine.amount) : offerPrice }
	}
	if (o.Peer?.uuid !== me || o.status === 'open' || o.status === 'cancelled') return null
	return { order: null, price: offerPrice }
}

// Por qué una oferta ya no sirve para la orden inteligente (null si sirve tal cual se planeó)
export function takeProblem(o: P2POffer | null, amount: number, side: 'buy' | 'sell', coin: string, limit: number, me: string, vip = false): string | null {
	if (!o) return tl('routes.pGone')
	if (o.coin !== coin || o.type !== (side === 'buy' ? 'sell' : 'buy')) return tl('routes.pMismatch')
	if (o.User?.uuid === me) return tl('routes.pMine')
	if (o.status === 'open' && o.pause) return o.pause.reason === 'taker_left' ? tl('routes.pPausedAuto') : tl('routes.pPausedOwner')
	if (o.status !== 'open') return tl('routes.pUnavailable')
	if (o.only_vip && !vip) return tl('routes.pVip')
	if (o.requirements_met === false) return tl('routes.pReqs')
	// El detalle de una oferta no trae el historial de su dueño (solo el listado del mercado lo trae): si no
	// viene, vale el que se comprobó al hacer el plan con el libro. Si viene, se vuelve a mirar
	const u = o.User
	if (u?._count || u?.rating_count != null) {
		const ops = (u._count?.P2P ?? 0) + (u._count?.P2P_Peer ?? 0)
		const rating = u.rating_count ? (u.rating_avg ?? 0) : 0
		if (ops < SMART_MIN_OPS || rating < SMART_MIN_RATING) return tl('routes.pHistory', { ops: SMART_MIN_OPS, rating: SMART_MIN_RATING })
	}
	const price = num(o.amount) > 0 ? num(o.receive) / num(o.amount) : 0
	if (side === 'buy' ? price > limit * (1 + 1e-9) : price < limit * (1 - 1e-9)) return tl('routes.pPrice', { price })
	if (o.offer_kind === 'flexible') {
		const min = num(o.order_min ?? 0)
		const max = round2(Math.min(num(o.order_max ?? Infinity), num(o.available_amount ?? o.amount)))
		if (!(amount >= min && amount <= max)) return tl('routes.pRange', { min, max })
	} else if (Math.abs(num(o.amount) - amount) > 0.005) return tl('routes.pAmount')
	return null
}

// Monto, precio, límites por orden y requisitos de una oferta, con los rangos de QvaPay
// En una edición por partes el máximo por orden puede superar lo que queda disponible
// (QvaPay toma el menor de los dos al aplicar), así que no se compara con el monto
export function offerTerms(b: Record<string, unknown>, flexible: boolean, editing = false) {
	const amount = round2(Number(b.amount))
	let price = Number(b.price)
	if (!(amount >= 0.1 && amount <= 10_000)) return { error: tl('routes.amountLimits') }
	if (!(price > 0)) return { error: tl('routes.needPrice') }
	let receive = round2(amount * price)
	// El total en la moneda que escribió (como en QvaPay): se manda tal cual si cuadra con monto y precio salvo el
	// redondeo de los QUSD a céntimos, y el precio queda el que sale de los dos
	const exact = round2(Number(b.receive))
	if (exact > 0 && Math.abs(exact - amount * price) <= price * 0.005 + 0.01) {
		receive = exact
		price = receive / amount
	}
	if (!(receive >= 0.1 && receive <= 100_000_000)) return { error: tl('routes.receiveLimits') }
	let orderMin: number | undefined
	let orderMax: number | undefined
	if (flexible) {
		orderMin = round2(Number(b.orderMin))
		orderMax = round2(Number(b.orderMax))
		if (!(orderMin > 0 && orderMax >= orderMin && (editing || orderMax <= amount)))
			return { error: editing ? tl('routes.minMaxEdit') : tl('routes.minMax') }
	}
	let requirements: Requirements | undefined
	if (b.requirements && typeof b.requirements === 'object') {
		requirements = {}
		for (const [k, v] of Object.entries(b.requirements as Record<string, unknown>)) {
			const n = Number(v)
			if (!n) continue
			const allowed = REQUIREMENTS[k as keyof Requirements]
			if (!allowed?.includes(n)) return { error: tl('routes.badRequirement') }
			requirements[k as keyof Requirements] = n
		}
		if (!Object.keys(requirements).length) requirements = undefined
	}
	return { amount, receive, price, kind: flexible ? ('flexible' as const) : ('fixed' as const), orderMin, orderMax, requirements }
}

// Las calificaciones de una operación (en las de rango, las de esa orden): la que diste y la que te dieron
export function ratingsOf(o: P2POffer, order?: string) {
	// En una oferta por rango cada orden trae tu valoración (my_rating); la lista general viene vacía
	if (order) {
		const r = o.Orders?.find((x) => x.uuid === order)?.my_rating
		return { mine: r ? { rating: Number(r.rating), editableUntil: r.editable_until ?? null } : null, theirs: null }
	}
	const me = o.currentUserId == null ? null : String(o.currentUserId)
	const list = (o.Ratings ?? []).filter((r) => !order || !r.order_id || r.order_id === order)
	const view = (r?: (typeof list)[number]) => (r ? { rating: Number(r.rating), editableUntil: r.editable_until ?? null } : null)
	return {
		mine: me ? view(list.find((r) => String(r.rater) === me)) : null,
		theirs: me ? view(list.find((r) => String(r.rated) === me)) : null,
	}
}

// Lo que muestra el terminal de una oferta (propia o ajena)
export function offerView(o: P2POffer, meUuid: string) {
	const isOwner = o.User?.uuid === meUuid
	const usd = num(o.amount)
	const receive = num(o.receive)
	return {
		offer: o.uuid,
		type: o.type,
		coin: o.coin,
		status: o.status,
		kind: o.offer_kind === 'flexible' ? 'flexible' : 'fixed',
		usd,
		coinAmount: receive,
		price: usd ? receive / usd : 0,
		available: o.available_amount == null ? null : num(o.available_amount),
		reserved: o.reserved_amount == null ? null : num(o.reserved_amount),
		orderMin: o.order_min == null ? null : num(o.order_min),
		orderMax: o.order_max == null ? null : num(o.order_max),
		pause: o.pause ?? null,
		requirements: o.requirements ?? null,
		// Si tu cuenta los cumple (null si la oferta no pide nada) y, si no, qué falta con tu valor
		requirementsMet: o.requirements_met ?? null,
		requirementsMissing: o.requirements_missing ?? [],
		isPrivate: !!o.private,
		onlyVip: !!o.only_vip,
		message: o.message ?? null,
		bank: bankOf(o.bank) ?? null,
		isOwner,
		// El detalle de una oferta no siempre trae el conteo de operaciones: sin él, null (no un 0 falso)
		owner: o.User
			? { username: o.User.username, image: o.User.image ?? null, ops: o.User._count ? (o.User._count.P2P ?? 0) + (o.User._count.P2P_Peer ?? 0) : null, rating: o.User.rating_count ? (o.User.rating_avg ?? null) : null }
			: null,
		peer: o.Peer?.username ?? null,
		details: isOwner ? paymentDetails(o.details) : [],
		orders: isOwner
			? (o.Orders ?? []).map((x) => ({ order: x.uuid, status: x.status, usd: num(x.amount), coinAmount: num(x.receive), taker: x.Taker?.username ?? null, createdAt: x.created_at ?? null }))
			: [],
	}
}

// ── Utilidades ─────────────────────────────────────────────────────────

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
	})
}

// Cookie de sesión: Secure en cuanto la página va por HTTPS
function cookie(url: URL, value: string, maxAge: number) {
	return `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`
}

function parseCookies(header: string | null): Record<string, string> {
	const out: Record<string, string> = {}
	for (const part of (header ?? '').split(';')) {
		const i = part.indexOf('=')
		if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
	}
	return out
}

// Las escrituras solo desde nuestra propia página
function sameOrigin(req: Request, url: URL) {
	if (req.headers.get('x-broker') !== '1') return false
	const origin = req.headers.get('origin')
	return !origin || origin === url.origin
}

async function readJson(req: Request): Promise<Record<string, any>> {
	const text = await req.text()
	if (text.length > MAX_BODY) throw new Error(tl('routes.bodyTooBig'))
	return text ? JSON.parse(text) : {}
}

// Una oferta abierta pero pausada: nadie la puede tomar. La automática (se fue quien la tomó) dice a qué hora vuelve sola
export function pausedError(p: { reason?: string; until?: string | null }) {
	if (p.reason === 'taker_left') {
		const at = p.until ? Date.parse(p.until) : NaN
		const hhmm = Number.isFinite(at) ? inCuba(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }) : null
		return hhmm ? tl('routes.pausedAutoAt', { time: hhmm }) : tl('routes.pausedAuto')
	}
	return tl('routes.pausedOwner')
}

// Errores de QvaPay en lenguaje claro
function friendly(err: unknown): string {
	if (!(err instanceof QvaPayError)) return (err as Error).message
	const map: Record<string, string> = {
		INSUFFICIENT_SCOPE: tl('routes.qpScope'),
		PEER_REQUIREMENTS_NOT_MET: tl('routes.qpPeerReqs'),
		OFFER_PAUSED: tl('routes.qpPaused'),
		FLEXIBLE_NOT_ENABLED: tl('routes.qpFlexOff'),
		ORDER_ALREADY_ACTIVE: tl('routes.qpOrderActive'),
		ORDER_IN_DISPUTE: tl('routes.qpDispute'),
		KYC_REQUIRED: tl('routes.qpKyc'),
		DUPLICATE_REQUEST: tl('routes.qpDuplicate'),
		FLEXIBLE_OFFER_EXISTS: tl('routes.qpFlexExists'),
		OFFER_HAS_OPEN_ORDERS: tl('routes.qpOpenOrders'),
		OFFER_NOT_EDITABLE: tl('routes.qpNotEditable'),
		FLEXIBLE_AMOUNT_REQUIRED: tl('routes.qpNeedAmount'),
		INVALID_REQUIREMENTS: tl('routes.badRequirement'),
		// Comprobantes de pago
		ORDER_REQUIRED: tl('routes.qpOrderRequired'),
		MULTIPART_REQUIRED: tl('routes.proofType'),
		ATTACHMENT_MISSING: tl('routes.proofType'),
		ATTACHMENT_PAYER_ONLY: tl('routes.qpProofPayerOnly'),
		ATTACHMENT_STATE: tl('routes.qpProofState'),
		ATTACHMENT_LIMIT: tl('routes.qpProofLimit'),
		ATTACHMENT_TOO_LARGE: tl('routes.proofTooBig'),
		ATTACHMENT_TYPE: tl('routes.proofType'),
		ATTACHMENTS_UNAVAILABLE: tl('routes.qpProofsOff'),
		PAYMENT_PROOF_REQUIRED: tl('routes.qpProofRequired'),
	}
	if (err.code && map[err.code]) return map[err.code]
	if (err.status === 409) return tl('routes.err409')
	if (err.status === 429) return tl('routes.err429')
	const body = err.body as { error?: string } | undefined
	return body?.error ?? err.message
}

// La cartera de acciones tal como la usa el terminal: números de verdad, símbolos limpios y sin campos de más
const PORTFOLIO_TAKE = 20
const SYMBOL = /^[A-Z]{1,6}$/
const numOr = (v: unknown) => {
	const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
	return typeof n === 'number' && Number.isFinite(n) ? n : null
}
export function portfolioView(d: StockPortfolio, page = 1) {
	const positions = (Array.isArray(d.positions) ? d.positions : [])
		.filter((p) => SYMBOL.test(String(p?.symbol)) && (numOr(p.quantity) ?? 0) > 0)
		.map((p) => ({
			symbol: String(p.symbol),
			quantity: numOr(p.quantity),
			avgCost: numOr(p.avg_cost),
			price: numOr(p.current_price),
			value: numOr(p.market_value),
			cost: numOr(p.cost_basis),
			pnl: numOr(p.unrealized_pnl),
			pnlPct: numOr(p.unrealized_pnl_percent),
		}))
	const s = d.summary ?? {}
	const trades = (Array.isArray(d.trades) ? d.trades : [])
		.filter((t) => SYMBOL.test(String(t?.symbol)) && (t.type === 'buy' || t.type === 'sell'))
		.map((t) => ({
			id: String(t.uuid ?? t.id ?? ''),
			symbol: String(t.symbol),
			side: t.type as 'buy' | 'sell',
			quantity: numOr(t.quantity),
			marketPrice: numOr(t.market_price),
			price: numOr(t.effective_price),
			spreadPct: numOr(t.spread_percent),
			fee: numOr(t.fee_amount),
			total: numOr(t.total_amount),
			realizedPnl: numOr(t.realized_pnl),
			afterHours: t.after_hours === true,
			at: Number.isFinite(Date.parse(t.created_at)) ? Date.parse(t.created_at) : null,
		}))
	return {
		positions,
		summary: { value: numOr(s.total_market_value), cost: numOr(s.total_cost_basis), pnl: numOr(s.total_unrealized_pnl), pnlPct: numOr(s.total_unrealized_pnl_percent) },
		trades,
		page,
		// QvaPay no dice cuántas hay: si llenó la página, puede haber más
		more: (Array.isArray(d.trades) ? d.trades.length : 0) >= PORTFOLIO_TAKE,
	}
}
