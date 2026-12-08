// «Operaciones»: los precios de lo que se completó de 1 h a una semana, de nuestro historial del feed
// (feed_log, 30 días). QvaPay da las completadas solo de 48 h y sin decir si eran compras o ventas; aquí se cuentan las
// fijas completadas y las tomas de las de rango (de esas el feed no avisa cuando se completan, y alguna toma se cancela
// después: el total sale algo por encima del de QvaPay; los precios, iguales). Se manda ya resumido (estadísticas y
// barras por lado), no cada operación: 30 días de CUP son miles. Solo precios: ni ofertas ni usuarios

import type { D1 } from './rates.ts'

// Los rangos, en horas. Con Pro, los cortos (1 h a 24 h); de 48 h a una semana, para todos
export const DONE_HOURS = [1, 6, 12, 24, 48, 72, 168] as const
export type DoneHours = (typeof DONE_HOURS)[number]
export const isDoneHours = (h: number): h is DoneHours => (DONE_HOURS as readonly number[]).includes(h)
export const DONE_PRO_HOURS: readonly number[] = [1, 6, 12, 24]

// Las barras: donde está casi todo (del 2 % al 98 %, con algo de aire y al menos ±1.5 % de la mediana; nunca más de ±10 %),
// en 40 tramos. Lo de fuera se cuenta aparte
export const DONE_BINS = 40
const MIN_SPAN = 0.015
const MAX_SPAN = 0.1

interface Side {
	count: number
	median: number | null
	bins: number[]
}
export interface DoneRange {
	window_hours: number
	count: number
	median: number | null
	average: number | null
	// El 80 % del medio: entre p10 y p90
	p10: number | null
	p90: number | null
	min: number | null
	max: number | null
	// Las barras van de lo a hi; las que caen fuera de ahí, aparte
	lo: number | null
	hi: number | null
	outside: number
	// sell: ofertas de venta de QUSD que alguien tomó; buy: de compra
	sell: Side
	buy: Side
}

const r2 = (n: number) => Math.round(n * 100) / 100
function quantile(sorted: number[], q: number) {
	if (!sorted.length) return null
	const i = (sorted.length - 1) * q
	const a = Math.floor(i)
	const b = Math.ceil(i)
	return sorted[a] + (sorted[b] - sorted[a]) * (i - a)
}

export function summarizeDone(rows: { p: number; side: string }[], hours: number): DoneRange {
	const all = rows.map((r) => r.p).sort((a, b) => a - b)
	const median = quantile(all, 0.5)
	let lo: number | null = null
	let hi: number | null = null
	if (median !== null) {
		const a = Math.min(median * (1 - MIN_SPAN), quantile(all, 0.02)!)
		const b = Math.max(median * (1 + MIN_SPAN), quantile(all, 0.98)!)
		const air = (b - a) * 0.08
		lo = Math.max(median * (1 - MAX_SPAN), a - air)
		hi = Math.min(median * (1 + MAX_SPAN), b + air)
	}
	const side = (s: 'sell' | 'buy'): Side => {
		const ps = rows.filter((r) => r.side === s).map((r) => r.p).sort((a, b) => a - b)
		const bins = new Array(DONE_BINS).fill(0)
		if (lo !== null && hi !== null)
			for (const p of ps) if (p >= lo && p <= hi) bins[Math.min(DONE_BINS - 1, Math.floor(((p - lo) / (hi - lo)) * DONE_BINS))]++
		const m = quantile(ps, 0.5)
		return { count: ps.length, median: m === null ? null : r2(m), bins }
	}
	const sell = side('sell')
	const buy = side('buy')
	const inBins = sell.bins.reduce((t, n) => t + n, 0) + buy.bins.reduce((t, n) => t + n, 0)
	const fix = (n: number | null) => (n === null ? null : r2(n))
	return {
		window_hours: hours,
		count: all.length,
		median: fix(median),
		average: all.length ? r2(all.reduce((t, p) => t + p, 0) / all.length) : null,
		p10: fix(quantile(all, 0.1)),
		p90: fix(quantile(all, 0.9)),
		min: all.length ? r2(all[0]) : null,
		max: all.length ? r2(all[all.length - 1]) : null,
		lo: lo === null ? null : r2(lo),
		hi: hi === null ? null : r2(hi),
		outside: all.length - inBins,
		sell,
		buy,
	}
}

export async function loadCompleted(db: D1, coin: string, hours: DoneHours, now = Date.now()): Promise<DoneRange> {
	const rows = await db
		.prepare("SELECT receive, amount, type FROM feed_log WHERE coin = ? AND t >= ? AND (event = 'completed' OR change = 'taken') AND amount > 0 AND receive > 0")
		.bind(coin, now - hours * 3600_000)
		.all<{ receive: number; amount: number; type: string }>()
	return summarizeDone(
		rows.results.map((r) => ({ p: r.receive / r.amount, side: r.type === 'buy' ? 'buy' : 'sell' })),
		hours,
	)
}
