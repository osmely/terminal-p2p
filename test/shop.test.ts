// La tienda de recargas con un QvaPay de mentira: qué se vende, la oferta que publica, quién la toma, liberar, quejas
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { CreateOfferBody, P2POffer } from '../src/qvapay/types.ts'
import { adminAction, availability, checkUsdtPaid, cleanConfig, confirm, createOrder, declareHash, DEFAULTS, enforceFloors, floorOf, followPrices, shopPhone, skymindRate, listPackages, loadConfig, qvapayPrices, orderOf, payOf, saveConfig, savePackage, tick, watchTronDealer, type ShopDeps, type ShopQp } from '../worker/shop.ts'
import { shopUsdtWebhook } from '../worker/shop-web.ts'
import { usdtPrice, validSignature } from '../worker/trondealer.ts'
import { hex, hmac } from '../worker/crypto.ts'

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
	// TronDealer de mentira: una dirección por etiqueta y los pagos que «llegan» a cada una
	const td = {
		deposits: new Map<string, Record<string, unknown>[]>(),
		assigned: [] as string[],
		// Lo que TronDealer encuentra en la red al declarar un hash (dirección → pago)
		chain: new Map<string, Record<string, unknown>>(),
		client: { payout_method: 'qvapay', qvapay_account: 'osmelyf', webhook_url: 'https://terminalp2p.com/api/shop/usdt', is_active: true } as Record<string, unknown>,
	}
	const fetcher = (async (url: string, init: RequestInit) => {
		if (url.startsWith('https://www.trondealer.com/')) {
			if (url.endsWith('/clients/me')) return Response.json({ success: true, client: td.client })
			const b = init.body ? JSON.parse(String(init.body)) : {}
			if (url.endsWith('/wallets/check-hash')) {
				const found = td.chain.get(b.address)
				if (found) td.deposits.set(b.address, [...(td.deposits.get(b.address) ?? []), found])
				return Response.json({ success: true, credited: !!found, confirmations: found ? 20 : 0 })
			}
			if (url.endsWith('/wallets/assign')) {
				td.assigned.push(`${url.includes('/tron/') ? 'tron' : 'bsc'} ${b.label} ${b.single_use}`)
				const address = url.includes('/tron/') ? `T${'A'.repeat(23)}${b.label.slice(3)}` : `0x${'ab'.repeat(15)}0000000000`
				return Response.json({ success: true, wallet: { address, label: b.label, single_use: true } }, { status: 201 })
			}
			if (url.endsWith('/wallets/transactions')) return Response.json({ success: true, transactions: td.deposits.get(b.address) ?? [] })
		}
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
	return { qp, calls, created, offers, paid, fetcher, store, take, td }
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

test('seguir a QvaPay: su precio menos el descuento, nunca por debajo del mínimo; lo que ella no vende se apaga y lo nuevo se añade; una vez por hora', async () => {
	const { db, d, now } = await setup()
	await savePackage(db as never, { saldo: 3000, price_usd: 12.99 }, now)
	d.fetcher = catalogFetch(CATALOG)
	const r = await followPrices(d, now)
	assert.equal(r?.changed, 4)
	const by = async () => Object.fromEntries((await listPackages(db as never, true)).map((p) => [p.saldo, [p.price_usd, p.ref_usd, p.active]]))
	// El de 3,000 no lo vende QvaPay: se apaga (no hay paquetes a mano). El de 500 sí lo vende: se añade
	assert.deepEqual(await by(), { 500: [2.52, 2.6, 1], 1000: [4.94, 5.1, 1], 3000: [12.99, null, 0], 5000: [24.25, 25, 1] })
	// Antes de la hora no vuelve a leer
	d.fetcher = catalogFetch({ offers: [{ name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 1000, price: 9 }] })
	assert.equal(await followPrices(d, now + 60_000), null)
	// QvaPay baja tanto que perdería: se queda en lo que paga la tienda más el margen. Y QvaPay empieza a vender el de
	// 3,000: se enciende con su precio; deja de vender el de 5,000: se apaga
	d.fetcher = catalogFetch({ offers: [{ name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 1000, price: 2 }, { name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 3000, price: 16 }] })
	await followPrices(d, now + 3_700_000)
	const cfg = await loadConfig(db as never)
	const after = await by()
	assert.deepEqual(after[1000], [floorOf(1000, cfg), 2, 1])
	assert.deepEqual(after[3000], [Math.max(15.52, floorOf(3000, cfg)), 16, 1])
	assert.deepEqual(after[5000][2], 0)
	// Seguir a QvaPay no se puede apagar: no hay precios a mano
	await saveConfig(db as never, { ...(await loadConfig(db as never)), follow: false, payFollow: false }, now)
	assert.equal((await loadConfig(db as never)).follow, true)
})

test('un paquete nuevo en la tienda de QvaPay se añade solo, con su precio automático', async () => {
	const { db, d, now } = await setup()
	d.fetcher = catalogFetch({ offers: [...(CATALOG as { offers: unknown[] }).offers, { name: 'PLAN de SALDO', sub_type: 'P2P', external_amount: 360, price: 1.9 }] })
	await followPrices(d, now, true)
	const p = (await listPackages(db as never)).find((x) => x.saldo === 360)!
	const cfg = await loadConfig(db as never)
	assert.equal(p.price_usd, Math.max(1.84, floorOf(360, cfg)))
	assert.equal(p.ref_usd, 1.9)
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


// ── Pago con USDT (TronDealer) ────────────────────────────────────────

async function usdtSetup() {
	const x = await setup()
	Object.assign(x.d.env, { TRONDEALER_API_KEY: 'td_prueba', TRONDEALER_WEBHOOK_SECRET: 'secreto', TRONDEALER_QVAPAY_ACCOUNT: 'osmelyf' })
	await saveConfig(x.db as never, { ...(await loadConfig(x.db as never)), usdtTron: true, usdtMin: 10 }, x.now)
	return x
}
const tx = (id: string, amount: string, status = 'confirmed', asset = 'USDT') => ({ tx_id: id, event_index: 0, asset, amount, status, to_address: undefined })

test('USDT: el mismo precio que en USD; con la comisión de TronDealer encendida, 0.4 % (mínimo 0.30 bajo 10 USD)', () => {
	assert.equal(usdtPrice(21.99), 21.99)
	assert.equal(usdtPrice(21.99, true), 22.08)
	assert.equal(usdtPrice(4.49, true), 4.79)
	assert.equal(usdtPrice(100, true), 100.4)
})

test('USDT: el pedido pide una dirección de un solo uso con su id, en una red abierta y desde el mínimo', async () => {
	const { d, f, now } = await usdtSetup()
	await assert.rejects(createOrder(d, P1000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' }), /desde 10 USD/)
	await assert.rejects(createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'bsc' }), /no está disponible/, 'BSC cerrada')
	await assert.rejects(createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron', refundTo: '<script>' }), /usuario de QvaPay/)
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron', refundTo: '@cliente' })
	assert.deepEqual(f.td.assigned, [`tron ${r.id} true`])
	const o = (await orderOf(d.env.DB, r.id))!
	assert.equal(o.pay_method, 'usdt')
	assert.equal(o.pay_usdt, 21.99, 'sin recargo: lo mismo que en USD')
	assert.equal(o.invoice, null, 'sin factura de QvaPay')
	assert.equal(o.refund_to, '@cliente')
	assert.ok(!f.calls.some((c) => c.startsWith('invoice')))
})

test('USDT: solo cuenta lo confirmado; un pago repetido no suma dos veces; con el monto, se paga y se publica', async () => {
	const { d, f, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	const addr = (await orderOf(d.env.DB, r.id))!.pay_address!
	f.td.deposits.set(addr, [tx('aa', '21.99', 'detected')])
	await tick(d, now + 60_000)
	let o = (await orderOf(d.env.DB, r.id))!
	assert.equal(o.status, 'pending', 'visto, aún sin confirmar')
	assert.ok(o.seen_at)
	f.td.deposits.set(addr, [tx('aa', '20', 'confirmed'), tx('bb', '5', 'detected', 'TRX')])
	await checkUsdtPaid(d, o, now + 70_000)
	await checkUsdtPaid(d, (await orderOf(d.env.DB, r.id))!, now + 80_000)
	o = (await orderOf(d.env.DB, r.id))!
	assert.equal(o.got_usdt, 20, 'el mismo pago dos veces cuenta una; TRX no cuenta')
	assert.equal(o.status, 'pending', '20 de 21.99: falta')
	f.td.deposits.set(addr, [tx('aa', '20', 'confirmed'), tx('cc', '1.8', 'swept')])
	await tick(d, now + 90_000)
	o = (await orderOf(d.env.DB, r.id))!
	assert.equal(o.got_usdt, 21.8)
	assert.equal(o.status, 'published', '21.80 de 21.99 entra en la tolerancia (comisión del exchange): pagado y publicado')
	assert.equal(f.created.at(-1)?.receive, 5000)
})

test('USDT: vence con un pago incompleto → para devolver; sin pago → vence, y si paga tarde, se cumple', async () => {
	const { d, f, now } = await usdtSetup()
	const a = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	const b = await createOrder(d, P5000, '+53 5222 4444', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	f.td.deposits.set((await orderOf(d.env.DB, a.id))!.pay_address!, [tx('dd', '10')])
	await tick(d, now + 36 * 60_000)
	assert.equal((await orderOf(d.env.DB, a.id))!.status, 'refund')
	assert.equal((await orderOf(d.env.DB, b.id))!.status, 'expired')
	// Paga tarde: el aviso «confirmado» lo revive
	f.td.deposits.set((await orderOf(d.env.DB, b.id))!.pay_address!, [tx('ee', '21.99')])
	const ob = (await orderOf(d.env.DB, b.id))!
	assert.equal(await checkUsdtPaid(d, ob, now + 40 * 60_000), true)
	assert.equal((await orderOf(d.env.DB, b.id))!.status, 'paid')
})

test('USDT: el aviso de TronDealer solo vale firmado, y solo para la dirección del pedido', async () => {
	const { d, f, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	const addr = (await orderOf(d.env.DB, r.id))!.pay_address!
	f.td.deposits.set(addr, [tx('ff', '21.99')])
	const env = d.env as never
	const post = async (body: unknown, sig?: string) => {
		const raw = JSON.stringify(body)
		const s = sig ?? `sha256=${hex(await hmac('secreto', raw))}`
		const jobs: Promise<unknown>[] = []
		const realFetch = globalThis.fetch
		globalThis.fetch = f.fetcher
		try {
			const res = await shopUsdtWebhook(new Request('https://terminalp2p.com/api/shop/usdt', { method: 'POST', body: raw, headers: { 'x-signature-256': s } }), env, (p) => void jobs.push(p))
			await Promise.all(jobs)
			return res.status
		} finally {
			globalThis.fetch = realFetch
		}
	}
	assert.equal(await validSignature('secreto', 'x', `sha256=${hex(await hmac('secreto', 'x'))}`), true)
	assert.equal(await post({ event: 'transaction.confirmed', data: { wallet_label: r.id, to_address: addr } }, 'sha256=' + '0'.repeat(64)), 401)
	assert.equal((await orderOf(d.env.DB, r.id))!.status, 'pending', 'sin firma válida no se mira nada')
	assert.equal(await post({ event: 'transaction.confirmed', data: { wallet_label: r.id, to_address: 'TOtraDireccionQueNoEsDelPedido000' } }), 200)
	assert.equal((await orderOf(d.env.DB, r.id))!.status, 'pending', 'otra dirección: se ignora')
	assert.equal(await post({ event: 'transaction.confirmed', data: { wallet_label: r.id, to_address: addr } }), 200)
	assert.equal((await orderOf(d.env.DB, r.id))!.status, 'paid')
})


// ── Nunca a pérdida ───────────────────────────────────────────────────

test('si el saldo se encarece, ningún paquete se vende por debajo de lo que paga la tienda, y los de precio a mano suben solos', async () => {
	const { db, d, f, now } = await setup()
	// El saldo se encarece: la tienda paga 197.2 de saldo por QUSD (como en prod el 13 dic) y ya no sigue a @skymind
	await saveConfig(db as never, { ...(await loadConfig(db as never)), payRate: 197.2, payFollow: false }, now)
	const cfg = await loadConfig(db as never)
	// 5,000 a 21.99: cuesta 25.36 → no se vende; tampoco se puede pedir
	const av = await availability(d, now, true)
	assert.deepEqual(av.map((p) => [p.saldo, p.price_usd, p.pay_qusd, p.available]), [[1000, 4.49, 5.08, 0], [5000, 21.99, 25.36, 0]])
	await assert.rejects(createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now), /agotó/)
	// La vuelta de precios los sube al piso (costo + 5 %) aunque no pueda leer los precios de QvaPay
	f.fetcher = (async () => new Response('caído', { status: 503 })) as typeof fetch
	d.fetcher = f.fetcher
	await followPrices(d, now + 1, true)
	const after = await listPackages(db as never)
	assert.deepEqual(after.map((p) => [p.saldo, p.price_usd]), [[1000, floorOf(1000, cfg)], [5000, floorOf(5000, cfg)]])
	assert.equal(floorOf(5000, cfg), 26.63)
	assert.ok((await availability(d, now + 2, true)).every((p) => p.price_usd >= p.pay_qusd))
	// Una segunda vuelta no los toca ni avisa otra vez
	assert.equal(await enforceFloors(d, cfg, now + 3), 0)
})

test('un paquete no se guarda por debajo de su piso (lo que paga la tienda más el margen mínimo)', async () => {
	const { db, now } = await setup()
	const cfg = await loadConfig(db as never)
	await assert.rejects(savePackage(db as never, { saldo: 3000, price_usd: payOf(3000, cfg) }, now), /margen mínimo/)
	await savePackage(db as never, { saldo: 3000, price_usd: floorOf(3000, cfg) }, now)
	assert.ok((await listPackages(db as never)).some((p) => p.saldo === 3000))
})

test('USDT: la página del pedido trae el QR de la dirección (SVG hecho aquí, sin nada de fuera)', async () => {
	const { orderHtml } = await import('../worker/shop-web.ts')
	const { d, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	const o = (await orderOf(d.env.DB, r.id))!
	const html = orderHtml(o, r.key)
	assert.match(html, /aria-label="Código QR de la dirección"[^>]*><svg[^>]*viewBox/)
	assert.ok(html.includes(o.pay_address!), 'y la dirección escrita, para copiar')
	assert.ok(!/<img|https?:\/\/[^"]*qr/i.test(html), 'sin imágenes ni servicios de QR de fuera')
})


test('USDT: «pagué y no aparece»: el hash se declara a TronDealer y, con el pago completo, se cumple (también si había quedado para devolver)', async () => {
	const { d, f, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron', refundTo: 'cliente1' })
	const addr = (await orderOf(d.env.DB, r.id))!.pay_address!
	// Pagó 10 a tiempo; venció y quedó para devolver
	f.td.deposits.set(addr, [tx('a1', '10')])
	await tick(d, now + 36 * 60_000)
	assert.equal((await orderOf(d.env.DB, r.id))!.status, 'refund')
	// Mandó el resto en otra transacción, que TronDealer ya no mira sola: la declara
	const hash = 'b'.repeat(64)
	await assert.rejects(declareHash(d, r.id, 'otra-clave', hash, now), /No encuentro/)
	await assert.rejects(declareHash(d, r.id, r.key, '123', now), /64 letras/)
	f.td.chain.set(addr, tx(hash, '11.99'))
	const res = await declareHash(d, r.id, r.key, hash, now + 37 * 60_000)
	assert.deepEqual(res, { paid: true, seen: true })
	const o = (await orderOf(d.env.DB, r.id))!
	assert.equal(o.status, 'published', '10 + 11.99 = 21.99: pagado y publicado')
	assert.equal(o.got_usdt, 21.99)
	await assert.rejects(declareHash(d, r.id, r.key, hash, now + 38 * 60_000), /ya no espera un pago/)
})

test('USDT: «pagué y no aparece» tiene tope: uno cada 30 s', async () => {
	const { d, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	assert.deepEqual(await declareHash(d, r.id, r.key, 'c'.repeat(64), now), { paid: false, seen: false })
	await assert.rejects(declareHash(d, r.id, r.key, 'c'.repeat(64), now + 5_000), /Espera unos segundos/)
})

test('TronDealer vigilado: si ya no manda lo cobrado a la cuenta esperada (o no se sabe cuál es), se apaga el pago con USDT', async () => {
	const { db, d, f, now } = await usdtSetup()
	Object.assign(d.env, { TRONDEALER_QVAPAY_ACCOUNT: 'osmelyf' })
	assert.equal(await watchTronDealer(d, now, true), true)
	assert.equal((await loadConfig(db as never)).usdtTron, true, 'bien: sigue encendido')
	// Alguien con la API key cambió a dónde van los cobros
	f.td.client.qvapay_account = 'ladron'
	assert.equal(await watchTronDealer(d, now + 1, true), false)
	assert.equal((await loadConfig(db as never)).usdtTron, false, 'se apagó el pago con USDT')
	// Sin la cuenta esperada configurada, tampoco
	await saveConfig(db as never, { ...(await loadConfig(db as never)), usdtTron: true }, now)
	f.td.client.qvapay_account = 'osmelyf'
	Object.assign(d.env, { TRONDEALER_QVAPAY_ACCOUNT: '' })
	assert.equal(await watchTronDealer(d, now + 2, true), false)
	assert.equal((await loadConfig(db as never)).usdtTron, false)
	// Mientras la última comprobación diga que no, no se da ninguna dirección (aunque alguien encienda el USDT)
	await saveConfig(db as never, { ...(await loadConfig(db as never)), usdtTron: true }, now)
	await assert.rejects(createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now + 3, { method: 'usdt', network: 'tron' }), /no está disponible ahora/)
	// Vuelve a estar bien (para las demás pruebas)
	Object.assign(d.env, { TRONDEALER_QVAPAY_ACCOUNT: 'osmelyf' })
	assert.equal(await watchTronDealer(d, now + 4, true), true)
})

test('como mucho 2 pedidos sin pagar por número (si no, unos pocos pedidos falsos dejarían la tienda agotada)', async () => {
	const { d, now } = await setup()
	await createOrder(d, P1000, '+53 5222 3333', 'https://terminalp2p.com', now)
	await createOrder(d, P1000, '+53 5222 3333', 'https://terminalp2p.com', now)
	await assert.rejects(createOrder(d, P1000, '+53 5222 3333', 'https://terminalp2p.com', now), /sin pagar/)
	assert.ok((await createOrder(d, P1000, '+53 5222 4444', 'https://terminalp2p.com', now)).id, 'otro número, sí')
})

test('la página del pedido tiene «¿pagaste y no aparece?» (solo en USDT sin pagar) y el enlace de soporte; la tienda pide a dónde devolver', async () => {
	const { orderHtml, storeHtml } = await import('../worker/shop-web.ts')
	const { d, now } = await usdtSetup()
	const r = await createOrder(d, P5000, '+53 5222 3333', 'https://terminalp2p.com', now, { method: 'usdt', network: 'tron' })
	const html = orderHtml((await orderOf(d.env.DB, r.id))!, r.key)
	assert.match(html, /id="hashc" >/, 'el formulario del hash a la vista')
	assert.ok(html.includes('https://t.me/terminalp2p'))
	const q = await createOrder(d, P1000, '+53 5222 4444', 'https://terminalp2p.com', now)
	assert.match(orderHtml((await orderOf(d.env.DB, q.id))!, q.key), /id="hashc" hidden/, 'con QvaPay no hace falta')
	assert.ok(storeHtml([{ id: 1, saldo: 5000, price_usd: 26.63, available: 1 }], 0, { nets: ['tron'], min: 1 }).includes('id="shRefund"'))
})
