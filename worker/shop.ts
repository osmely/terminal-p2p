// Tienda de recargas de saldo ETECSA (terminalp2p.com/compras). El cliente elige un paquete, pone el número cubano y
// paga con una factura de QvaPay. Se cumple como la tienda de QvaPay (@skymind): la cuenta de la tienda publica en el P2P
// una oferta «doy QUSD, pido saldo» con el número del cliente en los datos de pago, pagando algo más que @skymind para
// que la tomen en segundos, y solo con quien tiene historial (los requisitos los hace cumplir QvaPay). Quien la toma
// manda el saldo al cliente y la marca pagada; la tienda libera los QUSD (a mano desde el panel, o solo si así se pone,
// al confirmar el cliente o al pasar un rato sin queja).
//
// La tienda solo vende lo que puede pagar: QvaPay bloquea los QUSD de la oferta al publicarla, así que hace falta saldo
// en la cuenta de la tienda (con su propia app de comerciante, las facturas cobran en ella)
import { notify, type AlertEnv } from './alerts.ts'
import type { D1 } from './rates.ts'
import { cleanPhone } from './sms.ts'
import { assignAddress, checkHash, cleanTxHash, clientConfig, deposits, USDT_NETS, usdtPrice, type TronDealerEnv, type UsdtNet } from './trondealer.ts'
import type { CreateOfferBody, P2POffer, Requirements } from '../src/qvapay/types.ts'

// El móvil que recibe la recarga, como +53XXXXXXXX: acepta espacios, guiones, +53, 53 o 0053 delante
export function shopPhone(v: unknown): string | null {
	const d = String(v ?? '').replace(/[\s\-().]/g, '').replace(/^(?:\+|00)?53(?=\d{8}$)/, '')
	const p = cleanPhone(d)
	return p && /^\+535\d{7}$/.test(p) ? p : null
}

export const COIN = 'ETECSA'
const QVAPAY = 'https://api.qvapay.com'

export interface ShopConfig {
	// La página de la tienda acepta pedidos
	on: boolean
	// manual: se libera desde el panel. auto: al confirmar el cliente o al pasar autoReleaseMin sin queja
	release: 'manual' | 'auto'
	autoReleaseMin: number
	// Saldo por QUSD que pide la oferta a quien cumple: menos que @skymind (unos 265), así quien lo manda gana más con nosotros
	payRate: number
	// Requisitos de la oferta (valores que acepta QvaPay; 0: sin ese requisito)
	minOps: number
	minRating: number
	minDays: number
	// Minutos que una oferta puede estar publicada sin que nadie la tome; luego se quita y el pedido queda para devolver
	publishMin: number
	// Ofertas abiertas a la vez en la cuenta de la tienda (QvaPay limita cuántas puede tener una cuenta). Los pedidos que
	// pasan de ahí esperan en cola, por orden, a que se cierre una (las relámpago se toman en segundos)
	maxOffers: number
	// Precio para el cliente según el de la tienda de QvaPay (se lee cada hora), discountPct por ciento más barato; los
	// paquetes que ella no tiene, a mano
	follow: boolean
	discountPct: number
	// El seguro: lo menos que se gana, en % sobre lo que paga la tienda. Si el precio de QvaPay menos el descuento dejara
	// menos (QvaPay tarda en mover su tienda y el saldo se encareció en el P2P), el precio sube hasta ese mínimo
	minMarginPct: number
	// Lo que paga la tienda sigue a @skymind (cada hora, de sus ofertas en el feed): payBelow de saldo por QUSD menos que
	// él, así a quien lo manda le conviene más la nuestra. payRef: el ratio de @skymind la última vez que se leyó
	payFollow: boolean
	payBelow: number
	payRef?: number
	// Pago con USDT (TronDealer): por TRON (TRC20) y/o por BSC (BEP20), en paquetes desde usdtMin USD. usdtFee: sumar al
	// precio la comisión de TronDealer (con el barrido a QvaPay no la cobra: apagado)
	usdtTron: boolean
	usdtBsc: boolean
	usdtMin: number
	usdtFee: boolean
}
export const DEFAULTS: ShopConfig = { on: false, release: 'manual', autoReleaseMin: 30, payRate: 260, minOps: 25, minRating: 4.5, minDays: 30, publishMin: 30, maxOffers: 2, follow: true, discountPct: 3, minMarginPct: 5, payFollow: true, payBelow: 5, usdtTron: false, usdtBsc: false, usdtMin: 1, usdtFee: false }
const ALLOWED = { minOps: [0, 5, 10, 25, 50, 100], minRating: [0, 4, 4.5], minDays: [0, 7, 30, 90, 180, 365] }

export interface ShopEnv extends AlertEnv, TronDealerEnv {
	DB: D1
	SHOP_QP_TOKEN?: string
	QVAPAY_APP_ID?: string
	QVAPAY_APP_SECRET?: string
	// La app de comerciante de la cuenta de la tienda: así las facturas cobran en ella (y tiene con qué publicar la oferta).
	// Sin ella, las de Pro (y el dinero hay que pasarlo a la cuenta de la tienda a mano)
	SHOP_APP_ID?: string
	SHOP_APP_SECRET?: string
	TELEGRAM_BOT_TOKEN?: string
	STAGING?: string
}

export interface Package {
	id: number
	saldo: number
	price_usd: number
	pay_qusd: number
	active: number
	updated_at: number
	ref_usd?: number | null
	ref_at?: number | null
}
// pending: esperando el pago · paid: pagado, por publicar la oferta · published: la oferta está en el P2P ·
// taken: alguien la tomó y tiene que mandar el saldo · supplier_paid: dice que lo mandó · released: liberado ·
// confirmed: el cliente dijo que le llegó · complaint: dice que no · refund: hay que devolverlo · refunded · expired ·
// cancelled
export type OrderStatus = 'pending' | 'paid' | 'published' | 'taken' | 'supplier_paid' | 'released' | 'confirmed' | 'complaint' | 'refund' | 'refunded' | 'expired' | 'cancelled'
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
	// Quien tomó la oferta (el que manda el saldo)
	supplier: string | null
	offer: string | null
	ord: string | null
	tried: string
	created_at: number
	paid_at: number | null
	// Cuándo se publicó la oferta (published) o cuándo la tomaron (taken)
	assigned_at: number | null
	supplier_paid_at: number | null
	released_at: number | null
	confirmed_at: number | null
	updated_at: number
	note: string | null
	// Pago: con factura de QvaPay o con USDT (dirección de TronDealer de un solo uso, en TRON o BSC)
	pay_method: 'qvapay' | 'usdt'
	pay_network: UsdtNet | null
	pay_address: string | null
	pay_usdt: number | null
	got_usdt: number
	seen_at: number | null
	refund_to: string | null
}

// Lo que la tienda usa de QvaPay con el token de su cuenta (src/qvapay/client.ts)
export interface ShopQp {
	me(): Promise<{ uuid: string; username: string; balance: number }>
	createOffer(body: CreateOfferBody): Promise<{ p2p: { uuid: string } }>
	getOffer(uuid: string, urgent?: boolean): Promise<P2POffer>
	cancelOrder(uuid: string, order?: string): Promise<unknown>
	markReceived(uuid: string, order?: string): Promise<unknown>
	getChat(uuid: string, order?: string): Promise<{ id: string; peer_id: string; message: string | null; image: string | null; created_at: string }[]>
}
export interface ShopDeps {
	env: ShopEnv
	qp: ShopQp | null
	fetcher?: typeof fetch
}

export class ShopError extends Error {
	status: number
	constructor(status: number, message: string) {
		super(message)
		this.status = status
	}
}

// ── Configuración y paquetes ──────────────────────────────────────────

export async function loadConfig(db: D1): Promise<ShopConfig> {
	const r = await db.prepare('SELECT json FROM shop_config WHERE id = 1').first<{ json: string }>().catch(() => null)
	// Los precios siempre siguen a la tienda de QvaPay (no hay paquetes ni precios a mano)
	try {
		return { ...DEFAULTS, ...(r ? (JSON.parse(r.json) as Partial<ShopConfig>) : {}), follow: true }
	} catch {
		return { ...DEFAULTS }
	}
}
export function cleanConfig(b: Record<string, unknown>, prev: ShopConfig): ShopConfig | string {
	const n = (k: keyof ShopConfig) => (b[k] === undefined || b[k] === '' ? (prev[k] as number) : Number(b[k]))
	const c: ShopConfig = {
		on: b.on === undefined ? prev.on : b.on === true || b.on === '1',
		release: b.release === 'auto' ? 'auto' : b.release === 'manual' ? 'manual' : prev.release,
		autoReleaseMin: Math.round(n('autoReleaseMin')),
		payRate: Math.round(n('payRate') * 10) / 10,
		minOps: n('minOps'),
		minRating: n('minRating'),
		minDays: n('minDays'),
		publishMin: Math.round(n('publishMin')),
		maxOffers: Math.round(n('maxOffers')),
		follow: true,
		discountPct: Math.round(n('discountPct') * 10) / 10,
		minMarginPct: Math.round(n('minMarginPct') * 10) / 10,
		payFollow: b.payFollow === undefined ? prev.payFollow : b.payFollow === true || b.payFollow === '1',
		payBelow: Math.round(n('payBelow') * 10) / 10,
		...(prev.payRef ? { payRef: prev.payRef } : {}),
		usdtTron: b.usdtTron === undefined ? prev.usdtTron : b.usdtTron === true || b.usdtTron === '1',
		usdtBsc: b.usdtBsc === undefined ? prev.usdtBsc : b.usdtBsc === true || b.usdtBsc === '1',
		usdtMin: Math.round(n('usdtMin') * 100) / 100,
		usdtFee: b.usdtFee === undefined ? prev.usdtFee : b.usdtFee === true || b.usdtFee === '1',
	}
	if (!(c.autoReleaseMin >= 1 && c.autoReleaseMin <= 1440)) return 'La liberación automática: de 1 a 1,440 minutos'
	if (!(c.payRate >= 150 && c.payRate <= 400)) return 'Lo que paga la tienda: de 150 a 400 de saldo por QUSD'
	if (!ALLOWED.minOps.includes(c.minOps) || !ALLOWED.minRating.includes(c.minRating) || !ALLOWED.minDays.includes(c.minDays)) return 'Esos requisitos no los acepta QvaPay'
	if (!(c.publishMin >= 5 && c.publishMin <= 600)) return 'El tiempo publicada sin que la tomen: de 5 a 600 minutos'
	if (!(c.maxOffers >= 1 && c.maxOffers <= 50)) return 'Ofertas a la vez: de 1 a 50'
	if (!(c.discountPct >= 0 && c.discountPct <= 30)) return 'Más barato que QvaPay: de 0 a 30 por ciento'
	if (!(c.payBelow >= 0 && c.payBelow <= 50)) return 'Por debajo de @skymind: de 0 a 50 de saldo por QUSD'
	if (!(c.minMarginPct >= 0 && c.minMarginPct <= 100)) return 'El margen mínimo: de 0 a 100 por ciento'
	if (!(c.usdtMin >= 1 && c.usdtMin <= 1000)) return 'El mínimo para pagar con USDT: de 1 a 1,000 USD'
	return c
}
export const saveConfig = (db: D1, c: ShopConfig, now: number) =>
	db.prepare('INSERT INTO shop_config (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at').bind(JSON.stringify(c), now).run()

// Lo que la tienda paga por un paquete: el saldo al precio de la tienda, redondeado arriba al céntimo
export const payOf = (saldo: number, c: ShopConfig) => Math.ceil((saldo / c.payRate) * 100 - 1e-9) / 100
// El piso de un paquete: lo que paga la tienda más el margen mínimo, redondeado arriba al céntimo. Nunca se vende por debajo
export const floorOf = (saldo: number, c: ShopConfig) => Math.ceil(payOf(saldo, c) * (100 + c.minMarginPct) - 1e-6) / 100

export const listPackages = async (db: D1, all = false) =>
	(await db.prepare(`SELECT * FROM shop_packages ${all ? '' : 'WHERE active = 1'} ORDER BY saldo`).all<Package>()).results ?? []
export async function savePackage(db: D1, p: { id?: number; saldo: unknown; price_usd: unknown; active?: unknown }, now: number) {
	const saldo = Math.round(Number(p.saldo))
	const price = Math.round(Number(p.price_usd) * 100) / 100
	if (!(saldo >= 20 && saldo <= 100_000)) throw new ShopError(400, 'El saldo del paquete: de 20 a 100,000')
	const cfg = await loadConfig(db)
	const floor = floorOf(saldo, cfg)
	if (!(price >= floor)) throw new ShopError(400, `El precio para el cliente no puede ser menor que ${floor} USD: lo que paga la tienda (${payOf(saldo, cfg)} QUSD) más el margen mínimo (${cfg.minMarginPct}%)`)
	const active = p.active === undefined ? 1 : p.active === true || p.active === '1' ? 1 : 0
	if (p.id) await db.prepare('UPDATE shop_packages SET saldo = ?, price_usd = ?, active = ?, updated_at = ? WHERE id = ?').bind(saldo, price, active, now, p.id).run()
	else await db.prepare('INSERT INTO shop_packages (saldo, price_usd, pay_qusd, active, updated_at) VALUES (?, ?, 0, ?, ?)').bind(saldo, price, active, now).run()
}

// ── Los precios de la tienda de QvaPay ────────────────────────────────

// Su catálogo público de Cubacel (sin token; 30 consultas por minuto por IP). Los planes de saldo vienen como
// «PLAN de SALDO» de tipo P2P, con el saldo en external_amount. Devuelve saldo → precio (USD), o null si no se pudo leer
export async function qvapayPrices(fetcher: typeof fetch = fetch): Promise<Map<number, number> | null> {
	try {
		const r = await fetcher(`${QVAPAY}/store/topup-catalog?country=CU&brand=Cubacel`, { headers: { Accept: 'application/json' } })
		if (!r.ok) return null
		const j = (await r.json()) as { offers?: { name?: string; sub_type?: string; external?: boolean; external_amount?: number; price?: number }[] }
		const m = new Map<number, number>()
		for (const o of j.offers ?? []) {
			const saldo = Number(o.external_amount)
			const price = Number(o.price)
			if (o.external || !/saldo/i.test(o.name ?? '') || !(saldo > 0) || !(price > 0)) continue
			m.set(saldo, Math.round(price * 100) / 100)
		}
		return m.size ? m : null
	} catch {
		return null
	}
}

// A cuánto publica @skymind (saldo por QUSD): la mediana de sus ofertas de ETECSA de las últimas 6 h en el feed (hacen
// falta al menos 3). null si no publicó
export const PAY_REF_USER = 'skymind'
export async function skymindRate(db: D1, now: number): Promise<number | null> {
	const rows =
		(
			await db
				.prepare("SELECT amount, receive FROM feed_log WHERE coin = ? AND username = ? AND type = 'sell' AND event IN ('created', 'range_created') AND amount > 0 AND receive > 0 AND t > ? ORDER BY t DESC LIMIT 30")
				.bind(COIN, PAY_REF_USER, now - 6 * 3_600_000)
				.all<{ amount: number; receive: number }>()
				.catch(() => ({ results: [] as { amount: number; receive: number }[] }))
		).results ?? []
	if (rows.length < 3) return null
	const r = rows.map((x) => x.receive / x.amount).sort((a, b) => a - b)
	const mid = r.length >> 1
	return Math.round((r.length % 2 ? r[mid] : (r[mid - 1] + r[mid]) / 2) * 10) / 10
}
// Lo que paga la tienda, al día con @skymind (payBelow menos). Se guarda en la configuración; sin datos, queda como estaba
async function followPay(db: D1, cfg: ShopConfig, now: number) {
	const ref = await skymindRate(db, now)
	if (ref === null) return null
	const rate = Math.min(400, Math.max(150, Math.round((ref - cfg.payBelow) * 10) / 10))
	if (rate !== cfg.payRate || ref !== cfg.payRef) {
		cfg.payRate = rate
		cfg.payRef = ref
		await saveConfig(db, cfg, now)
	}
	return { ref, rate }
}

/**
 * Ningún paquete por debajo de su piso (lo que paga la tienda más el margen mínimo): también los de precio a mano, que
 * QvaPay no vende. Si el saldo se encarece y lo que paga la tienda sube, el precio sube con él, y se avisa una vez por
 * paquete y precio. Devuelve cuántos subió
 */
export async function enforceFloors(d: ShopDeps, cfg: ShopConfig, now: number) {
	const db = d.env.DB
	let raised = 0
	for (const p of await listPackages(db, true)) {
		const floor = floorOf(p.saldo, cfg)
		if (p.price_usd >= floor) continue
		const r = await db.prepare('UPDATE shop_packages SET price_usd = ?, updated_at = ? WHERE id = ? AND price_usd < ?').bind(floor, now, p.id, floor).run()
		if (!r.meta?.changes) continue
		raised++
		await alertOnce(d, { id: 'precios' }, `floor-${p.id}-${floor}`, `el paquete de ${fmtSaldo(p.saldo)} de saldo estaba a ${p.price_usd} USD, por debajo de lo que cuesta (${payOf(p.saldo, cfg)} QUSD más el ${cfg.minMarginPct}%): <b>subió a ${floor} USD</b>.`, now)
	}
	return raised
}

const FOLLOW_EVERY = 3_600_000
const FOLLOW_RETRY = 600_000
let followTried = 0
// Una vez por hora: primero lo que paga la tienda (si sigue a @skymind); luego cada paquete que QvaPay también vende
// queda a su precio menos el descuento (nunca por debajo de lo que paga la tienda más el margen mínimo en %). Si lleva más de
// 6 h sin poder leer los de QvaPay, avisa una vez al día
export async function followPrices(d: ShopDeps, now: number, force = false) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	if (!cfg.follow && !cfg.payFollow) return null
	if (!force && now - followTried < (cfg.follow ? FOLLOW_RETRY : FOLLOW_EVERY)) return null
	const last = cfg.follow ? ((await db.prepare('SELECT MAX(ref_at) AS t FROM shop_packages').first<{ t: number | null }>())?.t ?? 0) : 0
	if (!force && cfg.follow && now - last < FOLLOW_EVERY) return null
	followTried = now
	const pay = cfg.payFollow ? await followPay(db, cfg, now) : null
	// Lo que paga la tienda pudo subir: ningún paquete queda por debajo de su piso, aunque no se lean los precios de QvaPay
	await enforceFloors(d, cfg, now)
	if (!cfg.follow) return { changed: 0, ref: null, pay }
	const ref = await qvapayPrices(d.fetcher)
	if (!ref) {
		if (now - last > 6 * FOLLOW_EVERY) await alertOnce(d, { id: 'precios' }, `prices-fail-${Math.floor(now / 86_400_000)}`, 'no pude leer los precios de la tienda de QvaPay. Los precios se quedan como estaban.', now)
		return pay ? { changed: 0, ref: null, pay } : null
	}
	// Los paquetes son los de la tienda de QvaPay, todos automáticos: su precio menos el descuento, nunca por debajo del
	// piso. Lo que ella deja de vender se apaga (sin su precio no hay referencia) y lo que empieza a vender se añade
	let changed = 0
	const day = Math.floor(now / 86_400_000)
	const priceOf = (saldo: number, theirs: number) => Math.max(Math.floor(theirs * (100 - cfg.discountPct) + 1e-6) / 100, floorOf(saldo, cfg))
	const known = new Set<number>()
	for (const p of await listPackages(db, true)) {
		known.add(p.saldo)
		const theirs = ref.get(p.saldo)
		if (theirs === undefined) {
			if (!p.active && p.ref_usd == null) continue
			await db.prepare('UPDATE shop_packages SET active = 0, ref_usd = NULL, ref_at = NULL, updated_at = ? WHERE id = ?').bind(now, p.id).run()
			changed++
			if (p.active) await alertOnce(d, { id: 'precios' }, `off-${p.id}-${day}`, `la tienda de QvaPay no vende el paquete de ${fmtSaldo(p.saldo)} de saldo: <b>se apagó</b> (sin su precio no hay referencia).`, now)
			continue
		}
		const price = priceOf(p.saldo, theirs)
		if (price !== p.price_usd || !p.active) changed++
		await db.prepare('UPDATE shop_packages SET active = 1, ref_usd = ?, ref_at = ?, price_usd = ?, updated_at = CASE WHEN price_usd = ? AND active = 1 THEN updated_at ELSE ? END WHERE id = ?').bind(theirs, now, price, price, now, p.id).run()
	}
	for (const [saldo, theirs] of ref) {
		if (known.has(saldo) || !(saldo >= 20 && saldo <= 100_000)) continue
		await db.prepare('INSERT INTO shop_packages (saldo, price_usd, pay_qusd, active, ref_usd, ref_at, updated_at) VALUES (?, ?, 0, 1, ?, ?, ?)').bind(saldo, priceOf(saldo, theirs), theirs, now, now).run()
		changed++
		await alertOnce(d, { id: 'precios' }, `new-${saldo}`, `la tienda de QvaPay vende un paquete nuevo de ${fmtSaldo(saldo)} de saldo: <b>se añadió</b> a ${priceOf(saldo, theirs)} USD.`, now)
	}
	return { changed, ref, pay }
}

// ── Lo que hay para vender ────────────────────────────────────────────

// El saldo libre de la cuenta de la tienda (QvaPay bloquea lo de cada oferta publicada), leído como mucho cada 30 s
let balanceAt = 0
let balance: number | null = null
export async function storeBalance(d: ShopDeps, now: number, fresh = false) {
	if (!d.qp) return null
	if (fresh || now - balanceAt > 30_000) {
		balance = await d.qp.me().then((m) => Number(m.balance)).catch(() => balance)
		balanceAt = now
	}
	return balance
}
// Los paquetes, con lo que paga la tienda y si hoy se pueden vender (hay saldo en la tienda para su oferta)
export async function availability(d: ShopDeps, now = Date.now(), fresh = false) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	const bal = await storeBalance(d, now, fresh)
	// Lo que ya está comprometido en pedidos pagados que aún no tienen oferta
	const owed = (await db.prepare("SELECT COALESCE(SUM(pay_qusd), 0) AS t FROM shop_orders WHERE status IN ('pending','paid')").first<{ t: number }>())?.t ?? 0
	return (await listPackages(db)).map((p) => {
		const pay = payOf(p.saldo, cfg)
		// A pérdida, nunca: si el precio no cubre lo que paga la tienda, no se vende (hasta que enforceFloors lo suba)
		return { ...p, pay_qusd: pay, available: bal === null || p.price_usd < pay ? 0 : bal - owed >= pay ? 1 : 0 }
	})
}

// ── Pedidos ───────────────────────────────────────────────────────────

const rid = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('')
export const orderOf = (db: D1, id: string) => db.prepare('SELECT * FROM shop_orders WHERE id = ?').bind(id).first<Order>()

export async function event(db: D1, order: string, kind: string, text: string, now: number) {
	await db.prepare('INSERT INTO shop_events (order_id, at, kind, text) VALUES (?, ?, ?, ?)').bind(order, now, kind, text.slice(0, 500)).run()
}
const fmtSaldo = (n: number) => n.toLocaleString('en-US')
const alert = (d: ShopDeps, o: { id: string }, text: string) => notify(d.env, `🛒 <b>Tienda</b>: ${text}`, `/admin/pro?view=tienda&pedido=${o.id}`, d.fetcher).catch(() => false)
// Avisar una sola vez por pedido de lo mismo (los reintentos no repiten el aviso)
async function alertOnce(d: ShopDeps, o: { id: string }, kind: string, text: string, now: number) {
	const seen = await d.env.DB.prepare('SELECT 1 AS x FROM shop_events WHERE order_id = ? AND kind = ?').bind(o.id, kind).first()
	if (seen) return
	await event(d.env.DB, o.id, kind, text.replace(/<[^>]+>/g, ''), now)
	await alert(d, o, text)
}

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

// Las redes de USDT abiertas en la tienda
export const usdtNets = (cfg: ShopConfig): UsdtNet[] => USDT_NETS.filter((n) => (n === 'tron' ? cfg.usdtTron : cfg.usdtBsc))

// A dónde devolver el dinero si no se puede enviar (opcional): un usuario de QvaPay o una dirección, sin nada raro
export function cleanRefundTo(v: unknown): string | null {
	const t = String(v ?? '').trim().replace(/\s+/g, '')
	if (!t) return null
	if (/^@?[A-Za-z0-9_.-]{2,40}$/.test(t) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(t) || /^0x[0-9a-fA-F]{40}$/.test(t)) return t
	throw new ShopError(400, 'Para devolverte: tu usuario de QvaPay o una dirección de USDT')
}

// Un pedido nuevo: solo si la tienda puede pagarlo. Con QvaPay devuelve la factura; con USDT, la dirección de un solo
// uso (en la red que eligió) y lo que tiene que llegar
export async function createOrder(d: ShopDeps, packageId: unknown, phoneRaw: unknown, origin: string, now: number, pay: { method?: unknown; network?: unknown; refundTo?: unknown } = {}) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	if (!cfg.on) throw new ShopError(503, 'La tienda está cerrada ahora mismo')
	// Solo móviles de Cubacel: +53 y 8 cifras que empiezan por 5 (como pide la tienda de QvaPay)
	const phone = shopPhone(phoneRaw)
	if (!phone) throw new ShopError(400, 'Pon un móvil cubano de 8 cifras que empiece por 5 (por ejemplo 5123 4567)')
	// Cada pedido sin pagar reserva saldo de la tienda 35 minutos: como mucho 2 por número (si no, unos pocos pedidos
	// falsos dejarían la tienda «agotada»)
	const unpaid = (await db.prepare("SELECT COUNT(*) AS n FROM shop_orders WHERE phone = ? AND status = 'pending'").bind(phone).first<{ n: number }>())?.n ?? 0
	if (unpaid >= 2) throw new ShopError(429, 'Ese número ya tiene pedidos sin pagar: págalos o espera a que venzan (30 minutos)')
	const usdt = pay.method === 'usdt'
	const net = usdt ? (usdtNets(cfg).find((n) => n === pay.network) ?? null) : null
	if (usdt && !net) throw new ShopError(400, 'Ese pago con USDT no está disponible ahora')
	const refundTo = usdt ? cleanRefundTo(pay.refundTo) : null
	const p = (await availability(d, now, true)).find((x) => x.id === Number(packageId))
	if (!p) throw new ShopError(400, 'Ese paquete no existe')
	if (!p.available) throw new ShopError(409, 'Ese paquete se agotó justo ahora. Prueba con otro o en un rato')
	if (usdt && p.price_usd < cfg.usdtMin) throw new ShopError(400, `Con USDT, desde ${cfg.usdtMin} USD. Este paquete, con QvaPay`)
	const id = `sh-${rid(10)}`
	const key = rid(16)
	if (net) {
		// Antes de dar una dirección: TronDealer sigue mandando lo cobrado a la cuenta esperada (cada 5 min como mucho)
		if ((await watchTronDealer(d, now)) === false) throw new ShopError(503, 'El pago con USDT no está disponible ahora. Prueba con QvaPay')
		const address = await assignAddress(d.env, net, id, d.fetcher).catch((err) => {
			throw new ShopError(502, `No se pudo preparar el pago con USDT: ${(err as Error).message}`)
		})
		const amount = usdtPrice(p.price_usd, cfg.usdtFee)
		await db
			.prepare("INSERT INTO shop_orders (id, view_key, package_id, saldo, price_usd, pay_qusd, phone, status, pay_method, pay_network, pay_address, pay_usdt, refund_to, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'usdt', ?, ?, ?, ?, ?, ?)")
			.bind(id, key, p.id, p.saldo, p.price_usd, p.pay_qusd, phone, net, address, amount, refundTo, now, now)
			.run()
		await event(db, id, 'created', `Pedido de ${fmtSaldo(p.saldo)} de saldo al ${phone}: ${amount} USDT por ${net === 'tron' ? 'TRON' : 'BSC'} a ${address}`, now)
		return { id, key, usdt: { network: net, address, amount } }
	}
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

// Tolerancia al cobrar en USDT: lo que se come el redondeo o una comisión del exchange que el cliente no sumó
const USDT_SLACK = 0.99

/**
 * ¿Llegó el pago en USDT? Solo cuenta lo que TronDealer da por confirmado al consultarlo (el aviso solo dice qué mirar).
 * Cada pago se guarda una vez (shop_payments): un aviso repetido no suma dos veces. Con todo el monto, el pedido pasa a
 * pagado, también si ya había vencido (pagó tarde) y el paquete se puede cumplir. Devuelve true si quedó pagado
 */
export async function checkUsdtPaid(d: ShopDeps, o: Order, now: number) {
	if (o.pay_method !== 'usdt' || !o.pay_network || !o.pay_address || o.pay_usdt === null) return false
	// Pendiente, vencido o «para devolver» por un pago incompleto (nunca pagado): un pago que se completa lo revive
	if (!(['pending', 'expired'].includes(o.status) || (o.status === 'refund' && !o.paid_at))) return false
	const db = d.env.DB
	const deps = await deposits(d.env, o.pay_network, o.pay_address, d.fetcher)
	for (const p of deps.filter((x) => x.confirmed)) {
		await db.prepare('INSERT OR IGNORE INTO shop_payments (tx, address, order_id, network, asset, amount, at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(p.key, o.pay_address, o.id, o.pay_network, p.asset, p.amount, now).run()
	}
	const got = Math.round(((await db.prepare('SELECT COALESCE(SUM(amount), 0) AS t FROM shop_payments WHERE order_id = ?').bind(o.id).first<{ t: number }>())?.t ?? 0) * 1e6) / 1e6
	const seen = deps.some((x) => !x.confirmed)
	await db.prepare('UPDATE shop_orders SET got_usdt = ?, seen_at = CASE WHEN ? THEN COALESCE(seen_at, ?) ELSE seen_at END, updated_at = ? WHERE id = ?').bind(got, seen ? 1 : 0, now, now, o.id).run()
	if (got > o.got_usdt + 1e-9) await event(db, o.id, 'usdt', `Llegaron ${got} USDT de ${o.pay_usdt} (${o.pay_network === 'tron' ? 'TRON' : 'BSC'})`, now)
	if (!(got >= o.pay_usdt * USDT_SLACK - 1e-6)) return false
	const r = await db.prepare("UPDATE shop_orders SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ? AND paid_at IS NULL AND status IN ('pending','expired','refund')").bind(now, now, o.id).run()
	if (r.meta?.changes) {
		await event(db, o.id, 'paid', `Pagado con ${got} USDT${o.status === 'expired' ? ' (llegó tarde)' : ''}`, now)
		await alert(d, o, `pedido pagado con USDT: ${fmtSaldo(o.saldo)} de saldo al ${o.phone} (${got} USDT).`)
		if (got > o.pay_usdt + 0.5) await alertOnce(d, o, 'overpaid', `el pedido de ${fmtSaldo(o.saldo)} de saldo se pagó con <b>${Math.round((got - o.pay_usdt) * 100) / 100} USDT de más</b>: hay que devolverlo${o.refund_to ? ` a ${o.refund_to}` : ''}.`, now)
	}
	return true
}

/**
 * El cliente dice que pagó y no aparece: declara el hash de su transacción. TronDealer lo comprueba en la red (deja de mirar
 * una dirección de un solo uso tras el primer barrido: un segundo pago a ella solo se ve así) y luego se mira el pedido
 * como siempre. Como mucho uno cada 30 s y 10 por pedido. Devuelve si quedó pagado
 */
export async function declareHash(d: ShopDeps, id: string, key: string, txRaw: unknown, now: number) {
	const db = d.env.DB
	const o = await orderOf(db, id)
	if (!o || o.view_key !== key) throw new ShopError(404, 'No encuentro ese pedido')
	if (o.pay_method !== 'usdt' || !o.pay_network || !o.pay_address || o.paid_at) throw new ShopError(409, 'Este pedido ya no espera un pago')
	if (!['pending', 'expired', 'refund'].includes(o.status)) throw new ShopError(409, 'Este pedido ya no espera un pago')
	const tx = cleanTxHash(o.pay_network, txRaw)
	if (!tx) throw new ShopError(400, o.pay_network === 'tron' ? 'El hash de TRON tiene 64 letras y números' : 'El hash de BSC empieza por 0x y tiene 66 caracteres')
	const tries = (await db.prepare("SELECT COUNT(*) AS n, MAX(at) AS last FROM shop_events WHERE order_id = ? AND kind = 'hash'").bind(id).first<{ n: number; last: number | null }>()) ?? { n: 0, last: null }
	if (tries.n >= 10) throw new ShopError(429, 'Ya lo intentaste muchas veces: escríbenos y lo revisamos')
	if (tries.last && now - tries.last < 30_000) throw new ShopError(429, 'Espera unos segundos y prueba otra vez')
	await event(db, id, 'hash', `El cliente declaró el pago ${tx}`, now)
	const r = await checkHash(d.env, o.pay_network, o.pay_address, tx, d.fetcher).catch((err) => {
		throw new ShopError(502, `No se pudo comprobar ahora: ${(err as Error).message}`)
	})
	if (!(await checkUsdtPaid(d, o, now))) return { paid: false, seen: r.credited || r.confirmations > 0 }
	await publish(d, (await orderOf(db, id))!, now)
	return { paid: true, seen: true }
}

/**
 * Vigila la cuenta de la tienda en TronDealer: si ya no manda lo cobrado a la cuenta de QvaPay
 * esperada (TRONDEALER_QVAPAY_ACCOUNT), alguien con la API key pudo desviar los cobros. Se apaga el pago con USDT y se avisa.
 * Sin cuenta esperada configurada, tampoco se cobra con USDT. Devuelve si está bien
 */
// Cada 5 minutos como mucho (TronDealer barre cada 10): si alguien desviara los cobros, se corta antes del siguiente
// barrido. En prod corre con el cron de cada minuto (sin trabajo extra); en staging, que no tiene cron, solo cuando
// alguien usa la tienda. Entre comprobaciones devuelve el último resultado
const WATCH_EVERY = 300_000
let watchedAt = 0
let watchedOk: boolean | null = null
export async function watchTronDealer(d: ShopDeps, now: number, force = false) {
	if (!d.env.TRONDEALER_API_KEY) return null
	if (!force && now - watchedAt < WATCH_EVERY) return watchedOk
	watchedAt = now
	const db = d.env.DB
	const cfg = await loadConfig(db)
	const want = (d.env.TRONDEALER_QVAPAY_ACCOUNT ?? '').trim()
	const c = await clientConfig(d.env, d.fetcher).catch(() => null)
	if (!c) return (watchedOk = null) // sin respuesta: se mira en la próxima vuelta
	const ok = !!want && c.active && c.payout === 'qvapay' && c.account.toLowerCase() === want.toLowerCase()
	if (!ok && (cfg.usdtTron || cfg.usdtBsc)) {
		await saveConfig(db, { ...cfg, usdtTron: false, usdtBsc: false }, now)
		await alertOnce(
			d,
			{ id: 'usdt' },
			`watch-${Math.floor(now / 86_400_000)}`,
			want
				? `⚠️ TronDealer manda lo cobrado a <b>${c.payout || '—'} ${c.account || ''}</b>, no a @${want}: <b>se apagó el pago con USDT</b>. Revisa la cuenta de TronDealer.`
				: '⚠️ falta TRONDEALER_QVAPAY_ACCOUNT: sin saber a qué cuenta debe ir lo cobrado, <b>se apagó el pago con USDT</b>.',
			now,
		)
	}
	watchedOk = ok
	return ok
}

// El aviso de TronDealer: «llegó un pago» (se marca visto) o «confirmado» (se comprueba en su API). Solo con la etiqueta
// y la dirección de un pedido en USDT; lo demás se ignora
export async function usdtNotice(d: ShopDeps, event_: string, data: { wallet_label?: unknown; to_address?: unknown }, now: number) {
	const id = String(data.wallet_label ?? '')
	if (!/^sh-[a-z0-9]{10}$/.test(id)) return
	const o = await orderOf(d.env.DB, id)
	if (!o || o.pay_method !== 'usdt' || !o.pay_address) return
	const to = String(data.to_address ?? '')
	if (to && (o.pay_network === 'tron' ? to !== o.pay_address : to.toLowerCase() !== o.pay_address.toLowerCase())) return
	if (event_ === 'transaction.incoming') {
		await d.env.DB.prepare("UPDATE shop_orders SET seen_at = COALESCE(seen_at, ?), updated_at = ? WHERE id = ? AND status = 'pending'").bind(now, now, id).run()
		return
	}
	if (event_ === 'transaction.confirmed' && (await checkUsdtPaid(d, o, now))) await publish(d, (await orderOf(d.env.DB, id))!, now)
}

// El número tal como se transfiere el saldo en Cuba: los 8 dígitos
const local = (phone: string) => phone.replace(/^\+53/, '')

// Publica en el P2P la oferta de un pedido pagado. true si quedó publicada
export async function publish(d: ShopDeps, o: Order, now: number): Promise<boolean> {
	const db = d.env.DB
	if (o.status !== 'paid' || !d.qp) return false
	const cfg = await loadConfig(db)
	// En cola si la cuenta ya tiene todas las ofertas abiertas que le caben (y por orden: antes los pedidos más viejos)
	const open = (await db.prepare("SELECT COUNT(*) AS n FROM shop_orders WHERE status IN ('published','taken','supplier_paid','complaint') AND offer IS NOT NULL").first<{ n: number }>())?.n ?? 0
	if (open >= cfg.maxOffers) return false
	const older = await db.prepare("SELECT 1 AS x FROM shop_orders WHERE status = 'paid' AND paid_at < ? LIMIT 1").bind(o.paid_at ?? now).first()
	if (older) return false
	const requirements: Requirements = {}
	if (cfg.minOps) requirements.min_completed = cfg.minOps
	if (cfg.minRating) requirements.min_rating = cfg.minRating
	if (cfg.minDays) requirements.min_account_days = cfg.minDays
	// Reservado antes de hablar con QvaPay: que otra vuelta no publique dos veces el mismo pedido
	const held = await db.prepare("UPDATE shop_orders SET status = 'published', assigned_at = ?, updated_at = ? WHERE id = ? AND status = 'paid'").bind(now, now, o.id).run()
	if (!held.meta?.changes) return false
	let uuid: string
	try {
		uuid = (
			await d.qp.createOffer({
				type: 'sell',
				coin: COIN,
				amount: o.pay_qusd,
				receive: o.saldo,
				details: [{ name: 'Celular', value: local(o.phone) }],
				offer_kind: 'fixed',
				...(Object.keys(requirements).length ? { requirements } : {}),
				// En staging, privada: se prueba sin que la tome nadie del P2P (se abre con su enlace, en el panel)
				private: d.env.STAGING === '1' ? 1 : 0,
				idempotency_key: `tp-${o.id}`,
			})
		).p2p.uuid
	} catch (err) {
		const msg = String((err as Error).message)
		await db.prepare("UPDATE shop_orders SET status = 'paid', assigned_at = NULL, updated_at = ? WHERE id = ?").bind(now, o.id).run()
		if (/saldo insuficiente|insufficient|balance/i.test(msg)) await alertOnce(d, o, 'no-balance', `⚠️ la cuenta de la tienda <b>no tiene saldo</b> para publicar la oferta (${o.pay_qusd} QUSD). Pásale QUSD; el pedido sigue esperando.`, now)
		else await alertOnce(d, o, 'publish-failed', `no se pudo publicar la oferta: ${msg.slice(0, 160)}`, now)
		return false
	}
	await db.prepare('UPDATE shop_orders SET offer = ?, updated_at = ? WHERE id = ?').bind(uuid, now, o.id).run()
	await event(db, o.id, 'published', `Oferta publicada: ${o.pay_qusd} QUSD por ${fmtSaldo(o.saldo)} de saldo`, now)
	return true
}

// Libera los QUSD a quien mandó el saldo (desde el panel, o solo en modo automático)
export async function release(d: ShopDeps, o: Order, by: string, now: number) {
	const db = d.env.DB
	if (o.status !== 'supplier_paid' && o.status !== 'complaint') throw new ShopError(409, 'Solo se libera cuando marcaron pagado')
	if (!o.offer || !d.qp) throw new ShopError(503, 'La tienda no está conectada a QvaPay')
	await d.qp.markReceived(o.offer, o.ord ?? undefined)
	await db.prepare("UPDATE shop_orders SET status = 'released', released_at = ?, updated_at = ? WHERE id = ?").bind(now, now, o.id).run()
	await event(db, o.id, 'released', `Liberado (${by})`, now)
}

// El cliente dice si le llegó (desde la página de su pedido)
export async function confirm(d: ShopDeps, id: string, key: string, got: boolean, now: number) {
	const db = d.env.DB
	const o = await orderOf(db, id)
	if (!o || o.view_key !== key) throw new ShopError(404, 'No encuentro ese pedido')
	if (!['supplier_paid', 'released', 'taken'].includes(o.status)) throw new ShopError(409, 'Ahora no se puede confirmar este pedido')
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
		await event(db, id, 'complaint', 'El cliente dice que NO le llegó', now)
		await alert(d, o, `⚠️ el cliente del ${o.phone} dice que <b>no le llegó</b> el saldo (lo mandaba @${o.supplier ?? '—'}). Revísalo.`)
	}
}

// ── La vuelta de cada minuto ──────────────────────────────────────────

// El estado de la operación en QvaPay (una fija: la oferta; con orden, la orden) y quién la tomó
const stateOf = (o: P2POffer, ord: string | null) => {
	const mine = (ord && o.Orders?.find((x) => x.uuid === ord)) || null
	const who = mine?.Taker ?? o.Peer
	// Una cuenta VIP: al marcar pagado, QvaPay libera sola (el modo manual de la tienda no la frena)
	return { status: mine ? mine.status : o.status, peer: who?.username ?? null, vip: who?.vip === true, pause: o.pause ?? null }
}

export async function tick(d: ShopDeps, now: number) {
	const db = d.env.DB
	const cfg = await loadConfig(db)
	const { results } = await db.prepare("SELECT * FROM shop_orders WHERE status IN ('pending','paid','published','taken','supplier_paid') ORDER BY created_at LIMIT 50").all<Order>()
	for (const o of results ?? []) {
		try {
			if (o.status === 'pending' && o.pay_method === 'usdt') {
				if (await checkUsdtPaid(d, o, now).catch(() => false)) await publish(d, (await orderOf(db, o.id))!, now)
				else if (now - o.created_at > 35 * 60_000) {
					// Venció: si llegó algo (pagó de menos), hay que devolverlo; si no llegó nada, vence (si paga tarde, el aviso lo revive)
					const fresh = (await orderOf(db, o.id))!
					const partial = fresh.got_usdt > 0
					await db.prepare(`UPDATE shop_orders SET status = '${partial ? 'refund' : 'expired'}', updated_at = ? WHERE id = ? AND status = 'pending'`).bind(now, o.id).run()
					await event(db, o.id, partial ? 'refund' : 'expired', partial ? `Llegaron ${fresh.got_usdt} de ${o.pay_usdt} USDT: hay que devolverlo` : 'No llegó el pago en USDT a tiempo', now)
					if (partial) await alert(d, o, `pago incompleto: llegaron ${fresh.got_usdt} de ${o.pay_usdt} USDT. <b>Hay que devolverlo</b>${o.refund_to ? ` a ${o.refund_to}` : ''}.`)
				}
				continue
			}
			if (o.status === 'pending') {
				if (now - o.created_at > 35 * 60_000) {
					await db.prepare("UPDATE shop_orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").bind(now, o.id).run()
					await event(db, o.id, 'expired', 'No se pagó la factura a tiempo', now)
				} else if (await checkPaid(d, o, now).catch(() => false)) await publish(d, (await orderOf(db, o.id))!, now)
				continue
			}
			if (o.status === 'paid') {
				if (!(await publish(d, o, now)) && now - (o.paid_at ?? now) > 15 * 60_000)
					await alertOnce(d, o, 'queued', `un pedido de ${fmtSaldo(o.saldo)} de saldo lleva más de 15 minutos en cola: la cuenta de la tienda tiene todas sus ofertas abiertas (libera las pendientes o sube «Ofertas a la vez»).`, now)
				continue
			}
			if (!d.qp || !o.offer) continue
			const offer = await d.qp.getOffer(o.offer).catch(() => null)
			if (!offer) continue
			const st = stateOf(offer, o.ord)
			if (o.status === 'published' || o.status === 'taken') {
				if (st.status === 'paid') {
					await db.prepare("UPDATE shop_orders SET status = 'supplier_paid', supplier = COALESCE(?, supplier), supplier_paid_at = ?, updated_at = ? WHERE id = ?").bind(st.peer, now, now, o.id).run()
					await event(db, o.id, 'supplier_paid', `@${st.peer ?? o.supplier ?? '—'} marcó pagado`, now)
					await alert(d, o, `@${st.peer ?? o.supplier ?? '—'} dice que mandó ${fmtSaldo(o.saldo)} de saldo al ${o.phone}.${cfg.release === 'manual' ? ' <b>Revisa y libera.</b>' : ''}`)
				} else if (st.status === 'completed') {
					// Se completó sin pasar por «marcó pagado» a la vista de la tienda (la vuelta no llegó a verlo: QvaPay la
					// cerró al momento, o alguien la liberó desde la cuenta de la tienda)
					await db.prepare("UPDATE shop_orders SET status = 'released', supplier = COALESCE(?, supplier), supplier_paid_at = COALESCE(supplier_paid_at, ?), released_at = ?, updated_at = ? WHERE id = ?").bind(st.peer, now, now, now, o.id).run()
					await event(db, o.id, 'released', `Completada en QvaPay sin liberarla desde el panel (@${st.peer ?? o.supplier ?? '—'} la marcó pagada${st.vip ? '; es VIP: QvaPay libera sola' : ''})`, now)
					await alert(d, o, `el pedido de ${fmtSaldo(o.saldo)} de saldo al ${o.phone} se completó en QvaPay sin liberarlo desde el panel.`)
				} else if (st.status === 'processing' && o.status === 'published') {
					await db.prepare("UPDATE shop_orders SET status = 'taken', supplier = ?, assigned_at = ?, updated_at = ? WHERE id = ?").bind(st.peer, now, now, o.id).run()
					await event(db, o.id, 'taken', `La tomó @${st.peer ?? '—'}${st.vip ? ' (VIP: QvaPay la libera sola cuando marque pagado)' : ''}`, now)
				} else if (st.status === 'open' && o.status === 'taken') {
					// Quien la tomó se fue (QvaPay la devolvió al libro): vuelve a estar publicada
					await db.prepare("UPDATE shop_orders SET status = 'published', tried = ?, supplier = NULL, assigned_at = ?, updated_at = ? WHERE id = ?").bind([...o.tried.split(',').filter(Boolean), o.supplier ?? ''].filter(Boolean).join(','), now, now, o.id).run()
					await event(db, o.id, 'returned', `@${o.supplier ?? '—'} la dejó sin pagar: vuelve al libro`, now)
				} else if (st.status === 'open' && o.status === 'published' && now - (o.assigned_at ?? now) > cfg.publishMin * 60_000) {
					// Nadie la toma: se quita (sin nadie dentro, sin disputa) y queda para devolver
					await d.qp.cancelOrder(o.offer).catch(() => {})
					await db.prepare("UPDATE shop_orders SET status = 'refund', updated_at = ? WHERE id = ?").bind(now, o.id).run()
					await event(db, o.id, 'refund', `Nadie la tomó en ${cfg.publishMin} minutos: oferta quitada, hay que devolverlo`, now)
					await alert(d, o, `nadie tomó la oferta de ${fmtSaldo(o.saldo)} de saldo: <b>hay que devolverle ${o.price_usd} USD</b> a @${o.payer ?? '—'}.`)
				} else if (st.status === 'cancelled') {
					await db.prepare("UPDATE shop_orders SET status = 'refund', updated_at = ? WHERE id = ?").bind(now, o.id).run()
					await alertOnce(d, o, 'offer-cancelled', `la oferta del pedido de ${fmtSaldo(o.saldo)} de saldo se canceló en QvaPay: revisa y devuélvelo si hace falta.`, now)
				}
				continue
			}
			if (o.status === 'supplier_paid') {
				if (st.status === 'completed') {
					await db.prepare("UPDATE shop_orders SET status = 'released', released_at = ?, updated_at = ? WHERE id = ?").bind(now, now, o.id).run()
					await event(db, o.id, 'released', 'Liberado fuera del panel', now)
				} else if (st.status === 'revision') await alertOnce(d, o, 'dispute', `⚠️ el pedido de ${fmtSaldo(o.saldo)} de saldo está <b>en disputa</b> en QvaPay.`, now)
				else if (cfg.release === 'auto' && now - (o.supplier_paid_at ?? now) > cfg.autoReleaseMin * 60_000) await release(d, o, `automático, ${cfg.autoReleaseMin} min sin queja`, now)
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
	if (action === 'cancel') {
		// Con alguien dentro ya no: cancelarla abriría una disputa (si no pagó, QvaPay se la quita a la hora)
		if (o.status === 'taken' || o.status === 'supplier_paid') throw new ShopError(409, 'Alguien la tomó: si no paga, QvaPay la devuelve al libro a la hora; si pagó, libérala o resuélvelo en QvaPay')
		if (o.status === 'published' && o.offer && d.qp) await d.qp.cancelOrder(o.offer)
		await db.prepare("UPDATE shop_orders SET status = CASE WHEN paid_at IS NULL THEN 'cancelled' ELSE 'refund' END, updated_at = ? WHERE id = ?").bind(now, id).run()
		await event(db, id, 'cancelled', `Cancelado desde el panel${note ? `: ${note}` : ''}`, now)
		return
	}
	if (action === 'retry') {
		if (o.status !== 'refund' && o.status !== 'paid') throw new ShopError(409, 'Solo se publica otra vez un pedido pagado')
		await db.prepare("UPDATE shop_orders SET status = 'paid', offer = NULL, ord = NULL, supplier = NULL, updated_at = ? WHERE id = ?").bind(now, id).run()
		await event(db, id, 'retry', 'Publicar la oferta otra vez (desde el panel)', now)
		await publish(d, (await orderOf(db, id))!, now)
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
