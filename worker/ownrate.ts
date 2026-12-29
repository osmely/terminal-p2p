// Nuestra propia tasa: la mediana de las operaciones que vemos hechas en el feed (feed_log: fijas completadas y partes
// tomadas de las de rango), con compra y venta por separado. QvaPay publica la suya, pero con el mercado subiendo rápido
// su lista deja fuera las más altas (26 dic 2026: nada por encima de 1,200 CUP con el mercado a 1,300). Con la lista
// completa, las dos se diferencian un 0.1 % o menos. La de QvaPay queda de reserva: si nuestro feed se cae, vale la suya

import type { Averages, CompletedRates } from '../src/qvapay/types.ts'
import type { D1 } from './rates.ts'

const HOUR_MS = 3600_000
// Como QvaPay: las últimas 24 h y, si hay muy pocas, más atrás
export const OWN_WINDOWS = [24, 72, 168] as const
export const OWN_MIN = 5
// Cuántas de las que cuenta QvaPay (por hora) tenemos que haber visto para fiarnos de la nuestra
export const OWN_SHARE = 0.5
// El promedio, solo con lo que está a menos de esto de la mediana: una operación a 10 veces el precio lo estropearía
const AVG_SPAN = 0.15

export interface Op {
	t: number
	p: number
	side: 'buy' | 'sell'
}
export type OwnRate = Averages[string] & { median: number; median_buy: number; median_sell: number; count_buy: number; count_sell: number; window_hours: number }

const r4 = (n: number) => Math.round(n * 10_000) / 10_000
function median(ps: number[]) {
	if (!ps.length) return 0
	const s = [...ps].sort((a, b) => a - b)
	const mid = s.length >> 1
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

export function rateOf(ops: Op[], hours: number, name = ''): OwnRate | null {
	if (!ops.length) return null
	const ps = ops.map((o) => o.p)
	const mid = median(ps)
	const avg = (list: number[]) => {
		const near = list.filter((p) => Math.abs(p / mid - 1) <= AVG_SPAN)
		return near.length ? r4(near.reduce((t, p) => t + p, 0) / near.length) : 0
	}
	const of = (side: Op['side']) => ops.filter((o) => o.side === side).map((o) => o.p)
	const buy = of('buy')
	const sell = of('sell')
	return {
		name,
		average: avg(ps),
		average_buy: avg(buy),
		average_sell: avg(sell),
		median: r4(mid),
		median_buy: r4(median(buy)),
		median_sell: r4(median(sell)),
		count: ops.length,
		count_buy: buy.length,
		count_sell: sell.length,
		window_hours: hours,
	}
}

// La ventana más corta con suficientes operaciones; en la más larga valen 3
export function windowed(ops: Op[], now: number): OwnRate | null {
	for (const h of OWN_WINDOWS) {
		const w = ops.filter((o) => o.t >= now - h * HOUR_MS)
		if (w.length >= OWN_MIN) return rateOf(w, h)
	}
	return ops.length >= 3 ? rateOf(ops, OWN_WINDOWS[OWN_WINDOWS.length - 1]) : null
}

// ¿La nuestra o la de QvaPay? La nuestra, salvo que nos falten muchas de las que QvaPay sí contó
export const trust = (own: { count: number; window_hours?: number } | null, qp: { count: number; window_hours?: number } | null | undefined) =>
	!!own && (!qp?.count || own.count / (own.window_hours || 24) >= (OWN_SHARE * qp.count) / (qp.window_hours || 24))

const DONE_SQL = "(event = 'completed' OR change = 'taken') AND amount > 0 AND receive > 0"
export interface FeedOp {
	t: number
	offer: string
	kind: string
	change: string | null
	type: string
	amount: number
	receive: number
	avail: number | null
}

// De las filas del feed (en orden) a operaciones. En las de rango, el que toma una parte a veces no paga: QvaPay pausa la
// oferta y esa parte vuelve a estar disponible, sin un aviso propio (una de cada cinco tomas en CUP). Se nota en que lo
// tomado de la oferta (total menos disponible) baja: se quita la toma de esa cantidad, la más reciente
export function opsOf(rows: FeedOp[]): Op[] {
	const out: (Op | null)[] = []
	const offers = new Map<string, { taken: number | null; open: { i: number; size: number | null }[] }>()
	for (const r of rows) {
		const op = (): Op => ({ t: r.t, p: r.receive / r.amount, side: r.type === 'buy' ? 'buy' : 'sell' })
		if (r.kind !== 'flexible') {
			out.push(op())
			continue
		}
		let o = offers.get(r.offer)
		if (!o) offers.set(r.offer, (o = { taken: null, open: [] }))
		const taken = r.avail === null ? null : r.amount - r.avail
		const moved = taken === null || o.taken === null ? null : taken - o.taken
		if (r.change === 'taken') {
			o.open.push({ i: out.length, size: moved })
			out.push(op())
		} else if (moved !== null && moved < -0.005) {
			// Si ninguna mide eso, la que no se sabe cuánto fue (la primera que se vio de esa oferta)
			let k = o.open.findLastIndex((x) => x.size !== null && Math.abs(x.size + moved) < 0.02)
			if (k < 0) k = o.open.findLastIndex((x) => x.size === null)
			if (k >= 0) out[o.open.splice(k, 1)[0].i] = null
		}
		if (taken !== null) o.taken = taken
	}
	return out.filter((x): x is Op => x !== null)
}

// Las hechas (índice feed_log_done) y, de esas ofertas de rango, sus pausas (por el índice de la oferta): nada más
export async function loadOps(db: D1, coin: string, hours: number, now: number): Promise<Op[]> {
	const cols = 't, rx, offer, kind, change, type, amount, receive, avail'
	const since = now - hours * HOUR_MS
	const { results } = await db
		.prepare(
			`WITH d AS (SELECT ${cols} FROM feed_log WHERE coin = ?1 AND t >= ?2 AND ${DONE_SQL})
			SELECT * FROM d
			UNION ALL
			SELECT ${cols} FROM feed_log WHERE offer IN (SELECT offer FROM d WHERE kind = 'flexible') AND event = 'range_closed' AND t >= ?2 AND change = 'paused' AND amount > 0
			ORDER BY t, rx`,
		)
		.bind(coin, since)
		.all<FeedOp>()
	return opsOf(results)
}

// La de todos los mercados. Primero las últimas 24 h; solo donde hay pocas se va más atrás (son mercados pequeños: pocas filas)
export async function ownRates(db: D1, coins: readonly string[], now = Date.now()): Promise<Map<string, OwnRate>> {
	const out = new Map<string, OwnRate>()
	await Promise.all(
		coins.map(async (coin) => {
			let ops = await loadOps(db, coin, OWN_WINDOWS[0], now)
			if (ops.length < OWN_MIN) ops = await loadOps(db, coin, OWN_WINDOWS[OWN_WINDOWS.length - 1], now)
			const r = windowed(ops, now)
			if (r) out.set(coin, r)
		}),
	)
	return out
}

export function mergeRates(qp: Averages, own: Map<string, OwnRate>): Averages {
	const out: Averages = { ...qp }
	for (const [coin, r] of own) if (trust(r, qp[coin])) out[coin] = { ...r, name: qp[coin]?.name ?? coin }
	return out
}

// Lo completado en 48 h, como lo da QvaPay (con la lista de precios). Las medianas por lado, que son la referencia para
// ver qué precio es raro, de las últimas 24 h si hay suficientes: en 48 h se quedan más atrás cuando el mercado se mueve
export const DONE_HOURS = 48
export async function ownCompleted(db: D1, coin: string, now = Date.now()): Promise<CompletedRates | null> {
	const ops = await loadOps(db, coin, DONE_HOURS, now)
	const all = rateOf(ops, DONE_HOURS)
	if (!all) return null
	const day = ops.filter((o) => o.t >= now - 24 * HOUR_MS)
	const side = (s: Op['side']) => {
		const d = day.filter((o) => o.side === s)
		return d.length >= OWN_MIN ? r4(median(d.map((o) => o.p))) : s === 'buy' ? all.median_buy : all.median_sell
	}
	return {
		average: all.average,
		average_buy: all.average_buy,
		average_sell: all.average_sell,
		median_buy: side('buy'),
		median_sell: side('sell'),
		count: all.count,
		window_hours: DONE_HOURS,
		offers: ops.map((o) => r4(o.p)),
	}
}
export const mergeCompleted = (qp: CompletedRates | null, own: CompletedRates | null): CompletedRates | null => (trust(own, qp) ? own : (qp ?? own))

// Las dos rutas públicas que pide el terminal, con la nuestra encima de lo que contestó QvaPay. Lo leído de la base se
// recuerda unos minutos en cada instancia: lo piden todos los que tienen el terminal abierto
const KEEP_MS = 4 * 60_000
const kept = new Map<string, { at: number; value: Promise<unknown> }>()
function keep<T>(key: string, now: number, load: () => Promise<T>): Promise<T> {
	const k = kept.get(key)
	if (k && now - k.at < KEEP_MS) return k.value as Promise<T>
	const value = load()
	kept.set(key, { at: now, value })
	value.catch(() => kept.delete(key))
	return value
}

export async function ownPublic(db: D1, path: string, query: URLSearchParams, qp: unknown, coins: readonly string[], now = Date.now()): Promise<unknown> {
	if (path === '/p2p/averages') return mergeRates((qp ?? {}) as Averages, await keep('averages', now, () => ownRates(db, coins, now)))
	const coin = query.get('coin')
	if (path !== '/p2p/completed_pairs_average' || !coin || !coins.includes(coin)) return qp
	return mergeCompleted(qp as CompletedRates | null, await keep(`done:${coin}`, now, () => ownCompleted(db, coin, now)))
}
