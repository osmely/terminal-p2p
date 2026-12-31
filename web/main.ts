// Terminal P2P en el navegador. Expone window.TPApi.fetch(), que atiende las
// mismas rutas /api/* que antes servía el backend, pero aquí mismo:
//   · el libro se lee con el token del propio usuario (nunca con el de otro)
//   · "Mis operaciones" opera con ese mismo token
//   · el histórico de precios es público y lo sirve el servidor (/data/rates)
// Hacia QvaPay se sale por el relé sin estado del dominio (/qp), solo por CORS.

import { Broker, json } from '../src/broker/routes.ts'
import { QvaPayClient } from '../src/qvapay/client.ts'
import { COINS, Market, type Level, type LiveStats, type Tick, type Watch, type WatchedSide } from '../src/terminal/market.ts'
import { bestCross } from '../src/terminal/arbitrage.ts'
import { CRITERIA, positions, rank, userStats } from '../src/terminal/ranking.ts'
import { BrowserAccounts, TOKEN_KEY } from './accounts.ts'
import { tl } from '../src/i18n.ts'

const RELAY = `${location.origin}/qp`
// Si la próxima lectura está lejos (nadie miraba), se adelanta al abrir un mercado
const WAKE_IF_FURTHER_THAN_MS = 5_000

// Con getters: con el almacenamiento bloqueado (cookies del sitio bloqueadas) solo leer sessionStorage ya lanza un
// error, y aquí tumbaba todo el terminal. Así lo lanza al usarlo, dentro del try de accounts.ts (el token queda en memoria)
const storage = {
	get session() {
		return sessionStorage
	},
	get local() {
		return localStorage
	},
}
const accounts = new BrowserAccounts({ storage, baseUrl: RELAY })
const market = new Market({
	// Promedios y operaciones completadas son públicos: sin token
	publicClient: new QvaPayClient({ dryRun: true, baseUrl: RELAY }),
	readers: { get: () => accounts.reader(), invalid: () => accounts.disconnect() },
	// El histórico es público y lo guarda el servidor (/data/rates): aquí no se guarda nada
	historyStore: { load: async () => [], append: async () => {} },
})
const broker = new Broker({
	accounts,
	market,
	dryRun: false,
	onTrades: (detail) => document.dispatchEvent(new CustomEvent('tp:trades', { detail })),
})
try {
	localStorage.removeItem('tp.history') // restos de la versión que guardaba precios en el navegador
} catch {}
const ready = market.init()

// ── Bucle del libro: un paso cada nextDelayMs, en pausa con la pestaña oculta ──
// Con el radar de Pro encendido sigue también con la pestaña oculta. Los navegadores frenan los temporizadores
// de una pestaña oculta (Chrome, hasta uno por minuto); los de un worker no, así que entonces se cuenta allí
let ticker: Worker | null = null
let noTicker = false
let gen = 0
let nextAt = 0
function schedule(ms: number) {
	const id = ++gen
	nextAt = Date.now() + ms
	if (market.watching() && !noTicker) {
		try {
			if (!ticker) {
				ticker = new Worker('/tick.js')
				ticker.onmessage = (e) => e.data === gen && void loop()
				// Si no arranca (bloqueado, sin red), el bucle sigue con el temporizador normal: nunca se queda parado
				ticker.onerror = () => {
					ticker?.terminate()
					ticker = null
					noTicker = true
					schedule(50)
				}
			}
			ticker.postMessage({ id, ms })
			return
		} catch {
			ticker = null
			noTicker = true
		}
	}
	setTimeout(() => id === gen && void loop(), ms)
}
async function loop() {
	await ready
	if (!document.hidden || market.watching()) await market.tick().catch((e: Error) => console.warn('tick:', e.message))
	syncLive()
	schedule(market.nextDelayMs())
}

// ── Libro desde el servidor ──────────────────────────────────────────────
// Con tu cuenta conectada, el servidor te empuja el libro por un WebSocket (lo alimenta el feed de QvaPay): con Pro,
// cada cambio al instante; sin Pro, cada 10 s. Los mercados que llegan así no se leen con tu token. Si la conexión
// se corta, se vuelve a leer como siempre hasta que vuelva
let ws: WebSocket | null = null
let livePrint: string | null = null
let livePro = false
let liveRetry = 0
let liveSubs = ''
let liveRadar = false
// «Actividad» con todos los mercados: si se pidió y si ya se le dijo al servidor en esta conexión
let liveAll = false
let liveAllSent = false
// La última vez que se le dijo al servidor si la pestaña estaba a la vista
let liveVis = true
let liveFeed = false
// Mercados pedidos de los que ya llegó el libro completo: esos dejan de leerse con el token
let liveReady = new Set<string>()
function liveConnect() {
	if (!livePrint || ws) return
	const s = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/live?p=${encodeURIComponent(livePrint)}`)
	ws = s
	liveSubs = ''
	liveRadar = false
	liveAllSent = false
	s.onopen = () => {
		liveRetry = 0
		syncLive()
	}
	s.onmessage = (e) => {
		let m: { t?: string; at?: number; coin?: Tick; side?: 'ask' | 'bid'; ready?: boolean; levels?: []; total?: number; feed?: boolean; pro?: boolean; items?: []; top?: Record<string, { ask: []; bid: [] }> }
		try {
			m = JSON.parse(String(e.data))
		} catch {
			return // el «pong» de la señal de vida
		}
		if (typeof m.feed === 'boolean') liveFeed = m.feed
		if (m.t === 'hello') livePro = !!m.pro
		// La lista de mercados (el mejor precio de cada uno) y la actividad de un mercado
		if (m.t === 'top') return market.setTop(m.top ?? {})
		if (m.t === 'stats' && isTick(m.coin ?? null)) {
			market.setStats(m.coin!, m as unknown as LiveStats)
			window.dispatchEvent(new CustomEvent('tp:live', { detail: m.coin }))
			return
		}
		if (m.t === 'actall') {
			;(window as unknown as { TPActAll?: unknown[] }).TPActAll = Array.isArray(m.items) ? m.items : []
			window.dispatchEvent(new CustomEvent('tp:actall'))
			return
		}
		if (m.t === 'act' && isTick(m.coin ?? null)) {
			market.setActivity(m.coin!, m.items ?? [])
			window.dispatchEvent(new CustomEvent('tp:live', { detail: m.coin }))
			return
		}
		// Quién está en línea (sus usuarios, en minúsculas): term, con el terminal abierto (verde); qp, solo con QvaPay
		// abierto (amarillo)
		if (m.t === 'online') {
			const o = m as { term?: unknown[]; qp?: unknown[] }
			const w = window as unknown as { TPOnline?: Map<string, 'term' | 'qp'> }
			w.TPOnline = new Map([...(o.qp ?? []).map((u) => [String(u).toLowerCase(), 'qp'] as const), ...(o.term ?? []).map((u) => [String(u).toLowerCase(), 'term'] as const)])
			window.dispatchEvent(new CustomEvent('tp:online'))
			return
		}
		// Del radar en el servidor (Pro): lo que encontró para tu cuenta o que cambiaron tus reglas en otro dispositivo
		if (m.t === 'radar') {
			window.dispatchEvent(new CustomEvent('tp:radarsrv', { detail: m }))
			return
		}
		// Mensaje nuevo en el buzón: el terminal lo pide con tu cuenta
		if (m.t === 'inbox') {
			window.dispatchEvent(new CustomEvent('tp:inbox'))
			return
		}
		// Una operación apuntada en las velas (Pro): el terminal la suma a la vela en curso
		if (m.t === 'candle' && isTick(m.coin ?? null)) {
			window.dispatchEvent(new CustomEvent('tp:candle', { detail: m }))
			return
		}
		// Un lado que el servidor aún no tiene completo no se usa: se sigue leyendo con el token
		if (m.t !== 'side' || !m.ready || !isTick(m.coin ?? null) || (m.side !== 'ask' && m.side !== 'bid') || !liveSubs.split(',').includes(m.coin!)) return
		market.setLive(m.coin!, m.side, m.levels ?? [], m.total ?? 0, m.at)
		liveReady.add(m.coin!)
		market.setLiveCoins([...liveReady])
		// El terminal lo pinta ya, sin esperar a su repaso de cada 5 s
		window.dispatchEvent(new CustomEvent('tp:live', { detail: m.coin }))
	}
	s.onclose = () => {
		if (ws !== s) return
		ws = null
		liveReady.clear()
		market.setLiveCoins([])
		if (livePrint) setTimeout(liveConnect, Math.min(30_000, 1000 * 2 ** liveRetry++))
	}
}
// Pide al servidor los mercados que interesan ahora (el que se mira y los del radar)
function syncLive() {
	if (ws?.readyState !== WebSocket.OPEN) return
	const subs = market.wanted()
	const key = subs.join()
	// También si el radar está encendido (para el panel: cuándo lo tuvo cada cuenta)
	const radarOn = watchers.has('radar')
	// Si la pestaña está a la vista: escondida (con el radar encendido sigue conectada) no cuenta como en línea
	const vis = !document.hidden
	if (key === liveSubs && radarOn === liveRadar && liveAll === liveAllSent && vis === liveVis) return
	liveSubs = key
	liveRadar = radarOn
	liveAllSent = liveAll
	liveVis = vis
	ws.send(JSON.stringify({ sub: subs, radar: radarOn, all: liveAll, vis }))
	liveReady = new Set([...liveReady].filter((c) => subs.includes(c)))
	market.setLiveCoins([...liveReady])
}
// Señal de vida para que ningún proxy dé la conexión por muerta
setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('ping'), 25_000)
let wantPro = false
const live = {
	// pro: si tienes Pro ahora. Al cambiar, se reconecta para recibirlo al instante (o cada 10 s)
	start(print: string, pro = false) {
		if (livePrint === print && wantPro === pro && ws) return
		if (livePrint !== null) live.stop()
		livePrint = print
		wantPro = pro
		liveConnect()
	},
	stop() {
		livePrint = null
		const s = ws
		ws = null
		s?.close()
		liveReady.clear()
		market.setLiveCoins([])
	},
	state: () => ({ connected: ws?.readyState === WebSocket.OPEN, feed: liveFeed, pro: livePro }),
	// «Actividad» con todos los mercados (app.js): el servidor la manda mientras esté pedida
	all(on: boolean) {
		liveAll = on
		syncLive()
	},
}
function wake() {
	if (nextAt - Date.now() <= WAKE_IF_FURTHER_THAN_MS) return
	schedule(50)
}
document.addEventListener('visibilitychange', () => {
	syncLive()
	if (!document.hidden) wake()
})
// Otra pestaña conectó o desconectó una cuenta recordada: esta se recarga para no seguir con la anterior
window.addEventListener('storage', (e) => e.key === TOKEN_KEY && location.reload())
void loop()

const isTick = (v: string | null): v is Tick => COINS.some((c) => c.tick === v)

async function api(input: string, init?: RequestInit): Promise<Response> {
	await ready
	const url = new URL(input, location.origin)

	if (url.pathname.startsWith('/api/broker/')) {
		const res = (await broker.handle(new Request(url, init))) ?? json(404, { error: tl('routes.unknownRoute') })
		if (url.pathname === '/api/broker/connect' && res.ok) wake()
		return res
	}
	if (url.pathname === '/api/overview') return json(200, market.overview())
	if (url.pathname === '/api/book') {
		const coin = url.searchParams.get('coin')
		if (!isTick(coin)) return json(400, { error: tl('web.badCoin') })
		market.touch(coin)
		syncLive()
		wake()
		const snap = market.snapshot(coin)
		if (snap.live || (await accounts.reader())) return json(200, snap)
		return json(200, (await publicBook(coin, snap)) ?? snap)
	}
	// Ranking de usuarios con los libros que ha leído este navegador (?coin=TICK para un mercado,
	// ?side=ask|bid para un lado). Los puestos de cada usuario son siempre de todos los mercados
	if (url.pathname === '/api/ranking') {
		const coin = url.searchParams.get('coin')
		const side = url.searchParams.get('side')
		const now = Date.now()
		const scoped = market.sides(isTick(coin) ? coin : undefined, side === 'ask' || side === 'bid' ? side : undefined)
		const all = market.sides()
		const stats = userStats(scoped, now)
		return json(200, {
			connected: (await accounts.reader()) != null,
			markets: { read: new Set(all.map((s) => s.tick)).size, total: COINS.length },
			rankings: Object.fromEntries(CRITERIA.map((c) => [c, rank(stats, c).rows])),
			positions: positions(userStats(all, now)),
		})
	}
	return json(404, { error: tl('web.notFound') })
}

// ── Libro sin cuenta ─────────────────────────────────────────────────────
// Sin cuenta conectada, el libro público del servidor (el mismo que la mini app de QvaPay): se ve el mercado, con los
// nombres tapados. Para tomar o publicar se pide la cuenta. El servidor lo guarda 5 s: no se pide más seguido
const PUBLIC_BOOK_MS = 5_000
type PublicSide = { total: number; levels: Partial<Level>[] }
const publicBooks = new Map<Tick, { at: number; sides: { ask: PublicSide; bid: PublicSide; at: number } | null; pending: Promise<void> | null }>()
async function publicBook(coin: Tick, snap: ReturnType<Market['snapshot']>) {
	const e = publicBooks.get(coin) ?? { at: 0, sides: null, pending: null }
	publicBooks.set(coin, e)
	if (Date.now() - e.at > PUBLIC_BOOK_MS && !e.pending)
		e.pending = fetch(`/data/book?coin=${coin}`)
			.then((r) => (r.ok ? r.json() : null))
			.then((d) => {
				if (d?.ask && d?.bid) e.sides = { ask: d.ask, bid: d.bid, at: d.at }
			})
			.catch(() => {})
			.finally(() => {
				e.at = Date.now()
				e.pending = null
			})
	if (!e.sides && e.pending) await e.pending
	if (!e.sides) return null
	const side = (s: PublicSide): SideOf => ({ levels: s.levels.map(anonLevel), total: s.total ?? s.levels.length, updatedAt: e.sides!.at, error: null })
	return { ...snap, ask: side(e.sides.ask), bid: side(e.sides.bid), live: true, anon: true }
}
type SideOf = ReturnType<Market['snapshot']>['ask']
const anonLevel = (l: Partial<Level>): Level => ({
	uuid: l.uuid ?? '',
	price: l.price ?? 0,
	usd: l.usd ?? 0,
	kind: l.kind ?? 'fixed',
	orderMin: l.orderMin ?? null,
	orderMax: l.orderMax ?? null,
	user: '—',
	image: null,
	ops: l.ops ?? 0,
	rating: l.rating ?? null,
	kyc: l.kyc ?? false,
	vip: l.vip ?? false,
	gold: l.gold ?? false,
	vipOnly: l.vipOnly ?? false,
	...(l.reopens ? { reopens: l.reopens } : {}),
	requirements: l.requirements ?? null,
	requirementsMet: null,
	createdAt: l.createdAt ?? null,
	updatedAt: l.updatedAt ?? null,
	promoted: l.promoted ?? false,
	outlier: l.outlier ?? false,
	...(l.message ? { message: l.message } : {}),
	...(l.bank ? { bank: l.bank } : {}),
})

// Lo que vigila el libro desde el módulo Pro (el radar, mantener tu oferta la primera): cada uno dice qué lados y a
// quién pasarle cada lectura nueva; el mercado vigila todos juntos y a cada uno le llega solo lo suyo
const watchers = new Map<string, { list: Watch[]; onRead: (w: WatchedSide) => void }>()
function watchFor(key: string, list: Watch[], onRead: ((w: WatchedSide) => void) | null) {
	if (list.length && onRead) watchers.set(key, { list, onRead })
	else watchers.delete(key)
	const all = [...watchers.values()]
	market.watch(
		all.flatMap((x) => x.list),
		all.length ? (w) => all.forEach((x) => x.list.some((l) => l.tick === w.tick && l.side === w.side) && x.onRead(w)) : null,
	)
	syncLive()
	wake()
}

// Radar de Pro (lo usa el módulo Pro): qué lados vigilar, y la función a la que se le pasa cada lectura nueva
const radar = {
	watch(list: Watch[], onRead: ((w: WatchedSide) => void) | null) {
		watchFor('radar', list, onRead)
	},
	read: (w: Watch) => market.watchedSide(w),
	scan: () => market.scanWatched(),
}

// El chat de una operación al instante: cada mensaje nuevo llama a onMessage, ya con la forma de los de /trade. QvaPay corta el flujo cada pocos minutos
// y se vuelve a conectar; si falla seguido, se espera más entre intentos (hasta 1 min). onLive(true) cuando el flujo queda abierto y onLive(false)
// cuando se corta o se deja de intentar: así el terminal sabe si puede ahorrarse leer el chat entero en cada refresco. Devuelve la función que lo para
const CHAT_RETRY_MS = 10_000
const CHAT_RETRY_MAX_MS = 60_000
type LiveMessage = { id: string; mine: boolean; moderator: boolean; text: string | null; image: string | null; at: string }
function chat(offer: string, order: string | null, onMessage: (m: LiveMessage) => void, onLive?: (live: boolean) => void) {
	const ctl = new AbortController()
	const live = (v: boolean) => {
		if (!ctl.signal.aborted) onLive?.(v)
	}
	void (async () => {
		let wait = CHAT_RETRY_MS
		while (!ctl.signal.aborted) {
			const acc = await accounts.get().catch(() => null)
			if (!acc) return live(false)
			const started = Date.now()
			try {
				await acc.client.chatStream(
					offer,
					order ?? undefined,
					(m) => onMessage({ id: m.id, mine: m.peer_id === acc.me.uuid, moderator: !!m.is_moderator, text: m.message, image: m.image, at: m.created_at }),
					ctl.signal,
					() => live(true),
				)
			} catch (e) {
				if (ctl.signal.aborted) return
				live(false)
				// Sin permiso para ese chat o la operación ya no existe: no se insiste (el refresco normal sigue)
				const status = (e as { status?: number }).status
				if (status === 401 || status === 403 || status === 404) return
			}
			live(false)
			// Un flujo que duró se cerró por tiempo (lo normal): se reconecta enseguida. Si cayó al momento, se espera más
			const lasted = Date.now() - started > 60_000
			if (lasted) wait = CHAT_RETRY_MS
			await new Promise((r) => setTimeout(r, lasted ? 1_000 : wait))
			if (!lasted) wait = Math.min(wait * 2, CHAT_RETRY_MAX_MS)
		}
	})()
	return () => ctl.abort()
}

// cross: la mejor oportunidad del libro cruzado (app.js la enseña en la lectura del mercado)
// live: el libro en tiempo real de Pro (pro.js lo enciende con la huella de tu token)
// watch: como radar.watch, para otras piezas del módulo Pro, cada una con su nombre (mantener tu oferta la primera: 'keep')
// chat: los mensajes nuevos de una operación al instante (broker.js redibuja la operación al llegar uno)
;(window as unknown as { TPApi: { fetch: typeof api; cross: typeof bestCross; radar: typeof radar; live: typeof live; watch: typeof watchFor; chat: typeof chat } }).TPApi = {
	fetch: api,
	cross: bestCross,
	radar,
	live,
	watch: watchFor,
	chat,
}
