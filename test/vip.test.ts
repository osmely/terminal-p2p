import assert from 'node:assert/strict'
import { test } from 'node:test'
import { takeProblem } from '../src/broker/routes.ts'

test('VIP: una oferta «solo VIP» le sirve a una cuenta VIP; a las demás no', () => {
	const o = { uuid: 'o1', coin: 'BANK_CUP', type: 'sell', status: 'open', only_vip: 1, User: { uuid: 'otro' }, amount: '10', receive: '11500' } as never
	assert.match(String(takeProblem(o, 10, 'buy', 'BANK_CUP', 1200, 'yo')), /pVip/)
	assert.doesNotMatch(String(takeProblem(o, 10, 'buy', 'BANK_CUP', 1200, 'yo', true)), /pVip/)
})
