// La tienda de recargas con un QvaPay de mentira: qué se vende, la oferta que publica, quién la toma, liberar, quejas
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { CreateOfferBody, P2POffer } from '../src/qvapay/types.ts'
import { adminAction, availability, cleanConfig, confirm, createOrder, DEFAULTS, followPrices, shopPhone, skymindRate, listPackages, loadConfig, qvapayPrices, orderOf, payOf, saveConfig, savePackage, tick, type ShopDeps, type ShopQp } from '../worker/shop.ts'

function memD1() {
	const db = new DatabaseSync(':memory:')
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	return { prepare: (sql: string) => stmt(sql) }
}

// QvaPay de mentira: la cuenta de la tienda (saldo), sus ofertas y las facturas
function fakeQp(balance = 100) {
	const offers = new Map<string, P2POffer>()
	const calls: string[] = []
	const created: CreateOfferBody[] = []
	const paid = new Set<string>()
	const store = { balance }
	let n = 0
	const qp: ShopQp = {
		me: async () => ({ uuid: 'tienda', username: 'tienda', balance: store.balance }),
		createOffer: async (b) => {
			if (store.balance < b.amount) throw new Error('400 BAD_REQUEST: Saldo insuficiente')
			store.balance -= b.amount
			created.push(b)
			const uuid = `of-${++n}`
			calls.push(`create ${uuid}`)
			offers.set(uuid, { uuid, type: b.type, coin: b.coin, amount: b.amount, receive: b.receive, status: 'open', offer_kind: 'fixed' } as P2POffer)
			return { p2p: { uuid } }
		},
		getOffer: async (u) => structuredClone(offers.get(u)!),
		cancelOrder: async (u) => {
			calls.push(`cancel ${u}`)
			offers.get(u)!.status = 'cancelled'
			return {}
		},
		markReceived: async (u) => {
			calls.push(`release ${u}`)
			offers.get(u)!.status = 'completed'
			return {}
		},
		getChat: async () => [],
	}
	const fetcher = (async (url: string, init: RequestInit) => {
		if (url.endsWith('/v2/create_invoice')) {
			const b = JSON.parse(String(init.body))
			calls.push(`invoice ${b.amount} ${b.webhook}`)
			return Response.json({ transaction_uuid: `inv-${b.remote_id}`, url: `https://qvapay.com/invoice/${b.remote_id}` })
		}
		const id = decodeURIComponent(url.split('/v2/transactions/')[1]).replace('inv-', '')
		return Response.json({ transaction: paid.has(id) ? { status: 'paid', amount: 99, remote_id: id, PaidBy: { username: 'cliente' } } : { status: 'pending' } })
	}) as typeof fetch
	// Alguien toma la oferta, la marca pagada o se va
	const take = (u: string, who = 'pepe') => Object.assign(offers.get(u)!, { status: 'processing', Peer: { uuid: `u-${who}`, username: who } })
	return { qp, calls, created, offers, paid, fetcher, store, take }
}

async function setup(balance = 100) {
	const db = memD1()
	const now = Date.now()
	const f = fakeQp(balance)
	const d: ShopDeps = { env: { DB: db as never, QVAPAY_APP_ID: 'app', QVAPAY_APP_SECRET: 'secret' }, qp: f.qp, fetcher: f.fetcher }
	await db.prepare('DELETE FROM shop_packages').run()
	await db.prepare("DELETE FROM sqlite_sequence WHERE name = 'shop_packages'").run()
	await saveConfig(db as never, { ...DEFAULTS, on: true, payRate: 280 }, now)
	await savePackage(db as never, { saldo: 5000, price_usd: 21.99 }, now)
	await savePackage(db as never, { saldo: 1000, price_usd: 4.49 }, now)
	return { db, d, f, now }
}
const P5000 = 1
const P1000 = 2

test('la configuración: requisitos que acepta QvaPay y lo que paga la tienda', () => {
	assert.equal(typeof cleanConfig({ minOps: '30' }, DEFAULTS), 'string')
	assert.equal(typeof cleanConfig({ payRate: '1000' }, DEFAULTS), 'string')
	const c = cleanConfig({ minOps: '50', minRating: '4', minDays: '0', payRate: '285' }, DEFAULTS)
	assert.deepEqual(c, { ...DEFAULTS, minOps: 50, minRating: 4, minDays: 0, payRate: 285 })
	assert.equal(typeof cleanConfig({ maxOffers: '0' }, DEFAULTS), 'string')
	// 5,000 a 280 de saldo por QUSD: 17.86 (redondeado arriba)
	assert.equal(payOf(5000, { ...DEFAULTS, payRate: 280 }), 17.86)
	// A 260 (menos saldo por QUSD que @skymind): 19.24
	assert.equal(payOf(5000, DEFAULTS), 19.24)
})

test('solo se vende lo que la tienda puede pagar', async () => {
	const { d, now } = await setup(10)
	const av = await availability(d, now, true)
	// Con 10 QUSD: el de 1,000 (3.58) sí, el de 5,000 (17.86) no
	assert.deepEqual(av.map((p) => [p.saldo, p.pay_qusd, p.available]), [[1000, 3.58, 1], [5000, 17.86, 0]])
	await assert.rejects(createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now), /agotó/)
	await assert.rejects(createOrder(d, P1000, '123', 'https://terminalp2p.com', now), /móvil cubano/)
})

test('un pedido de principio a fin: factura, pago, oferta con el número, la toman, la pagan, liberar a mano y confirmar', async () => {
	const { db, d, f, now } = await setup()
	const { id, key } = await createOrder(d, P5000, '5 222 3333', 'http://terminalp2p.com', now)
	assert.ok(f.calls.includes('invoice 21.99 https://terminalp2p.com/api/shop/webhook'))
	await tick(d, now + 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'pending')
	f.paid.add(id)
	await tick(d, now + 120_000)
	let o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'published')
	// La oferta: doy QUSD, pido saldo, con el número del cliente (8 dígitos), con requisitos, pública y fija
	assert.deepEqual(f.created[0], {
		type: 'sell',
		coin: 'ETECSA',
		amount: 17.86,
		receive: 5000,
		details: [{ name: 'Celular', value: '52223333' }],
		offer_kind: 'fixed',
		requirements: { min_completed: 25, min_rating: 4.5, min_account_days: 30 },
		private: 0,
		idempotency_key: `tp-${id}`,
	})
	f.take(o.offer!)
	await tick(d, now + 180_000)
	o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'taken')
	assert.equal(o.supplier, 'pepe')
	f.offers.get(o.offer!)!.status = 'paid'
	await tick(d, now + 240_000)
	assert.equal((await orderOf(db as never, id))!.status, 'supplier_paid')
	// Manual: no se libera solo
	await tick(d, now + 10 * 3600_000)
	assert.equal((await orderOf(db as never, id))!.status, 'supplier_paid')
	await adminAction(d, id, 'release', '', now)
	assert.ok(f.calls.includes(`release ${o.offer}`))
	await confirm(d, id, key, true, now)
	assert.equal((await orderOf(db as never, id))!.status, 'confirmed')
})

test('si quien la tomó se va sin pagar, vuelve a estar publicada', async () => {
	const { db, d, f, now } = await setup()
	const { id } = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	const offer = (await orderOf(db as never, id))!.offer!
	f.take(offer, 'tramposo')
	await tick(d, now + 60_000)
	Object.assign(f.offers.get(offer)!, { status: 'open', Peer: null })
	await tick(d, now + 120_000)
	const o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'published')
	assert.equal(o.tried, 'tramposo')
})

test('si nadie la toma a tiempo, se quita y queda para devolver; y se puede publicar otra vez', async () => {
	const { db, d, f, now } = await setup()
	const { id } = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	const offer = (await orderOf(db as never, id))!.offer!
	await tick(d, now + 31 * 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'refund')
	assert.ok(f.calls.includes(`cancel ${offer}`))
	await adminAction(d, id, 'retry', '', now + 32 * 60_000)
	const o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'published')
	assert.notEqual(o.offer, offer)
})

test('sin saldo en la tienda al publicar: el pedido espera y se avisa una sola vez', async () => {
	const { db, d, f, now } = await setup()
	const { id } = await createOrder(d, P5000, '52223333', 'https://terminalp2p.com', now)
	f.store.balance = 1
	f.paid.add(id)
	await tick(d, now)
	await tick(d, now + 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'paid')
	const warned = (await db.prepare("SELECT COUNT(*) AS n FROM shop_events WHERE order_id = ? AND kind = 'no-balance'").bind(id).first()) as { n: number }
	assert.equal(warned.n, 1)
	// Con saldo, se publica
	f.store.balance = 50
	await tick(d, now + 120_000)
	assert.equal((await orderOf(db as never, id))!.status, 'published')
})

test('nunca se cancela con alguien dentro (abriría una disputa); publicada sí', async () => {
	const { db, d, f, now } = await setup()
	const one = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	const two = await createOrder(d, P1000, '52224444', 'https://terminalp2p.com', now)
	f.paid.add(one.id)
	f.paid.add(two.id)
	await tick(d, now)
	f.take((await orderOf(db as never, one.id))!.offer!)
	await tick(d, now + 60_000)
	await assert.rejects(adminAction(d, one.id, 'cancel', '', now), /tomó/)
	await adminAction(d, two.id, 'cancel', '', now)
	assert.equal((await orderOf(db as never, two.id))!.status, 'refund')
})

test('modo automático: libera al confirmar el cliente o al pasar el tiempo; con queja, no', async () => {
	const { db, d, f, now } = await setup()
	await saveConfig(db as never, { ...(await loadConfig(db as never)), release: 'auto', autoReleaseMin: 5, maxOffers: 5 }, now)
	const a = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	const b = await createOrder(d, P1000, '52224444', 'https://terminalp2p.com', now)
	const c = await createOrder(d, P1000, '52225555', 'https://terminalp2p.com', now)
	for (const x of [a, b, c]) f.paid.add(x.id)
	await tick(d, now)
	for (const x of [a, b, c]) {
		const off = (await orderOf(db as never, x.id))!.offer!
		f.take(off)
		f.offers.get(off)!.status = 'paid'
	}
	await tick(d, now + 60_000)
	await confirm(d, a.id, a.key, true, now + 70_000)
	await confirm(d, c.id, c.key, false, now + 70_000)
	await tick(d, now + 60_000 + 6 * 60_000)
	assert.equal((await orderOf(db as never, a.id))!.status, 'confirmed')
	assert.equal((await orderOf(db as never, b.id))!.status, 'released')
	assert.equal((await orderOf(db as never, c.id))!.status, 'complaint')
})

test('cola: no más ofertas a la vez de las que caben en la cuenta, y por orden', async () => {
	const { db, d, f, now } = await setup()
	await saveConfig(db as never, { ...(await loadConfig(db as never)), maxOffers: 2 }, now)
	const ids: string[] = []
	for (let i = 0; i < 3; i++) {
		const { id } = await createOrder(d, P1000, `5222333${i}`, 'https://terminalp2p.com', now)
		ids.push(id)
		f.paid.add(id)
	}
	await tick(d, now)
	const st = async () => Promise.all(ids.map(async (id) => (await orderOf(db as never, id))!.status))
	assert.deepEqual(await st(), ['published', 'published', 'paid'])
	// Se cierra una (la toman, la pagan, se libera): entra la de la cola
	const first = (await orderOf(db as never, ids[0]))!.offer!
	f.take(first)
	f.offers.get(first)!.status = 'paid'
	await tick(d, now + 60_000)
	await adminAction(d, ids[0], 'release', '', now + 60_000)
	await tick(d, now + 120_000)
	assert.deepEqual(await st(), ['released', 'published', 'published'])
})

// El catálogo público de QvaPay para Cubacel, recortado: planes de saldo (P2P) y otros que no son saldo
const CATALOG = {
	offers: [
		{ name: 'NAUTA PLUS', sub_type: 'EXTERIOR', external: true, external_amount: 15, price: 8.59 },
		{ name: 'PLAN de SALDO', sub_type: 'P2P', external: false, external_amount: 500, price: 2.6 },
		{ name: 'PLAN de SALDO', sub_type: 'P2P', external: false, external_amount: 1000, price: 5.1 },
		{ name: 'PLAN de SALDO', sub_type: 'P2P', external: false, external_amount: 5000, price: 25 },
	],
}
const catalogFetch = (body: unknown, ok = true) => (async () => (ok ? Response.json(body) : new Response('no', { status: 503 }))) as unknown as typeof fetch

test('precios de QvaPay: solo los planes de saldo, por cantidad de saldo', async () => {
	const m = await qvapayPrices(catalogFetch(CATALOG))
	assert.deepEqual([...m!.entries()], [[500, 2.6], [1000, 5.1], [5000, 25]])
	assert.equal(await qvapayPrices(catalogFetch(null, false)), null)
	assert.equal(await qvapayPrices(catalogFetch({ offers: [] })), null)
})

test('seguir a QvaPay: su precio menos el descuento, nunca por debajo del mínimo, lo que ella no tiene queda a mano, una vez por hora', async () => {
	const { db, d, now } = await setup()
	await savePackage(db as never, { saldo: 3000, price_usd: 12.99 }, now)
	d.fetcher = catalogFetch(CATALOG)
	const r = await followPrices(d, now)
	assert.equal(r?.changed, 2)
	const by = async () => Object.fromEntries((await listPackages(db as never, true)).map((p) => [p.saldo, [p.price_usd, p.ref_usd]]))
	assert.deepEqual(await by(), { 1000: [4.94, 5.1], 3000: [12.99, null], 5000: [24.25, 25] })
	// Antes de la hora no vuelve a leer
	d.fetcher = catalogFetch({ offers: [{ name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 1000, price: 9 }] })
	assert.equal(await followPrices(d, now + 60_000), null)
	// QvaPay baja tanto que perdería: se queda en lo que paga la tienda más el margen
	d.fetcher = catalogFetch({ offers: [{ name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 1000, price: 2 }] })
	await followPrices(d, now + 3_700_000)
	const cfg = await loadConfig(db as never)
	const floor = Math.ceil(payOf(1000, cfg) * (100 + cfg.minMarginPct) - 1e-6) / 100
	assert.deepEqual((await by())[1000], [floor, 2])
	// Apagado (y sin seguir a @skymind): no toca nada
	await saveConfig(db as never, { ...(await loadConfig(db as never)), follow: false, payFollow: false }, now)
	assert.equal(await followPrices(d, now + 9_000_000, true), null)
})

test('lo que paga la tienda sigue a @skymind: su mediana de las últimas 6 h menos payBelow; sin datos, queda', async () => {
	const { db, d, now } = await setup()
	d.fetcher = catalogFetch(CATALOG)
	const feed = (mins: number, user: string, amount: number, receive: number) =>
		db.prepare("INSERT INTO feed_log (t, rx, event, offer, coin, type, kind, status, amount, receive, username) VALUES (?, ?, 'created', ?, 'ETECSA', 'sell', 'fixed', 'open', ?, ?, ?)").bind(now - mins * 60_000, now - mins * 60_000, `o-${mins}-${user}`, amount, receive, user).run()
	// Con 2 ofertas no alcanza: queda lo de la configuración (280)
	await feed(10, 'skymind', 3.77, 1000)
	await feed(20, 'skymind', 1.89, 500)
	assert.equal(await skymindRate(db as never, now), null)
	await followPrices(d, now, true)
	assert.equal((await loadConfig(db as never)).payRate, 280)
	// Una tercera (y la de otro usuario y una vieja no cuentan): mediana 265.3, la tienda pide 260.3
	await feed(30, 'skymind', 7.54, 2000)
	await feed(5, 'otro', 1, 300)
	await feed(60 * 7, 'skymind', 1, 200)
	assert.equal(await skymindRate(db as never, now), 265.3)
	const r = await followPrices(d, now + 1, true)
	assert.deepEqual(r?.pay, { ref: 265.3, rate: 260.3 })
	const cfg = await loadConfig(db as never)
	assert.equal(cfg.payRate, 260.3)
	assert.equal(cfg.payRef, 265.3)
	// Apagado: no la toca
	await saveConfig(db as never, { ...cfg, payFollow: false, payRate: 270 }, now)
	await followPrices(d, now + 2, true)
	assert.equal((await loadConfig(db as never)).payRate, 270)
})

test('el móvil de la recarga: solo Cubacel (+53 5…, 8 cifras), escrito como sea', () => {
	for (const v of ['51234567', '5123 4567', '+53 5123 4567', '53 51234567', '0053-5123-4567', '(+53) 5123-4567', '+5351234567'])
		assert.equal(shopPhone(v), '+5351234567', v)
	for (const v of ['', '5123456', '512345678', '61234567', '71234567', '+1 5123 4567', '53 5123', 'abc', '+53 6123 4567', '535123456'])
		assert.equal(shopPhone(v), null, v)
})

test('si QvaPay la completa al momento (la vuelta no vio «pagado»), queda liberada y no se atasca en «tomada»', async () => {
	const { db, d, f, now } = await setup()
	const { id } = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	const offer = (await orderOf(db as never, id))!.offer!
	f.take(offer, 'plaga')
	;(f.offers.get(offer)!.Peer as { vip?: boolean }).vip = true
	await tick(d, now + 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'taken')
	const ev = (await db.prepare("SELECT text FROM shop_events WHERE order_id = ? AND kind = 'taken'").bind(id).first()) as { text: string }
	assert.match(ev.text, /VIP: QvaPay la libera sola/)
	f.offers.get(offer)!.status = 'completed'
	await tick(d, now + 120_000)
	const o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'released')
	assert.equal(o.supplier, 'plaga')
	// Nunca se pidió liberar desde la tienda
	assert.ok(!f.calls.some((c) => c.startsWith('release')))
})

test('la dirección de antes (/recargas) lleva a /compras con lo mismo detrás', async () => {
	const { shopPages } = await import('../worker/shop-web.ts')
	const go = async (path: string, method = 'GET') => {
		const url = new URL(`https://terminalp2p.com${path}`)
		return shopPages(new Request(url, { method }), url, {} as never)
	}
	const a = (await go('/recargas'))!
	assert.equal(a.status, 308)
	assert.equal(a.headers.get('Location'), 'https://terminalp2p.com/compras')
	const b = (await go('/recargas/p/sh-abcdefghij?k=xyz'))!
	assert.equal(b.headers.get('Location'), 'https://terminalp2p.com/compras/p/sh-abcdefghij?k=xyz')
	assert.equal((await go('/recargas/pedir', 'POST'))!.status, 308)
	assert.equal(await go('/otra'), null)
})

test('la tienda abre con el paquete que eligieron en la portada (si se puede comprar)', async () => {
	const { storeHtml } = await import('../worker/shop-web.ts')
	const packs = [
		{ id: 2, saldo: 500, price_usd: 2.52, available: 1 },
		{ id: 4, saldo: 2000, price_usd: 9.79, available: 1 },
		{ id: 6, saldo: 5000, price_usd: 24.25, available: 0 },
	]
	const checked = (html: string) => /id="pk(\d+)"[^>]*\bchecked\b/.exec(html)?.[1]
	assert.equal(checked(storeHtml(packs, 4)), '4')
	assert.match(storeHtml(packs, 4), /<button id="go" >Ir a pagar<\/button>/)
	// Agotado o que no existe: el primero que se puede comprar
	assert.equal(checked(storeHtml(packs, 6)), '2')
	assert.equal(checked(storeHtml(packs, 99)), '2')
	assert.equal(checked(storeHtml(packs)), '2')
})

test('en staging la oferta de la tienda sale privada (para probar sin que la tome nadie)', async () => {
	const { db, d, f, now } = await setup()
	d.env.STAGING = '1'
	const { id } = await createOrder(d, P1000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	assert.ok((await orderOf(db as never, id))!.offer)
	assert.equal(f.created.at(-1)!.private, 1)
})
