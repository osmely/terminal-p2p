// Histórico público de la tasa del P2P de QvaPay en D1: la nuestra (ownrate.ts) y, donde no la hay, la que publica
// QvaPay. Solo agregados: ningún dato de usuarios.

import { COINS } from '../src/terminal/market.ts'
import type { Averages } from '../src/qvapay/types.ts'
import { mergeRates, ownRates, type OwnRate } from './ownrate.ts'

// Lo mínimo de D1 que se usa (compatible con D1Database; compila también en Node)
interface D1Stmt {
	bind(...values: unknown[]): D1Stmt
	all<T>(): Promise<{ results: T[] }>
	first<T>(): Promise<T | null>
	run(): Promise<{ meta?: { changes?: number } }>
}
export interface D1 {
	prepare(sql: string): D1Stmt
	batch(statements: D1Stmt[]): Promise<unknown>
}

const UPSTREAM = 'https://api.qvapay.com/p2p/averages'
const SLOT_MS = 10 * 60_000
const TICKS = new Set<string>(COINS.map((c) => c.tick))

export interface RateRow {
	coin: string
	t: number
	average: number | null
	avg_buy: number | null
	avg_sell: number | null
	median: number | null
	median_buy: number | null
	median_sell: number | null
	count: number
	count_buy: number | null
	count_sell: number | null
	window_h: number | null
}

// Un punto por moneda cada 10 minutos: repetir el cron en la misma franja reemplaza, no duplica
export const slot = (now: number) => Math.floor(now / SLOT_MS) * SLOT_MS

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)

export function rowsFrom(avg: Averages, t: number): RateRow[] {
	const rows: RateRow[] = []
	for (const [coin, a] of Object.entries(avg)) {
		if (!TICKS.has(coin) || !a || !(a.count > 0)) continue
		rows.push({
			coin,
			t,
			average: n(a.average),
			avg_buy: n(a.average_buy),
			avg_sell: n(a.average_sell),
			median: n(a.median),
			median_buy: n(a.median_buy),
			median_sell: n(a.median_sell),
			count: a.count,
			count_buy: Number.isFinite(a.count_buy) ? (a.count_buy as number) : null,
			count_sell: Number.isFinite(a.count_sell) ? (a.count_sell as number) : null,
			window_h: n(a.window_hours),
		})
	}
	return rows
}

// Lo llama el cron: una sola petición sin token a QvaPay y nuestras operaciones. Si falla una de las dos, vale la otra
export async function collect(db: D1, now = Date.now()) {
	const [qp, own] = await Promise.all([
		fetch(UPSTREAM, { headers: { Accept: 'application/json' } }).then(
			async (res) => {
				if (!res.ok) throw new Error(`QvaPay respondió ${res.status}`)
				return (await res.json()) as Averages
			},
		).catch((e: Error) => e),
		ownRates(db, [...TICKS], now).catch((e: Error) => (console.error(`tasa propia: ${e.message}`), new Map<string, OwnRate>())),
	])
	if (qp instanceof Error && !own.size) throw qp
	const rows = rowsFrom(mergeRates(qp instanceof Error ? {} : qp, own), slot(now))
	if (!rows.length) return 0
	const stmt = db.prepare(
		'INSERT OR REPLACE INTO rates (coin, t, average, avg_buy, avg_sell, median, median_buy, median_sell, count, count_buy, count_sell, window_h) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
	)
	await db.batch(rows.map((r) => stmt.bind(r.coin, r.t, r.average, r.avg_buy, r.avg_sell, r.median, r.median_buy, r.median_sell, r.count, r.count_buy, r.count_sell, r.window_h)))
	return rows.length
}

// 3650 = todo lo guardado (la referencia de elTOQUE llega hasta 2020)
export const RANGES = [7, 30, 365, 3650] as const

// Agregación según el rango: 10 min (7 días), 1 h (30 días), 1 día (1 año)
export function bucketFor(days: number) {
	return days <= 7 ? SLOT_MS : days <= 30 ? 3600_000 : 86_400_000
}

export async function query(db: D1, coin: string, days: number, now = Date.now()) {
	const bucket = bucketFor(days)
	const since = now - days * 86_400_000
	// Los puntos de un día van por día de Cuba (con su verano de cada año del rango), y su t es la medianoche de Cuba;
	// los de 10 min y de una hora, tal cual (Cuba va en horas enteras respecto de UTC)
	const daily = bucket === 86_400_000
	const years: number[] = []
	if (daily) for (let y = new Date(since).getUTCFullYear() - 1; y <= new Date(now).getUTCFullYear(); y++) years.push(y)
	const key = daily
		? `CAST((t + CASE WHEN ${years.map((_, i) => `(t >= ?${4 + 2 * i} AND t < ?${5 + 2 * i})`).join(' OR ')} THEN ${CDT} ELSE ${CST} END) / ?1 AS INTEGER)`
		: 'CAST(t / ?1 AS INTEGER)'
	const { results } = await db
		.prepare(
			// D1 enlaza los números de JS como REAL: sin CAST la división no trunca y no agrupa nada
			`SELECT ${key} * ?1 AS t,
			        AVG(COALESCE(median_buy, avg_buy))   AS buy,
			        AVG(COALESCE(median_sell, avg_sell)) AS sell,
			        AVG(average)                         AS avg,
			        MAX(count)                           AS count
			   FROM rates WHERE coin = ?2 AND t >= ?3
			  GROUP BY ${key} ORDER BY 1`,
		)
		.bind(bucket, coin, since, ...years.flatMap((y) => summer(y)))
		.all<{ t: number; buy: number | null; sell: number | null; avg: number | null; count: number }>()
	if (daily) for (const r of results) r.t -= cubaOffset(r.t + 12 * 3600_000)
	const first = await db.prepare('SELECT MIN(t) AS t FROM rates WHERE coin = ?').bind(coin).first<{ t: number | null }>()
	// Operaciones por día: el último registro de cada día de Cuba (su conteo es el de las 24 h previas)
	const { results: last } = await db
		.prepare(
			// Con "coin = ? AND t IN (...)" cada fila se busca por la clave (coin, t). Un JOIN por t
			// hacía que SQLite recorriera la tabla por cada día y leyera decenas de miles de filas
			`SELECT t, count, count_buy, count_sell, window_h
			   FROM rates
			  WHERE coin = ?1 AND t IN (
			        SELECT MAX(t) FROM rates WHERE coin = ?1 AND t >= ?2
			         GROUP BY CAST((t + CASE WHEN (t >= ?3 AND t < ?4) OR (t >= ?5 AND t < ?6) OR (t >= ?7 AND t < ?8) THEN ${CDT} ELSE ${CST} END) / 86400000 AS INTEGER))
			  ORDER BY t`,
		)
		// Los veranos que puede tocar el rango (hasta un año): también el del año anterior al de inicio, que en Cuba puede
		// seguir hasta el año siguiente (el de 2026 dura hasta 2027: ver KEPT). Como en analysis.ts
		.bind(coin, since, ...summer(new Date(since).getUTCFullYear() - 1), ...summer(new Date(since).getUTCFullYear()), ...summer(new Date(now).getUTCFullYear()))
		.all<DayRow>()
	return { coin, days, bucketMs: bucket, firstPoint: first?.t ?? null, points: results, daily: dailyFrom(last, now), volume: await volumeFor(db, coin, days, now) }
}

// Operaciones por hora (7 días) o cada 6 h (30 días) desde el feed de QvaPay (tabla volume, ver livebook-do.ts).
// Las de 6 h empiezan a las 0, 6, 12 y 18 de Cuba. En rangos más largos, null: valen las barras diarias
export async function volumeFor(db: D1, coin: string, days: number, now = Date.now()) {
	if (days > 30) return null
	const bucketMs = days <= 7 ? 3600_000 : 6 * 3600_000
	const first = await db.prepare('SELECT MIN(hour) AS hour FROM volume WHERE coin = ?').bind(coin).first<{ hour: number | null }>()
	if (first?.hour == null) return null
	const { results } = await db
		.prepare('SELECT hour, side, ops, usd FROM volume WHERE coin = ? AND hour >= ? ORDER BY hour')
		.bind(coin, now - days * 86_400_000)
		.all<{ hour: number; side: string; ops: number; usd: number }>()
	return { bucketMs, since: first.hour, bars: volumeBars(results, bucketMs) }
}

// Desde cuándo los USD del volumen son de fiar. Antes, el conteo viejo del feed contaba de más: las operaciones de esas
// horas se corrigieron (scripts/corregir-volumen.ts), pero sus USD no se enseñan
export const VOLUME_USD_SINCE = Date.parse('2026-10-31T05:00:00Z')

export function volumeBars(rows: { hour: number; side: string; ops: number; usd: number }[], bucketMs: number, usdSince = VOLUME_USD_SINCE) {
	const bars = new Map<number, { t: number; ops: number; usd: number; buy: number; sell: number; buyUsd: number; sellUsd: number; hasUsd: boolean }>()
	for (const r of rows) {
		const off = cubaOffset(r.hour)
		const t = Math.floor((r.hour + off) / bucketMs) * bucketMs - off
		const b = bars.get(t) ?? bars.set(t, { t, ops: 0, usd: 0, buy: 0, sell: 0, buyUsd: 0, sellUsd: 0, hasUsd: false }).get(t)!
		b.ops += r.ops
		if (r.side === 'buy') b.buy += r.ops
		else b.sell += r.ops
		if (r.hour < usdSince) continue
		b.hasUsd = true
		b.usd += r.usd
		if (r.side === 'buy') b.buyUsd += r.usd
		else b.sellUsd += r.usd
	}
	// Una parte que volvió resta en su hora: nunca menos de cero. Sin USD de fiar, null
	const money = (b: { hasUsd: boolean }, n: number) => (b.hasUsd ? Math.max(0, Math.round(n * 100) / 100) : null)
	return [...bars.values()].map((b) => ({ t: b.t, ops: Math.max(0, b.ops), usd: money(b, b.usd), buy: Math.max(0, b.buy), sell: Math.max(0, b.sell), buyUsd: money(b, b.buyUsd), sellUsd: money(b, b.sellUsd) }))
}

// Cuba: UTC-5, y UTC-4 en verano. El verano va del segundo domingo de marzo al primer domingo
// de noviembre; los dos cambios son a las 05:00 UTC (00:00 → 01:00 y 01:00 → 00:00 en Cuba)
const CST = -5 * 3600_000
const CDT = -4 * 3600_000
const sunday = (year: number, month: number, nth: number) => {
	const first = new Date(Date.UTC(year, month, 1)).getUTCDay()
	return Date.UTC(year, month, 1 + ((7 - first) % 7) + (nth - 1) * 7, 5)
}
// Veranos que Cuba alargó sin atrasar el reloj en noviembre: el de 2026 sigue hasta el fin del de 2027 (7 nov 2027),
// por el ahorro de electricidad. Los navegadores y el ICU de Cloudflare aún dicen UTC-5 para America/Havana: por eso
// la hora de Cuba se calcula siempre con cubaOffset y nunca con timeZone: 'America/Havana'
const KEPT = new Set([2026])
// [inicio, fin) del verano que empieza ese año, en ms UTC
export const summer = (year: number): [number, number] => [sunday(year, 2, 2), KEPT.has(year) ? summer(year + 1)[1] : sunday(year, 10, 1)]
export function cubaOffset(t: number) {
	const y = new Date(t).getUTCFullYear()
	return [summer(y), summer(y - 1)].some(([start, end]) => t >= start && t < end) ? CDT : CST
}
// Un instante pasado a la hora de Cuba, para formatearlo con timeZone: 'UTC'
export const inCuba = (t: number) => new Date(t + cubaOffset(t))
const cubaDay = (t: number) => Math.floor((t + cubaOffset(t)) / 86_400_000)

interface DayRow {
	t: number
	count: number | null
	count_buy: number | null
	count_sell: number | null
	window_h: number | null
}

// De "operaciones en la ventana de QvaPay" a operaciones por día. En las monedas de poco
// movimiento la ventana es de 7 días: se reparte para que todas las barras sean diarias
export function dailyFrom(rows: DayRow[], now = Date.now()) {
	const today = cubaDay(now)
	return rows.map((r) => {
		const perDay = (r.window_h ?? 24) / 24
		const per = (v: number | null) => (v == null ? null : Math.round(v / perDay))
		const day = cubaDay(r.t)
		const noon = day * 86_400_000 + 12 * 3600_000
		return {
			// Mediodía de ese día en Cuba, para dibujar la barra
			t: noon - cubaOffset(noon - CST),
			day: new Date(day * 86_400_000).toISOString().slice(0, 10),
			ops: per(r.count) ?? 0,
			buy: per(r.count_buy),
			sell: per(r.count_sell),
			// El día de hoy aún no terminó: es lo de las últimas 24 h
			partial: day === today,
		}
	})
}

// Lo de cada barra que es de Pro: el reparto en compras y ventas y los USD operados. Sin licencia no se manda (el
// terminal es público: lo que solo escondiera el navegador se vería sin Pro)
export type RatesData = { daily: { buy?: number | null; sell?: number | null }[]; volume: { bars: { buy?: number; sell?: number; buyUsd?: number | null; sellUsd?: number | null; usd?: number | null }[] } | null }
export function withoutPro<T extends RatesData>(d: T): T {
	return {
		...d,
		daily: d.daily.map(({ buy: _b, sell: _s, ...r }) => r),
		volume: d.volume && { ...d.volume, bars: d.volume.bars.map(({ buy: _b, sell: _s, buyUsd: _bu, sellUsd: _su, usd: _u, ...r }) => r) },
	}
}

export const isCoin = (v: string | null): v is string => v !== null && TICKS.has(v)
