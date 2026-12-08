import assert from 'node:assert/strict'
import { test } from 'node:test'
import { placeOf, toLevel } from '../src/terminal/market.ts'
import type { P2POffer } from '../src/qvapay/types.ts'

test('lugar del efectivo: provincia y municipio; si son iguales o falta el municipio, solo la provincia', () => {
	assert.deepEqual(placeOf({ province_code: 'LHA', province: 'La Habana', municipality: 'Playa' } as never), { prov: 'La Habana', muni: 'Playa' })
	assert.deepEqual(placeOf({ province: 'Holguín', municipality: 'Holguín' }), { prov: 'Holguín', muni: null })
	assert.deepEqual(placeOf({ province: 'La Habana', municipality: null }), { prov: 'La Habana', muni: null })
	assert.equal(placeOf(null), undefined)
	assert.equal(placeOf({ province: '  ', municipality: 'Playa' }), undefined)
})

test('el nivel del libro lleva el lugar solo si QvaPay lo dio', () => {
	const base = { uuid: 'u', type: 'sell', coin: 'CUPCASH', amount: '10', receive: '10000', status: 'open' } as P2POffer
	assert.deepEqual(toLevel({ ...base, place: 'Bauta, Artemisa', place_detail: { province: 'Artemisa', municipality: 'Bauta' } }, false, null).place, { prov: 'Artemisa', muni: 'Bauta' })
	assert.equal(toLevel(base, false, null).place, undefined)
})

test('datos de pago: la provincia va antes que el municipio', async () => {
	const { paymentDetails } = await import('../src/broker/trades.ts')
	assert.deepEqual(
		paymentDetails({ Dirección: 'Calle 1', Municipio: 'Bejucal', Provincia: 'Mayabeque' } as never).map((x) => x.name),
		['Dirección', 'Provincia', 'Municipio'],
	)
	assert.deepEqual(paymentDetails([{ name: 'Tarjeta', value: '9200' }] as never).map((x) => x.name), ['Tarjeta'])
})
