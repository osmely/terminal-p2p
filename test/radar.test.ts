import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QvaPayClient } from '../src/qvapay/client.ts'
import type { ListParams } from '../src/qvapay/types.ts'
import { Market, type WatchedSide } from '../src/terminal/market.ts'

// El libro leído con una cuenta simulada: se apunta qué lado se pidió en cada paso
function setup() {
	const reads: string[] = []
	const client = {
		listOffers: async (p: ListParams) => {
			reads.push(`${p.coin}:${p.type === 'sell' ? 'ask' : 'bid'}`)
			return { current_page: 1, per_page: 50, total: 1, data: [{ uuid: `o-${p.coin}-${p.type}`, type: p.type, coin: p.coin, amount: '10', receive: p.type === 'sell' ? '4800' : '4700', status: 'open', User: { username: 'ana', rating_avg: 4.9, rating_count: 20, _count: { P2P: 30, P2P_Peer: 0 } } }] }
		},
	}
	const completed: string[] = []
	const publicClient = { averages: async () => ({}), completedRates: async (coin: string) => (completed.push(coin), null) }
	const market = new Market({
		publicClient: publicClient as unknown as QvaPayClient,
		readers: { get: async () => ({ sid: 's', client: client as unknown as QvaPayClient }), invalid: () => {} },
		historyStore: { load: async () => [], append: async () => {} },
	})
	return { market, reads, completed }
}

test('radar: sus lados se leen antes que el mercado que se mira, y cada lectura le llega', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:00:00Z') })
	const { market, reads } = setup()
	const got: WatchedSide[] = []
	market.touch('ETECSA')
	market.watch([{ tick: 'BANK_CUP', side: 'ask' }], (w) => got.push(w))
	assert.equal(market.watching(), true)
	await market.tick()
	assert.equal(reads[0], 'BANK_CUP:ask')
	assert.equal(got.length, 1)
	assert.deepEqual([got[0].tick, got[0].side, got[0].levels[0].price], ['BANK_CUP', 'ask', 480])
	// Recién leído: el siguiente paso es para el mercado que se mira (sus dos lados, la primera vez)
	t.mock.timers.tick(4000)
	await market.tick()
	assert.deepEqual(reads.slice(1), ['ETECSA:ask', 'ETECSA:bid'])
	// Pasados unos segundos, otra vez el del radar
	t.mock.timers.tick(5000)
	await market.tick()
	assert.equal(reads.at(-1), 'BANK_CUP:ask')
	assert.equal(got.length, 2)
})

test('radar: con nada más que mirar, los demás mercados siguen a su ritmo (uno por minuto), no a cada paso', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:00:00Z') })
	const { market, reads } = setup()
	market.watch([{ tick: 'BANK_CUP', side: 'bid' }], () => {})
	for (let i = 0; i < 8; i++) {
		await market.tick()
		t.mock.timers.tick(4000)
	}
	const others = reads.filter((r) => r !== 'BANK_CUP:bid')
	assert.equal(others.length, 1, reads.join(', '))
	assert.equal(market.nextDelayMs(), 4000)
	// Apagado: vuelve el ritmo lento y no avisa a nadie
	market.watch([], () => assert.fail('no debería avisar'))
	assert.equal(market.watching(), false)
	assert.equal(market.nextDelayMs(), 60_000)
})

test('lo que vigila el módulo Pro (radar y mantener tus ofertas las primeras): como mucho 6 lados, sin repetir ni mercados que no existen', () => {
	const { market } = setup()
	market.watch(
		[
			{ tick: 'BANK_CUP', side: 'ask' },
			{ tick: 'BANK_CUP', side: 'ask' },
			{ tick: 'NADA' as 'BANK_CUP', side: 'ask' },
			{ tick: 'ETECSA', side: 'bid' },
			{ tick: 'ZELLE', side: 'ask' },
			{ tick: 'CLASICA', side: 'bid' },
			{ tick: 'BANK_CUP', side: 'bid' },
			{ tick: 'BANK_MLC', side: 'ask' },
			{ tick: 'TROPIPAY', side: 'ask' },
		],
		() => {},
	)
	assert.deepEqual((market as unknown as { watched: unknown[] }).watched, [
		{ tick: 'BANK_CUP', side: 'ask' },
		{ tick: 'ETECSA', side: 'bid' },
		{ tick: 'ZELLE', side: 'ask' },
		{ tick: 'CLASICA', side: 'bid' },
		{ tick: 'BANK_CUP', side: 'bid' },
		{ tick: 'BANK_MLC', side: 'ask' },
	])
})

test('tiempo real (Pro): lo empujado por el servidor no se lee con el token y le llega al radar al momento', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:00:00Z') })
	const { market, reads } = setup()
	const got: WatchedSide[] = []
	market.watch([{ tick: 'BANK_CUP', side: 'ask' }], (w) => got.push(w))
	assert.deepEqual(market.wanted(), ['BANK_CUP'])
	market.setLiveCoins(['BANK_CUP'])
	const level = { uuid: 'x', price: 1040, usd: 20, kind: 'fixed', orderMin: null, orderMax: null, user: 'ana', ops: 40, rating: 4.9, kyc: true, vip: false, gold: false, vipOnly: false, requirements: null, requirementsMet: null, createdAt: Date.now(), updatedAt: Date.now(), promoted: false, outlier: false } as const
	market.setLive('BANK_CUP', 'ask', [level], 1)
	assert.equal(got.length, 1)
	assert.equal(got[0].levels[0].uuid, 'x')
	assert.equal(got[0].live, true)
	assert.equal(market.snapshot('BANK_CUP').realtime, true)
	// El radar ya no gasta lecturas de tu cuenta en ese mercado
	for (let i = 0; i < 3; i++) {
		await market.tick()
		t.mock.timers.tick(4000)
	}
	assert.ok(!reads.includes('BANK_CUP:ask'), reads.join(', '))
	// Se corta la conexión: vuelve a leerse con el token
	market.setLiveCoins([])
	t.mock.timers.tick(9000)
	await market.tick()
	assert.equal(reads.at(-1), 'BANK_CUP:ask')
	assert.equal(market.snapshot('BANK_CUP').realtime, false)
})

test('desde el servidor: la actividad del feed sustituye a la de comparar lecturas, y la lista de mercados va al día', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:00:00Z') })
	const { market } = setup()
	market.touch('BANK_CUP')
	assert.equal(market.snapshot('BANK_CUP').activitySource, 'book')
	market.setLiveCoins(['BANK_CUP'])
	market.setActivity('BANK_CUP', [{ t: Date.now(), kind: 'partial', side: 'ask', price: 1040, usd: 30, user: 'ana' }])
	const snap = market.snapshot('BANK_CUP')
	assert.deepEqual([snap.activitySource, snap.activity[0].kind, snap.activity[0].usd], ['feed', 'partial', 30])
	// Un mercado que no se mira: su mejor precio llega con la lista del servidor (saltando las solo-VIP)
	const lv = (price: number, vipOnly = false) => ({ uuid: String(price), price, usd: 10, kind: 'fixed', orderMin: null, orderMax: null, user: 'x', ops: 9, rating: 5, kyc: true, vip: false, gold: false, vipOnly, requirements: null, requirementsMet: null, createdAt: 0, updatedAt: 0, promoted: false, outlier: false }) as const
	market.setTop({ ZELLE: { ask: [lv(1.02, true), lv(1.03)], bid: [lv(0.99)] } })
	const z = market.overview().find((c) => c.tick === 'ZELLE')!
	assert.deepEqual([z.ask, z.bid], [1.03, 0.99])
})

test('un mercado que se empieza a mirar pide sus completadas en la primera pasada (la intención depende de ellas)', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:00:00Z') })
	const { market, completed } = setup()
	market.touch('ETECSA')
	assert.equal(market.snapshot('ETECSA').completedReady, false)
	await market.tick()
	assert.deepEqual(completed, ['ETECSA'])
	assert.equal(market.snapshot('ETECSA').completedReady, true)
})

test('radar: al encenderlo revisa lo que ya hay leyendo ahora con el token cada lado vigilado, también los que llegan del servidor', async () => {
	const { market, reads } = setup()
	const got: WatchedSide[] = []
	market.watch(
		[
			{ tick: 'BANK_CUP', side: 'ask' },
			{ tick: 'ETECSA', side: 'bid' },
		],
		(w) => got.push(w),
	)
	// BANK_CUP llega empujado por el servidor: aun así, la revisión del arranque lo lee con el token
	market.setLiveCoins(['BANK_CUP'])
	await market.scanWatched()
	assert.deepEqual(reads, ['BANK_CUP:ask', 'ETECSA:bid'])
	assert.deepEqual(
		got.map((w) => [w.tick, w.side, w.levels[0]?.uuid, w.error]),
		[
			['BANK_CUP', 'ask', 'o-BANK_CUP-sell', null],
			['ETECSA', 'bid', 'o-ETECSA-buy', null],
		],
	)
})

test('soltadas: al leer un lado con el token se conserva cuántas veces se soltó cada oferta (QvaPay no lo dice)', async () => {
	const { market } = setup()
	market.watch([{ tick: 'BANK_CUP', side: 'ask' }], () => {})
	market.setLiveCoins(['BANK_CUP'])
	await market.scanWatched()
	const l = market.snapshot('BANK_CUP').ask.levels[0]
	market.setLive('BANK_CUP', 'ask', [{ ...l, reopens: 4 }], 1)
	await market.scanWatched()
	assert.equal(market.snapshot('BANK_CUP').ask.levels[0].reopens, 4)
})
