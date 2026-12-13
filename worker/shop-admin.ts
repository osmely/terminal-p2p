// El panel de la tienda de recargas (/admin/pro?view=tienda): lo que necesita atención, los pedidos, la configuración y
// los paquetes; y la ficha de cada pedido (…&pedido=ID) con la línea de tiempo, la factura, la oferta del P2P, el chat y
// las acciones. Las acciones las recibe el panel (worker/pro.ts) y vuelven con su aviso
import { pageHead, panel } from './admin.ts'
import { inCuba } from './rates.ts'
import { adminAction, availability, cleanConfig, enforceFloors, followPrices, listPackages, loadConfig, orderOf, payOf, saveConfig, ShopError, storeBalance, type Order } from './shop.ts'
import { shopDeps, type ShopWebEnv } from './shop-web.ts'
import { explorer } from './trondealer.ts'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const n2 = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
const ago = (ms: number) => (ms < 90_000 ? 'hace un momento' : ms < 5_400_000 ? `hace ${Math.round(ms / 60_000)} min` : `hace ${Math.round(ms / 3_600_000)} h`)
const when = (ms: number | null) => (ms ? inCuba(ms).toLocaleString('es', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
const ok = (t: string) => `<p class="ok">${t}</p>`
const bad = (t: string) => `<p class="note">${esc(t)}</p>`

const STATUS: Record<string, [string, string]> = {
	pending: ['Sin pagar', ''],
	paid: ['En cola', 'requested'],
	published: ['Oferta publicada', 'requested'],
	taken: ['La tomaron: mandando', 'requested'],
	supplier_paid: ['Marcó pagado: liberar', 'approved'],
	released: ['Liberado', 'transferred'],
	confirmed: ['Confirmado', 'transferred'],
	complaint: ['Queja del cliente', 'approved'],
	refund: ['Para devolver', 'approved'],
	refunded: ['Devuelto', ''],
	expired: ['Caducado', ''],
	cancelled: ['Cancelado', ''],
}
const ATTENTION = ['supplier_paid', 'complaint', 'refund']
const pill = (s: string) => `<span class="pill ${STATUS[s]?.[1] ?? ''}">${STATUS[s]?.[0] ?? esc(s)}</span>`
const btn = (action: string, label: string, extra: Record<string, string | number> = {}, cls = 'ghost') =>
	`<form method="post" class="row" style="display:inline-flex"><input type="hidden" name="action" value="${action}">${Object.entries(extra)
		.map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`)
		.join('')}<button class="${cls}">${label}</button></form>`

// Una acción del panel sobre la tienda. El aviso ('<p class="ok">…' si salió)
export async function shopAction(env: ShopWebEnv, action: string, f: FormData, now: number): Promise<string | null> {
	const db = env.DB
	const s = (k: string) => String(f.get(k) ?? '').trim()
	try {
		if (action === 'shop-config') {
			const c = cleanConfig(
				{ on: f.get('on') === '1', release: s('release'), autoReleaseMin: s('autoReleaseMin'), payRate: s('payRate'), minOps: s('minOps'), minRating: s('minRating'), minDays: s('minDays'), publishMin: s('publishMin'), maxOffers: s('maxOffers'), discountPct: s('discountPct'), minMarginPct: s('minMarginPct'), payFollow: f.get('payFollow') === '1', payBelow: s('payBelow'), usdtTron: f.get('usdtTron') === '1', usdtBsc: f.get('usdtBsc') === '1', usdtMin: s('usdtMin'), usdtFee: f.get('usdtFee') === '1' },
				await loadConfig(db),
			)
			if (typeof c === 'string') return bad(c)
			await saveConfig(db, c, now)
			// Con otro precio de pago o margen, ningún paquete queda por debajo de su piso
			await enforceFloors(shopDeps(env), c, now)
			await followPrices(shopDeps(env), now, true)
			const c2 = await loadConfig(db)
			c.payRate = c2.payRate
			return ok(`Tienda ${c.on ? '<b>abierta</b>' : '<b>cerrada</b>'} · paga ${c.payRate} de saldo por QUSD · liberación ${c.release === 'manual' ? 'manual' : 'automática'}.`)
		}
		if (action === 'shop-follow') {
			const r = await followPrices(shopDeps(env), now, true)
			if (!r) return bad('No pude leer los precios de la tienda de QvaPay ahora. Prueba en un rato.')
			const pay = r.pay ? ` · @skymind pide ${n2(r.pay.ref)} de saldo por QUSD: la tienda pide ${n2(r.pay.rate)}` : ''
			return ok(`${r.ref ? `Precios de QvaPay leídos: ${r.changed ? `${r.changed} paquete${r.changed === 1 ? '' : 's'} cambiaron de precio` : 'ningún precio cambió'}` : 'Precios de QvaPay sin leer'}${pay}.`)
		}
		// Los paquetes y sus precios salen solos de la tienda de QvaPay: no se editan a mano
		if (action === 'shop-package') return bad('Los paquetes y sus precios son automáticos: salen de la tienda de QvaPay.')
		if (action === 'shop-order') {
			const id = s('id')
			await adminAction(shopDeps(env), id, s('do'), s('note'), now)
			const o = await orderOf(db, id)
			return ok(`Pedido ${esc(id)}: ${STATUS[o?.status ?? '']?.[0] ?? 'hecho'}.`)
		}
	} catch (err) {
		if (err instanceof ShopError) return bad(err.message)
		throw err
	}
	return null
}

export async function shopPage(env: ShopWebEnv, flash: string, now: number, url: URL) {
	const id = url.searchParams.get('pedido')
	if (id) return orderPage(env, flash, id, now)
	const db = env.DB
	const d = shopDeps(env)
	const cfg = await loadConfig(db)
	const [packs, avail, orders, day, me] = await Promise.all([
		listPackages(db, true),
		availability(d, now, true).catch(() => []),
		db.prepare('SELECT * FROM shop_orders ORDER BY created_at DESC LIMIT 60').all<Order>(),
		db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_usd), 0) AS usd, COALESCE(SUM(price_usd - pay_qusd), 0) AS margin FROM shop_orders WHERE paid_at >= ? AND status NOT IN ('refund','refunded','cancelled')").bind(now - 86_400_000).first<{ n: number; usd: number; margin: number }>(),
		d.qp ? Promise.race([d.qp.me().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 5000))]) : Promise.resolve(null),
	])
	await storeBalance(d, now)
	const all = orders.results ?? []
	const attention = all.filter((o) => ATTENTION.includes(o.status))

	const cards = `<div class="cards">
		<div class="card"><span>Tienda</span><b>${cfg.on ? 'Abierta' : 'Cerrada'}</b><small>Liberación ${cfg.release === 'manual' ? 'manual' : 'automática'}</small></div>
		<div class="card"><span>Ventas en 24 h</span><b>${day?.n ?? 0}</b><small>${n2(day?.usd ?? 0)} USD · margen ${n2(day?.margin ?? 0)}</small></div>
		<div class="card"><span>Necesitan atención</span><b${attention.length ? ' class="ask"' : ''}>${attention.length}</b><small>liberar, quejas, devolver</small></div>
		<div class="card"><span>Paquetes a la venta</span><b>${avail.filter((p) => p.available).length}</b><small>de ${packs.filter((p) => p.active).length} activos</small></div>
		<div class="card"><span>Cuenta de la tienda</span><b>${me ? `${n2(me.balance)} QUSD` : '—'}</b><small>${me ? `@${esc(me.username)} · ${env.SHOP_APP_ID ? 'cobra en esta cuenta' : 'las facturas cobran en la de Pro'}` : d.qp ? 'Sin respuesta' : 'Falta SHOP_QP_TOKEN'}</small></div>
	</div>`

	const row = (o: Order) =>
		`<tr${ATTENTION.includes(o.status) ? ' class="bad"' : ''}><td><a href="/admin/pro?view=tienda&amp;pedido=${o.id}">${when(o.created_at)}</a></td><td>${n2(o.saldo)}</td><td class="mono">${esc(o.phone)}</td><td>${n2(o.price_usd)}</td><td>${n2(o.pay_qusd)}</td><td style="text-align:left">${pill(o.status)}</td><td style="text-align:left">${o.supplier ? `@${esc(o.supplier)}` : '—'}</td><td style="text-align:left">${o.payer ? `@${esc(o.payer)}` : '—'}</td></tr>`
	const head = '<thead><tr><th>Hora</th><th>Saldo</th><th>Número</th><th>Cliente USD</th><th>Paga QUSD</th><th style="text-align:left">Estado</th><th style="text-align:left">Lo manda</th><th style="text-align:left">Cliente</th></tr></thead>'
	const attentionPanel = attention.length ? panel('Necesitan atención', `<div class="wrap"><table>${head}<tbody>${attention.map(row).join('')}</tbody></table></div>`, { flush: true, sub: 'Abre el pedido para ver el chat y decidir.' }) : ''
	const ordersPanel = panel('Pedidos', `<div class="wrap"><table>${head}<tbody>${all.map(row).join('') || '<tr><td colspan="8" class="empty">Todavía no hay pedidos</td></tr>'}</tbody></table></div>`, { flush: true, sub: 'Los 60 últimos.' })

	const field = (name: string, label: string, input: string, help: string) => `<label style="display:flex;flex-direction:column;gap:4px;flex:1 1 160px"><span class="note">${label}</span>${input}<span class="note">${help}</span></label>`
	const num = (name: string, value: number, step = '1') => `<input name="${name}" type="number" step="${step}" value="${value}" required>`
	const sel = (name: string, values: number[], cur: number, label: (v: number) => string) => `<select name="${name}">${values.map((v) => `<option value="${v}"${v === cur ? ' selected' : ''}>${label(v)}</option>`).join('')}</select>`
	const configPanel = panel(
		'Configuración',
		`<form method="post" style="display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start"><input type="hidden" name="action" value="shop-config">
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="on" value="1" style="width:18px;height:18px"${cfg.on ? ' checked' : ''}><b>Tienda abierta</b> <span class="note">La página /compras acepta pedidos</span></label>
		${field('discountPct', 'Más barato que QvaPay', num('discountPct', cfg.discountPct, '0.1'), 'Por ciento por debajo de su precio')}
		${field('minMarginPct', 'Margen mínimo (%)', num('minMarginPct', cfg.minMarginPct, '0.1'), 'Lo menos que se gana sobre lo que paga la tienda. Si QvaPay menos el descuento deja menos, el precio sube hasta aquí')}
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="payFollow" value="1" style="width:18px;height:18px"${cfg.payFollow ? ' checked' : ''}><b>Lo que paga sigue a @skymind</b> <span class="note">Cada hora, de sus ofertas en el feed${cfg.payRef ? ` · ahora pide ${n2(cfg.payRef)}` : ''}</span></label>
		${field('payBelow', 'Por debajo de @skymind', num('payBelow', cfg.payBelow, '0.1'), 'Saldo por QUSD menos que él: a quien lo manda le conviene más la nuestra')}
		${field('payRate', 'Paga a quien lo manda', num('payRate', cfg.payRate, '0.1'), cfg.payFollow ? 'Saldo por QUSD que pide la oferta. Lo pone solo mientras siga a @skymind (si no publica, queda el último)' : 'Saldo por QUSD que pide la oferta: menos que @skymind y quien lo manda gana más con nosotros')}
		${field('minOps', 'Requisito: operaciones', sel('minOps', [0, 5, 10, 25, 50, 100], cfg.minOps, (v) => (v ? `${v} o más` : 'Sin requisito')), 'Para poder tomar la oferta')}
		${field('minRating', 'Requisito: estrellas', sel('minRating', [0, 4, 4.5], cfg.minRating, (v) => (v ? `${v}★ o más` : 'Sin requisito')), 'Lo hace cumplir QvaPay')}
		${field('minDays', 'Requisito: antigüedad', sel('minDays', [0, 7, 30, 90, 180, 365], cfg.minDays, (v) => (v ? `${v} días o más` : 'Sin requisito')), 'Días de la cuenta')}
		${field('publishMin', 'Publicada sin que la tomen', num('publishMin', cfg.publishMin), 'Minutos; luego se quita y queda para devolver')}
		${field('maxOffers', 'Ofertas a la vez', num('maxOffers', cfg.maxOffers), 'Las que deja QvaPay en la cuenta de la tienda; los demás pedidos esperan en cola')}
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="usdtTron" value="1" style="width:18px;height:18px"${cfg.usdtTron ? ' checked' : ''}><b>USDT por TRON</b> <span class="note">TronDealer${env.TRONDEALER_API_KEY ? '' : ' · falta la API key'}</span></label>
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="usdtBsc" value="1" style="width:18px;height:18px"${cfg.usdtBsc ? ' checked' : ''}><b>USDT por BSC</b> <span class="note">TronDealer</span></label>
		${field('usdtMin', 'USDT desde (USD)', num('usdtMin', cfg.usdtMin, '0.01'), 'Paquetes más baratos, solo con QvaPay')}
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="usdtFee" value="1" style="width:18px;height:18px"${cfg.usdtFee ? ' checked' : ''}><b>Sumar la comisión de TronDealer al precio en USDT</b> <span class="note">0.4 % (mínimo 0.30 bajo 10 USD). Con el envío a QvaPay no la cobra</span></label>
		${field('release', 'Liberación', `<select name="release"><option value="manual"${cfg.release === 'manual' ? ' selected' : ''}>Manual (desde aquí)</option><option value="auto"${cfg.release === 'auto' ? ' selected' : ''}>Automática</option></select>`, 'Automática: al confirmar el cliente o al pasar el tiempo sin queja')}
		${field('autoReleaseMin', 'Liberación automática a los', num('autoReleaseMin', cfg.autoReleaseMin), 'Minutos sin queja')}
		<div style="flex:1 1 100%"><button>Guardar</button></div></form>`,
	)

	const refAt = Math.max(0, ...packs.map((p) => p.ref_at ?? 0))
	// Solo lectura: los paquetes son los de la tienda de QvaPay y su precio se calcula solo cada hora
	const pkRow = (p: (typeof packs)[number]) => {
		const pay = payOf(p.saldo, cfg)
		const a = avail.find((x) => x.id === p.id)?.available
		const state = a ? '<b class="ok">a la venta</b>' : !p.active ? 'QvaPay no lo vende' : p.price_usd < pay ? '<b class="bad">no cubre el costo</b>' : 'sin saldo en la tienda'
		return `<tr><td class="mono">${n2(p.saldo)}</td><td class="mono">${p.ref_usd != null ? n2(p.ref_usd) : '—'}</td><td class="mono"><b>${n2(p.price_usd)}</b></td><td class="mono">${n2(pay)}</td><td class="mono">${n2(p.price_usd - pay)}</td><td>${state}</td></tr>`
	}
	const packagesPanel = panel(
		'Paquetes',
		`<div class="wrap"><table><thead><tr><th>Saldo</th><th>QvaPay</th><th>Cliente</th><th>Paga</th><th>Margen</th><th></th></tr></thead><tbody>${packs.map(pkRow).join('') || '<tr><td colspan="6" class="empty">Aún no se leyó la tienda de QvaPay</td></tr>'}</tbody></table></div>`,
		{ flush: true, actions: `<form method="post"><input type="hidden" name="action" value="shop-follow"><button class="ghost">Leer precios de QvaPay</button></form>`, sub: `Automáticos: los de la tienda de QvaPay, ${n2(cfg.discountPct)}% más baratos${refAt ? ` (leído ${ago(now - refAt)})` : ''}, nunca por debajo de lo que paga la tienda más el ${n2(cfg.minMarginPct)}%. Un paquete se vende si la tienda tiene saldo para su oferta.` },
	)
	return `${pageHead('Tienda de recargas', 'Recargas de saldo ETECSA en terminalp2p.com/compras. Como la tienda de QvaPay: cada pedido es una oferta en el P2P con el número del cliente, y la cumple quien la toma.', '<a class="btn" href="https://terminalp2p.com/compras" target="_blank" rel="noopener">Ver la tienda</a>')}${flash}${cards}${attentionPanel}${ordersPanel}${configPanel}${packagesPanel}`
}

async function orderPage(env: ShopWebEnv, flash: string, id: string, now: number) {
	const db = env.DB
	const o = await orderOf(db, id)
	if (!o) return `<a class="crumb" href="/admin/pro?view=tienda">← Tienda</a>${pageHead('Pedido', 'No existe ese pedido.')}`
	const d = shopDeps(env)
	const events = (await db.prepare('SELECT at, kind, text FROM shop_events WHERE order_id = ? ORDER BY at, id').bind(id).all<{ at: number; kind: string; text: string }>()).results ?? []
	// La oferta del P2P y su chat, leídos ahora con la cuenta de la tienda
	const offer = d.qp && o.offer ? await d.qp.getOffer(o.offer).catch(() => null) : null
	const chat = d.qp && o.offer ? await d.qp.getChat(o.offer, o.ord ?? undefined).catch(() => null) : null
	const peer = offer?.Peer?.username ?? null
	const kv = (k: string, v: string) => `<span class="note">${k}</span><b>${v}</b><span></span>`
	const summary = panel(
		'Pedido',
		`<div class="kv" style="display:grid;grid-template-columns:auto 1fr auto;gap:7px 14px">
			${kv('Estado', pill(o.status))}
			${kv('Saldo', `${n2(o.saldo)} al <span class="mono">${esc(o.phone)}</span>`)}
			${kv('Cliente paga', `${n2(o.price_usd)} USD${o.payer ? ` · @${esc(o.payer)}` : ''}`)}
			${kv('La tienda paga', `${n2(o.pay_qusd)} QUSD · margen ${n2(o.price_usd - o.pay_qusd)}`)}
			${o.pay_method === 'usdt' && o.pay_network && o.pay_address
				? `${kv('Pago', `USDT por ${o.pay_network === 'tron' ? 'TRON' : 'BSC'} · llegó <b>${n2(o.got_usdt)}</b> de ${n2(o.pay_usdt ?? 0)}`)}
			${kv('Dirección', `<a class="mono" href="${esc(explorer(o.pay_network, 'address', o.pay_address))}" target="_blank" rel="noopener">${esc(o.pay_address.slice(0, 10))}…</a>`)}
			${kv('Devolver a', esc(o.refund_to ?? '—'))}`
				: kv('Factura', o.invoice_url ? `<a href="${esc(o.invoice_url)}" target="_blank" rel="noopener">${esc(o.invoice ?? 'ver')}</a>` : '—')}
			${kv('Oferta P2P', o.offer ? `<a class="mono" href="https://www.qvapay.com/p2p/${esc(o.offer)}" target="_blank" rel="noopener">${esc(o.offer.slice(0, 8))}…</a>${env.STAGING === '1' ? ' · privada (staging)' : ''}${offer ? ` · en QvaPay: <b>${esc(offer.status)}</b>` : ''}${offer?.tx_id ? ` · ref. ${esc(String(offer.tx_id))}` : ''}` : '—')}
			${kv('Lo manda', o.supplier || peer ? `<a href="/admin/pro?u=${encodeURIComponent(o.supplier ?? peer ?? '')}">@${esc(o.supplier ?? peer ?? '')}</a>` : '—')}
			${kv('Lo dejaron', o.tried ? esc(o.tried.split(',').map((x) => `@${x}`).join(', ')) : '—')}
			${kv('Nota', esc(o.note ?? '—'))}
		</div>`,
	)
	const acts: string[] = []
	if (o.status === 'supplier_paid' || o.status === 'complaint') acts.push(btn('shop-order', 'Liberar', { id, do: 'release' }, ''))
	if (['pending', 'paid', 'published'].includes(o.status)) acts.push(btn('shop-order', 'Cancelar', { id, do: 'cancel' }, 'danger'))
	if (o.status === 'refund' || o.status === 'paid') acts.push(btn('shop-order', 'Publicar otra vez', { id, do: 'retry' }))
	if (o.status === 'refund' || o.status === 'complaint') acts.push(btn('shop-order', 'Marcar devuelto', { id, do: 'refunded' }))
	if (o.status === 'complaint') acts.push(btn('shop-order', 'Queja resuelta', { id, do: 'resolve' }))
	const actions = panel(
		'Acciones',
		`<div style="display:flex;flex-wrap:wrap;gap:8px">${acts.join('') || '<span class="note">Nada que hacer ahora.</span>'}</div>
		<form method="post" class="row" style="margin-top:12px"><input type="hidden" name="action" value="shop-order"><input type="hidden" name="id" value="${id}"><input type="hidden" name="do" value="note"><input name="note" value="${esc(o.note ?? '')}" placeholder="Nota interna" style="flex:1 1 260px"><button class="ghost">Guardar nota</button></form>`,
		{ sub: o.status === 'supplier_paid' ? 'Mira el chat y el comprobante antes de liberar.' : o.status === 'taken' ? 'Alguien la tomó: si no paga, QvaPay la devuelve al libro a la hora.' : '' },
	)
	const timeline = panel('Línea de tiempo', `<ol style="margin:0;padding-left:18px">${events.map((e) => `<li style="margin:4px 0"><span class="note">${when(e.at)}</span> · ${esc(e.text)}</li>`).join('') || '<li class="note">Sin sucesos</li>'}</ol>`)
	const chatPanel = panel(
		'Chat de la operación',
		chat === null
			? `<p class="note">${o.offer ? 'No se pudo leer el chat ahora.' : 'Todavía no hay oferta publicada.'}</p>`
			: chat.length
				? `<div style="display:flex;flex-direction:column;gap:8px">${chat
						.map((m) => {
							const img = m.image ? (/^https?:\/\//.test(m.image) ? m.image : `https://media.qvapay.com/${m.image.replace(/^\//, '')}`) : null
							return `<div style="padding:8px 12px;border-radius:10px;background:var(--raised);border:1px solid var(--line)"><span class="note">${when(Date.parse(m.created_at))}</span><div style="white-space:pre-wrap">${esc(m.message ?? '')}</div>${img ? `<a href="${esc(img)}" target="_blank" rel="noopener">Ver imagen</a>` : ''}</div>`
						})
						.join('')}</div>`
				: '<p class="note">Sin mensajes.</p>',
		{ sub: 'El comprobante (captura del SMS de ETECSA) suele venir aquí o en los adjuntos de la operación en QvaPay.' },
	)
	return `<a class="crumb" href="/admin/pro?view=tienda">← Tienda</a>${pageHead(`Pedido ${esc(id)}`, `Creado ${when(o.created_at)} · ${n2(o.saldo)} de saldo al ${esc(o.phone)}`)}${flash}<div class="grid2"><div>${summary}${chatPanel}</div><div>${actions}${timeline}</div></div>`
}
