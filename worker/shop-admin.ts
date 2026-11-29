// El panel de la tienda de recargas (/admin/pro?view=tienda): lo que necesita atención, los pedidos, la configuración,
// los paquetes y los proveedores; y la ficha de cada pedido (…&pedido=ID) con la línea de tiempo, la factura, la
// operación del P2P, el chat y las acciones. Las acciones las recibe el panel (worker/pro.ts) y vuelven con su aviso
import { pageHead, panel } from './admin.ts'
import { inCuba } from './rates.ts'
import { adminAction, availability, cleanConfig, listPackages, loadConfig, orderOf, saveConfig, savePackage, setSupplierStatus, ShopError, type Order, type Supplier, type SupplierStatus } from './shop.ts'
import { shopDeps, type ShopWebEnv } from './shop-web.ts'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const n2 = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
const when = (ms: number | null) => (ms ? inCuba(ms).toLocaleString('es', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
const ok = (t: string) => `<p class="ok">${t}</p>`
const bad = (t: string) => `<p class="note">${esc(t)}</p>`

const STATUS: Record<string, [string, string]> = {
	pending: ['Sin pagar', ''],
	paid: ['Buscando proveedor', 'requested'],
	assigned: ['Proveedor mandando', 'requested'],
	supplier_paid: ['Marcó pagado: liberar', 'approved'],
	released: ['Liberado', 'transferred'],
	confirmed: ['Confirmado', 'transferred'],
	complaint: ['Queja del cliente', 'approved'],
	refund: ['Para devolver', 'approved'],
	refunded: ['Devuelto', ''],
	expired: ['Caducado', ''],
	cancelled: ['Cancelado', ''],
}
const pill = (s: string) => `<span class="pill ${STATUS[s]?.[1] ?? ''}">${STATUS[s]?.[0] ?? esc(s)}</span>`
const SUP: Record<SupplierStatus, string> = { pending: 'Pendiente', approved: 'Aprobado', paused: 'Pausado', blocked: 'Bloqueado' }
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
			const c = cleanConfig({ on: f.get('on') === '1', release: s('release'), assignMin: s('assignMin'), holdMin: s('holdMin'), autoReleaseMin: s('autoReleaseMin'), maxOpen: s('maxOpen') }, await loadConfig(db))
			if (typeof c === 'string') return bad(c)
			await saveConfig(db, c, now)
			return ok(`Tienda ${c.on ? '<b>abierta</b>' : '<b>cerrada</b>'} · liberación ${c.release === 'manual' ? 'manual' : 'automática'} · ${c.assignMin} min para el proveedor.`)
		}
		if (action === 'shop-package') {
			await savePackage(db, { id: Number(s('id')) || undefined, saldo: s('saldo'), price_usd: s('price'), pay_qusd: s('pay'), active: f.get('active') === '1' }, now)
			return ok(`Paquete de ${n2(Number(s('saldo')))} de saldo guardado.`)
		}
		if (action === 'shop-supplier') {
			const st = s('status') as SupplierStatus
			if (!['approved', 'paused', 'blocked', 'pending'].includes(st)) return bad('Estado no válido')
			await setSupplierStatus(db, s('username'), st, now)
			if (st === 'approved') await shopDeps(env).tell?.(s('username'), '✅ <b>Tienda de saldo</b>: ya eres proveedor. Activa tus paquetes en el terminal: «Mi cuenta» → Tienda.').catch(() => {})
			return ok(`@${esc(s('username'))}: <b>${SUP[st]}</b>.`)
		}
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
	const [packs, avail, suppliers, orders, day] = await Promise.all([
		listPackages(db, true),
		availability(d).catch(() => []),
		db.prepare('SELECT * FROM shop_suppliers ORDER BY status, username').all<Supplier>(),
		db.prepare('SELECT * FROM shop_orders ORDER BY created_at DESC LIMIT 60').all<Order>(),
		db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_usd), 0) AS usd, COALESCE(SUM(price_usd - pay_qusd), 0) AS margin FROM shop_orders WHERE paid_at >= ? AND status NOT IN ('refund','refunded','cancelled')").bind(now - 86_400_000).first<{ n: number; usd: number; margin: number }>(),
	])
	const all = orders.results ?? []
	const attention = all.filter((o) => ['supplier_paid', 'complaint', 'refund'].includes(o.status))
	const supply = (await db.prepare("SELECT username, COUNT(*) AS n FROM shop_supply WHERE status = 'active' GROUP BY username").all<{ username: string; n: number }>()).results ?? []
	const activeOf = new Map(supply.map((x) => [x.username, x.n]))
	const me = d.qp ? await Promise.race([(d.qp as unknown as { me(): Promise<{ username: string; balance: number }> }).me().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 5000))]) : null

	const cards = `<div class="cards">
		<div class="card"><span>Tienda</span><b>${cfg.on ? 'Abierta' : 'Cerrada'}</b><small>Liberación ${cfg.release === 'manual' ? 'manual' : 'automática'}</small></div>
		<div class="card"><span>Ventas en 24 h</span><b>${day?.n ?? 0}</b><small>${n2(day?.usd ?? 0)} USD · margen ${n2(day?.margin ?? 0)}</small></div>
		<div class="card"><span>Necesitan atención</span><b${attention.length ? ' class="ask"' : ''}>${attention.length}</b><small>liberar, quejas, devolver</small></div>
		<div class="card"><span>Paquetes a la venta</span><b>${avail.filter((p) => p.available).length}</b><small>de ${packs.filter((p) => p.active).length} activos</small></div>
		<div class="card"><span>Cuenta de la tienda</span><b>${me ? `${n2(me.balance)} QUSD` : '—'}</b><small>${me ? `@${esc(me.username)}` : d.qp ? 'Sin respuesta' : 'Falta SHOP_QP_TOKEN'}</small></div>
	</div>`

	const row = (o: Order) =>
		`<tr${['supplier_paid', 'complaint', 'refund'].includes(o.status) ? ' class="bad"' : ''}><td><a href="/admin/pro?view=tienda&amp;pedido=${o.id}">${when(o.created_at)}</a></td><td>${n2(o.saldo)}</td><td class="mono">${esc(o.phone)}</td><td>${n2(o.price_usd)}</td><td style="text-align:left">${pill(o.status)}</td><td style="text-align:left">${o.supplier ? `@${esc(o.supplier)}` : '—'}</td><td style="text-align:left">${o.payer ? `@${esc(o.payer)}` : '—'}</td></tr>`
	const head = '<thead><tr><th>Hora</th><th>Saldo</th><th>Número</th><th>USD</th><th style="text-align:left">Estado</th><th style="text-align:left">Proveedor</th><th style="text-align:left">Cliente</th></tr></thead>'
	const attentionPanel = attention.length ? panel('Necesitan atención', `<div class="wrap"><table>${head}<tbody>${attention.map(row).join('')}</tbody></table></div>`, { flush: true, sub: 'Abre el pedido para ver el chat y decidir.' }) : ''
	const ordersPanel = panel('Pedidos', `<div class="wrap"><table>${head}<tbody>${all.map(row).join('') || '<tr><td colspan="7" class="empty">Todavía no hay pedidos</td></tr>'}</tbody></table></div>`, { flush: true, sub: 'Los 60 últimos.' })

	const num = (name: string, label: string, value: number, help: string) =>
		`<label style="display:flex;flex-direction:column;gap:4px;flex:1 1 150px"><span class="note">${label}</span><input name="${name}" type="number" value="${value}" required><span class="note">${help}</span></label>`
	const configPanel = panel(
		'Configuración',
		`<form method="post" style="display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start"><input type="hidden" name="action" value="shop-config">
		<label style="flex:1 1 100%;display:flex;gap:10px;align-items:center"><input type="checkbox" name="on" value="1" style="width:18px;height:18px"${cfg.on ? ' checked' : ''}><b>Tienda abierta</b> <span class="note">La página /recargas acepta pedidos</span></label>
		<label style="display:flex;flex-direction:column;gap:4px;flex:1 1 150px"><span class="note">Liberación</span><select name="release"><option value="manual"${cfg.release === 'manual' ? ' selected' : ''}>Manual (desde aquí)</option><option value="auto"${cfg.release === 'auto' ? ' selected' : ''}>Automática</option></select><span class="note">Automática: al confirmar el cliente o al pasar el tiempo sin queja</span></label>
		${num('assignMin', 'Plazo del proveedor', cfg.assignMin, 'Minutos para mandar y marcar pagado')}
		${num('holdMin', 'Espera sin proveedor', cfg.holdMin, 'Minutos antes de dejarlo para devolver')}
		${num('autoReleaseMin', 'Liberación automática a los', cfg.autoReleaseMin, 'Minutos sin queja')}
		${num('maxOpen', 'Pedidos a la vez', cfg.maxOpen, 'Por proveedor')}
		<div style="flex:1 1 100%"><button>Guardar</button></div></form>`,
	)

	const pkRow = (p: (typeof packs)[number]) => {
		const a = avail.find((x) => x.id === p.id)?.available ?? 0
		return `<tr><td colspan="6" style="padding:0"><form method="post" style="display:grid;grid-template-columns:96px 104px 104px minmax(0,1fr) auto auto;gap:8px;align-items:center;padding:8px 14px"><input type="hidden" name="action" value="shop-package"><input type="hidden" name="id" value="${p.id}">
			<input name="saldo" type="number" value="${p.saldo}" title="Saldo"><input name="price" type="number" step="0.01" value="${p.price_usd}" title="Precio para el cliente (USD)"><input name="pay" type="number" step="0.01" value="${p.pay_qusd}" title="Lo que cobra el proveedor (QUSD)">
			<span class="note" style="white-space:normal;line-height:1.3">margen ${n2(p.price_usd - p.pay_qusd)} · ${n2(p.saldo / p.pay_qusd)} saldo/QUSD · ${a ? `<b class="ok">${a} disponibles</b>` : 'agotado'}</span>
			<label class="note" style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="active" value="1"${p.active ? ' checked' : ''}>activo</label><button class="ghost">Guardar</button></form></td></tr>`
	}
	const packagesPanel = panel(
		'Paquetes',
		`<div class="wrap"><table><thead><tr><th style="text-align:left" colspan="6">Saldo · precio cliente (USD) · lo que cobra el proveedor (QUSD)</th></tr></thead><tbody>${packs.map(pkRow).join('')}
		<tr><td colspan="6" style="padding:0"><form method="post" style="display:grid;grid-template-columns:96px 104px 104px minmax(0,1fr) auto auto;gap:8px;align-items:center;padding:8px 14px"><input type="hidden" name="action" value="shop-package">
			<input name="saldo" type="number" placeholder="Saldo (5000)" required><input name="price" type="number" step="0.01" placeholder="Cliente USD (20.99)" required><input name="pay" type="number" step="0.01" placeholder="Proveedor QUSD (18.87)" required><span class="note">Nuevo paquete</span><input type="hidden" name="active" value="1"><button>Añadir</button></form></td></tr></tbody></table></div>`,
		{ flush: true, sub: 'Lo que cobra el proveedor es el precio de su oferta: se lo pone su terminal al activar el paquete.' },
	)

	const supRow = (s: Supplier) =>
		`<tr><td style="text-align:left"><a href="/admin/pro?u=${encodeURIComponent(s.username)}">@${esc(s.username)}</a></td><td class="mono">${esc(s.line ?? '—')}</td><td style="text-align:left">${SUP[s.status]}</td><td>${activeOf.get(s.username) ?? 0}</td><td>${s.done}</td><td>${s.declined}</td><td>${s.missed}</td><td>${s.complaints}</td><td style="text-align:left;white-space:normal"><div style="display:flex;gap:6px;flex-wrap:wrap">${(['approved', 'paused', 'blocked'] as SupplierStatus[])
			.filter((x) => x !== s.status)
			.map((x) => btn('shop-supplier', x === 'approved' ? 'Aprobar' : x === 'paused' ? 'Pausar' : 'Bloquear', { username: s.username, status: x }, x === 'blocked' ? 'danger' : 'ghost'))
			.join('')}</div></td></tr>`
	const suppliersPanel = panel(
		'Proveedores',
		`<div class="wrap"><table><thead><tr><th style="text-align:left">Usuario</th><th>Línea</th><th style="text-align:left">Estado</th><th>Paquetes</th><th>Cumplidos</th><th>No pudo</th><th>No cumplió</th><th>Quejas</th><th></th></tr></thead><tbody>${(suppliers.results ?? []).map(supRow).join('') || '<tr><td colspan="9" class="empty">Nadie ha pedido ser proveedor todavía</td></tr>'}</tbody></table></div>`,
		{ flush: true, sub: 'Piden entrar desde el terminal («Mi cuenta» → Tienda). Pausar o bloquear deja de usar sus paquetes.' },
	)
	return `${pageHead('Tienda de recargas', 'Recargas de saldo ETECSA en terminalp2p.com/recargas, cumplidas por proveedores aprobados con ofertas privadas del P2P.', '<a class="btn" href="https://terminalp2p.com/recargas" target="_blank" rel="noopener">Ver la tienda</a>')}${flash}${cards}${attentionPanel}${ordersPanel}${configPanel}${packagesPanel}${suppliersPanel}`
}

async function orderPage(env: ShopWebEnv, flash: string, id: string, now: number) {
	const db = env.DB
	const o = await orderOf(db, id)
	if (!o) return `<a class="crumb" href="/admin/pro?view=tienda">← Tienda</a>${pageHead('Pedido', 'No existe ese pedido.')}`
	const d = shopDeps(env)
	const events = (await db.prepare('SELECT at, kind, text FROM shop_events WHERE order_id = ? ORDER BY at, id').bind(id).all<{ at: number; kind: string; text: string }>()).results ?? []
	// La operación del P2P y su chat, leídos ahora con la cuenta de la tienda
	const offer = d.qp && o.offer ? await d.qp.getOffer(o.offer).catch(() => null) : null
	const chat = d.qp && o.offer ? await d.qp.getChat(o.offer, o.ord ?? undefined).catch(() => null) : null
	const ord = offer ? ((o.ord && offer.Orders?.find((x) => x.uuid === o.ord)) || null) : null
	const p2pStatus = ord?.status ?? offer?.status ?? null
	const kv = (k: string, v: string) => `<span class="note">${k}</span><b>${v}</b><span></span>`
	const summary = panel(
		'Pedido',
		`<div class="kv" style="display:grid;grid-template-columns:auto 1fr auto;gap:7px 14px">
			${kv('Estado', pill(o.status))}
			${kv('Saldo', `${n2(o.saldo)} al <span class="mono">${esc(o.phone)}</span>`)}
			${kv('Cliente paga', `${n2(o.price_usd)} USD${o.payer ? ` · @${esc(o.payer)}` : ''}`)}
			${kv('Proveedor cobra', `${n2(o.pay_qusd)} QUSD · margen ${n2(o.price_usd - o.pay_qusd)}`)}
			${kv('Factura', o.invoice_url ? `<a href="${esc(o.invoice_url)}" target="_blank" rel="noopener">${esc(o.invoice ?? 'ver')}</a>` : '—')}
			${kv('Proveedor', o.supplier ? `<a href="/admin/pro?u=${encodeURIComponent(o.supplier)}">@${esc(o.supplier)}</a>` : '—')}
			${kv('Operación P2P', o.offer ? `<span class="mono">${esc(o.offer.slice(0, 8))}…</span>${p2pStatus ? ` · en QvaPay: <b>${esc(p2pStatus)}</b>` : ''}${ord?.tx_id || offer?.tx_id ? ` · ref. ${esc(String(ord?.tx_id ?? offer?.tx_id))}` : ''}` : '—')}
			${kv('Probados', o.tried ? esc(o.tried.split(',').map((x) => `@${x}`).join(', ')) : '—')}
			${kv('Nota', esc(o.note ?? '—'))}
		</div>`,
	)
	const acts: string[] = []
	if (o.status === 'supplier_paid' || o.status === 'complaint') acts.push(btn('shop-order', 'Liberar al proveedor', { id, do: 'release' }, ''))
	if (o.status === 'assigned') acts.push(btn('shop-order', 'Pasar a otro proveedor', { id, do: 'reassign' }))
	if (['pending', 'paid', 'assigned'].includes(o.status)) acts.push(btn('shop-order', 'Cancelar', { id, do: 'cancel' }, 'danger'))
	if (o.status === 'refund' || o.status === 'paid') acts.push(btn('shop-order', 'Buscar proveedor otra vez', { id, do: 'retry' }))
	if (o.status === 'refund' || o.status === 'complaint') acts.push(btn('shop-order', 'Marcar devuelto', { id, do: 'refunded' }))
	if (o.status === 'complaint') acts.push(btn('shop-order', 'Queja resuelta', { id, do: 'resolve' }))
	const actions = panel(
		'Acciones',
		`<div style="display:flex;flex-wrap:wrap;gap:8px">${acts.join('') || '<span class="note">Nada que hacer ahora.</span>'}</div>
		<form method="post" class="row" style="margin-top:12px"><input type="hidden" name="action" value="shop-order"><input type="hidden" name="id" value="${id}"><input type="hidden" name="do" value="note"><input name="note" value="${esc(o.note ?? '')}" placeholder="Nota interna" style="flex:1 1 260px"><button class="ghost">Guardar nota</button></form>`,
		{ sub: o.status === 'supplier_paid' ? 'Mira el chat y el comprobante antes de liberar.' : '' },
	)
	const timeline = panel('Línea de tiempo', `<ol style="margin:0;padding-left:18px">${events.map((e) => `<li style="margin:4px 0"><span class="note">${when(e.at)}</span> · ${esc(e.text)}</li>`).join('') || '<li class="note">Sin sucesos</li>'}</ol>`)
	const chatPanel = panel(
		'Chat de la operación',
		chat === null
			? `<p class="note">${o.offer ? 'No se pudo leer el chat ahora.' : 'Todavía no hay operación con un proveedor.'}</p>`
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
