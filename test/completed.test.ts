import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DONE_BINS, summarizeDone } from '../worker/completed.ts'

test('operaciones: mediana, promedio, el 80 % del medio y barras por lado; lo de fuera se cuenta aparte', () => {
	const rows = [
		...[100, 101, 102, 103, 104].map((p) => ({ p, side: 'sell' })),
		...[99, 100, 101].map((p) => ({ p, side: 'buy' })),
		{ p: 200, side: 'sell' },
	]
	const d = summarizeDone(rows, 48)
	assert.equal(d.count, 9)
	assert.equal(d.median, 101)
	assert.equal(d.min, 99)
	assert.equal(d.max, 200)
	assert.equal(d.sell.count, 6)
	assert.equal(d.buy.count, 3)
	assert.equal(d.buy.median, 100)
	assert.equal(d.outside, 1)
	assert.equal(d.sell.bins.length, DONE_BINS)
	assert.equal(d.sell.bins.reduce((t, n) => t + n, 0) + d.buy.bins.reduce((t, n) => t + n, 0), 8)
	assert.equal(d.window_hours, 48)
})

test('operaciones: sin nada, todo vacío', () => {
	const d = summarizeDone([], 24)
	assert.equal(d.count, 0)
	assert.equal(d.median, null)
	assert.equal(d.sell.bins.every((n) => n === 0), true)
})
