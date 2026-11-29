// La tienda de recargas hacia fuera: la página pública (terminalp2p.com/recargas) y la de cada pedido, el aviso de pago de
// QvaPay, lo que pide el terminal de cada proveedor (/shop/…) y la vuelta de cada minuto. La lógica está en shop.ts
import { QvaPayClient } from '../src/qvapay/client.ts'
import { ntfyUser } from './ntfy.ts'
import { readWho } from './session.ts'
import { addSupply, availability, cantDo, confirm, createOrder, joinSupplier, loadConfig, orderOf, setSupply, ShopError, supplierView, tick, type Order, type ShopDeps, type ShopEnv } from './shop.ts'
import { tellUser } from './userbot.ts'

export interface ShopWebEnv extends ShopEnv {
	PRO_KEY?: string
	NTFY?: unknown
	NTFY_ON?: string
}

export function shopDeps(env: ShopWebEnv): ShopDeps {
	return {
		env,
		qp: env.SHOP_QP_TOKEN ? (new QvaPayClient({ token: env.SHOP_QP_TOKEN, dryRun: false }) as never) : null,
		tell: async (username, text) => {
			const license = `qp:${username.toLowerCase()}`
			await Promise.all([tellUser(env as never, license, text).catch(() => false), ntfyUser(env as never, license, text, Date.now(), { kind: 'found', priority: 5 }).catch(() => false)])
		},
	}
}

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const fail = (err: unknown) => {
	if (err instanceof ShopError) return json(err.status, { error: err.message })
	console.error(`tienda: ${(err as Error).message}`)
	return json(500, { error: 'Algo falló. Prueba otra vez en un momento' })
}
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// La vuelta de la tienda también al mirar un pedido (en staging no hay cron), como mucho cada 20 s por instancia
let tickAt = 0
async function softTick(env: ShopWebEnv, now: number) {
	if (now - tickAt < 20_000) return
	tickAt = now
	await tick(shopDeps(env), now).catch((err) => console.error(`tienda: ${(err as Error).message}`))
}
export async function shopCron(env: ShopWebEnv, now: number) {
	tickAt = now
	await tick(shopDeps(env), now)
}

// ── Lo que pide el terminal del proveedor (/shop/…) ───────────────────

export async function shopSupplierApi(req: Request, url: URL, env: ShopWebEnv): Promise<Response | null> {
	if (!url.pathname.startsWith('/shop/') || req.method !== 'POST') return null
	const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
	const now = Date.now()
	const who = env.PRO_KEY ? await readWho(req.headers.get('cookie'), String(b.print ?? ''), env.PRO_KEY, now) : null
	if (!who) return json(403, { error: 'Conecta tu cuenta de QvaPay en el terminal', code: 'TP_WHO' })
	const d = shopDeps(env)
	try {
		switch (url.pathname) {
			case '/shop/me':
				return json(200, await supplierView(env.DB, who.username, now))
			case '/shop/join':
				await joinSupplier(env.DB, who, b.line, now)
				return json(200, { ok: true, message: 'Solicitud enviada: te avisaremos cuando te aprueben' })
			case '/shop/supply':
				await addSupply(d, who, b.offer, b.package, now)
				return json(200, { ok: true, message: 'Paquete activo en la tienda' })
			case '/shop/stop':
				await setSupply(env.DB, who, b.offer, 'stopped', now)
				return json(200, { ok: true, message: 'Paquete quitado de la tienda' })
			case '/shop/resume':
				await setSupply(env.DB, who, b.offer, 'active', now)
				return json(200, { ok: true, message: 'Paquete activo otra vez' })
			case '/shop/cantdo':
				await cantDo(d, who, b.order, now)
				return json(200, { ok: true, message: 'Avisado: el pedido pasa a otro proveedor' })
		}
		return json(404, { error: 'No existe' })
	} catch (err) {
		return fail(err)
	}
}

// ── El aviso de pago de QvaPay ────────────────────────────────────────

export async function shopWebhook(req: Request, env: ShopWebEnv, waitUntil: (p: Promise<unknown>) => void) {
	const text = await req.text()
	let b: Record<string, unknown> = {}
	try {
		b = JSON.parse(text)
	} catch {
		b = Object.fromEntries(new URLSearchParams(text))
	}
	const inner = (b.transaction ?? b.data ?? {}) as Record<string, unknown>
	const id = [b.remote_id, inner.remote_id].filter(Boolean).map(String).find((x) => /^sh-[a-z0-9]{10}$/.test(x))
	// El aviso no se cree: solo dice qué pedido mirar; el pago lo confirma QvaPay al consultarlo
	if (id) waitUntil(softTick(env, (tickAt = 0, Date.now())))
	return json(200, { ok: true })
}

// ── La página pública ─────────────────────────────────────────────────

const PAGE_CSS = `:root{--bg:#f6f7f9;--card:#fff;--line:#e3e6eb;--text:#121821;--muted:#677386;--accent:#2f6bff;--ok:#0d9668;--bad:#d72f48;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0b0e13;--card:#141a22;--line:#242c38;--text:#e8ecf2;--muted:#8a95a8;--accent:#5b8cff;--ok:#22c58f;--bad:#f25467;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,-apple-system,'Segoe UI',sans-serif}
main{max-width:560px;margin:0 auto;padding:24px 16px 56px}h1{font-size:26px;margin:8px 0 4px;letter-spacing:-.02em}p.sub{color:var(--muted);margin:0 0 22px}
.brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;color:var(--text);text-decoration:none}.brand i{width:28px;height:28px;border-radius:8px;background:#4d7cff;display:grid;place-items:center}
.pk{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:0 0 18px}
.pk label{display:block;border:1.5px solid var(--line);border-radius:14px;background:var(--card);padding:14px;cursor:pointer}.pk input{display:none}
.pk input:checked+label{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}
.pk b{display:block;font-size:22px}.pk span{color:var(--muted);font-size:14px}.pk .off{opacity:.45;cursor:not-allowed}
.f{display:flex;flex-direction:column;gap:6px;margin:0 0 16px}.f span{font-size:14px;color:var(--muted)}
input[type=tel]{height:48px;border-radius:12px;border:1.5px solid var(--line);background:var(--card);color:var(--text);padding:0 14px;font-size:18px}
button,.btn{display:flex;align-items:center;justify-content:center;width:100%;height:50px;border:0;border-radius:12px;background:var(--accent);color:#fff;font:600 17px inherit;cursor:pointer;text-decoration:none}
button.ghost{background:var(--card);color:var(--text);border:1.5px solid var(--line)}button:disabled{opacity:.5}
.note{color:var(--muted);font-size:14px}.err{color:var(--bad);font-size:14px;min-height:20px}.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin:0 0 14px}
.steps{list-style:none;padding:0;margin:0}.steps li{display:flex;gap:12px;align-items:center;padding:9px 0;color:var(--muted)}.steps li i{width:26px;height:26px;border-radius:50%;border:2px solid var(--line);display:grid;place-items:center;font-style:normal;font-size:13px;flex:none}
.steps li.done{color:var(--text)}.steps li.done i{background:var(--ok);border-color:var(--ok);color:#fff}.steps li.now{color:var(--text);font-weight:600}.steps li.now i{border-color:var(--accent)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}`
const LOGO = `<i><svg width="16" height="16" viewBox="0 0 32 32"><path d="M7 21l6-7 4.5 4L25 9" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg></i>`
const page = (title: string, body: string) =>
	new Response(
		`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Terminal P2P</title><link rel="icon" href="/favicon.svg"><style>${PAGE_CSS}</style></head><body><main><a class="brand" href="/">${LOGO}Terminal P2P</a>${body}</main></body></html>`,
		{ headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
	)

export async function shopPages(req: Request, url: URL, env: ShopWebEnv): Promise<Response | null> {
	const p = url.pathname
	if (p !== '/recargas' && !p.startsWith('/recargas/')) return null
	const now = Date.now()
	const d = shopDeps(env)
	try {
		if (p === '/recargas' && req.method === 'GET') return storePage(env, d)
		if (p === '/recargas/pedir' && req.method === 'POST') {
			const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
			return json(200, await createOrder(d, b.package, b.phone, url.origin, now))
		}
		const m = /^\/recargas\/p\/(sh-[a-z0-9]{10})(\/(estado|confirmar))?$/.exec(p)
		if (m) {
			const key = url.searchParams.get('k') ?? ''
			if (m[3] === 'confirmar' && req.method === 'POST') {
				const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
				await confirm(d, m[1], key, b.got === true, now)
				return json(200, { ok: true })
			}
			await softTick(env, now)
			const o = await orderOf(env.DB, m[1])
			if (!o || o.view_key !== key) return page('Pedido', '<h1>No encuentro ese pedido</h1><p class="sub">Revisa el enlace que guardaste.</p>')
			if (m[3] === 'estado') return json(200, orderState(o))
			return orderPage(o, key)
		}
	} catch (err) {
		return fail(err)
	}
	return null
}

async function storePage(env: ShopWebEnv, d: ShopDeps) {
	const cfg = await loadConfig(env.DB)
	if (!cfg.on) return page('Recargas', '<h1>Recargas de saldo</h1><p class="sub">La tienda está cerrada ahora mismo. Vuelve en un rato.</p>')
	const packs = await availability(d)
	const cards = packs
		.map(
			(p, i) =>
				`<div><input type="radio" name="pk" id="pk${p.id}" value="${p.id}" ${p.available ? '' : 'disabled'} ${i === packs.findIndex((x) => x.available) ? 'checked' : ''}><label for="pk${p.id}" class="${p.available ? '' : 'off'}"><b>${fmt(p.saldo)}</b><span>de saldo · ${p.available ? `${fmt(p.price_usd)} USD` : 'Agotado'}</span></label></div>`,
		)
		.join('')
	const any = packs.some((p) => p.available)
	return page(
		'Recargas de saldo',
		`<h1>Recargas de saldo ETECSA</h1><p class="sub">Elige el paquete, pon el número y paga con QvaPay. Te avisamos cuando llegue.</p>
		<form id="f"><div class="pk">${cards || '<p class="note">No hay paquetes ahora mismo.</p>'}</div>
		<label class="f"><span>Número cubano que recibe el saldo</span><input type="tel" id="phone" inputmode="tel" placeholder="+53 5123 4567" autocomplete="tel" required></label>
		<p class="err" id="err"></p><button id="go" ${any ? '' : 'disabled'}>${any ? 'Pagar con QvaPay' : 'Agotado por ahora'}</button>
		<p class="note">El saldo llega como transferencia desde otra línea, normalmente en unos minutos. Si no hay quien lo mande, te devolvemos el dinero.</p></form>
		<script>
		const f=document.getElementById('f'),err=document.getElementById('err'),go=document.getElementById('go')
		f.onsubmit=async(e)=>{e.preventDefault();err.textContent='';go.disabled=true
			const pk=f.querySelector('input[name=pk]:checked')
			try{const r=await fetch('/recargas/pedir',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({package:pk&&pk.value,phone:document.getElementById('phone').value})})
				const j=await r.json();if(!r.ok)throw new Error(j.error||'Algo falló')
				try{localStorage.setItem('tp.recarga',JSON.stringify({id:j.id,k:j.key}))}catch{}
				location.href='/recargas/p/'+j.id+'?k='+j.key+'&pagar=1'
			}catch(x){err.textContent=x.message;go.disabled=false}}
		</script>`,
	)
}

// Lo que ve el cliente de su pedido (sin el proveedor ni nada interno)
function orderState(o: Order) {
	const step =
		o.status === 'pending' ? 0 : o.status === 'paid' ? 1 : o.status === 'assigned' ? 2 : ['supplier_paid', 'released', 'confirmed', 'complaint'].includes(o.status) ? 3 : 0
	const text: Record<string, string> = {
		pending: 'Esperando tu pago',
		paid: 'Pagado: buscando quién te mande el saldo',
		assigned: 'Te están mandando el saldo',
		supplier_paid: 'Saldo enviado: revisa tu teléfono',
		released: 'Saldo enviado',
		confirmed: 'Listo: confirmaste que te llegó',
		complaint: 'Lo estamos revisando',
		refund: 'No hubo quien te lo mandara: te devolvemos el dinero',
		refunded: 'Te devolvimos el dinero',
		expired: 'No se pagó a tiempo',
		cancelled: 'Cancelado',
	}
	return { status: o.status, step, text: text[o.status] ?? o.status, canConfirm: ['supplier_paid', 'released'].includes(o.status) && !o.confirmed_at, invoice: o.status === 'pending' ? o.invoice_url : null }
}

function orderPage(o: Order, key: string) {
	const s = orderState(o)
	const steps = ['Pagado', 'Buscando quién lo mande', 'Mandando el saldo', 'Enviado']
	return page(
		'Tu recarga',
		`<h1>Tu recarga</h1><p class="sub"><b>${fmt(o.saldo)}</b> de saldo al <b>${esc(o.phone)}</b> · ${fmt(o.price_usd)} USD</p>
		<div class="card"><p id="txt" style="margin:0 0 10px;font-weight:600">${esc(s.text)}</p><ol class="steps" id="steps">${steps.map((t, i) => `<li class="${i < s.step || (i === 3 && s.step === 3) ? 'done' : i === s.step ? 'now' : ''}"><i>${i < s.step || (i === 3 && s.step === 3) ? '✓' : i + 1}</i>${t}</li>`).join('')}</ol></div>
		<div id="pay">${s.invoice ? `<a class="btn" href="${esc(s.invoice)}" target="_blank" rel="noopener">Pagar con QvaPay</a><p class="note">Al pagar, esta página se actualiza sola.</p>` : ''}</div>
		<div id="conf" ${s.canConfirm ? '' : 'hidden'} class="card"><p style="margin:0 0 10px">¿Te llegó el saldo?</p><div class="two"><button id="yes">Sí, me llegó</button><button id="no" class="ghost">No me llegó</button></div></div>
		<p class="note">Guarda este enlace para seguir tu recarga. El saldo llega como transferencia desde otra línea.</p>
		<script>
		const id=${JSON.stringify(o.id)},k=${JSON.stringify(key)},steps=${JSON.stringify(steps)}
		if(new URLSearchParams(location.search).get('pagar')&&${JSON.stringify(!!s.invoice)}){window.open(${JSON.stringify(s.invoice ?? '')},'_blank')}
		async function load(){try{const r=await fetch('/recargas/p/'+id+'/estado?k='+k);if(!r.ok)return;const s=await r.json()
			document.getElementById('txt').textContent=s.text
			document.getElementById('steps').innerHTML=steps.map((t,i)=>{const d=i<s.step||(i===3&&s.step===3);return '<li class="'+(d?'done':i===s.step?'now':'')+'"><i>'+(d?'✓':i+1)+'</i>'+t+'</li>'}).join('')
			if(!s.invoice)document.getElementById('pay').innerHTML=''
			document.getElementById('conf').hidden=!s.canConfirm}catch{}}
		async function say(got){await fetch('/recargas/p/'+id+'/confirmar?k='+k,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({got})});load()}
		document.getElementById('yes').onclick=()=>say(true);document.getElementById('no').onclick=()=>say(false)
		setInterval(load,10000)
		</script>`,
	)
}
