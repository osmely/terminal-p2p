import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tradeStats } from '../src/broker/stats.ts'
import type { HistoryRow } from '../src/broker/routes.ts'

const t = (o: Partial<HistoryRow>): HistoryRow => ({ id: Math.random().toString(), offer: 'o', order: null, at: '2026-10-20T10:00:00Z', coin: 'BANK_CUP', side: 'buy', offerType: 'sell', role: 'taker', usd: 10, coinAmount: 10_000, price: 1000, peer: 'ana', ...o })

test('estadísticas: completadas y canceladas, volumen por mes y mercado, precio medio y con quién operas', () => {
	const s = tradeStats([
		t({ usd: 10, coinAmount: 10_000 }),
		t({ usd: 30, coinAmount: 31_500, role: 'owner', peer: 'leo' }), // a 1050
		t({ side: 'sell', usd: 20, coinAmount: 21_000, at: '2026-09-02T10:00:00Z' }),
		t({ coin: 'ZELLE', usd: 50, coinAmount: 51.5, peer: 'leo' }),
	], 1)
	assert.deepEqual([s.completed, s.cancelled, s.asOwner, s.asTaker], [4, 1, 1, 3])
	assert.deepEqual([s.usdBought, s.usdSold], [90, 20])
	assert.deepEqual(s.months, [
		{ month: '2026-10', usdBought: 90, usdSold: 0, ops: 3 },
		{ month: '2026-09', usdBought: 0, usdSold: 20, ops: 1 },
	])
	const cup = s.markets.find((m) => m.coin === 'BANK_CUP')!
	assert.deepEqual([cup.ops, cup.usdBought, cup.usdSold, cup.avgBuy, cup.avgSell], [3, 40, 20, 1037.5, 1050]) // 41.500 / 40
	assert.equal(s.markets[0].coin, 'BANK_CUP')
	// Empatan en operaciones: primero quien más USD movió
	assert.deepEqual(s.peers, [{ username: 'leo', ops: 2, usd: 80 }, { username: 'ana', ops: 2, usd: 30 }])
	assert.equal(s.since, '2026-09-02T10:00:00Z')
})

test('estadísticas: el mes de cada operación es el de Cuba', () => {
	// 31 oct a las 21:00 de Cuba (1 nov 01:00 UTC): es de octubre
	const s = tradeStats([t({ at: '2026-11-01T01:00:00Z' }), t({ at: '2026-11-01T05:00:00Z' })], 0)
	assert.deepEqual(s.months.map((m) => [m.month, m.ops]), [['2026-11', 1], ['2026-10', 1]])
})
