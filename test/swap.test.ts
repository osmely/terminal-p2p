import assert from 'node:assert/strict'
import { test } from 'node:test'
import './i18n-es.ts'
import { Broker, bestSwap, dropOutliers, type AccountStore } from '../src/broker/routes.ts'
import type { QvaPayClient } from '../src/qvapay/client.ts'
import type { ListParams, P2POffer } from '../src/qvapay/types.ts'

// Sin la firma en el chat (sus saludos tienen su propia prueba al final): estas pruebas miran las llamadas exactas
const signBox = new Map<string, string>([['tp.chatSign', '0']])
;(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => signBox.get(k) ?? null }

const vip = (username: string) => ({ uuid: `u-${username}`, username, vip: true, golden_check: true, rating_avg: 4.9, rating_count: 100, _count: { P2P: 900, P2P_Peer: 100 } })

// QvaPay simulado con ofertas de compra de cuentas VIP en CUP Transferencia
function fakeQvaPay() {
	const calls: string[] = []
	const lists: ListParams[] = []
	const offers: Record<string, P2POffer> = {
		v1: { uuid: 'v1', type: 'buy', coin: 'BANK_CUP', amount: '4000', receive: '4064000', available_amount: '3919', order_min: '10', order_max: '4000', offer_kind: 'flexible', status: 'open', User: vip('lock') },
		v2: { uuid: 'v2', type: 'buy', coin: 'BANK_CUP', amount: '1100', receive: '1116500', available_amount: '1100', order_min: '5', order_max: '500', offer_kind: 'flexible', status: 'open', User: vip('azi') },
		v3: { uuid: 'v3', type: 'buy', coin: 'BANK_CUP', amount: '50', receive: '49500', status: 'open', User: vip('also') },
		// Solo VIP, requisitos que no cumples y un error de tipeo: fuera
		v4: { uuid: 'v4', type: 'buy', coin: 'BANK_CUP', amount: '100', receive: '103000', status: 'open', only_vip: true, User: vip('x') },
		v5: { uuid: 'v5', type: 'buy', coin: 'BANK_CUP', amount: '100', receive: '103000', status: 'open', requirements_met: false, User: vip('y') },
		v6: { uuid: 'v6', type: 'buy', coin: 'BANK_CUP', amount: '100', receive: '1010000', status: 'open', User: vip('typo') },
		// Ofertas de venta (para «Comprar»): de cualquier vendedor, VIP o no
		s1: { uuid: 's1', type: 'sell', coin: 'BANK_CUP', amount: '300', receive: '336000', available_amount: '300', order_min: '10', order_max: '300', offer_kind: 'flexible', status: 'open', User: { ...vip('ana'), vip: false, golden_check: false } },
		s2: { uuid: 's2', type: 'sell', coin: 'BANK_CUP', amount: '50', receive: '55500', status: 'open', User: vip('leo') },
		s3: { uuid: 's3', type: 'sell', coin: 'BANK_CUP', amount: '100', receive: '113000', status: 'open', User: vip('eva') },
		s4: { uuid: 's4', type: 'sell', coin: 'BANK_CUP', amount: '100', receive: '100000', status: 'open', only_vip: true, User: vip('solovip') },
		s5: { uuid: 's5', type: 'sell', coin: 'BANK_CUP', amount: '100', receive: '100000', status: 'open', User: { ...vip('yo'), uuid: 'me' } },
	}
	const client = {
		me: async () => ({ uuid: 'me', username: 'yo', balance: 300, kyc: true, golden_check: false, p2p_enabled: true }),
		listOffers: async (p: ListParams) => (lists.push(p), { current_page: 1, per_page: 30, total: 6, data: Object.values(offers).filter((o) => !p.type || o.type === p.type).map((o) => structuredClone(o)) }),
		getOffer: async (uuid: string) => structuredClone(offers[uuid]),
		applyOffer: async (uuid: string, amount?: number, meta?: unknown) => (calls.push(`apply:${uuid}:${amount}:${JSON.stringify(meta)}`), { order: 'o1' }),
		sendChat: async (uuid: string, message: string, order?: string) => void calls.push(`chat:${uuid}:${order}:${message}`),
		markReceived: async () => void calls.push('received'),
	}
	return { client: client as unknown as QvaPayClient, calls, lists, offers }
}

async function setup() {
	const fake = fakeQvaPay()
	const acc = { sid: 'sid1', me: await fake.client.me(), client: fake.client }
	const accounts = { get: async () => acc } as unknown as AccountStore
	const broker = new Broker({ accounts, market: { wake() {} }, dryRun: false })
	const call = async (method: string, path: string, body?: unknown) => {
		const res = (await broker.handle(
			new Request(`https://app.terminalp2p.com/api/broker${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Broker': '1' }, body: body === undefined ? undefined : JSON.stringify(body) }),
		))!
		return { status: res.status, body: await res.json() }
	}
	return { fake, get: (p: string) => call('GET', p), post: (p: string, b: unknown) => call('POST', p, b) }
}

test('Vender ya: ofertas de compra que puedes tomar (VIP o no), de mejor a peor precio', async () => {
	const { fake, get } = await setup()
	const { body } = await get('/swap/quote?coin=BANK_CUP&amount=200')
	assert.deepEqual(fake.lists[0], { type: 'buy', coin: 'BANK_CUP', orderBy: 'best_rate', orderType: 'desc', take: 30 })
	assert.deepEqual(
		body.offers.map((o: { offer: string; price: number }) => [o.offer, o.price]),
		[
			['v1', 1016],
			['v2', 1015],
			['v3', 990],
		],
	)
	assert.equal(body.best.offer, 'v1')
	// Lo que queda disponible limita el máximo por orden
	assert.equal(body.offers[0].orderMax, 3919)
	// Se reutiliza la lectura reciente; con fresh=1 se vuelve a pedir
	await get('/swap/quote?coin=BANK_CUP&amount=50')
	assert.equal(fake.lists.length, 1)
	await get('/swap/quote?coin=BANK_CUP&amount=50&fresh=1')
	assert.equal(fake.lists.length, 2)
	assert.equal((await get('/swap/quote?coin=NADA')).status, 400)
})

test('mejor oferta en la que cabe el monto', () => {
	const offers = [
		{ offer: 'a', price: 1016, usd: 300, kind: 'flexible' as const, orderMin: 100, orderMax: 300 },
		{ offer: 'b', price: 1010, usd: 50, kind: 'fixed' as const, orderMin: null, orderMax: null },
		{ offer: 'c', price: 1000, usd: 900, kind: 'flexible' as const, orderMin: 5, orderMax: 900 },
	]
	assert.equal(bestSwap(offers, 200)?.offer, 'a')
	// Las fijas se toman enteras
	assert.equal(bestSwap(offers, 50)?.offer, 'b')
	assert.equal(bestSwap(offers, 40)?.offer, 'c')
	assert.equal(bestSwap(offers, 5000), null)
	assert.equal(bestSwap(offers, 0), null)
	assert.deepEqual(
		dropOutliers([{ price: 1000 }, { price: 1010 }, { price: 10100 }, { price: 990 }]).map((o) => o.price),
		[1000, 1010, 990],
	)
})

test('Vender ya: toma la oferta, manda tus datos por el chat y nunca libera', async () => {
	const { fake, post } = await setup()
	const details = [{ name: 'card', label: 'Tarjeta', value: '9200 0000 1111 2222' }]
	const r = await post('/swap', { offer: 'v1', amount: 200, minPrice: 1016, details })
	assert.equal(r.status, 200)
	assert.deepEqual([r.body.offer, r.body.order, r.body.chatSent], ['v1', 'o1', true])
	assert.equal(fake.calls[0], `apply:v1:200:${JSON.stringify({ coin: 'BANK_CUP', side: 'buy', usd: 200, via: 'swap' })}`)
	assert.match(fake.calls[1], /^chat:v1:o1:.*Tarjeta: 9200 0000 1111 2222/s)
	assert.ok(!fake.calls.includes('received'))
})

test('Vender ya: no vende si el precio bajó, si no cabe el monto o si es solo para VIP', async () => {
	const { fake, post } = await setup()
	const details = [{ label: 'Tarjeta', value: '9200' }]
	fake.offers.v1.receive = '4000000' // ahora paga 1.000
	const lower = await post('/swap', { offer: 'v1', amount: 200, minPrice: 1016, details })
	assert.equal(lower.status, 409)
	assert.match(lower.body.error, /bajó/)
	assert.equal((await post('/swap', { offer: 'v2', amount: 600, minPrice: 1015, details })).status, 409)
	// La fija se toma entera
	assert.equal((await post('/swap', { offer: 'v3', amount: 20, minPrice: 990, details })).status, 409)
	assert.equal((await post('/swap', { offer: 'v2', amount: 100, minPrice: 1015, details: [] })).status, 400)
	// Más de lo que tienes (300 USD)
	const over = await post('/swap', { offer: 'v1', amount: 400, minPrice: 1000, details })
	assert.equal(over.status, 400)
	assert.match(over.body.error, /saldo/)
	assert.equal((await post('/swap', { offer: 'v4', amount: 100, minPrice: 1000, details })).status, 400)
	fake.offers.v3.status = 'processing'
	assert.equal((await post('/swap', { offer: 'v3', amount: 50, minPrice: 990, details })).status, 409)
	assert.deepEqual(fake.calls, [])
})

// QvaPay simulado para la orden inteligente: ventas que se pueden comprar y una compra que se puede vender
function smartQvaPay(failApply?: string, failCreate = false) {
	const calls: string[] = []
	const created: unknown[] = []
	// Las lecturas del detalle, aparte (los tests de antes solo miran las escrituras)
	const gets: string[] = []
	let applyWait = 0
	let applyUsed = 0
	// Como el detalle real de QvaPay: el dueño viene sin su historial (operaciones y ★ solo salen en el listado)
	const seller = (u: string) => ({ uuid: `u-${u}`, username: u, kyc: true, vip: false })
	const offers: Record<string, P2POffer> = {
		s1: { uuid: 's1', type: 'sell', coin: 'BANK_CUP', amount: '20', receive: '20960', status: 'open', User: seller('ana'), details: [{ name: 'Tarjeta', value: '9200 2222' }], payment_window_expires_at: '2026-10-25T03:30:00Z' },
		s2: { uuid: 's2', type: 'sell', coin: 'BANK_CUP', amount: '100', receive: '105000', available_amount: '70', order_min: '10', order_max: '70', offer_kind: 'flexible', status: 'open', User: seller('leo') },
		b1: { uuid: 'b1', type: 'buy', coin: 'BANK_CUP', amount: '50', receive: '52000', status: 'open', User: seller('eva') },
		b2: { uuid: 'b2', type: 'buy', coin: 'BANK_CUP', amount: '30', receive: '31200', status: 'open', User: seller('max') },
	}
	const client = {
		me: async () => ({ uuid: 'me', username: 'yo', balance: 300, kyc: true, golden_check: false, p2p_enabled: true }),
		getOffer: async (uuid: string) => {
			gets.push(uuid)
			if (!offers[uuid]) throw new Error('404')
			return structuredClone(offers[uuid])
		},
		applyOffer: async (uuid: string, amount?: number) => {
			calls.push(`apply:${uuid}:${amount}`)
			if (uuid === failApply) throw new Error('Esta oferta ya fue tomada')
			// Como en QvaPay: la fija pasa a en proceso contigo de contraparte; en la por rango nace tu orden
			const o = offers[uuid]
			if (o.offer_kind === 'flexible') o.Orders = [...(o.Orders ?? []), { uuid: `ord-${uuid}`, amount: String(amount), receive: '0', status: 'processing', created_at: new Date().toISOString(), Taker: { uuid: 'me', username: 'yo' } }]
			else Object.assign(o, { status: 'processing', Peer: { uuid: 'me', username: 'yo' } })
			return { order: o.offer_kind === 'flexible' ? `ord-${uuid}` : null }
		},
		cancelOrder: async (uuid: string, order?: string) => (calls.push(`cancel:${uuid}:${order}`), { message: 'P2P cancelada' }),
		createOffer: async (body: { amount: number }) => {
			calls.push(`create:${body.amount}`)
			created.push(body)
			if (failCreate) throw new Error('Datos inválidos')
			return { p2p: { uuid: 'nueva' } }
		},
		sendChat: async (uuid: string, message: string) => void calls.push(`chat:${uuid}:${message}`),
		editOffer: async (uuid: string, body: unknown) => void calls.push(`edit:${uuid}:${JSON.stringify(body)}`),
		waitMs: () => applyWait,
		used: () => applyUsed,
	}
	return { client: client as unknown as QvaPayClient, calls, offers, created, gets, setApplyWait: (ms: number) => void (applyWait = ms), setApplyUsed: (n: number) => void (applyUsed = n) }
}

async function smartSetup(failApply?: string, failCreate = false) {
	const fake = smartQvaPay(failApply, failCreate)
	const acc = { sid: 'sid1', me: await fake.client.me(), client: fake.client }
	const broker = new Broker({ accounts: { get: async () => acc } as unknown as AccountStore, market: { wake() {} }, dryRun: false })
	const to = (path: string) => async (body: unknown) => {
		const res = (await broker.handle(new Request(`https://app.terminalp2p.com/api/broker${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Broker': '1' }, body: JSON.stringify(body) })))!
		return res.json()
	}
	return { fake, post: to('/smart') }
}

const rest = { amount: 210, price: 1050, kind: 'fixed', details: [{ name: 'Tarjeta', value: '9200' }] }
const buyOrder = { side: 'buy', coin: 'BANK_CUP', price: 1050, takes: [{ offer: 's1', amount: 20 }, { offer: 's2', amount: 70 }], offer: rest }
const statuses = (r: { steps: { status: string }[] }) => r.steps.map((s) => s.status)
const noCancels = (calls: string[]) => assert.ok(!calls.some((c) => c.startsWith('cancel')), `se canceló algo: ${calls.join(', ')}`)

test('orden inteligente: toma las dos y publica el resto, con la lista de pagos', async () => {
	const { fake, post } = await smartSetup()
	const r = await post(buyOrder)
	assert.equal(r.ok, true)
	assert.deepEqual(fake.calls, ['apply:s1:undefined', 'apply:s2:70', 'create:210'])
	assert.deepEqual([r.published, r.rest], ['nueva', 210])
	assert.deepEqual(statuses(r), ['taken', 'taken'])
	assert.deepEqual(r.steps[0].pay, { details: [{ name: 'Tarjeta', value: '9200 2222' }], expiresAt: '2026-10-25T03:30:00Z', coinAmount: 20960 })
	assert.equal(r.steps[1].pay.coinAmount, 73500)
})

test('orden inteligente: una oferta que cambió se salta y su parte se suma a lo que publicas', async () => {
	const { fake, post } = await smartSetup()
	fake.offers.s2.receive = '107000' // ahora 1070 por USD: ya no cruza con tu 1050
	const r = await post(buyOrder)
	assert.equal(r.ok, true)
	assert.deepEqual(statuses(r), ['taken', 'skipped'])
	assert.match(r.steps[1].error, /cambió de precio/)
	assert.deepEqual(fake.calls, ['apply:s1:undefined', 'create:280'])
	// Igual con una cuenta sin historial o una oferta que ya no existe
	const { fake: f2, post: p2 } = await smartSetup()
	f2.offers.s1.User = { uuid: 'u-nuevo', username: 'nuevo', rating_count: 0, _count: { P2P: 1, P2P_Peer: 0 } }
	delete f2.offers.s2
	const r2 = await p2(buyOrder)
	assert.deepEqual(statuses(r2), ['skipped', 'skipped'])
	assert.match(r2.steps[0].error, /poco historial/)
	assert.deepEqual(f2.calls, ['create:300'])
})

test('orden inteligente: si una toma falla, se sigue con lo demás y no se cancela nada', async () => {
	const { fake, post } = await smartSetup('s1')
	const r = await post(buyOrder)
	assert.deepEqual(statuses(r), ['failed', 'taken'])
	assert.deepEqual(fake.calls, ['apply:s1:undefined', 'apply:s2:70', 'create:230'])
	noCancels(fake.calls)
})

test('orden inteligente: si no se puede publicar el resto, las tomas siguen y se avisa', async () => {
	const { fake, post } = await smartSetup(undefined, true)
	const r = await post(buyOrder)
	assert.equal(r.ok, true)
	assert.deepEqual(statuses(r), ['taken', 'taken'])
	assert.equal(r.published, null)
	assert.equal(r.publishError, 'Datos inválidos')
	noCancels(fake.calls)
})

test('orden inteligente: un corte de red no esconde una toma hecha', async () => {
	const { fake, post } = await smartSetup()
	const realApply = fake.client.applyOffer.bind(fake.client)
	;(fake.client as unknown as { applyOffer: typeof realApply }).applyOffer = async (uuid, amount, meta) => {
		const r = await realApply(uuid, amount, meta)
		if (uuid === 's1') throw new TypeError('Failed to fetch')
		return r
	}
	const r = await post(buyOrder)
	assert.deepEqual(statuses(r), ['taken', 'taken'])
	assert.deepEqual(fake.calls, ['apply:s1:undefined', 'apply:s2:70', 'create:210'])
})

test('orden inteligente: si el dueño subió el precio justo antes, queda tomada y se avisa (sin cancelar)', async () => {
	const { fake, post } = await smartSetup()
	const realApply = fake.client.applyOffer.bind(fake.client)
	;(fake.client as unknown as { applyOffer: typeof realApply }).applyOffer = async (uuid, amount, meta) => {
		if (uuid === 's2') fake.offers.s2.receive = '108000'
		return realApply(uuid, amount, meta)
	}
	const r = await post(buyOrder)
	assert.deepEqual(statuses(r), ['taken', 'taken'])
	assert.match(r.notes[0], /@leo cambió el precio justo antes: compraste a 1,080, por encima de tu 1,050.*cancelarla en «Mis operaciones» sin disputa/)
	noCancels(fake.calls)
})

test('orden inteligente vendiendo: dos tomas, tus datos a cada comprador y nunca más que tu saldo', async () => {
	const { fake, post } = await smartSetup()
	const details = [{ label: 'Tarjeta', value: '9200 1111' }]
	const sell = { side: 'sell', coin: 'BANK_CUP', price: 1040, takes: [{ offer: 'b1', amount: 50 }, { offer: 'b2', amount: 30 }], offer: { ...rest, amount: 20 }, details }
	const poor = await post({ ...sell, offer: { ...rest, amount: 230 } })
	assert.equal(poor.nothingDone, true)
	assert.match(poor.error, /necesitas 310 QUSD/)
	assert.equal(fake.calls.length, 0)
	const r = await post(sell)
	assert.deepEqual(statuses(r), ['taken', 'taken'])
	assert.equal(r.chatSent, true)
	assert.equal(fake.calls[0], 'apply:b1:undefined')
	assert.match(fake.calls[1], /^chat:b1:Hola\. Vendo 50 QUSD[\s\S]*Tarjeta: 9200 1111/)
	assert.match(fake.calls[3], /^chat:b2:Hola\. Vendo 30 QUSD/)
	assert.equal(fake.calls[4], 'create:20')
	noCancels(fake.calls)
})

test('orden inteligente: el resto se publica siempre entero, aunque se pida por partes', async () => {
	const { fake, post } = await smartSetup()
	await post({ ...buyOrder, offer: { ...rest, kind: 'flexible', orderMin: 10, orderMax: 100 } })
	const body = fake.created[0] as Record<string, unknown>
	assert.equal(body.amount, 210)
	assert.equal(body.offer_kind, undefined)
	assert.equal(body.order_min, undefined)
	// Pública salvo que se pida privada
	assert.equal(body.private, 0)
})

// Radar de Pro: una toma suelta, con las mismas comprobaciones que la orden inteligente y sin publicar nada
async function radarSetup() {
	const s = await smartSetup()
	const broker = new Broker({ accounts: { get: async () => ({ sid: 'sid1', me: await s.fake.client.me(), client: s.fake.client }) } as unknown as AccountStore, market: { wake() {} }, dryRun: false })
	const post = async (body: unknown) => {
		const res = (await broker.handle(new Request('https://app.terminalp2p.com/api/broker/radar/take', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Broker': '1' }, body: JSON.stringify(body) })))!
		return { status: res.status, body: await res.json() }
	}
	return { fake: s.fake, post }
}

test('radar: toma la oferta que cumplió la regla y devuelve a quién pagar, sin publicar nada', async () => {
	const { fake, post } = await radarSetup()
	const r = (await post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050 })).body
	assert.equal(r.ok, true)
	assert.equal(r.step.status, 'taken')
	assert.equal(r.step.order, 'ord-s2')
	assert.equal(r.step.pay.coinAmount, 52500)
	assert.deepEqual(fake.calls, ['apply:s2:50'])
})

test('radar: si la oferta cambió de precio o su dueño no tiene historial, no se toma', async () => {
	const { fake, post } = await radarSetup()
	fake.offers.s1.receive = '21400' // 1070 por USD: ya no llega a tu 1050
	const r = (await post({ offer: 's1', amount: 20, side: 'buy', coin: 'BANK_CUP', price: 1050 })).body
	assert.deepEqual([r.ok, r.step.status], [false, 'skipped'])
	assert.match(r.step.error, /cambió de precio/)
	fake.offers.s2.User = { uuid: 'u-nuevo', username: 'nuevo', rating_count: 0, _count: { P2P: 2, P2P_Peer: 0 } }
	const r2 = (await post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050 })).body
	assert.match(r2.step.error, /poco historial/)
	assert.deepEqual(fake.calls, [])
})

test('radar vendiendo: pide tus datos, nunca más que tu saldo y se los manda al comprador', async () => {
	const { fake, post } = await radarSetup()
	const sell = { offer: 'b1', amount: 50, side: 'sell', coin: 'BANK_CUP', price: 1040 }
	assert.equal((await post(sell)).status, 400)
	const details = [{ label: 'Tarjeta', value: '9200 1111' }]
	const poor = (await post({ ...sell, amount: 400, details })).body
	assert.equal(poor.ok, false)
	assert.match(poor.error, /necesitas 400 QUSD/)
	const r = (await post({ ...sell, details })).body
	assert.deepEqual([r.ok, r.chatSent], [true, true])
	assert.equal(fake.calls[0], 'apply:b1:undefined')
	assert.match(fake.calls[1], /^chat:b1:Hola\. Vendo 50 QUSD[\s\S]*Tarjeta: 9200 1111/)
	noCancels(fake.calls)
})

test('radar vendiendo «Sin datos de cobro»: toma igual y el chat solo lleva la firma del terminal', async () => {
	const body = { offer: 'b1', amount: 50, side: 'sell', coin: 'BANK_CUP', price: 1040, details: [], noDetails: true }
	signBox.delete('tp.chatSign')
	try {
		const { fake, post } = await radarSetup()
		const r = (await post(body)).body
		assert.deepEqual([r.ok, r.chatSent], [true, true])
		assert.equal(fake.calls[1], 'chat:b1:⚡ Opero con terminalp2p.com')
		noCancels(fake.calls)
	} finally {
		signBox.set('tp.chatSign', '0')
	}
	// Sin firma no se manda nada por el chat
	const { fake, post } = await radarSetup()
	assert.equal((await post(body)).body.ok, true)
	assert.equal(fake.calls.filter((c) => c.startsWith('chat:')).length, 0)
})

test('radar: con la cuenta restringida en el terminal, la toma falla con su código para que el radar se apague', async () => {
	const { QvaPayError } = await import('../src/qvapay/client.ts')
	const { fake, post } = await radarSetup()
	const msg = 'Tu cuenta tiene limitado el uso de Terminal P2P: desde aquí no puedes publicar, tomar ni editar ofertas.'
	;(fake.client as unknown as { applyOffer: () => Promise<never> }).applyOffer = async () => {
		throw new QvaPayError(403, msg, 'TP_ACCOUNT_RESTRICTED', { error: msg, code: 'TP_ACCOUNT_RESTRICTED' })
	}
	const r = (await post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050 })).body
	assert.equal(r.ok, false)
	assert.deepEqual([r.step.status, r.step.code, r.step.error], ['failed', 'TP_ACCOUNT_RESTRICTED', msg])
})

test('radar comprando con el libro recién leído: toma sin la lectura previa y lo que esa lectura habría parado se avisa', async () => {
	const { fake, post } = await radarSetup()
	// Su dueño la subió a 1070 justo antes: sin la lectura previa se toma igual y se avisa (se puede cancelar sin disputa)
	fake.offers.s1.receive = '21400'
	const r = (await post({ offer: 's1', amount: 20, side: 'buy', coin: 'BANK_CUP', price: 1050, seen: Date.now() - 500, kind: 'fixed', user: 'ana' })).body
	assert.deepEqual([r.ok, r.fast, r.step.status], [true, true, 'taken'])
	assert.deepEqual(fake.gets, ['s1'], 'solo la lectura que confirma, después de tomarla')
	assert.deepEqual(fake.calls, ['apply:s1:undefined'])
	assert.ok(r.notes.some((n: string) => /cambió el precio justo antes/.test(n)))
	assert.equal(r.step.pay.coinAmount, 21400)
	// Con una lectura de hace más de 3 s, se comprueba antes como siempre
	const { fake: f2, post: p2 } = await radarSetup()
	f2.offers.s1.receive = '21400'
	const r2 = (await p2({ offer: 's1', amount: 20, side: 'buy', coin: 'BANK_CUP', price: 1050, seen: Date.now() - 5000, kind: 'fixed', user: 'ana' })).body
	assert.deepEqual([r2.fast, r2.step.status], [false, 'skipped'])
	assert.deepEqual(f2.calls, [])
})

test('radar rápido en una por rango: si QvaPay no da el número de orden, vale la tuya nueva', async () => {
	const { fake, post } = await radarSetup()
	const apply = fake.client.applyOffer.bind(fake.client)
	;(fake.client as unknown as { applyOffer: typeof apply }).applyOffer = async (u, a) => (await apply(u, a), { message: 'ok', order: null })
	const r = (await post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050, seen: Date.now(), kind: 'flexible', user: 'leo' })).body
	assert.deepEqual([r.ok, r.step.order], [true, 'ord-s2'])
	assert.deepEqual(fake.calls, ['apply:s2:50'])
})

test('radar: otra toma seguida solo si QvaPay deja tomar ya; vendiendo nunca se salta la comprobación', async () => {
	const { fake, post } = await radarSetup()
	fake.setApplyWait(40_000)
	const r = (await post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050, seen: Date.now(), kind: 'flexible', user: 'leo', noWait: true })).body
	assert.deepEqual([r.ok, r.busy], [false, true])
	assert.deepEqual(fake.calls, [])
	// Aunque QvaPay deje 4 al minuto, el radar no encadena otra a partir de 2; la que no va encadenada, sí
	fake.setApplyWait(0)
	fake.setApplyUsed(2)
	const take = (noWait: boolean) => post({ offer: 's2', amount: 50, side: 'buy', coin: 'BANK_CUP', price: 1050, seen: Date.now(), kind: 'flexible', user: 'leo', noWait })
	assert.equal((await take(true)).body.busy, true)
	assert.deepEqual(fake.calls, [])
	fake.setApplyUsed(1)
	assert.notEqual((await take(true)).body.busy, true)
	assert.deepEqual(fake.calls, ['apply:s2:50'])
	fake.calls.length = 0
	fake.setApplyUsed(0)
	// Vendiendo con el libro recién leído también se lee antes (saldo y oferta a la vez)
	fake.setApplyWait(0)
	fake.offers.b1.receive = '51000' // 1020: ya no llega a tu 1040
	const sell = (await post({ offer: 'b1', amount: 50, side: 'sell', coin: 'BANK_CUP', price: 1040, details: [{ label: 'Tarjeta', value: '9200' }], seen: Date.now(), kind: 'fixed', user: 'eva' })).body
	assert.deepEqual([sell.fast, sell.step.status], [false, 'skipped'])
	assert.deepEqual(fake.calls, [])
})

test('Comprar ya: la oferta de venta más barata en la que cabe el monto, de cualquier vendedor', async () => {
	const { fake, get } = await setup()
	const { body } = await get('/swap/quote?side=buy&coin=BANK_CUP&amount=50')
	assert.deepEqual(fake.lists[0], { type: 'sell', coin: 'BANK_CUP', orderBy: 'best_rate', orderType: 'asc', take: 30 })
	// Sin las solo-VIP ni las tuyas; de más barata a más cara
	assert.deepEqual(
		body.offers.map((o: { offer: string; price: number; vip: boolean }) => [o.offer, o.price, o.vip]),
		[
			['s2', 1110, true],
			['s1', 1120, false],
			['s3', 1130, true],
		],
	)
	assert.equal(body.best.offer, 's2')
	// 60 USD no caben en la fija de 50: la siguiente más barata
	assert.equal((await get('/swap/quote?side=buy&coin=BANK_CUP&amount=60')).body.best.offer, 's1')
	// Comprar y vender no comparten la lectura guardada
	assert.deepEqual((await get('/swap/quote?coin=BANK_CUP&amount=200')).body.best.offer, 'v1')
})

test('Comprar ya: toma la oferta de venta (sin chat ni saldo) y no compra si el precio subió o no cabe', async () => {
	const { fake, post } = await setup()
	fake.offers.s1.receive = '345000' // ahora a 1,150
	const up = await post('/swap/buy', { offer: 's1', amount: 60, maxPrice: 1120 })
	assert.deepEqual([up.status, /subió/.test(up.body.error)], [409, true])
	assert.equal((await post('/swap/buy', { offer: 's2', amount: 20, maxPrice: 1110 })).status, 409) // la fija, entera
	assert.equal((await post('/swap/buy', { offer: 'v1', amount: 20, maxPrice: 2000 })).status, 400) // es de compra
	assert.equal((await post('/swap/buy', { offer: 's4', amount: 100, maxPrice: 1000 })).status, 400) // solo VIP
	assert.equal((await post('/swap/buy', { offer: 's5', amount: 100, maxPrice: 1000 })).status, 400) // tuya
	assert.deepEqual(fake.calls, [])
	// Más de tu saldo (300 USD) da igual: compras, no gastas USD
	const r = await post('/swap/buy', { offer: 's1', amount: 280, maxPrice: 1150 })
	assert.deepEqual([r.status, r.body.offer, r.body.order], [200, 's1', 'o1'])
	assert.deepEqual(fake.calls, [`apply:s1:280:${JSON.stringify({ coin: 'BANK_CUP', side: 'sell', usd: 280, via: 'swap-buy' })}`])
})

test('Tomar desde el libro: no toma si el precio o el monto de una fija cambiaron en tu contra mientras decidías', async () => {
	const { fake, post } = await setup()
	// Comprando a 1,120: si sube a 1,150, no; si baja, sí
	fake.offers.s1.receive = '345000'
	const up = await post('/offer/apply', { offer: 's1', amount: 50, price: 1120 })
	assert.deepEqual([up.status, /cambió a 1,150/.test(up.body.error), up.body.fresh.price], [409, true, 1150])
	// Vendiendo a 1,015: si baja a 1,000, no
	fake.offers.v2.receive = '1100000'
	assert.equal((await post('/offer/apply', { offer: 'v2', amount: 100, price: 1015 })).status, 409)
	// Una fija que pasó de 50 a 500 USD: no se toma entera sin que la veas
	Object.assign(fake.offers.s2, { amount: '500', receive: '555000' })
	const big = await post('/offer/apply', { offer: 's2', price: 1110, usd: 50 })
	assert.deepEqual([big.status, big.body.fresh.usd], [409, 500])
	assert.deepEqual(fake.calls, [])
	// Igual o mejor que lo que viste: se toma (y sin precio, como antes)
	assert.equal((await post('/offer/apply', { offer: 's1', amount: 50, price: 1150 })).status, 200)
	assert.equal((await post('/offer/apply', { offer: 'v2', amount: 100, price: 1000 })).status, 200)
	assert.equal((await post('/offer/apply', { offer: 's2', price: 1110, usd: 500 })).status, 200)
	assert.equal(fake.calls.length, 3)
})

test('Vender ya: también a un comprador que no es VIP (y sigue sin liberar nada)', async () => {
	const { fake, post } = await setup()
	fake.offers.v2.User = { ...vip('azi'), vip: false }
	const r = await post('/swap', { offer: 'v2', amount: 100, minPrice: 1015, details: [{ label: 'Tarjeta', value: '9200' }] })
	assert.equal(r.status, 200)
	assert.ok(fake.calls[0].startsWith('apply:v2:100:'))
	assert.ok(!fake.calls.includes('received'))
})

test('firma en el chat: comprando saluda con la firma; vendiendo la firma va al final de tus datos', async () => {
	signBox.delete('tp.chatSign')
	try {
		const { fake, post } = await smartSetup()
		await post(buyOrder)
		// El saludo sale sin esperar (para no frenar la toma): se le da un momento
		await new Promise((r) => setTimeout(r, 10))
		const chats = fake.calls.filter((c) => c.startsWith('chat:'))
		assert.deepEqual(chats, ['chat:s1:Hola. Te compro 20 QUSD desde Terminal P2P. Te pago ahora mismo.\n⚡ Opero con terminalp2p.com', 'chat:s2:Hola. Te compro 70 QUSD desde Terminal P2P. Te pago ahora mismo.\n⚡ Opero con terminalp2p.com'])
	} finally {
		signBox.set('tp.chatSign', '0')
	}
})

test('calificar desde el terminal: la nota va con el comentario del terminal', async () => {
	const rates: unknown[] = []
	const client = { me: async () => ({ uuid: 'me', username: 'yo', balance: 100 }), rate: async (...a: unknown[]) => void rates.push(a) }
	const acc = { sid: 'sid1', me: await client.me(), client }
	const broker = new Broker({ accounts: { get: async () => acc } as unknown as AccountStore, market: { wake() {} }, dryRun: false })
	const res = (await broker.handle(new Request('https://app.terminalp2p.com/api/broker/trade/action', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Broker': '1' }, body: JSON.stringify({ action: 'rate', offer: 'of1', order: 'o1', rating: 5 }) })))!
	assert.equal(res.status, 200)
	assert.deepEqual(rates, [['of1', 'o1', 5, 'Calificado desde Terminal P2P - terminalp2p.com', false, 2]])
})
