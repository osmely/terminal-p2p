// Libro de órdenes del P2P de QvaPay construido a partir de las ofertas abiertas.
//
//   Oferta sell (el creador vende QUSD) → ask: el taker COMPRA USD pagando la moneda
//   Oferta buy  (el creador compra QUSD) → bid: el taker VENDE USD y recibe la moneda
//
// El precio es siempre "moneda por USD" (receive / amount), como en QvaPay.

import { logger } from '../log.ts'
import { QvaPayError, type QvaPayClient } from '../qvapay/client.ts'
import { num, type Averages, type CompletedRates, type OfferType, type P2POffer } from '../qvapay/types.ts'

const log = logger('market')

const BASE_COINS = [
	{ tick: 'BANK_CUP', name: 'CUP Transferencia', unit: 'CUP', logo: 'bankcup' },
	{ tick: 'ETECSA', name: 'Saldo ETECSA', unit: 'CUP', logo: 'etecsa' },
	{ tick: 'CLASICA', name: 'Tarjeta Clásica', unit: 'USD', logo: 'clasica' },
	{ tick: 'BANK_MLC', name: 'MLC', unit: 'MLC', logo: 'bankmlc' },
	{ tick: 'ZELLE', name: 'Zelle', unit: 'USD', logo: 'zelle' },
	{ tick: 'BANDECPREPAGO', name: 'Bandec Prepago', unit: 'USD', logo: 'tropical' },
	{ tick: 'TROPIPAY', name: 'TropiPay', unit: 'EUR', logo: 'tropipay' },
	{ tick: 'CUPCASH', name: 'CUP Efectivo', unit: 'CUP', logo: 'cupcash' },
	{ tick: 'USDCASH', name: 'USD Efectivo', unit: 'USD', logo: 'usdcash' },
	{ tick: 'BOLSATM', name: 'Bolsa TM', unit: 'CUP', logo: 'bolsatm' },
	// En QvaPay, USDT a secas es el de TRON (TRC20)
	{ tick: 'USDT', name: 'USDT (TRON)', unit: 'USDT', logo: 'usdt', net: 'TRON' },
	{ tick: 'USDTBSC', name: 'USDT (BSC)', unit: 'USDT', logo: 'usdt', net: 'BSC' },
	// Se cobra en USD por PayPal
	{ tick: 'PAYPAL', name: 'PayPal', unit: 'USD', logo: 'paypal' },
	// Pagos en reales de Brasil
	{ tick: 'PIX', name: 'Pix', unit: 'BRL', logo: 'pix' },
	{ tick: 'EURCASH', name: 'EUR Efectivo', unit: 'EUR', logo: 'eur' },
	// Pagos en euros entre móviles de bancos de España; QvaPay lo abrió el 2026-12-27
	{ tick: 'BIZUM', name: 'Bizum', unit: 'EUR', logo: 'bizum' },
] as const

// Mercados que solo salen en staging, para ver cómo se mueven antes de añadirlos de verdad. Staging se reconoce por
// __STAGING__ en el Worker (la pone wrangler en env.staging: define) y por el dominio en el navegador (data.js es el
// mismo archivo en los dos entornos)
// (USDT de TRON y de BSC pasaron a la lista de siempre el 2026-11-06; PayPal, Pix y EUR Efectivo el 2026-11-08)
const STAGING_COINS = [
	// Saldo de la app KeyCard BBM (1 KC = 1 USD), se entrega con códigos de tarjeta regalo; QvaPay lo abrió el 2026-12-05
	{ tick: 'KEYCOIN', name: 'KeyCoin', unit: 'KC', logo: 'keycoin' },
	// Transferencias en rublos por Sberbank (Rusia)
	{ tick: 'SBERBANK', name: 'Sberbank', unit: 'RUB', logo: 'sberbank' },
] as const
declare const __STAGING__: boolean | undefined
const IS_STAGING = (typeof __STAGING__ !== 'undefined' && __STAGING__ === true) || /(^|\.)staging\./.test((globalThis as { location?: { hostname?: string } }).location?.hostname ?? '')

export type Tick = (typeof BASE_COINS)[number]['tick'] | (typeof STAGING_COINS)[number]['tick']
// logo: el icono de QvaPay (media.qvapay.com/coins/<logo>.svg); net: la red, para distinguir mercados con el mismo icono
export const COINS: readonly { tick: Tick; name: string; unit: string; logo: string; net?: string }[] = IS_STAGING ? [...BASE_COINS, ...STAGING_COINS] : BASE_COINS

// Efectivo: provincia y municipio de la entrega (de place_detail de QvaPay), si los dijo y se reconocieron
export interface Place {
	prov: string
	muni: string | null
}
export const placeOf = (d: { province?: string | null; municipality?: string | null } | null | undefined): Place | undefined => {
	const prov = String(d?.province ?? '').trim().slice(0, 40)
	if (!prov) return undefined
	const muni = String(d?.municipality ?? '').trim().slice(0, 40)
	return { prov, muni: muni && muni !== prov ? muni : null }
}

export interface Level {
	uuid: string
	price: number
	usd: number
	kind: 'fixed' | 'flexible'
	orderMin: number | null
	orderMax: number | null
	user: string
	// La foto de perfil del dueño (ruta en media.qvapay.com), si tiene
	image?: string | null
	ops: number
	rating: number | null
	kyc: boolean
	vip: boolean
	gold: boolean
	vipOnly: boolean
	// Cuántas veces la tomaron y la soltaron (volvió al libro sin completarse): lo cuenta el libro en vivo
	reopens?: number
	requirements: Record<string, number> | null
	// Si cumples sus requisitos, según QvaPay al leer el libro con tu cuenta (null: no lo dijo)
	requirementsMet: boolean | null
	// Epoch ms. updatedAt cambia al editar o reabrir la oferta: es su última actividad
	createdAt: number | null
	updatedAt: number | null
	promoted: boolean
	// Efectivo: dónde es la entrega
	place?: Place
	// A más de OUTLIER_PCT de la referencia: casi siempre un error de tipeo
	outlier: boolean
	// La nota pública del anunciante (solo la ponen las cuentas GOLD): en efectivo, casi siempre el lugar
	message?: string
	// El banco de la tarjeta en CUP, MLC y Tropical (BANDEC, BPA o METROPOLITANO), según QvaPay
	bank?: string
}

// new/gone: comparando dos lecturas del libro (no se sabe si una que sale la tomaron o la retiraron). Del feed, a través
// del servidor: new, reopened, taken, partial (una parte de una de rango), returned, cancelled, edited y done (completada)
export interface BookActivity {
	t: number
	kind: 'new' | 'gone' | 'reopened' | 'taken' | 'partial' | 'returned' | 'cancelled' | 'edited' | 'done' | 'paused' | 'autopaused' | 'resumed'
	side: 'ask' | 'bid'
	price: number
	usd: number
	user: string
}

interface SideState {
	levels: Level[]
	total: number
	updatedAt: number | null
	error: string | null
	// Del servidor: cuándo lo mandó (su reloj, epoch ms). Para medir las tomas del radar
	sentAt?: number | null
}

interface CoinState {
	ask: SideState
	bid: SideState
	completed: CompletedRates | null
	completedAt: number | null
	activity: BookActivity[]
	// La actividad que manda el servidor (del feed): mientras el mercado llega desde el servidor, se usa esta
	feedActivity: BookActivity[] | null
	// Las mejores ofertas de cada lado que manda el servidor para la lista de mercados (de todos, se miren o no)
	top: { ask: Level[]; bid: Level[]; at: number; ref?: number } | null
	// Intención y actividad calculadas en el servidor (ver src/terminal/stats.ts)
	stats: LiveStats | null
	hotUntil: number
}

// Con qué cuenta se lee el libro: en el navegador, solo la del propio usuario
export interface BookReaders {
	get(): Promise<{ sid: string; client: QvaPayClient } | null>
	invalid(sid: string): void | Promise<void>
}

// Dónde se guarda el histórico propio (SQLite del Durable Object, o memoria en tests)
export interface HistoryStore {
	load(sinceMs: number): Promise<(HistoryPoint & { coin: string })[]>
	append(points: (HistoryPoint & { coin: string })[]): Promise<void>
}

export interface Watch {
	tick: Tick
	side: 'ask' | 'bid'
}

// Lo que el radar recibe tras cada lectura de uno de sus lados
export interface WatchedSide extends Watch {
	levels: Level[]
	updatedAt: number | null
	error: string | null
	// Mediana de lo completado en ese lado (para las reglas «% mejor que lo cerrado»)
	reference: number | null
	// true: ese mercado llega en vivo desde el servidor (no se lee con tu cuenta)
	live: boolean
	// Si llegó del servidor: cuándo lo mandó (su reloj). null si se leyó con tu cuenta
	sentAt: number | null
}

// Lo que manda el servidor de cada mercado para los indicadores: la intención (con el libro completo), la hora de cada
// toma de la última media hora (el terminal la va pesando según su edad) y el ritmo normal (operaciones por minuto)
export interface LiveStats {
	intent: { score: number; depth: number; drift: number | null; bidUsd: number; askUsd: number; mid: number; doneMedian: number | null } | null
	takes: number[]
	pace: number | null
	at: number
}

export interface HistoryPoint {
	t: number
	bid: number | null
	ask: number | null
}

// Precio raro: lejos de la referencia (mediana de lo completado). Hacia el lado bueno para quien la toma
// (una venta muy barata o una compra muy cara) basta un 8 %: suele ser un error o un cebo de una cuenta nueva.
// Hacia el lado malo no engaña a nadie y se tolera mucho más
const OUTLIER_PCT = 0.35
const OUTLIER_GOOD_PCT = 0.08
const TAKE = 50
// 15 lecturas/min mientras alguien mira: deja cupo libre a cada cuenta para sus operaciones.
// Sin nadie mirando, una lectura por minuto (el histórico sigue avanzando, más lento).
const TICK_MS = 4000
const IDLE_TICK_MS = 60_000
const HOT_REFRESH_MS = 10_000
const HOT_WINDOW_MS = 90_000
const COMPLETED_EVERY_MS = 5 * 60_000
const COMPLETED_GAP_MS = 20_000
const NO_READER_RETRY_MS = 15_000
const HISTORY_EVERY_MS = 60_000
// Lo que vigila el módulo Pro (radar: hasta 3 lados; mantener tus ofertas las primeras: hasta 3): se lee antes que
// nada (cada ~8 s) y también con la pestaña oculta
const WATCH_MAX = 6
const WATCH_REFRESH_MS = 8_000
// Efectivo: el libro del servidor no trae el lugar de la entrega; el mercado de efectivo que se está mirando se lee además
// con tu token cada tanto, solo para saber el lugar de cada oferta
const CASH_TICKS = new Set<string>(['CUPCASH', 'USDCASH', 'EURCASH'])
const PLACE_REFRESH_MS = 45_000
// Tras una oferta nueva o editada, el lugar se vuelve a leer a los pocos segundos
const PLACE_SOON_MS = 6_000
const HISTORY_KEEP_MS = 14 * 24 * 3600_000

const emptySide = (): SideState => ({ levels: [], total: 0, updatedAt: null, error: null })

export class Market {
	private readonly publicClient: QvaPayClient
	private readonly readers: BookReaders
	private readonly historyStore: HistoryStore
	private readonly coins = new Map<Tick, CoinState>()
	private history = new Map<Tick, HistoryPoint[]>()
	private averages: Averages | null = null
	private averagesAt = 0
	private lastHistoryAt = 0
	private busy = false
	private lastCompletedCall = 0
	// Sin ninguna cuenta conectada no hay con qué leer el libro
	private noReaderUntil = 0
	private hasReader = false
	private watched: Watch[] = []
	// Mercados que llegan empujados por el servidor (con Pro al instante, sin Pro cada 10 s). Esos no se leen con el token
	private liveCoins = new Set<string>()
	// Efectivo: el lugar de cada oferta (de lo leído con tu token) y cuándo se leyó cada lado para eso
	private places = new Map<string, Place>()
	private placesAt = new Map<string, number>()
	private onWatched: ((w: WatchedSide) => void) | null = null
	private lastIdleRead = 0

	constructor(opts: { publicClient: QvaPayClient; readers: BookReaders; historyStore: HistoryStore }) {
		this.publicClient = opts.publicClient
		this.readers = opts.readers
		this.historyStore = opts.historyStore
		for (const c of COINS) {
			this.coins.set(c.tick, { ask: emptySide(), bid: emptySide(), completed: null, completedAt: null, activity: [], feedActivity: null, top: null, stats: null, hotUntil: 0 })
			this.history.set(c.tick, [])
		}
	}

	// Carga el histórico guardado. Se llama una vez al arrancar.
	async init() {
		for (const p of await this.historyStore.load(Date.now() - HISTORY_KEEP_MS)) {
			this.history.get(p.coin as Tick)?.push({ t: p.t, bid: p.bid, ask: p.ask })
		}
	}

	// Cuándo conviene el próximo tick: rápido si alguien mira (o vigila el radar), lento si no
	nextDelayMs() {
		const now = Date.now()
		const watched = this.watched.length > 0 || COINS.some((m) => this.coins.get(m.tick)!.hotUntil > now)
		return watched ? TICK_MS : IDLE_TICK_MS
	}

	// Radar de Pro: qué lados vigilar (lista vacía para apagarlo) y a quién avisar tras cada lectura
	watch(list: Watch[], onRead: ((w: WatchedSide) => void) | null) {
		const ticks = new Set<string>(COINS.map((c) => c.tick))
		const keys = new Set<string>()
		this.watched = []
		for (const w of list) {
			const key = `${w.tick}:${w.side}`
			if (!ticks.has(w.tick) || (w.side !== 'ask' && w.side !== 'bid') || keys.has(key)) continue
			keys.add(key)
			this.watched.push({ tick: w.tick, side: w.side })
		}
		this.watched = this.watched.slice(0, WATCH_MAX)
		this.onWatched = this.watched.length ? onRead : null
	}

	watching() {
		return this.watched.length > 0
	}

	// Radar: al encenderlo o cambiar una regla, lee ya con el token cada lado vigilado (también los que llegan del
	// servidor) y se lo pasa al radar. Así revisa lo que hay ahora en QvaPay, no un libro guardado de antes
	async scanWatched() {
		for (const w of [...this.watched]) await this.refreshSide(w.tick, w.side)
	}

	// Los mercados que interesan ahora: los que se están mirando y los del radar (para pedirlos en tiempo real)
	wanted() {
		const now = Date.now()
		const out = new Set<string>(this.watched.map((w) => w.tick))
		for (const c of COINS) if (this.coins.get(c.tick)!.hotUntil > now) out.add(c.tick)
		return [...out].sort()
	}

	// Qué mercados llegan ahora desde el servidor (vacío si se cortó la conexión: se vuelve a leer con el token)
	setLiveCoins(ticks: string[]) {
		this.liveCoins = new Set(ticks)
	}

	// Un lado entero recién llegado del servidor. Se marca lo atípico con la referencia de aquí, como al leerlo
	setLive(tick: Tick, side: 'ask' | 'bid', levels: Level[], total: number, sentAt?: number) {
		const c = this.coins.get(tick)
		if (!c || !Array.isArray(levels)) return
		const ref = this.reference(tick)?.[side === 'ask' ? 'sell' : 'buy'] ?? null
		const next = levels.map((l) => this.withPlace({ ...l, outlier: isOutlier(l.price, ref, side) }))
		// Efectivo: una oferta nueva o editada (quizá con otro lugar) adelanta la lectura del lugar a unos segundos
		if (CASH_TICKS.has(tick)) {
			const before = new Map(c[side].levels.map((l) => [l.uuid, l.updatedAt]))
			if (next.some((l) => !before.has(l.uuid) || before.get(l.uuid) !== l.updatedAt)) {
				const key = `${tick}:${side}`
				this.placesAt.set(key, Math.min(this.placesAt.get(key) ?? 0, Date.now() - PLACE_REFRESH_MS + PLACE_SOON_MS))
			}
		}
		this.diffActivity(c, side, c[side].levels, next)
		c[side] = { levels: next, total, updatedAt: Date.now(), error: null, sentAt: Number.isFinite(sentAt) ? sentAt : null }
		this.tellRadar(tick, side)
	}

	watchedSide(w: Watch): WatchedSide {
		const c = this.coins.get(w.tick)![w.side]
		return { ...w, levels: c.levels, updatedAt: c.updatedAt, error: c.error, reference: this.reference(w.tick)?.[w.side === 'ask' ? 'sell' : 'buy'] ?? null, live: this.liveCoins.has(w.tick), sentAt: c.sentAt ?? null }
	}

	// Alguien acaba de conectar su cuenta: el libro puede leerse ya
	wake() {
		this.noReaderUntil = 0
	}

	// Una moneda que alguien está mirando se refresca más a menudo
	touch(tick: Tick) {
		const c = this.coins.get(tick)
		if (c) c.hotUntil = Date.now() + HOT_WINDOW_MS
	}

	snapshot(tick: Tick) {
		const c = this.coins.get(tick)!
		const meta = COINS.find((x) => x.tick === tick)!
		const avg = this.averages?.[tick]
		return {
			coin: meta,
			ask: c.ask,
			bid: c.bid,
			reference: this.reference(tick),
			averages24h: avg
				? { average: avg.average, median: avg.median || null, buy: avg.average_buy, sell: avg.average_sell, count: avg.count, windowHours: avg.window_hours ?? null }
				: null,
			completed: c.completed,
			// Ya se pidieron sus completadas (aunque no hubiera): hasta entonces la intención no se calcula
			completedReady: c.completedAt !== null,
			// Intención y actividad del servidor, si este mercado llega desde allí (si no, las calcula el terminal)
			stats: this.liveCoins.has(tick) ? c.stats : null,
			// Del servidor si este mercado llega desde allí (sabe si una oferta se tomó o la retiraron); si no, comparando lecturas
			activity: (this.liveCoins.has(tick) && c.feedActivity ? c.feedActivity : c.activity).slice(0, 40),
			activitySource: this.liveCoins.has(tick) && c.feedActivity ? 'feed' : 'book',
			// false = nadie ha conectado su cuenta: no hay libro en vivo
			live: this.hasReader || this.liveCoins.has(tick),
			// Este mercado llega empujado por el servidor (no se lee con el token)
			realtime: this.liveCoins.has(tick),
			// La hora real (en el navegador, corregida si el reloj del dispositivo va desviado: public/app/clock.js)
			serverTime: (globalThis as { nowMs?: () => number }).nowMs?.() ?? Date.now(),
		}
	}

	// Los lados de cada mercado que ya se han leído (para el ranking de usuarios)
	sides(tick?: Tick, side?: 'ask' | 'bid') {
		const out: { tick: Tick; side: 'ask' | 'bid'; levels: Level[] }[] = []
		for (const [t, c] of this.coins)
			for (const sd of ['ask', 'bid'] as const)
				if ((!tick || t === tick) && (!side || sd === side) && c[sd].updatedAt !== null) out.push({ tick: t, side: sd, levels: c[sd].levels })
		return out
	}

	overview() {
		return COINS.map((meta) => {
			const c = this.coins.get(meta.tick)!
			// Lo más reciente: lo leído o empujado de ese mercado, o las mejores que manda el servidor para la lista
			const best = (side: 'ask' | 'bid') => {
				const useTop = c.top && !this.liveCoins.has(meta.tick) && c.top.at > (c[side].updatedAt ?? 0)
				const ref = this.reference(meta.tick)?.[side === 'ask' ? 'sell' : 'buy'] ?? null
				const levels = useTop ? c.top![side].map((l) => ({ ...l, outlier: isOutlier(l.price, ref, side) })) : c[side].levels
				return levels.find((l) => !l.outlier && !l.vipOnly)?.price ?? null
			}
			const avg = this.averages?.[meta.tick]
			return { ...meta, ask: best('ask'), bid: best('bid'), count24h: avg?.count ?? 0, avgBuy: avg?.average_buy || null, avgSell: avg?.average_sell || null }
		})
	}

	// La actividad de un mercado que manda el servidor (la más reciente primero)
	setActivity(tick: Tick, items: BookActivity[]) {
		const c = this.coins.get(tick)
		if (c && Array.isArray(items)) c.feedActivity = items.slice(0, 100)
	}

	// Intención y actividad de un mercado calculadas en el servidor
	setStats(tick: Tick, stats: LiveStats) {
		const c = this.coins.get(tick)
		if (c && stats && Array.isArray(stats.takes)) c.stats = stats
	}

	// Las mejores ofertas de cada mercado, para la lista de mercados
	setTop(top: Record<string, { ask: Level[]; bid: Level[]; ref?: number }>, at = Date.now()) {
		for (const [tick, t] of Object.entries(top ?? {})) {
			const c = this.coins.get(tick as Tick)
			if (c && Array.isArray(t?.ask) && Array.isArray(t?.bid)) c.top = { ask: t.ask, bid: t.bid, at, ...(t.ref! > 0 ? { ref: t.ref } : {}) }
		}
	}

	historyFor(tick: Tick) {
		return this.history.get(tick) ?? []
	}

	// ── Polling ──────────────────────────────────────────────────────────

	// Un paso del bucle: lo dispara la alarma del Durable Object y se espera
	// entero. El libro gasta el cupo de GET /p2p (25/min por cuenta); promedios
	// y completados tienen límites propios, así que no compiten con él.
	async tick() {
		if (this.busy) return
		this.busy = true
		try {
			const now = Date.now()
			// Un mercado que se mira por primera vez pide ya sus completadas: la intención y los precios atípicos dependen de
			// ellas (sin esperar, al recargar se veía unos segundos un valor y luego otro)
			const fresh = COINS.find((m) => this.coins.get(m.tick)!.hotUntil > now && !this.coins.get(m.tick)!.completedAt)
			if (now - this.averagesAt > COMPLETED_EVERY_MS) {
				this.averagesAt = now
				this.averages = await this.publicClient.averages().catch((e) => (log.warn(`averages: ${e.message}`), this.averages))
			}
			if (fresh) {
				this.lastCompletedCall = now
				await this.refreshCompleted(fresh.tick)
			} else if (now - this.lastCompletedCall > COMPLETED_GAP_MS) {
				const due = COINS.map((m) => m.tick)
					.filter((t) => {
						const c = this.coins.get(t)!
						return !c.completedAt || now - c.completedAt > COMPLETED_EVERY_MS
					})
					.sort((a, b) => this.coins.get(b)!.hotUntil - this.coins.get(a)!.hotUntil)[0]
				if (due) {
					this.lastCompletedCall = now
					await this.refreshCompleted(due)
				}
			}
			if (now >= this.noReaderUntil) {
				// Efectivo que llega del servidor y se está mirando: su lugar, con el token
				const place = this.nextPlaceTask(now)
				if (place) await this.refreshPlaces(place.tick, place.side)
				const task = place ? undefined : this.nextBookTask(now)
				if (task) {
					await this.refreshSide(task.tick, task.side)
					// La primera vez que se abre un mercado, los dos lados seguidos: nunca medio libro
					const other = task.side === 'ask' ? 'bid' : 'ask'
					const c = this.coins.get(task.tick)!
					if (c.hotUntil > now && c[other].updatedAt === null && now >= this.noReaderUntil) await this.refreshSide(task.tick, other)
				}
			}
			if (now - this.lastHistoryAt > HISTORY_EVERY_MS) await this.recordHistory(now)
		} finally {
			this.busy = false
		}
	}

	private nextBookTask(now: number): { tick: Tick; side: 'ask' | 'bid' } | undefined {
		// Lo que llega en tiempo real no se lee con el token
		const tasks = COINS.filter((m) => !this.liveCoins.has(m.tick)).flatMap((m) => (['ask', 'bid'] as const).map((side) => ({ tick: m.tick, side })))
		const age = (t: { tick: Tick; side: 'ask' | 'bid' }) => now - (this.coins.get(t.tick)![t.side].updatedAt ?? 0)
		const oldest = (list: Watch[]) => list.sort((a, b) => age(b) - age(a))[0]
		// Primero lo que vigila el radar; luego el mercado que se está mirando
		const radar = this.watched.filter((t) => !this.liveCoins.has(t.tick) && age(t) > WATCH_REFRESH_MS)
		if (radar.length) return oldest(radar)
		const hot = tasks.filter((t) => this.coins.get(t.tick)!.hotUntil > now && age(t) > HOT_REFRESH_MS)
		if (hot.length) return oldest(hot)
		// Con el radar encendido se dan pasos cada pocos segundos: los demás mercados siguen a su ritmo de siempre
		if (this.watched.length && now - this.lastIdleRead < IDLE_TICK_MS) return undefined
		const task = oldest(tasks.filter((t) => age(t) > 30_000))
		if (task) this.lastIdleRead = now
		return task
	}

	private nextPlaceTask(now: number): { tick: Tick; side: 'ask' | 'bid' } | undefined {
		for (const m of COINS) {
			if (!CASH_TICKS.has(m.tick) || !this.liveCoins.has(m.tick) || this.coins.get(m.tick)!.hotUntil <= now) continue
			for (const side of ['ask', 'bid'] as const) if (now - (this.placesAt.get(`${m.tick}:${side}`) ?? 0) > PLACE_REFRESH_MS) return { tick: m.tick, side }
		}
		return undefined
	}

	// El lugar de una oferta de efectivo según lo último leído con el token (el libro del servidor no lo trae)
	private withPlace(l: Level): Level {
		if (!this.places.has(l.uuid)) return l
		return { ...l, place: this.places.get(l.uuid) }
	}

	// Guarda el lugar de las ofertas de efectivo leídas con el token
	private keepPlaces(tick: Tick, side: 'ask' | 'bid', levels: Level[]) {
		if (!CASH_TICKS.has(tick)) return
		this.placesAt.set(`${tick}:${side}`, Date.now())
		for (const l of levels) {
			if (l.place) this.places.set(l.uuid, l.place)
			else this.places.delete(l.uuid)
		}
		if (this.places.size > 2000) this.places = new Map([...this.places].slice(-1000))
	}

	// Efectivo con el libro del servidor: se lee el lado con el token solo para el lugar, y se le pone a lo que ya hay
	private async refreshPlaces(tick: Tick, side: 'ask' | 'bid') {
		this.placesAt.set(`${tick}:${side}`, Date.now())
		const reader = await this.readers.get()
		if (!reader) return
		try {
			const res = await reader.client.listOffers({ type: side === 'ask' ? 'sell' : 'buy', coin: tick, orderBy: 'best_rate', orderType: 'desc', take: TAKE })
			const offers = res.promoted?.offer ? [res.promoted.offer, ...res.data] : res.data
			// Lo último leído manda: si editaron el lugar (o lo quitaron), cambia también aquí
			for (const o of offers) {
				const pl = placeOf(o.place_detail)
				if (pl) this.places.set(o.uuid, pl)
				else this.places.delete(o.uuid)
			}
			const c = this.coins.get(tick)!
			c[side] = { ...c[side], levels: c[side].levels.map((l) => this.withPlace(l)) }
		} catch (err) {
			log.warn(`${tick} ${side} (lugar): ${(err as Error).message}`)
		}
	}

	private async refreshSide(tick: Tick, side: 'ask' | 'bid') {
		const c = this.coins.get(tick)!
		const type: OfferType = side === 'ask' ? 'sell' : 'buy'
		const reader = await this.readers.get()
		this.hasReader = !!reader
		if (!reader) {
			this.noReaderUntil = Date.now() + NO_READER_RETRY_MS
			return
		}
		try {
			const res = await reader.client.listOffers({ type, coin: tick, orderBy: 'best_rate', orderType: 'desc', take: TAKE })
			const promoted = res.promoted?.offer
			const offers = promoted ? [promoted, ...res.data.filter((o) => o.uuid !== promoted.uuid)] : res.data
			const ref = this.reference(tick)?.[side === 'ask' ? 'sell' : 'buy'] ?? null
			// QvaPay no dice cuántas veces se soltó cada oferta (lo cuenta el libro en vivo): se conserva lo que ya se sabía
			const reopens = new Map(c[side].levels.filter((l) => l.reopens).map((l) => [l.uuid, l.reopens]))
			const levels = offers
				.map((o) => toLevel(o, o.uuid === promoted?.uuid, ref))
				.filter((l) => l.usd > 0)
				.map((l) => (reopens.has(l.uuid) ? { ...l, reopens: reopens.get(l.uuid) } : l))
			levels.sort((a, b) => (side === 'ask' ? a.price - b.price : b.price - a.price))
			this.keepPlaces(tick, side, levels)
			this.diffActivity(c, side, c[side].levels, levels)
			c[side] = { levels, total: res.total, updatedAt: Date.now(), error: null }
			this.tellRadar(tick, side)
		} catch (err) {
			// El mensaje de QvaPay tal cual (p. ej. "Debes vincular tu cuenta de Telegram…"), sin el código delante
			const body = err instanceof QvaPayError ? (err.body as { error?: unknown } | undefined) : undefined
			c[side].error = typeof body?.error === 'string' ? body.error : (err as Error).message
			c[side].updatedAt = Date.now()
			this.tellRadar(tick, side)
			// Token revocado: esa cuenta se desconecta y la próxima lectura usa otra
			if (err instanceof QvaPayError && err.status === 401) {
				await this.readers.invalid(reader.sid)
				log.warn('Un token conectado fue rechazado por QvaPay (401); se desconecta esa cuenta')
				return
			}
			log.warn(`${tick} ${side}: ${(err as Error).message}`)
		}
	}

	private tellRadar(tick: Tick, side: 'ask' | 'bid') {
		if (!this.onWatched || !this.watched.some((w) => w.tick === tick && w.side === side)) return
		try {
			this.onWatched(this.watchedSide({ tick, side }))
		} catch (err) {
			log.warn(`radar: ${(err as Error).message}`)
		}
	}

	private async refreshCompleted(tick: Tick) {
		const c = this.coins.get(tick)!
		c.completedAt = Date.now()
		try {
			c.completed = await this.publicClient.completedRates(tick)
		} catch (err) {
			log.warn(`completados ${tick}: ${(err as Error).message}`)
		}
	}

	// Ofertas que aparecen o desaparecen entre dos lecturas. Sin el feed no
	// sabemos si una oferta que se fue la tomaron o la cancelaron.
	private diffActivity(c: CoinState, side: 'ask' | 'bid', prev: Level[], next: Level[]) {
		if (c[side].updatedAt === null) return
		const before = new Map(prev.map((l) => [l.uuid, l]))
		const after = new Map(next.map((l) => [l.uuid, l]))
		const t = Date.now()
		const events: BookActivity[] = []
		for (const [id, l] of after) if (!before.has(id) && !l.outlier) events.push({ t, kind: 'new', side, price: l.price, usd: l.usd, user: l.user })
		// Solo cuenta como retirada si estaba dentro de lo que leemos (no si salió del top por precio). Sin la
		// promocionada: QvaPay la pone aunque su precio sea peor que el de la última de la lista
		const read = next.filter((l) => !l.promoted)
		const worst = read.at(-1)?.price
		for (const [id, l] of before) {
			if (after.has(id) || l.outlier) continue
			const insideWindow = read.length < TAKE || worst === undefined || (side === 'ask' ? l.price <= worst : l.price >= worst)
			if (insideWindow) events.push({ t, kind: 'gone', side, price: l.price, usd: l.usd, user: l.user })
		}
		c.activity = [...events, ...c.activity].slice(0, 100)
	}

	// Referencia para detectar precios absurdos: medianas de lo completado
	private reference(tick: Tick): { buy: number; sell: number } | null {
		const c = this.coins.get(tick)!.completed
		if (c && c.count >= 3) return { buy: c.median_buy || c.average_buy, sell: c.median_sell || c.average_sell }
		const a = this.averages?.[tick]
		if (a && a.count >= 3) return { buy: a.median_buy || a.average_buy || a.average, sell: a.median_sell || a.average_sell || a.average }
		// Sin medianas de QvaPay (Pix, PayPal, USDT), la propia del libro en vivo: la de lo que apuntamos del feed
		const own = this.coins.get(tick)!.top?.ref
		return own ? { buy: own, sell: own } : null
	}

	// ── Histórico propio (QvaPay no lo da para monedas fiat) ──────────────

	private async recordHistory(now: number) {
		this.lastHistoryAt = now
		const points: (HistoryPoint & { coin: string })[] = []
		for (const meta of COINS) {
			const c = this.coins.get(meta.tick)!
			if (!c.ask.updatedAt && !c.bid.updatedAt) continue
			const pick = (levels: Level[]) => levels.find((l) => !l.outlier && !l.vipOnly && l.usd >= 5)?.price ?? null
			const point = { t: now, bid: pick(c.bid.levels), ask: pick(c.ask.levels) }
			if (point.bid === null && point.ask === null) continue
			const series = this.history.get(meta.tick)!
			series.push(point)
			// Solo lo de los últimos 14 días se queda en memoria
			while (series.length && series[0].t < now - HISTORY_KEEP_MS) series.shift()
			points.push({ coin: meta.tick, ...point })
		}
		if (points.length) await this.historyStore.append(points).catch((e) => log.warn(`histórico: ${e.message}`))
	}
}

export function toLevel(o: P2POffer, promoted: boolean, ref: number | null): Level {
	const amount = num(o.amount)
	const flexible = o.offer_kind === 'flexible'
	const price = amount > 0 ? num(o.receive) / amount : 0
	const u = o.User
	const ts = (v?: string) => (v ? new Date(v).getTime() || null : null)
	return {
		uuid: o.uuid,
		price,
		usd: flexible ? num(o.available_amount) : amount,
		kind: flexible ? 'flexible' : 'fixed',
		orderMin: flexible && o.order_min != null ? num(o.order_min) : null,
		orderMax: flexible && o.order_max != null ? num(o.order_max) : null,
		user: u?.username ?? '—',
		image: u?.image ?? null,
		ops: (u?._count?.P2P ?? 0) + (u?._count?.P2P_Peer ?? 0),
		rating: u?.rating_count ? (u.rating_avg ?? null) : null,
		kyc: !!u?.kyc,
		vip: !!u?.vip,
		gold: !!u?.golden_check,
		vipOnly: !!o.only_vip,
		requirements: o.requirements ?? null,
		requirementsMet: o.requirements_met ?? null,
		createdAt: ts(o.created_at) ?? ts(o.updated_at),
		updatedAt: ts(o.updated_at) ?? ts(o.created_at),
		promoted,
		outlier: isOutlier(price, ref, o.type === 'sell' ? 'ask' : 'bid'),
		...(o.message?.trim() ? { message: o.message.trim() } : {}),
		...(bankOf(o.bank) ? { bank: bankOf(o.bank) } : {}),
		...(placeOf(o.place_detail) ? { place: placeOf(o.place_detail) } : {}),
	}
}

// El banco como lo manda QvaPay, en mayúsculas y sin espacios de más (sin banco: undefined)
export const bankOf = (b?: string | null) => (typeof b === 'string' && b.trim() ? b.trim().toUpperCase().slice(0, 30) : undefined)

// ¿Precio raro? Una venta (ask) es buena para quien la toma si es barata; una compra (bid), si es cara
export function isOutlier(price: number, ref: number | null, side: 'ask' | 'bid') {
	if (ref === null || !(ref > 0)) return false
	const d = price / ref - 1
	const good = side === 'ask' ? -d : d
	return good > OUTLIER_GOOD_PCT || Math.abs(d) > OUTLIER_PCT
}
