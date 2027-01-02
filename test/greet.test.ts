// El saludo a quien toma tu oferta: una vez por trato, aunque haya varias pestañas o aparatos abiertos
import assert from 'node:assert/strict'
import { test } from 'node:test'
import './i18n-es.ts'
import { Broker, type AccountStore } from '../src/broker/routes.ts'
import type { QvaPayClient } from '../src/qvapay/client.ts'
import type { P2POffer } from '../src/qvapay/types.ts'

type Msg = { id: string; peer_id: string; message: string; image: null; created_at: string }
const me = { uuid: 'me', username: 'yo' }
const iso = (ago = 0) => new Date(Date.now() - ago).toISOString()
const pause = () => new Promise((r) => setTimeout(r, 30))

// El QvaPay que comparten todos los aparatos
function world() {
	const offers: Record<string, P2POffer> = {}
	const chats: Record<string, Msg[]> = {}
	const w = { offers, chats, failDetail: false, failChat: false }
	const client = {
		listOffers: async () => ({ current_page: 1, per_page: 50, total: 1, data: structuredClone(Object.values(offers).map(({ Orders, ...o }) => o)) }),
		getOffer: async (u: string) => {
			if (w.failDetail) throw new Error('429')
			return structuredClone(offers[u])
		},
		getChat: async (u: string, order?: string) => {
			if (w.failChat) throw new Error('sin chat')
			await new Promise((r) => setTimeout(r, 2))
			return structuredClone(chats[order ?? u] ?? [])
		},
		sendChat: async (u: string, message: string, order?: string) => {
			;(chats[order ?? u] ??= []).push({ id: String(Math.random()), peer_id: 'me', message, image: null, created_at: iso() })
		},
	}
	const fixed = (status: string, who?: string, ago = 0) =>
		(offers.f1 = { uuid: 'f1', type: 'sell', coin: 'BANK_CUP', offer_kind: 'fixed', amount: '20', receive: '27000', status, updated_at: iso(ago), User: me, ...(who ? { Peer: { uuid: who, username: who } } : {}) } as P2POffer)
	const range = (orders: string[]) =>
		(offers.r1 = { uuid: 'r1', type: 'sell', coin: 'BANK_CUP', offer_kind: 'flexible', amount: '100', available_amount: String(100 - 10 * orders.length), receive: '135000', status: 'open', updated_at: iso(), User: me, Orders: orders.map((x) => ({ uuid: x, amount: '10', receive: '13500', status: 'processing', created_at: iso(), Taker: { uuid: `t-${x}`, username: `t-${x}` } })) } as unknown as P2POffer)
	return Object.assign(w, { client: client as unknown as QvaPayClient, fixed, range, hellos: (k: string) => (chats[k] ?? []).filter((m) => m.peer_id === 'me' && m.message.includes('gracias por tomar')).length })
}
// Un navegador: su almacenamiento, que comparten sus pestañas
const device = () => new Map<string, string>([['tp.myOffers', '["f1","r1"]']])
function tab(w: ReturnType<typeof world>, disk: Map<string, string>) {
	const acc = { sid: 's', me, client: w.client }
	const broker = new Broker({ accounts: { get: async () => acc } as unknown as AccountStore, market: { wake() {} }, dryRun: false })
	return async () => {
		;(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) }
		const r = (await broker.handle(new Request('https://x.com/api/broker/trades', { headers: { Cookie: 'sid=s' } })))!
		assert.equal(r.status, 200)
		await pause()
	}
}

test('una pestaña: un saludo, y no se repite en las lecturas siguientes', async () => {
	const w = world()
	const read = tab(w, device())
	w.fixed('open')
	await read()
	w.fixed('processing', 'ana')
	for (let i = 0; i < 3; i++) await read()
	assert.equal(w.hellos('f1'), 1)
})

test('dos pestañas del mismo navegador a la vez: un saludo', async () => {
	const w = world()
	const disk = device()
	const [a, b] = [tab(w, disk), tab(w, disk)]
	w.range([])
	await a()
	await b()
	w.range(['o1'])
	await Promise.all([a(), b()])
	assert.equal(w.hellos('o1'), 1)
})

test('la computadora y el teléfono abiertos: el segundo ve el saludo en el chat y no lo repite', async () => {
	const w = world()
	const [pc, phone] = [tab(w, device()), tab(w, device())]
	w.fixed('open')
	w.range([])
	await pc()
	await phone()
	w.fixed('processing', 'ana')
	w.range(['o1'])
	await pc()
	await phone()
	assert.equal(w.hellos('f1'), 1)
	assert.equal(w.hellos('o1'), 1)
})

test('recargar (o abrir otro aparato) cuando la primera lectura no trae el detalle: no se vuelve a saludar', async () => {
	for (const same of [true, false]) {
		const w = world()
		const disk = device()
		const first = tab(w, disk)
		w.range([])
		await first()
		w.range(['o1'])
		await first()
		const again = tab(w, same ? disk : device())
		w.failDetail = true
		await again()
		w.failDetail = false
		await again()
		assert.equal(w.hellos('o1'), 1)
	}
})

test('otro trato sí lleva su saludo: otra parte de una por rango, y otra persona en una fija', async () => {
	const w = world()
	const read = tab(w, device())
	w.range([])
	w.fixed('open')
	await read()
	w.range(['o1'])
	w.fixed('processing', 'ana')
	await read()
	// Ana se fue hace rato: su saludo sigue en el chat de la oferta, pero es de otro trato
	for (const m of w.chats.f1) m.created_at = iso(40 * 60_000)
	w.fixed('open')
	await read()
	w.range(['o1', 'o2'])
	w.fixed('processing', 'luis')
	await read()
	assert.deepEqual([w.hellos('o1'), w.hellos('o2'), w.hellos('f1')], [1, 1, 2])
})

test('si el chat no se puede leer, no se saluda', async () => {
	const w = world()
	const read = tab(w, device())
	w.fixed('open')
	await read()
	w.failChat = true
	w.fixed('processing', 'ana')
	await read()
	assert.equal(w.hellos('f1'), 0)
})
