import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { mergeRates, opsOf, ownCompleted, ownPublic, ownRates, rateOf, trust } from '../worker/ownrate.ts'
import { collect, type D1 } from '../worker/rates.ts'
import { relay } from '../worker/relay.ts'

const H = 3600_000
const NOW = Date.UTC(2026, 11, 28, 20)
function setup() {
	const db = new DatabaseSync(':memory:')
	for (const f of readdirSync('migrations').sort()) {
		const sql = readFileSync(`migrations/${f}`, 'utf8')
		if (/\b(rates|feed_log)\b/.test(sql) && !/volume|take_speed AS/.test(sql)) db.exec(sql)
	}
	const stmt = (sql: string, args: unknown[] = []): any => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as any[])) }),
		first: async () => db.prepare(sql).get(...(args as any[])) ?? null,
		run: async () => (db.prepare(sql).run(...(args as any[])), {}),
	})
	const d1 = { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) } as unknown as D1
	let i = 0
	const op = (coin: string, hoursAgo: number, price: number, type = 'sell', event = 'completed', change: string | null = null) =>
		db.prepare("INSERT INTO feed_log (t, rx, event, offer, coin, type, kind, status, change, amount, receive) VALUES (?, ?, ?, ?, ?, ?, 'fixed', 'x', ?, 10, ?)").run(NOW - hoursAgo * H, NOW, event, `o${i++}`, coin, type, change, price * 10)
	return { db, d1, op }
}
const qp = (count: number, median: number) => ({ BANK_CUP: { name: 'CUP', average: median, average_buy: median, average_sell: median, median, median_buy: median, median_sell: median, count, window_hours: 24 } })

test('tasa propia: mediana de lo hecho en 24 h, con compra y venta aparte; lo creado o cancelado no cuenta', async () => {
	const s = setup()
	for (const p of [1200, 1250, 1300]) s.op('BANK_CUP', 2, p)
	for (const p of [1190, 1240]) s.op('BANK_CUP', 3, p, 'buy', 'range_updated', 'taken')
	s.op('BANK_CUP', 1, 9999, 'sell', 'created')
	s.op('BANK_CUP', 1, 9999, 'sell', 'range_updated', 'returned')
	s.op('BANK_CUP', 30, 900)
	const r = (await ownRates(s.d1, ['BANK_CUP', 'PIX'], NOW)).get('BANK_CUP')!
	assert.deepEqual([r.median, r.median_buy, r.median_sell, r.count, r.count_buy, r.window_hours], [1240, 1215, 1250, 5, 2, 24])
})

test('tasa propia: una parte que se tomó y volvió al libro no es una operación', () => {
	const f = (t: number, change: string, avail: number, amount = 100) => ({ t, offer: 'a', kind: 'flexible', change, type: 'sell', amount, receive: amount * (1000 + t), avail })
	const ps = (rows: ReturnType<typeof f>[]) => opsOf(rows).map((o) => o.p - 1000)
	// Tomas de ?, 20 y 30; vuelven 20: se quita la segunda
	assert.deepEqual(ps([f(1, 'taken', 90), f(2, 'taken', 70), f(3, 'taken', 40), f(4, 'paused', 60)]), [1, 3])
	// Vuelve la primera, de la que no se sabía la cantidad
	assert.deepEqual(ps([f(1, 'taken', 90), f(2, 'taken', 70), f(3, 'paused', 80)]), [2])
	// Pausas que no cambian lo tomado (también si el dueño sube el total), o sin toma antes: nada
	assert.deepEqual(ps([f(0, 'paused', 100), f(1, 'taken', 90), f(2, 'paused', 90), f(3, 'paused', 190, 200)]), [1])
	assert.deepEqual(ps([f(1, 'paused', 50), f(2, 'paused', 80)]), [])
})

test('tasa propia: con pocas operaciones se va a 72 h o a una semana, y con menos de 3 no hay', async () => {
	const s = setup()
	for (const h of [1, 30, 40, 50, 60]) s.op('ZELLE', h, 1.03)
	for (const h of [1, 100, 150]) s.op('PIX', h, 5.6)
	s.op('PAYPAL', 1, 1)
	const r = await ownRates(s.d1, ['ZELLE', 'PIX', 'PAYPAL'], NOW)
	assert.deepEqual([r.get('ZELLE')?.window_hours, r.get('PIX')?.window_hours, r.has('PAYPAL')], [72, 168, false])
})

test('tasa propia: un precio disparatado no mueve el promedio', () => {
	const r = rateOf([1000, 1010, 1020, 50_000].map((p) => ({ t: 0, p, side: 'sell' as const })), 24)!
	assert.equal(r.average, 1010)
	assert.equal(r.median, 1015)
})

test('tasa propia: manda la nuestra; si nos faltan muchas de las que cuenta QvaPay (feed caído), la suya', () => {
	const own = new Map([['BANK_CUP', rateOf(Array.from({ length: 60 }, () => ({ t: 0, p: 1250, side: 'sell' as const })), 24)!]])
	assert.equal(mergeRates(qp(80, 1171), own).BANK_CUP.median, 1250)
	assert.equal(mergeRates(qp(80, 1171), own).BANK_CUP.name, 'CUP')
	assert.equal(mergeRates(qp(600, 1171), own).BANK_CUP.median, 1171)
	assert.equal(mergeRates({}, own).BANK_CUP.median, 1250)
	assert.equal(trust(null, null), false)
	// Ventanas distintas: se compara por hora (6 en 24 h frente a 6 en 72 h)
	assert.equal(trust({ count: 6, window_hours: 72 }, { count: 6, window_hours: 24 }), false)
})

test('tasa propia: lo completado en 48 h trae todos los precios y la referencia de las últimas 24 h', async () => {
	const s = setup()
	for (let i = 0; i < 6; i++) s.op('BANK_CUP', 40, 1100), s.op('BANK_CUP', 4, 1300)
	const d = (await ownCompleted(s.d1, 'BANK_CUP', NOW))!
	assert.deepEqual([d.count, d.offers.length, d.window_hours, d.median_sell], [12, 12, 48, 1300])
	assert.equal(await ownCompleted(s.d1, 'PIX', NOW), null)
})

test('histórico: guarda la nuestra, y si falla QvaPay también; si no hay ninguna, avisa', async () => {
	const real = globalThis.fetch
	try {
		const s = setup()
		for (let i = 0; i < 50; i++) s.op('BANK_CUP', 5, 1250)
		globalThis.fetch = (async () => Response.json({ ...qp(80, 1171), ETECSA: { ...qp(9, 210).BANK_CUP } })) as typeof fetch
		await collect(s.d1, NOW)
		const get = (c: string) => (s.db.prepare('SELECT median, count FROM rates WHERE coin = ? ORDER BY t DESC').get(c) ?? null) as any
		assert.deepEqual({ ...get('BANK_CUP') }, { median: 1250, count: 50 })
		assert.equal(get('ETECSA').median, 210)
		globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch
		assert.equal(await collect(s.d1, NOW + 600_000), 1)
		await assert.rejects(collect(setup().d1, NOW), /503/)
	} finally {
		globalThis.fetch = real
	}
})

test('relé: las tasas públicas salen con la nuestra; lo demás y lo que lleva token, tal cual', async () => {
	const real = globalThis.fetch
	try {
		const s = setup()
		for (let i = 0; i < 50; i++) s.op('BANK_CUP', 5, 1250)
		globalThis.fetch = (async () => Response.json(qp(80, 1171))) as typeof fetch
		const over = (p: string, q: URLSearchParams, d: unknown) => ownPublic(s.d1, p, q, d, ['BANK_CUP'], NOW)
		const ask = async (path: string, headers = {}, fn = over) => (await relay(new Request(`https://x/qp${path}`, { headers }), new URL(`https://x/qp${path}`), undefined, undefined, fn)).json() as any
		assert.equal((await ask('/p2p/averages')).BANK_CUP.median, 1250)
		assert.equal((await ask('/p2p/completed_pairs_average?coin=BANK_CUP')).offers.length, 50)
		assert.equal((await ask('/p2p/averages', { Authorization: 'Bearer t' })).BANK_CUP.median, 1171)
		assert.equal((await ask('/p2p/averages', {}, async () => { throw new Error('D1') })).BANK_CUP.median, 1171)
	} finally {
		globalThis.fetch = real
	}
})
