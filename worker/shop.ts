// Tienda de recargas de saldo ETECSA (terminalp2p.com/recargas). El cliente elige un paquete, pone el número cubano y
// paga con una factura de QvaPay. Lo cumple un proveedor aprobado: tiene en su cuenta ofertas privadas «doy saldo, pido
// QUSD» (las crea su terminal con el precio del panel), y la cuenta de la tienda toma una cuando entra un pedido, le
// pasa el número por el chat y libera los QUSD cuando el saldo llegó (a mano desde el panel, o solo si así se pone).
//
// La tienda solo vende lo que hay: los paquetes que algún proveedor aprobado tiene activos y con el terminal abierto.
// Si el proveedor no cumple a tiempo o dice que no puede, la tienda cancela (sin disputa: es quien tomó la oferta) y lo
// pasa a otro; si no hay nadie, lo retiene un rato y luego queda para devolver
import { notify, type AlertEnv } from './alerts.ts'
import { liveClients, type LiveEnv } from './livebook.ts'
import type { D1 } from './rates.ts'
import { cleanPhone } from './sms.ts'
import type { P2POffer } from '../src/qvapay/types.ts'

export const COIN = 'ETECSA'
const QVAPAY = 'https://api.qvapay.com'

export interface ShopConfig {
	// La página de la tienda acepta pedidos
	on: boolean
	// manual: se libera desde el panel. auto: al confirmar el cliente o al pasar autoReleaseMin sin queja
	release: 'manual' | 'auto'
	// Minutos que tiene el proveedor para mandar el saldo y marcar pagado
	assignMin: number
	// Minutos que se retiene un pedido pagado sin proveedor antes de dejarlo para devolver
	holdMin: number
	autoReleaseMin: number
	// Pedidos a la vez por proveedor
	maxOpen: number
}
export const DEFAULTS: ShopConfig = { on: false, release: 'manual', assignMin: 10, holdMin: 15, autoReleaseMin: 30, maxOpen: 1 }

export interface ShopEnv extends AlertEnv {
	DB: D1
	SHOP_QP_TOKEN?: string
	QVAPAY_APP_ID?: string
	QVAPAY_APP_SECRET?: string
	// La app de comerciante de la cuenta de la tienda: así las facturas cobran en ella (y tiene con qué tomar la oferta del
	// proveedor). Sin ella, las de Pro (y el dinero hay que pasarlo a la cuenta de la tienda a mano)
	SHOP_APP_ID?: string
	SHOP_APP_SECRET?: string
	TELEGRAM_BOT_TOKEN?: string
	LIVE?: LiveEnv['LIVE']
	STAGING?: string
}

export interface Package {
	id: number
	saldo: number
	price_usd: number
	pay_qusd: number
	active: number
	updated_at: number
}
export type SupplierStatus = 'pending' | 'approved' | 'paused' | 'blocked'
export interface Supplier {
	username: string
	uuid: string | null
	line: string | null
	status: SupplierStatus
	note: string | null
	done: number
	declined: number
	missed: number
	complaints: number
	created_at: number
	updated_at: number
}
// active: disponible · reserved: la tomó la tienda · used: cumplida · stopped: la quitó el proveedor · paused: la
// tienda dejó de usarla (no cumplió o dijo que no podía; el proveedor la reactiva) · gone: ya no está en QvaPay
export type SupplyStatus = 'active' | 'reserved' | 'used' | 'stopped' | 'paused' | 'gone'
export interface Supply {
	offer: string
	username: string
	package_id: number
	saldo: number
	qusd: number
	status: SupplyStatus
	created_at: number
	updated_at: number
}
// pending: esperando el pago · paid: pagado, buscando proveedor · assigned: el proveedor tiene que mandar el saldo ·
// supplier_paid: el proveedor dice que lo mandó · released: liberado · confirmed: el cliente dijo que le llegó ·
// complaint: el cliente dice que no le llegó · refund: hay que devolverlo · refunded · expired: no se pagó · cancelled
export type OrderStatus = 'pending' | 'paid' | 'assigned' | 'supplier_paid' | 'released' | 'confirmed' | 'complaint' | 'refund' | 'refunded' | 'expired' | 'cancelled'
export interface Order {
	id: string
	view_key: string
	package_id: number
	saldo: number
	price_usd: number
	pay_qusd: number
	phone: string
	invoice: string | null
	invoice_url: string | null
	payer: string | null
	status: OrderStatus
	supplier: string | null
	offer: string | null
	ord: string | null
	tried: string
	created_at: number
	paid_at: number | null
	assigned_at: number | null
	supplier_paid_at: number | null
	released_at: number | null
	confirmed_at: number | null
	updated_at: number
	note: string | null
}
export const OPEN_ORDER: OrderStatus[] = ['assigned', 'supplier_paid']

// Lo que la tienda usa de QvaPay con el token de su cuenta (src/qvapay/client.ts)
export interface ShopQp {
	getOffer(uuid: string, urgent?: boolean): Promise<P2POffer>
	applyOffer(uuid: string, amount?: number): Promise<{ order?: string | null }>
	cancelOrder(uuid: string, order?: string): Promise<unknown>
	markReceived(uuid: string, order?: string): Promise<unknown>
	sendChat(uuid: string, message: string, order?: string, urgent?: boolean): Promise<void>
	getChat(uuid: string, order?: string): Promise<{ id: string; peer_id: string; message: string | null; image: string | null; created_at: string }[]>
}
export interface ShopDeps {
	env: ShopEnv
	qp: ShopQp | null
	fetcher?: typeof fetch
	// Quién tiene el terminal abierto (null: no se sabe, y se da a todos por conectados)
	online?: () => Promise<Set<string> | null>
	// Avisa al proveedor (Telegram, ntfy…)
	tell?: (username: string, text: string) => Promise<void>
}

export class ShopError extends Error {
	status: number
	constructor(status: number, message: string) {
		super(message)
		this.status = status
	}
}

// ── Configuración, paquetes y proveedores ─────────────────────────────

export async function loadConfig(db: D1): Promise<ShopConfig> {
	const r = await db.prepare('SELECT json FROM shop_config WHERE id = 1').first<{ json: string }>().catch(() => null)
	try {
		return { ...DEFAULTS, ...(r ? (JSON.parse(r.json) as Partial<ShopConfig>) : {}) }
	} catch {
		return { ...DEFAULTS }
	}
}
export function cleanConfig(b: Record<string, unknown>, prev: ShopConfig): ShopConfig | string {
	const n = (k: keyof ShopConfig) => (b[k] === undefined || b[k] === '' ? (prev[k] as number) : Math.round(Number(b[k])))
	const c: ShopConfig = {
		on: b.on === undefined ? prev.on : b.on === true || b.on === '1',
		release: b.release === 'auto' ? 'auto' : b.release === 'manual' ? 'manual' : prev.release,
		assignMin: n('assignMin'),
		holdMin: n('holdMin'),
		autoReleaseMin: n('autoReleaseMin'),
		maxOpen: n('maxOpen'),
	}
	if (!(c.assignMin >= 3 && c.assignMin <= 55)) return 'El plazo del proveedor: de 3 a 55 minutos (QvaPay quita la oferta a la hora)'
	if (!(c.holdMin >= 0 && c.holdMin <= 240)) return 'La espera sin proveedor: de 0 a 240 minutos'
	if (!(c.autoReleaseMin >= 1 && c.autoReleaseMin <= 1440)) return 'La liberación automática: de 1 a 1,440 minutos'
	if (!(c.maxOpen >= 1 && c.maxOpen <= 10)) return 'Pedidos a la vez por proveedor: de 1 a 10'
	return c
}
export const saveConfig = (db: D1, c: ShopConfig, now: number) =>
	db.prepare('INSERT INTO shop_config (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at').bind(JSON.stringify(c), now).run()

export const listPackages = async (db: D1, all = false) =>
	(await db.prepare(`SELECT * FROM shop_packages ${all ? '' : 'WHERE active = 1'} ORDER BY saldo`).all<Package>()).results ?? []
export async function savePackage(db: D1, p: { id?: number; saldo: unknown; price_usd: unknown; pay_qusd: unknown; active?: unknown }, now: number) {
	const saldo = Math.round(Number(p.saldo))
	const price = Math.round(Number(p.price_usd) * 100) / 100
	const pay = Math.round(Number(p.pay_qusd) * 100) / 100
	if (!(saldo >= 20 && saldo <= 100_000)) throw new ShopError(400, 'El saldo del paquete: de 20 a 100,000')
	if (!(pay >= 0.5 && pay <= 2000)) throw new ShopError(400, 'Lo que cobra el proveedor: de 0.5 a 2,000 QUSD')
	if (!(price >= pay)) throw new ShopError(400, 'El precio para el cliente no puede ser menor que lo que cobra el proveedor')
	const active = p.active === undefined ? 1 : p.active === true || p.active === '1' ? 1 : 0
	if (p.id) await db.prepare('UPDATE shop_packages SET saldo = ?, price_usd = ?, pay_qusd = ?, active = ?, updated_at = ? WHERE id = ?').bind(saldo, price, pay, active, now, p.id).run()
	else await db.prepare('INSERT INTO shop_packages (saldo, price_usd, pay_qusd, active, updated_at) VALUES (?, ?, ?, ?, ?)').bind(saldo, price, pay, active, now).run()
}

export const supplierOf = (db: D1, username: string) => db.prepare('SELECT * FROM shop_suppliers WHERE username = ?').bind(username.toLowerCase()).first<Supplier>()

// Pide entrar al programa: queda pendiente hasta que se apruebe en el panel
export async function joinSupplier(db: D1, who: { username: string; uuid: string }, lineRaw: unknown, now: number) {
	const line = cleanPhone(lineRaw)
	if (!line) throw new ShopError(400, 'Pon tu línea de ETECSA: +53 y 8 dígitos (desde ella mandarás el saldo)')
	const prev = await supplierOf(db, who.username)
	if (prev?.status === 'blocked') throw new ShopError(403, 'No puedes ser proveedor de la tienda')
	await db
		.prepare(
			`INSERT INTO shop_suppliers (username, uuid, line, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)
			 ON CONFLICT (username) DO UPDATE SET uuid = excluded.uuid, line = excluded.line, updated_at = excluded.updated_at`,
		)
		.bind(who.username.toLowerCase(), who.uuid, line, now, now)
		.run()
	return supplierOf(db, who.username)
}
export async function setSupplierStatus(db: D1, username: string, status: SupplierStatus, now: number) {
	const r = await db.prepare('UPDATE shop_suppliers SET status = ?, updated_at = ? WHERE username = ?').bind(status, now, username.toLowerCase()).run()
	if (!r.meta?.changes) throw new ShopError(404, 'No existe ese proveedor')
	// Pausado o bloqueado: sus paquetes dejan de usarse (siguen en su cuenta: los quita él)
	if (status !== 'approved') await db.prepare("UPDATE shop_supply SET status = 'paused', updated_at = ? WHERE username = ? AND status = 'active'").bind(now, username.toLowerCase()).run()
}

// ── Lo que pone cada proveedor ────────────────────────────────────────

// El precio de la oferta del proveedor: el saldo del paquete por lo que cobra (QUSD). Su terminal la crea así
export const supplyTerms = (p: Package) => ({ type: 'buy' as const, coin: COIN, amount: p.pay_qusd, price: p.saldo / p.pay_qusd, receive: p.saldo })

const num = (v: unknown) => Number(v) || 0

// El proveedor activó un paquete: su terminal creó la oferta privada y nos dice cuál. Se comprueba en QvaPay que es suya,
// del paquete, privada, fija y abierta
export async function addSupply(d: ShopDeps, who: { username: string }, offerId: unknown, packageId: unknown, now: number) {
	const db = d.env.DB
	const s = await supplierOf(db, who.username)
	if (s?.status !== 'approved') throw new ShopError(403, 'Aún no eres proveedor aprobado de la tienda')
	const p = await db.prepare('SELECT * FROM shop_packages WHERE id = ? AND active = 1').bind(Number(packageId)).first<Package>()
	if (!p) throw new ShopError(400, 'Ese paquete ya no está en la tienda')
	const id = String(offerId ?? '')
	if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ShopError(400, 'Oferta no válida')
	if (!d.qp) throw new ShopError(503, 'La tienda no está conectada a QvaPay')
	const o = await d.qp.getOffer(id).catch(() => null)
	if (!o) throw new ShopError(400, 'No encuentro esa oferta en QvaPay')
	if ((o.User?.username ?? '').toLowerCase() !== who.username.toLowerCase()) throw new ShopError(403, 'Esa oferta no es tuya')
	if (o.type !== 'buy' || o.coin !== COIN || o.offer_kind === 'flexible' || o.status !== 'open') throw new ShopError(400, 'La oferta no es de este paquete')
	if (Math.abs(num(o.amount) - p.pay_qusd) > 0.011 || Math.abs(num(o.receive) - p.saldo) > 1) throw new ShopError(400, 'El monto o el precio de la oferta no son los del paquete')
	await db
		.prepare("INSERT INTO shop_supply (offer, username, package_id, saldo, qusd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?) ON CONFLICT (offer) DO UPDATE SET status = 'active', updated_at = excluded.updated_at")
		.bind(id, who.username.toLowerCase(), p.id, p.saldo, p.pay_qusd, now, now)
		.run()
}
// El proveedor quitó o reactivó un paquete (antes de que la tienda lo tome: después ya no se puede)
export async function setSupply(db: D1, who: { username: string }, offerId: unknown, status: 'stopped' | 'active', now: number) {
	const r = await db
		.prepare(`UPDATE shop_supply SET status = ?, updated_at = ? WHERE offer = ? AND username = ? AND status IN (${status === 'active' ? "'paused','stopped','gone'" : "'active','paused'"})`)
		.bind(status, now, String(offerId ?? ''), who.username.toLowerCase())
		.run()
	if (!r.meta?.changes) throw new ShopError(409, status === 'stopped' ? 'Ese paquete ya lo tomó la tienda: si no puedes cumplir, dilo en el pedido' : 'Ese paquete no se puede reactivar')
}

// Lo que ve el proveedor en su terminal
export async function supplierView(db: D1, username: string, now: number) {
	const u = username.toLowerCase()
	const [s, packages, supply, orders, cfg] = await Promise.all([
		supplierOf(db, u),
		listPackages(db),
		db.prepare("SELECT * FROM shop_supply WHERE username = ? AND status IN ('active','reserved','paused') ORDER BY saldo").bind(u).all<Supply>(),
		db.prepare(`SELECT id, saldo, pay_qusd, phone, offer, ord, status, assigned_at, supplier_paid_at FROM shop_orders WHERE supplier = ? AND status IN ('assigned','supplier_paid') ORDER BY assigned_at`).bind(u).all<Order>(),
		loadConfig(db),
	])
	return {
		supplier: s ? { status: s.status, line: s.line, done: s.done } : null,
		packages: packages.map((p) => ({ id: p.id, saldo: p.saldo, qusd: p.pay_qusd, terms: supplyTerms(p) })),
		supply: (supply.results ?? []).map((x) => ({ offer: x.offer, package: x.package_id, saldo: x.saldo, qusd: x.qusd, status: x.status })),
		orders: (orders.results ?? []).map((o) => ({ id: o.id, saldo: o.saldo, qusd: o.pay_qusd, phone: o.phone, offer: o.offer, order: o.ord, status: o.status, until: o.status === 'assigned' && o.assigned_at ? o.assigned_at + cfg.assignMin * 60_000 : null })),
		now,
	}
}

// ── Lo que hay para vender ────────────────────────────────────────────

async function onlineOf(d: ShopDeps) {
	if (d.online) return d.online()
	const list = await liveClients(d.env as unknown as LiveEnv).catch(() => null)
	return list ? new Set(list.map((c) => (c.u ?? '').toLowerCase()).filter(Boolean)) : null
}
// Proveedores aprobados, conectados y con hueco para otro pedido (sin los que ya fallaron en este pedido)
async function readySuppliers(d: ShopDeps, cfg: ShopConfig, exclude: string[] = []) {
	const db = d.env.DB
	const { results } = await db
		.prepare(
			`SELECT s.username, COUNT(o.id) AS open, MAX(o.assigned_at) AS last FROM shop_suppliers s
			 LEFT JOIN shop_orders o ON o.supplier = s.username AND o.status IN ('assigned','supplier_paid')
			 WHERE s.status = 'approved' GROUP BY s.username`,
		)
		.all<{ username: string; open: number; last: number | null }>()
	const online = await onlineOf(d)
	return (results ?? []).filter((r) => r.open < cfg.maxOpen && !exclude.includes(r.username) && (!online || online.has(r.username)))
}
// Paquetes con al menos un proveedor listo para cumplirlos
export async function availability(d: ShopDeps) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	const ready = new Set((await readySuppliers(d, cfg)).map((r) => r.username))
	const { results } = await db.prepare("SELECT package_id, username FROM shop_supply WHERE status = 'active'").all<{ package_id: number; username: string }>()
	const count = new Map<number, number>()
	for (const r of results ?? []) if (ready.has(r.username)) count.set(r.package_id, (count.get(r.package_id) ?? 0) + 1)
	return (await listPackages(db)).map((p) => ({ ...p, available: count.get(p.id) ?? 0 }))
}

// ── Pedidos ───────────────────────────────────────────────────────────

const rid = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('')
export const orderOf = (db: D1, id: string) => db.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first<Order>()

export async function event(db: D1, order: string, kind: string, text: string, now: number) {
	await db.prepare('INSERT INTO shop_events (order_id, at, kind, text) VALUES (?, ?, ?, ?)').bind(order, now, kind, text.slice(0, 500)).run()
}
const fmtSaldo = (n: number) => n.toLocaleString('en-US')
const alert = (d: ShopDeps, o: { id: string }, text: string) => notify(d.env, `🛒 <b>Tienda</b>: ${text}`, `/admin/pro?view=tienda&pedido=${o.id}`, d.fetcher).catch(() => false)

async function appPost<T>(d: ShopDeps, path: string, body: unknown): Promise<T> {
	const appId = d.env.SHOP_APP_ID || d.env.QVAPAY_APP_ID
	const appSecret = d.env.SHOP_APP_ID ? d.env.SHOP_APP_SECRET : d.env.QVAPAY_APP_SECRET
	if (!appId || !appSecret) throw new ShopError(503, 'Los pagos aún no están activados')
	const res = await (d.fetcher ?? fetch)(`${QVAPAY}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'app-id': appId, 'app-secret': appSecret },
		body: JSON.stringify(body),
	})
	const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string }
	if (!res.ok) throw new ShopError(502, `QvaPay: ${data.error ?? data.message ?? res.status}`)
	return data
}

// Un pedido nuevo: solo si hay quien lo cumpla. Devuelve la factura de QvaPay para pagarlo
export async function createOrder(d: ShopDeps, packageId: unknown, phoneRaw: unknown, origin: string, now: number) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	if (!cfg.on) throw new ShopError(503, 'La tienda está cerrada ahora mismo')
	const phone = cleanPhone(phoneRaw)
	if (!phone) throw new ShopError(400, 'Pon un móvil cubano: +53 y 8 dígitos (por ejemplo +53 5123 4567)')
	const p = (await availability(d)).find((x) => x.id === Number(packageId))
	if (!p) throw new ShopError(400, 'Ese paquete no existe')
	if (!p.available) throw new ShopError(409, 'Ese paquete se agotó justo ahora. Prueba con otro o en un rato')
	const id = `sh-${rid(10)}`
	const key = rid(16)
	const inv = await appPost<{ transaction_uuid?: string; url?: string }>(d, '/v2/create_invoice', {
		amount: p.price_usd,
		description: `Recarga de ${fmtSaldo(p.saldo)} de saldo ETECSA al ${phone}`,
		remote_id: id,
		webhook: `${origin.replace(/^http:\/\/(?!localhost)/, 'https://')}/api/shop/webhook`,
		expire_at: new Date(now + 30 * 60_000).toISOString(),
	})
	if (!inv.transaction_uuid || !inv.url) throw new ShopError(502, 'QvaPay no devolvió la factura')
	await db
		.prepare("INSERT INTO shop_orders (id, view_key, package_id, saldo, price_usd, pay_qusd, phone, invoice, invoice_url, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
		.bind(id, key, p.id, p.saldo, p.price_usd, p.pay_qusd, phone, inv.transaction_uuid, inv.url, now, now)
		.run()
	await event(db, id, 'created', `Pedido de ${fmtSaldo(p.saldo)} de saldo al ${phone} por ${p.price_usd} USD`, now)
	return { id, key, url: inv.url }
}

// ¿Pagó la factura? Solo cuenta lo que diga QvaPay al consultarla
export async function checkPaid(d: ShopDeps, o: Order, now: number) {
	if (o.status !== 'pending' || !o.invoice) return false
	const { transaction: t } = await appPost<{ transaction?: { status?: string; amount?: string | number; remote_id?: string; PaidBy?: { username?: string } | null } }>(d, `/v2/transactions/${encodeURIComponent(o.invoice)}`, {})
	if (t?.status !== 'paid' || (t.remote_id && t.remote_id !== o.id) || !(Number(t.amount) >= o.price_usd * 0.99 - 1e-6)) return false
	const r = await d.env.DB.prepare("UPDATE shop_orders SET status = 'paid', paid_at = ?, payer = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(now, t.PaidBy?.username ?? null, now, o.id).run()
	if (r.meta?.changes) {
		await event(d.env.DB, o.id, 'paid', `Pagado por @${t.PaidBy?.username ?? '—'}`, now)
		await alert(d, o, `pedido pagado: ${fmtSaldo(o.saldo)} de saldo al ${o.phone} (${o.price_usd} USD).`)
	}
	return true
}

const tried = (o: Order) => o.tried.split(',').filter(Boolean)

// Busca proveedor para un pedido pagado y toma su oferta. true si quedó asignado
export async function assign(d: ShopDeps, o: Order, now: number): Promise<boolean> {
	const db = d.env.DB
	if (o.status !== 'paid' || !d.qp) return false
	const cfg = await loadConfig(db)
	const ready = await readySuppliers(d, cfg, tried(o))
	if (!ready.length) return false
	// Primero quien hace más que no recibe un pedido
	const order = new Map(ready.map((r) => [r.username, r.last ?? 0]))
	const { results } = await db.prepare("SELECT * FROM shop_supply WHERE status = 'active' AND package_id = ?").bind(o.package_id).all<Supply>()
	const candidates = (results ?? []).filter((s) => order.has(s.username)).sort((a, b) => (order.get(a.username) ?? 0) - (order.get(b.username) ?? 0) || a.created_at - b.created_at)
	for (const s of candidates) {
		// Sigue abierta y del mismo paquete
		const offer = await d.qp.getOffer(s.offer, true).catch(() => null)
		if (!offer) continue
		// Pausada (la pausa automática de QvaPay cuando la tienda canceló una orden, o la pone su dueño): ahora no, pero
		// sigue siendo suya; vuelve sola
		if (offer.status === 'open' && offer.pause) continue
		if (offer.status !== 'open' || Math.abs(num(offer.amount) - s.qusd) > 0.011 || Math.abs(num(offer.receive) - s.saldo) > 1) {
			await db.prepare("UPDATE shop_supply SET status = 'gone', updated_at = ? WHERE offer = ?").bind(now, s.offer).run()
			continue
		}
		// La reserva primero (que otro pedido no la tome a la vez)
		const held = await db.prepare("UPDATE shop_supply SET status = 'reserved', updated_at = ? WHERE offer = ? AND status = 'active'").bind(now, s.offer).run()
		if (!held.meta?.changes) continue
		let ord: string | null = null
		try {
			ord = (await d.qp.applyOffer(s.offer)).order ?? null
		} catch (err) {
			const msg = String((err as Error).message)
			await event(db, o.id, 'apply-failed', `No se pudo tomar la oferta de @${s.username}: ${msg.slice(0, 120)}`, now)
			// Sin saldo en la cuenta de la tienda: no es cosa del proveedor (su oferta sigue) ni de ningún otro: se para y se avisa
			if (/saldo insuficiente|insufficient|balance/i.test(msg)) {
				await db.prepare("UPDATE shop_supply SET status = 'active', updated_at = ? WHERE offer = ?").bind(now, s.offer).run()
				await alert(d, o, `⚠️ la cuenta de la tienda <b>no tiene saldo</b> para tomar la oferta del proveedor (${o.pay_qusd} QUSD). Pásale QUSD y pulsa «Buscar proveedor otra vez».`)
				return false
			}
			// La oferta ya no se puede tomar (la tomó otro, la cerró…): fuera; otro error, se deja y se prueba con otra
			await db.prepare(`UPDATE shop_supply SET status = ?, updated_at = ? WHERE offer = ?`).bind(/CONFLICT|no est[aá] disponible|not available|cerrad|closed/i.test(msg) ? 'gone' : 'active', now, s.offer).run()
			continue
		}
		const r = await db
			.prepare("UPDATE shop_orders SET status = 'assigned', supplier = ?, offer = ?, ord = ?, assigned_at = ?, updated_at = ? WHERE id = ? AND status = 'paid'")
			.bind(s.username, s.offer, ord, now, now, o.id)
			.run()
		if (!r.meta?.changes) {
			// Otro proceso lo asignó entretanto: se suelta esta
			await d.qp.cancelOrder(s.offer, ord ?? undefined).catch(() => {})
			await db.prepare("UPDATE shop_supply SET status = 'active', updated_at = ? WHERE offer = ?").bind(now, s.offer).run()
			return true
		}
		const text = `Hola. Pedido de la tienda de Terminal P2P: manda ${fmtSaldo(o.saldo)} de saldo al ${o.phone}.\nCuando lo mandes, márcala pagada y sube la captura del SMS de ETECSA. Tienes ${cfg.assignMin} minutos.`
		await d.qp.sendChat(s.offer, text, ord ?? undefined, true).catch(() => {})
		await event(db, o.id, 'assigned', `Asignado a @${s.username}`, now)
		await d.tell?.(s.username, `🛒 <b>Pedido de la tienda</b>\nManda <b>${fmtSaldo(o.saldo)}</b> de saldo al <b>${o.phone}</b> y márcalo pagado en el terminal (con la captura del SMS). Tienes ${cfg.assignMin} minutos.`).catch(() => {})
		return true
	}
	return false
}

// La tienda cancela su orden con el proveedor (puede: es quien tomó la oferta) y el pedido vuelve a buscar proveedor
async function unassign(d: ShopDeps, o: Order, why: 'declined' | 'missed' | 'admin', note: string, now: number) {
	const db = d.env.DB
	if (!o.offer || !o.supplier || !d.qp) return
	await d.qp.cancelOrder(o.offer, o.ord ?? undefined).catch(() => {})
	// Su paquete no se vuelve a usar hasta que él lo reactive
	await db.prepare("UPDATE shop_supply SET status = 'paused', updated_at = ? WHERE offer = ?").bind(now, o.offer).run()
	if (why !== 'admin') await db.prepare(`UPDATE shop_suppliers SET ${why} = ${why} + 1, updated_at = ? WHERE username = ?`).bind(now, o.supplier).run()
	await db
		.prepare("UPDATE shop_orders SET status = 'paid', supplier = NULL, offer = NULL, ord = NULL, assigned_at = NULL, tried = ?, updated_at = ? WHERE id = ?")
		.bind([...tried(o), o.supplier].join(','), now, o.id)
		.run()
	await event(db, o.id, why, note, now)
}

// El proveedor dice que no puede cumplir el pedido que le tocó
export async function cantDo(d: ShopDeps, who: { username: string }, orderId: unknown, now: number) {
	const o = await orderOf(d.env.DB, String(orderId ?? ''))
	if (!o || o.supplier !== who.username.toLowerCase() || o.status !== 'assigned') throw new ShopError(409, 'Ese pedido ya no está en tus manos')
	await unassign(d, o, 'declined', `@${o.supplier} dijo que no puede cumplirlo`, now)
	const fresh = (await orderOf(d.env.DB, o.id))!
	if (!(await assign(d, fresh, now))) await event(d.env.DB, o.id, 'waiting', 'Sin otro proveedor ahora: se retiene', now)
}

// Libera los QUSD al proveedor (desde el panel, o solo en modo automático)
export async function release(d: ShopDeps, o: Order, by: string, now: number) {
	const db = d.env.DB
	if (o.status !== 'supplier_paid' && o.status !== 'complaint') throw new ShopError(409, 'Solo se libera cuando el proveedor marcó pagado')
	if (!o.offer || !d.qp) throw new ShopError(503, 'La tienda no está conectada a QvaPay')
	await d.qp.markReceived(o.offer, o.ord ?? undefined)
	await db.prepare("UPDATE shop_orders SET status = 'released', released_at = ?, updated_at = ? WHERE id = ?").bind(now, now, o.id).run()
	await db.prepare("UPDATE shop_supply SET status = 'used', updated_at = ? WHERE offer = ?").bind(now, o.offer).run()
	await db.prepare('UPDATE shop_suppliers SET done = done + 1, updated_at = ? WHERE username = ?').bind(now, o.supplier).run()
	await event(db, o.id, 'released', `Liberado (${by})`, now)
	if (o.supplier) await d.tell?.(o.supplier, `✅ <b>Tienda</b>: liberados tus ${o.pay_qusd} QUSD por el pedido de ${fmtSaldo(o.saldo)} de saldo. Gracias.`).catch(() => {})
}

// El cliente dice si le llegó (desde la página de su pedido)
export async function confirm(d: ShopDeps, id: string, key: string, got: boolean, now: number) {
	const db = d.env.DB
	const o = await orderOf(db, id)
	if (!o || o.view_key !== key) throw new ShopError(404, 'No encuentro ese pedido')
	if (!['supplier_paid', 'released', 'assigned'].includes(o.status)) throw new ShopError(409, 'Ahora no se puede confirmar este pedido')
	if (got) {
		await db.prepare("UPDATE shop_orders SET confirmed_at = ?, status = CASE WHEN status = 'released' THEN 'confirmed' ELSE status END, updated_at = ? WHERE id = ?").bind(now, now, id).run()
		await event(db, id, 'confirmed', 'El cliente dice que le llegó', now)
		const cfg = await loadConfig(db)
		const fresh = (await orderOf(db, id))!
		if (cfg.release === 'auto' && fresh.status === 'supplier_paid') {
			await release(d, fresh, 'el cliente confirmó', now)
			await db.prepare("UPDATE shop_orders SET status = 'confirmed', updated_at = ? WHERE id = ?").bind(now, id).run()
		}
	} else {
		await db.prepare("UPDATE shop_orders SET status = 'complaint', updated_at = ? WHERE id = ?").bind(now, id).run()
		if (o.supplier) await db.prepare('UPDATE shop_suppliers SET complaints = complaints + 1, updated_at = ? WHERE username = ?').bind(now, o.supplier).run()
		await event(db, id, 'complaint', 'El cliente dice que NO le llegó', now)
		await alert(d, o, `⚠️ el cliente del ${o.phone} dice que <b>no le llegó</b> el saldo (proveedor @${o.supplier ?? '—'}). Revísalo.`)
	}
}

// ── La vuelta de cada minuto ──────────────────────────────────────────

const ORDER_STATE = (o: P2POffer, ord: string | null) => {
	const mine = (ord && o.Orders?.find((x) => x.uuid === ord)) || null
	return mine ? mine.status : o.status
}

export async function tick(d: ShopDeps, now: number) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	const { results } = await db.prepare("SELECT * FROM shop_orders WHERE status IN ('pending','paid','assigned','supplier_paid') ORDER BY created_at LIMIT 50").all<Order>()
	for (const o of results ?? []) {
		try {
			if (o.status === 'pending') {
				if (now - o.created_at > 35 * 60_000) {
					await db.prepare("UPDATE shop_orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").bind(now, o.id).run()
					await event(db, o.id, 'expired', 'No se pagó la factura a tiempo', now)
				} else if (await checkPaid(d, o, now).catch(() => false)) await assign(d, (await orderOf(db, o.id))!, now)
				continue
			}
			if (o.status === 'paid') {
				if (await assign(d, o, now)) continue
				if (now - (o.paid_at ?? o.updated_at) > cfg.holdMin * 60_000 && now - o.updated_at > cfg.holdMin * 60_000) {
					await db.prepare("UPDATE shop_orders SET status = 'refund', updated_at = ? WHERE id = ? AND status = 'paid'").bind(now, o.id).run()
					await event(db, o.id, 'refund', 'Sin proveedor a tiempo: hay que devolverlo', now)
					await alert(d, o, `sin proveedor para ${fmtSaldo(o.saldo)} de saldo: <b>hay que devolverle ${o.price_usd} USD</b> a @${o.payer ?? '—'}.`)
				}
				continue
			}
			if (!d.qp || !o.offer) continue
			const offer = await d.qp.getOffer(o.offer).catch(() => null)
			if (!offer) continue
			const st = ORDER_STATE(offer, o.ord)
			if (o.status === 'assigned') {
				if (st === 'paid') {
					await db.prepare("UPDATE shop_orders SET status = 'supplier_paid', supplier_paid_at = ?, updated_at = ? WHERE id = ? AND status = 'assigned'").bind(now, now, o.id).run()
					await event(db, o.id, 'supplier_paid', `@${o.supplier} marcó pagado`, now)
					await alert(d, o, `@${o.supplier} dice que mandó ${fmtSaldo(o.saldo)} de saldo al ${o.phone}.${cfg.release === 'manual' ? ' <b>Revisa y libera.</b>' : ''}`)
				} else if (st === 'cancelled' || st === 'open') {
					// La orden desapareció (QvaPay la canceló o el proveedor la dejó): a buscar otro
					await unassign(d, o, 'missed', `La orden con @${o.supplier} se cerró sin pagarse`, now)
					await assign(d, (await orderOf(db, o.id))!, now)
				} else if (now - (o.assigned_at ?? now) > cfg.assignMin * 60_000) {
					await unassign(d, o, 'missed', `@${o.supplier} no lo cumplió en ${cfg.assignMin} minutos`, now)
					await assign(d, (await orderOf(db, o.id))!, now)
				}
				continue
			}
			if (o.status === 'supplier_paid') {
				// Liberado o en disputa fuera de la tienda: se apunta
				if (st === 'completed') {
					await db.prepare("UPDATE shop_orders SET status = 'released', released_at = ?, updated_at = ? WHERE id = ?").bind(now, now, o.id).run()
					await event(db, o.id, 'released', 'Liberado fuera del panel', now)
				} else if (cfg.release === 'auto' && now - (o.supplier_paid_at ?? now) > cfg.autoReleaseMin * 60_000) await release(d, o, `automático, ${cfg.autoReleaseMin} min sin queja`, now)
			}
		} catch (err) {
			console.error(`tienda, pedido ${o.id}: ${(err as Error).message}`)
		}
	}
}

// ── Acciones del panel ────────────────────────────────────────────────

export async function adminAction(d: ShopDeps, id: string, action: string, note: string, now: number) {
	const db = d.env.DB
	const o = await orderOf(db, id)
	if (!o) throw new ShopError(404, 'No existe ese pedido')
	if (action === 'release') return release(d, o, 'desde el panel', now)
	if (action === 'reassign') {
		// Marcado pagado ya no: cancelarlo abriría una disputa. Se libera o se resuelve en QvaPay
		if (o.status !== 'assigned') throw new ShopError(409, o.status === 'supplier_paid' ? 'El proveedor ya marcó pagado: libéralo o resuélvelo en QvaPay' : 'Solo se pasa a otro un pedido asignado')
		await unassign(d, o, 'admin', `Pasado a otro proveedor desde el panel${note ? `: ${note}` : ''}`, now)
		if (!(await assign(d, (await orderOf(db, id))!, now))) await event(db, id, 'waiting', 'Sin otro proveedor ahora: se retiene', now)
		return
	}
	if (action === 'cancel') {
		if (o.status === 'supplier_paid') throw new ShopError(409, 'El proveedor ya marcó pagado: libéralo o resuélvelo en QvaPay')
		if (o.status === 'assigned') await unassign(d, o, 'admin', 'Cancelada la orden con el proveedor desde el panel', now)
		await db.prepare("UPDATE shop_orders SET status = CASE WHEN paid_at IS NULL THEN 'cancelled' ELSE 'refund' END, updated_at = ? WHERE id = ?").bind(now, id).run()
		await event(db, id, 'cancelled', `Cancelado desde el panel${note ? `: ${note}` : ''}`, now)
		return
	}
	if (action === 'retry') {
		if (o.status !== 'refund' && o.status !== 'paid') throw new ShopError(409, 'Solo se reintenta un pedido pagado sin proveedor')
		await db.prepare("UPDATE shop_orders SET status = 'paid', tried = '', updated_at = ? WHERE id = ?").bind(now, id).run()
		await event(db, id, 'retry', 'Volver a buscar proveedor (desde el panel)', now)
		await assign(d, (await orderOf(db, id))!, now)
		return
	}
	if (action === 'refunded') {
		if (o.status !== 'refund' && o.status !== 'complaint') throw new ShopError(409, 'Ese pedido no está para devolver')
		await db.prepare("UPDATE shop_orders SET status = 'refunded', updated_at = ? WHERE id = ?").bind(now, id).run()
		await event(db, id, 'refunded', `Devuelto${note ? `: ${note}` : ''}`, now)
		return
	}
	if (action === 'resolve') {
		if (o.status !== 'complaint') throw new ShopError(409, 'Ese pedido no tiene queja')
		await db.prepare(`UPDATE shop_orders SET status = CASE WHEN released_at IS NULL THEN 'supplier_paid' ELSE 'confirmed' END, updated_at = ? WHERE id = ?`).bind(now, id).run()
		await event(db, id, 'resolved', `Queja resuelta${note ? `: ${note}` : ''}`, now)
		return
	}
	if (action === 'note') {
		await db.prepare('UPDATE shop_orders SET note = ?, updated_at = ? WHERE id = ?').bind(note.slice(0, 500) || null, now, id).run()
		return
	}
	throw new ShopError(400, 'Acción desconocida')
}
