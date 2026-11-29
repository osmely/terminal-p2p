// La tienda de recargas con un QvaPay de mentira: qué se vende, cómo se asigna, plazos, pasar a otro, liberar y quejas
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { P2POffer } from '../src/qvapay/types.ts'
import { addSupply, adminAction, assign, availability, cantDo, confirm, createOrder, DEFAULTS, joinSupplier, loadConfig, orderOf, saveConfig, savePackage, setSupplierStatus, setSupply, supplierView, tick, type ShopDeps, type ShopQp } from '../worker/shop.ts'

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

// QvaPay de mentira: ofertas de proveedores (fijas, «doy saldo, pido QUSD»), facturas y lo que hace la tienda
function fakeQp() {
	const offers = new Map<string, P2POffer>()
	const calls: string[] = []
	const paid = new Set<string>()
	const qp: ShopQp = {
		getOffer: async (u) => {
			const o = offers.get(u)
			if (!o) throw new Error('404')
			return structuredClone(o)
		},
		applyOffer: async (u) => {
			calls.push(`apply ${u}`)
			const o = offers.get(u)!
			if (o.status !== 'open') throw new Error('CONFLICT')
			o.status = 'processing'
			return { order: null }
		},
		cancelOrder: async (u) => {
			calls.push(`cancel ${u}`)
			offers.get(u)!.status = 'open'
			return {}
		},
		markReceived: async (u) => {
			calls.push(`release ${u}`)
			offers.get(u)!.status = 'completed'
			return {}
		},
		sendChat: async (u, m) => void calls.push(`chat ${u} ${m.split('\n')[0]}`),
		getChat: async () => [],
	}
	const offer = (uuid: string, user: string, qusd = 18.87, saldo = 5000) =>
		offers.set(uuid, { uuid, type: 'buy', coin: 'ETECSA', amount: qusd, receive: saldo, status: 'open', offer_kind: 'fixed', private: true, User: { uuid: `u-${user}`, username: user } } as P2POffer)
	// Las facturas: create_invoice y la consulta de la transacción
	const fetcher = (async (url: string, init: RequestInit) => {
		if (url.endsWith('/v2/create_invoice')) {
			const b = JSON.parse(String(init.body))
			calls.push(`invoice ${b.amount} ${b.webhook}`)
			return Response.json({ transaction_uuid: `inv-${b.remote_id}`, url: `https://qvapay.com/invoice/${b.remote_id}` })
		}
		const inv = decodeURIComponent(url.split('/v2/transactions/')[1])
		const id = inv.replace('inv-', '')
		return Response.json({ transaction: paid.has(id) ? { status: 'paid', amount: 20.99, remote_id: id, PaidBy: { username: 'cliente' } } : { status: 'pending' } })
	}) as typeof fetch
	return { qp, calls, offers, offer, paid, fetcher }
}

async function setup(o: { online?: string[] | null } = {}) {
	const db = memD1()
	const now = Date.now()
	const f = fakeQp()
	const told: string[] = []
	const d: ShopDeps = {
		env: { DB: db as never, QVAPAY_APP_ID: 'app', QVAPAY_APP_SECRET: 'secret' },
		qp: f.qp,
		fetcher: f.fetcher,
		online: async () => (o.online === null ? null : new Set(o.online ?? ['ana', 'beto'])),
		tell: async (u, t) => void told.push(`${u}: ${t.split('\n')[0]}`),
	}
	// Sin los paquetes de partida de la migración: los de la prueba, con números conocidos
	await db.prepare('DELETE FROM shop_packages').run()
	await db.prepare("DELETE FROM sqlite_sequence WHERE name = 'shop_packages'").run()
	await saveConfig(db as never, { ...DEFAULTS, on: true }, now)
	await savePackage(db as never, { saldo: 5000, price_usd: 20.99, pay_qusd: 18.87 }, now)
	await savePackage(db as never, { saldo: 1000, price_usd: 5.49, pay_qusd: 3.77 }, now)
	for (const u of ['ana', 'beto']) {
		await joinSupplier(db as never, { username: u, uuid: `u-${u}` }, '+53 5123 4567', now)
		await setSupplierStatus(db as never, u, 'approved', now)
	}
	return { db, d, f, told, now }
}
const pkg5000 = 1

test('proveedores: piden entrar, se aprueban y solo registran ofertas suyas, del paquete y abiertas', async () => {
	const { db, d, f, now } = await setup()
	await joinSupplier(db as never, { username: 'nuevo', uuid: 'u-nuevo' }, '55555555', now)
	f.offer('of-n', 'nuevo')
	await assert.rejects(addSupply(d, { username: 'nuevo' }, 'of-n'.padEnd(36, '0'), pkg5000, now), /aprobado/)
	await assert.rejects(joinSupplier(db as never, { username: 'x', uuid: 'u' }, '123', now), /línea/)
	const id = '11111111-1111-1111-1111-111111111111'
	f.offer(id, 'beto')
	await assert.rejects(addSupply(d, { username: 'ana' }, id, pkg5000, now), /no es tuya/)
	f.offer(id, 'ana', 18, 5000)
	await assert.rejects(addSupply(d, { username: 'ana' }, id, pkg5000, now), /monto o el precio/)
	f.offer(id, 'ana')
	await addSupply(d, { username: 'ana' }, id, pkg5000, now)
	const v = await supplierView(db as never, 'ana', now)
	assert.deepEqual(v.supply.map((s) => s.status), ['active'])
	assert.equal(v.supplier?.status, 'approved')
	// Su terminal crea la oferta con estos datos
	assert.deepEqual(v.packages.find((p) => p.id === pkg5000)?.terms, { type: 'buy', coin: 'ETECSA', amount: 18.87, price: 5000 / 18.87, receive: 5000 })
})

const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

test('la tienda solo vende lo que hay: paquetes con proveedor conectado y con hueco', async () => {
	const { d, f, now } = await setup({ online: ['ana'] })
	f.offer(A, 'ana')
	f.offer(B, 'beto')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	await addSupply(d, { username: 'beto' }, B, pkg5000, now)
	const av = await availability(d)
	// beto no está conectado: solo cuenta la de ana. El de 1,000 no lo tiene nadie
	assert.deepEqual(av.map((p) => [p.saldo, p.available]), [[1000, 0], [5000, 1]])
	await assert.rejects(createOrder(d, 2, '+53 5000 0000', 'https://terminalp2p.com', now), /agotó/)
	await assert.rejects(createOrder(d, pkg5000, '123', 'https://terminalp2p.com', now), /móvil cubano/)
})

test('un pedido de principio a fin: factura, pago, asignación con el número por el chat, pagado, liberar a mano y confirmar', async () => {
	const { db, d, f, told, now } = await setup()
	f.offer(A, 'ana')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	const { id, key, url } = await createOrder(d, pkg5000, '5 222 3333', 'http://terminalp2p.com', now)
	assert.match(url, /invoice/)
	// El aviso de pago va por https
	assert.ok(f.calls.includes('invoice 20.99 https://terminalp2p.com/api/shop/webhook'))
	// Sin pagar no pasa nada
	await tick(d, now + 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'pending')
	f.paid.add(id)
	await tick(d, now + 120_000)
	let o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'assigned')
	assert.equal(o.supplier, 'ana')
	assert.ok(f.calls.includes(`apply ${A}`))
	assert.ok(f.calls.includes(`chat ${A} Hola. Pedido de la tienda de Terminal P2P: manda 5,000 de saldo al +5352223333.`))
	assert.match(told[0], /^ana: 🛒 <b>Pedido de la tienda<\/b>/)
	// El proveedor ve su pedido con el número y hasta cuándo tiene
	const v = await supplierView(db as never, 'ana', now)
	assert.equal(v.orders[0].phone, '+5352223333')
	assert.ok(v.orders[0].until)
	// Marca pagado en QvaPay
	f.offers.get(A)!.status = 'paid'
	await tick(d, now + 180_000)
	o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'supplier_paid')
	// Modo manual: pasa el tiempo y no se libera solo
	await tick(d, now + 10 * 3600_000)
	assert.equal((await orderOf(db as never, id))!.status, 'supplier_paid')
	await adminAction(d, id, 'release', '', now + 10 * 3600_000)
	assert.ok(f.calls.includes(`release ${A}`))
	assert.equal((await orderOf(db as never, id))!.status, 'released')
	await assert.rejects(confirm(d, id, 'mala', true, now), /No encuentro/)
	await confirm(d, id, key, true, now)
	assert.equal((await orderOf(db as never, id))!.status, 'confirmed')
})

test('si el proveedor no cumple a tiempo o dice que no puede, la tienda cancela y lo pasa a otro', async () => {
	const { db, d, f, now } = await setup()
	f.offer(A, 'ana')
	f.offer(B, 'beto')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	await addSupply(d, { username: 'beto' }, B, pkg5000, now + 1)
	const { id } = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	const first = (await orderOf(db as never, id))!.supplier!
	const other = first === 'ana' ? 'beto' : 'ana'
	// Dice que no puede: se cancela (sin disputa) y pasa al otro
	await cantDo(d, { username: first }, id, now + 60_000)
	let o = (await orderOf(db as never, id))!
	assert.equal(o.supplier, other)
	assert.ok(f.calls.some((c) => c.startsWith('cancel ')))
	// El otro tampoco cumple en el plazo: vuelve a buscar, y como los dos ya fallaron, se queda esperando
	await tick(d, now + 60_000 + 11 * 60_000)
	o = (await orderOf(db as never, id))!
	assert.equal(o.status, 'paid')
	assert.deepEqual(o.tried.split(',').sort(), ['ana', 'beto'])
	// Pasado el tiempo de espera sin proveedor: para devolver
	await tick(d, now + 60 * 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'refund')
	// Sus paquetes quedan pausados hasta que ellos los reactiven
	const v = await supplierView(db as never, first, now)
	assert.equal(v.supply[0].status, 'paused')
	await setSupply(db as never, { username: first }, first === 'ana' ? A : B, 'active', now)
	await adminAction(d, id, 'retry', '', now + 61 * 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'assigned')
})

test('el proveedor puede quitar su paquete solo antes de que la tienda lo tome', async () => {
	const { db, d, f, now } = await setup()
	f.offer(A, 'ana')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	const { id } = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	await assert.rejects(setSupply(db as never, { username: 'ana' }, A, 'stopped', now), /ya lo tomó la tienda/)
})

test('queja del cliente: no se libera solo y se avisa; y nunca se cancela lo que el proveedor ya marcó pagado', async () => {
	const { db, d, f, now } = await setup()
	await saveConfig(db as never, { ...(await loadConfig(db as never)), release: 'auto', autoReleaseMin: 5 }, now)
	f.offer(A, 'ana')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	const { id, key } = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	f.offers.get(A)!.status = 'paid'
	await tick(d, now + 60_000)
	await assert.rejects(adminAction(d, id, 'cancel', '', now), /ya marcó pagado/)
	await assert.rejects(adminAction(d, id, 'reassign', '', now), /ya marcó pagado/)
	await confirm(d, id, key, false, now + 70_000)
	assert.equal((await orderOf(db as never, id))!.status, 'complaint')
	await tick(d, now + 3600_000)
	assert.equal(f.calls.filter((c) => c.startsWith('release')).length, 0)
})

test('modo automático: libera cuando el cliente confirma, o al pasar el tiempo sin queja', async () => {
	const { db, d, f, now } = await setup()
	await saveConfig(db as never, { ...(await loadConfig(db as never)), release: 'auto', autoReleaseMin: 5 }, now)
	f.offer(A, 'ana')
	f.offer(B, 'beto')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	await addSupply(d, { username: 'beto' }, B, pkg5000, now + 1)
	const one = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	const two = await createOrder(d, pkg5000, '52224444', 'https://terminalp2p.com', now)
	f.paid.add(one.id)
	f.paid.add(two.id)
	await tick(d, now)
	for (const o of [A, B]) f.offers.get(o)!.status = 'paid'
	await tick(d, now + 60_000)
	await confirm(d, one.id, one.key, true, now + 70_000)
	assert.equal((await orderOf(db as never, one.id))!.status, 'confirmed')
	await tick(d, now + 60_000 + 6 * 60_000)
	assert.equal((await orderOf(db as never, two.id))!.status, 'released')
})

test('sin saber quién está conectado (staging) se da a todos por disponibles', async () => {
	const { d, f, now } = await setup({ online: null })
	f.offer(A, 'ana')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	assert.equal((await availability(d)).find((p) => p.id === pkg5000)?.available, 1)
	assert.equal(await assign(d, { status: 'pending' } as never, now), false)
})

test('una oferta en la pausa automática de QvaPay no se da por perdida: se salta y vuelve', async () => {
	const { db, d, f, now } = await setup()
	f.offer(A, 'ana')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	f.offers.get(A)!.pause = { reason: 'taker_left', until: new Date(now + 600_000).toISOString() } as never
	const { id } = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	assert.equal((await orderOf(db as never, id))!.status, 'paid')
	assert.equal((await supplierView(db as never, 'ana', now)).supply[0].status, 'active')
	// Se acaba la pausa: se asigna
	f.offers.get(A)!.pause = null
	await tick(d, now + 60_000)
	assert.equal((await orderOf(db as never, id))!.status, 'assigned')
})

test('sin saldo en la cuenta de la tienda: no se culpa al proveedor y se para', async () => {
	const { db, d, f, now } = await setup()
	f.offer(A, 'ana')
	f.offer(B, 'beto')
	await addSupply(d, { username: 'ana' }, A, pkg5000, now)
	await addSupply(d, { username: 'beto' }, B, pkg5000, now + 1)
	d.qp!.applyOffer = async () => {
		throw new Error('400 BAD_REQUEST: Saldo insuficiente para aplicar a esta oferta')
	}
	const { id } = await createOrder(d, pkg5000, '52223333', 'https://terminalp2p.com', now)
	f.paid.add(id)
	await tick(d, now)
	assert.equal((await orderOf(db as never, id))!.status, 'paid')
	// Ni la de ana ni la de beto se dan por perdidas
	assert.deepEqual((await supplierView(db as never, 'ana', now)).supply.map((x) => x.status), ['active'])
	assert.deepEqual((await supplierView(db as never, 'beto', now)).supply.map((x) => x.status), ['active'])
})
