// Relé sin estado hacia la API de QvaPay.
//
// Existe solo porque QvaPay no permite CORS desde otros dominios: el navegador
// no puede leer api.qvapay.com directamente. Cada petición lleva el token de
// quien la hace, se reenvía tal cual y se devuelve la respuesta. No guarda el token
// ni las respuestas: ningún usuario ve datos obtenidos con el token de otro.
//
// Las escrituras del P2P (publicar, tomar, pagar, liberar…) se anotan como métricas
// anónimas, sin usuario, token ni IP (ver metrics.ts).
//
// Única excepción: los datos PÚBLICOS (promedios, operaciones completadas y
// monedas, que QvaPay da sin cuenta) se cachean 60 s en el borde, y solo cuando la
// petición no lleva token. Así QvaPay recibe una consulta por minuto aunque
// haya muchos usuarios, y no se choca con su límite por IP.

export const RELAY_PREFIX = '/qp'
const UPSTREAM = 'https://api.qvapay.com'
const MAX_BODY = 64 * 1024
// Una imagen del chat va como formulario con archivo: el terminal la reduce antes, así que 3 MB sobran
const MAX_IMAGE_BODY = 3 * 1024 * 1024
// Un comprobante del pago (imagen o PDF): QvaPay admite hasta 4 MB por archivo, más lo que ocupa el formulario
const MAX_PROOF_BODY = 4 * 1024 * 1024 + 64 * 1024
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const PUBLIC_TTL_S = 60
const PUBLIC_PATHS = new Set(['/p2p/averages', '/p2p/completed_pairs_average', '/coins'])

// Solo lo que usa la app; cualquier otra ruta se rechaza
const RULES: [method: string, path: RegExp][] = [
	['GET', /^\/user$/],
	// Tus números de P2P (operaciones completadas y valoración), para saber qué ofertas con requisitos puedes tomar
	['GET', /^\/user\/extended$/],
	// Los métodos de pago que el usuario guardó en QvaPay, para rellenar sus datos al publicar
	['GET', /^\/user\/payment-methods$/],
	['GET', /^\/coins$/],
	['GET', /^\/p2p$/],
	['GET', /^\/p2p\/averages$/],
	['GET', /^\/p2p\/completed_pairs_average$/],
	['GET', new RegExp(`^/p2p/${UUID}$`)],
	['GET', new RegExp(`^/p2p/${UUID}/chat$`)],
	// Los mensajes nuevos del chat al instante (SSE): el relé pasa el flujo tal cual, sin leerlo ni guardarlo
	['GET', new RegExp(`^/p2p/${UUID}/chat/stream$`)],
	['POST', /^\/p2p\/create$/],
	['POST', new RegExp(`^/p2p/${UUID}/(paid|received|cancel|chat|rate|edit|pause|apply)$`)],
	// Cambiar una calificación ya dada (QvaPay lo permite 72 h)
	['PATCH', new RegExp(`^/p2p/${UUID}/rate$`)],
	// Los comprobantes de pago de una operación: verlos, subir uno (solo quien paga) y bajar el archivo. Nunca borrar
	['GET', new RegExp(`^/p2p/${UUID}/attachments$`)],
	['POST', new RegExp(`^/p2p/${UUID}/attachments$`)],
	['GET', new RegExp(`^/p2p/${UUID}/attachments/${UUID}$`)],
	// Tus acciones en QvaPay (posiciones e historial): solo leer, nunca comprar ni vender
	['GET', /^\/stocks\/portfolio$/],
]

export function allowed(method: string, path: string) {
	return RULES.some(([m, re]) => m === method && re.test(path))
}

// Tipos mínimos para que el relé compile también fuera de Workers (tests en Node)
type WaitUntil = { waitUntil(p: Promise<unknown>): void }
const edgeCache = () => (caches as unknown as { default: Cache }).default

// Solo lo público y sin token se puede compartir entre usuarios
export const cacheable = (req: Request, path: string) =>
	req.method === 'GET' && PUBLIC_PATHS.has(path) && !req.headers.get('authorization')

// Lo que ve el relé de cada escritura, para las métricas
export interface WriteInfo {
	method: string
	path: string
	query: URLSearchParams
	body?: string
	meta: string | null
	response: Response
	// Cuándo llegó la petición al relé (epoch ms) y cuánto tardó QvaPay en contestar (ms): para medir las tomas del radar
	inAt?: number
	upMs?: number
}

export async function relay(req: Request, url: URL, ctx?: WaitUntil, onWrite?: (w: WriteInfo) => Promise<void>, onPublic?: (path: string, query: URLSearchParams, data: unknown) => Promise<unknown>): Promise<Response> {
	const inAt = Date.now()
	const path = url.pathname.slice(RELAY_PREFIX.length)
	if (!allowed(req.method, path)) return text(404, 'Ruta no permitida')

	// Las escrituras solo desde nuestra propia página
	if (req.method !== 'GET' && req.headers.get('origin') !== url.origin) return text(403, 'Origen no permitido')

	const stream = /\/chat\/stream$/.test(path)
	// El archivo de un comprobante llega tal cual (imagen o PDF), no en JSON
	const file = /\/attachments\/[^/]+$/.test(path)
	const headers = new Headers({ Accept: stream ? 'text/event-stream' : file ? '*/*' : 'application/json' })
	for (const h of ['authorization', 'content-type']) {
		const v = req.headers.get(h)
		if (v) headers.set(h, v)
	}

	let body: string | ArrayBuffer | undefined
	const multipart = req.method === 'POST' && (req.headers.get('content-type') ?? '').startsWith('multipart/form-data')
	const image = multipart && /\/chat$/.test(path)
	const proof = multipart && /\/attachments$/.test(path)
	if (image || proof) {
		// Se mira el tamaño declarado antes de leerlo entero; el leído vale igual por si no lo declara o miente
		const max = proof ? MAX_PROOF_BODY : MAX_IMAGE_BODY
		const tooBig = text(413, proof ? 'Comprobante demasiado grande (máximo 4 MB)' : 'Imagen demasiado grande')
		if (Number(req.headers.get('content-length')) > max) return tooBig
		body = await req.arrayBuffer()
		if (body.byteLength > max) return tooBig
	} else if (req.method !== 'GET') {
		body = await req.text()
		if (body.length > MAX_BODY) return text(413, 'Cuerpo demasiado grande')
	}

	const shared = cacheable(req, path) && typeof caches !== 'undefined'
	const cacheKey = new Request(UPSTREAM + path + url.search)
	if (shared) {
		const hit = await edgeCache().match(cacheKey)
		// Con nuestra cabecera: lo que sale de la caché llega con la del navegador de la zona (4 h)
		if (hit) return new Response(hit.body, { status: hit.status, headers: { 'Content-Type': hit.headers.get('Content-Type') ?? 'application/json', 'Cache-Control': `public, max-age=${PUBLIC_TTL_S}` } })
	}

	// QvaPay no responde (caído, sin red): un error claro en vez de que el Worker falle entero
	const t1 = Date.now()
	const upstream = await fetch(UPSTREAM + path + url.search, { method: req.method, headers, body }).catch((e: Error) => e)
	const upMs = Date.now() - t1
	if (upstream instanceof Error) return text(502, 'QvaPay no responde ahora mismo: prueba en unos segundos')
	// Solo el cuerpo y el estado: ni cookies ni otras cabeceras de QvaPay
	const out = new Headers({
		'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
		'Cache-Control': shared && upstream.ok ? `public, max-age=${PUBLIC_TTL_S}` : 'no-store',
	})
	const retryAfter = upstream.headers.get('retry-after')
	if (retryAfter) out.set('Retry-After', retryAfter)
	// El archivo de un comprobante solo lo lee el terminal (fetch con el token): si se abriera directamente, nunca como página
	if (file) {
		out.set('X-Content-Type-Options', 'nosniff')
		out.set('Content-Security-Policy', "default-src 'none'; sandbox")
	}
	if (onWrite && req.method !== 'GET') {
		const note = onWrite({ method: req.method, path, query: url.searchParams, body: typeof body === 'string' ? body : undefined, meta: req.headers.get('x-tp-meta'), response: upstream.clone(), inAt, upMs }).catch(() => {})
		if (ctx) ctx.waitUntil(note)
		else await note
	}
	// Las tasas públicas, con la nuestra encima (ownrate.ts). Si eso falla, lo que dijo QvaPay
	let data: string | null = null
	if (onPublic && upstream.ok && cacheable(req, path) && path !== '/coins') {
		const raw = await upstream.text()
		data = await onPublic(path, url.searchParams, JSON.parse(raw)).then((d) => JSON.stringify(d)).catch((e: Error) => (console.error(`tasa propia: ${e.message}`), raw))
	}
	const res = new Response(data ?? upstream.body, { status: upstream.status, headers: out })
	if (shared && upstream.ok) {
		const put = edgeCache().put(cacheKey, res.clone())
		if (ctx) ctx.waitUntil(put)
		else await put
	}
	return res
}

function text(status: number, msg: string) {
	return new Response(JSON.stringify({ error: msg }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
}
