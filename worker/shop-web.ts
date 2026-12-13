// La tienda de recargas hacia fuera: la página pública (terminalp2p.com/compras) y la de cada pedido, el aviso de pago de
// QvaPay y la vuelta de cada minuto. La lógica está en shop.ts
import { QvaPayClient } from '../src/qvapay/client.ts'
import { availability, confirm, createOrder, declareHash, followPrices, loadConfig, orderOf, ShopError, tick, usdtNets, usdtNotice, watchTronDealer, type Order, type ShopDeps, type ShopEnv } from './shop.ts'
import qrcode from 'qrcode-generator'
import { usdtPrice, validSignature, type UsdtNet } from './trondealer.ts'

export type ShopWebEnv = ShopEnv

export function shopDeps(env: ShopWebEnv): ShopDeps {
	return { env, qp: env.SHOP_QP_TOKEN ? (new QvaPayClient({ token: env.SHOP_QP_TOKEN, dryRun: false }) as never) : null }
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
	const d = shopDeps(env)
	await tick(d, now).catch((err) => console.error(`tienda: ${(err as Error).message}`))
	await followPrices(d, now).catch((err) => console.error(`tienda precios: ${(err as Error).message}`))
	await watchTronDealer(d, now).catch((err) => console.error(`tienda TronDealer: ${(err as Error).message}`))
}
export async function shopCron(env: ShopWebEnv, now: number) {
	tickAt = now
	const d = shopDeps(env)
	await tick(d, now)
	await followPrices(d, now).catch((err) => console.error(`tienda precios: ${(err as Error).message}`))
	await watchTronDealer(d, now).catch((err) => console.error(`tienda TronDealer: ${(err as Error).message}`))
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

// ── El aviso de TronDealer (pagos en USDT) ────────────────────────────

// Firmado con el secreto de la tienda (X-Signature-256 sobre el cuerpo tal cual). Sin firma válida no se mira nada. Se
// responde enseguida (TronDealer espera 10 s) y el pago se comprueba en su API en segundo plano
export async function shopUsdtWebhook(req: Request, env: ShopWebEnv, waitUntil: (p: Promise<unknown>) => void) {
	const raw = await req.text()
	if (!(await validSignature(env.TRONDEALER_WEBHOOK_SECRET, raw, req.headers.get('x-signature-256')))) return json(401, { error: 'firma inválida' })
	let b: { event?: string; data?: Record<string, unknown> } = {}
	try {
		b = JSON.parse(raw)
	} catch {
		return json(400, { error: 'JSON inválido' })
	}
	if (b.event && b.data) waitUntil(usdtNotice(shopDeps(env), b.event, b.data, Date.now()).catch((err) => console.error(`tienda USDT: ${(err as Error).message}`)))
	return json(200, { ok: true })
}

// ── La página pública ─────────────────────────────────────────────────

// Mismos colores y letras que la web y el terminal (oscura de partida, clara si el teléfono la pide)
const PAGE_CSS = `:root{--bg:#0a0d12;--surface:#10151c;--surface-2:#151b24;--line:#1e2733;--line-strong:#2a3545;--text:#e7ecf3;--text-2:#a9b4c3;--muted:#7a8799;--accent:#5b8cff;--accent-2:#8f6bff;--accent-bg:rgba(91,140,255,.14);--ok:#1fc28b;--ok-bg:rgba(31,194,139,.12);--bad:#f6465d;--mono:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace;--sans:Inter,system-ui,-apple-system,'Segoe UI',sans-serif;color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:#f6f8fb;--surface:#fff;--surface-2:#f3f6fa;--line:#e3e8ef;--line-strong:#d3dae4;--text:#121821;--text-2:#3f4b5b;--muted:#6b7788;--accent:#2f6bff;--accent-2:#7a4dff;--accent-bg:rgba(47,107,255,.1);--ok:#0f9d6e;--ok-bg:rgba(15,157,110,.1);--bad:#d9304a;color-scheme:light}}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
body{background:radial-gradient(600px 320px at 50% -120px,var(--accent-bg),transparent 70%) no-repeat,var(--bg)}
main{max-width:520px;margin:0 auto;padding:18px 16px 120px}
header{display:flex;align-items:center;justify-content:space-between;margin:0 0 28px}
.brand{display:inline-flex;align-items:center;gap:9px;font-weight:700;letter-spacing:-.01em;color:var(--text);text-decoration:none}
.brand i{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,var(--accent),var(--accent-2));display:grid;place-items:center}
.tag{font:500 12px var(--mono);color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:4px 10px}
.hero{display:flex;align-items:center;gap:14px;margin:0 0 24px}
.hero i{flex:none;width:52px;height:52px;border-radius:16px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),var(--accent-2));box-shadow:0 12px 30px var(--accent-bg)}
h1{font-size:23px;line-height:1.2;letter-spacing:-.03em;margin:0;text-wrap:balance}
.sub{color:var(--text-2);margin:4px 0 0;font-size:15px}
.lbl{display:flex;align-items:center;gap:8px;font-weight:600;font-size:15px;color:var(--text);margin:0 0 12px}
.lbl i{width:22px;height:22px;border-radius:50%;display:grid;place-items:center;background:var(--accent-bg);color:var(--accent);font-size:12px;font-style:normal;font-weight:700}
.pk{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0 0 28px}
.pk input{position:absolute;opacity:0;pointer-events:none}
.pk label{position:relative;display:flex;flex-direction:column;gap:2px;border:1.5px solid var(--line);border-radius:18px;background:var(--surface);padding:16px 14px 14px;cursor:pointer;transition:border-color .15s,background .15s,transform .1s}
.pk label:active{transform:scale(.98)}
.pk label:hover{border-color:var(--line-strong)}
.pk input:checked+label{border-color:var(--accent);background:linear-gradient(var(--accent-bg),var(--accent-bg)),var(--surface)}
.pk input:checked+label::after{content:'';position:absolute;top:12px;right:12px;width:20px;height:20px;border-radius:50%;background:var(--accent) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M4 8.5l2.5 2.5L12 5.5' fill='none' stroke='%23fff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center/14px no-repeat}
.pk input:focus-visible+label{outline:2px solid var(--accent);outline-offset:2px}
.pk b{font-size:28px;line-height:1.1;font-weight:700;letter-spacing:-.03em}
.pk small{color:var(--muted);font-size:13px}
.pk em{align-self:flex-start;font-style:normal;font-weight:600;font-size:15px;color:var(--text);margin-top:12px;background:var(--surface-2);border:1px solid var(--line);border-radius:99px;padding:3px 10px}
.pk input:checked+label em{background:var(--accent);border-color:var(--accent);color:#fff}
.pk .off{opacity:.4;cursor:not-allowed}.pk .off em{color:var(--muted);font-weight:500;font-size:14px}
.tel{display:flex;align-items:center;height:60px;border:1.5px solid var(--line);border-radius:16px;background:var(--surface);padding:0 16px;margin:0 0 8px;transition:border-color .15s}
.tel:focus-within{border-color:var(--accent)}
.tel.ok{border-color:var(--ok)}.tel.bad{border-color:var(--bad)}
.tel span{font-size:20px;font-weight:600;color:var(--muted);margin-right:10px}
.tel input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--text);font:600 20px var(--sans);letter-spacing:.06em}
.tel s{width:24px;height:24px;border-radius:50%;flex:none;background:var(--ok) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M4 8.5l2.5 2.5L12 5.5' fill='none' stroke='%23fff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center/15px no-repeat;opacity:0;transition:opacity .15s}
.tel.ok s{opacity:1}
.err{color:var(--bad);font-size:14px;min-height:21px;margin:0}
.hint{color:var(--muted);font-size:13px;margin:0}
.sheet{position:fixed;inset:0;z-index:10;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.55);padding:16px}
.sheet[hidden]{display:none}
.sheet>div{width:100%;max-width:488px;background:var(--surface);border:1px solid var(--line);border-radius:22px;padding:22px 20px calc(18px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:14px;animation:up .18s ease-out}
@keyframes up{from{transform:translateY(24px);opacity:0}}
.sheet h2{font-size:19px;margin:0}
.sheet .big{font-size:30px;font-weight:700;letter-spacing:.04em;text-align:center;background:var(--surface-2);border:1px solid var(--line);border-radius:16px;padding:16px 10px}
.sheet .row{display:flex;justify-content:space-between;color:var(--text-2)}.sheet .row b{color:var(--text)}
.bar{position:fixed;left:0;right:0;bottom:0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:linear-gradient(transparent,var(--bg) 30%)}
.bar>*{max-width:488px;margin:0 auto}
button,.btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:56px;border:0;border-radius:14px;background:var(--accent);color:#fff;font:600 17px var(--sans);cursor:pointer;text-decoration:none;box-shadow:0 10px 30px var(--accent-bg)}
button b,.btn b{font-family:var(--mono)}
button.ghost{background:var(--surface);color:var(--text);border:1.5px solid var(--line);box-shadow:none}
button:disabled{opacity:.45;cursor:default}
.card{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:20px;margin:0 0 14px}
.sum{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.sum b{font:600 30px/1 var(--mono);letter-spacing:-.03em}.sum span{font:600 17px var(--mono)}
.sum small{display:block;color:var(--muted);font-size:14px;margin-top:6px;font-family:var(--mono)}
.st{font-weight:600;font-size:17px;margin:0 0 14px}
.steps{list-style:none;padding:0;margin:0}
.steps li{position:relative;display:flex;gap:14px;align-items:center;padding:0 0 18px;color:var(--muted)}
.steps li:last-child{padding:0}
.steps li:not(:last-child)::before{content:'';position:absolute;left:13px;top:28px;bottom:2px;width:2px;background:var(--line)}
.steps li.done:not(:last-child)::before{background:var(--ok)}
.steps li i{width:28px;height:28px;border-radius:50%;border:2px solid var(--line);display:grid;place-items:center;font:600 12px var(--mono);font-style:normal;flex:none;background:var(--surface)}
.steps li.done{color:var(--text)}.steps li.done i{background:var(--ok);border-color:var(--ok);color:#fff}
.steps li.now{color:var(--text);font-weight:600}.steps li.now i{border-color:var(--accent);color:var(--accent);box-shadow:0 0 0 4px var(--accent-bg)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.q{margin:0 0 12px;font-weight:600}`
const LOGO = `<i><svg width="16" height="16" viewBox="0 0 32 32"><path d="M7 21l6-7 4.5 4L25 9" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg></i>`
const PHONE_ICON = `<i><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/><path d="M13 6l-2.5 4h3L11 14"/></svg></i>`
const usd = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const pageHtml = (title: string, body: string) =>
	`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0a0d12"><title>${title} · Terminal P2P</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/vendor/fonts.css"><style>${PAGE_CSS}</style></head><body><main><header><a class="brand" href="/">${LOGO}Terminal P2P</a><span class="tag">Recargas</span></header>${body}</main></body></html>`
const page = (title: string, body: string) =>
	new Response(pageHtml(title, body), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })

export async function shopPages(req: Request, url: URL, env: ShopWebEnv): Promise<Response | null> {
	const p = url.pathname
	// La dirección de antes (/recargas) lleva a la nueva con lo mismo detrás (308: un POST sigue siendo POST)
	if (p === '/recargas' || p.startsWith('/recargas/')) return Response.redirect(`${url.origin}/compras${p.slice('/recargas'.length)}${url.search}`, 308)
	if (p !== '/compras' && !p.startsWith('/compras/')) return null
	const now = Date.now()
	const d = shopDeps(env)
	try {
		if (p === '/compras' && req.method === 'GET') return storePage(env, d, Number(url.searchParams.get('p')) || 0)
		// Los paquetes para la portada (la sección «Tienda»): abierta o no y qué se puede comprar ahora
		if (p === '/compras/paquetes' && req.method === 'GET') {
			const cfg = await loadConfig(env.DB)
			const packs = cfg.on ? (await availability(d)).map((x) => ({ id: x.id, saldo: x.saldo, price_usd: x.price_usd, available: x.available })) : []
			return Response.json({ open: cfg.on, packs }, { headers: { 'Cache-Control': 'public, max-age=30' } })
		}
		if (p === '/compras/pedir' && req.method === 'POST') {
			const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
			return json(200, await createOrder(d, b.package, b.phone, url.origin, now, { method: b.method, network: b.network, refundTo: b.refund_to }))
		}
		const m = /^\/compras\/p\/(sh-[a-z0-9]{10})(\/(estado|confirmar|hash))?$/.exec(p)
		if (m) {
			const key = url.searchParams.get('k') ?? ''
			// «Pagué y no aparece»: el hash de su transacción
			if (m[3] === 'hash' && req.method === 'POST') {
				const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
				return json(200, await declareHash(d, m[1], key, b.tx, now))
			}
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

async function storePage(env: ShopWebEnv, d: ShopDeps, want = 0) {
	const cfg = await loadConfig(env.DB)
	return page('Recargas de saldo', storeHtml(cfg.on ? await availability(d) : null, want, { nets: env.TRONDEALER_API_KEY ? usdtNets(cfg) : [], min: cfg.usdtMin, fee: cfg.usdtFee }))
}

type Pack = { id: number; saldo: number; price_usd: number; available: number }

// La tienda (null = cerrada). Aparte para poder verla sin base ni QvaPay
// want: el paquete que eligieron en la portada (/compras?p=ID); si no se puede comprar, el primero que sí
// usdt: las redes con las que se puede pagar en USDT y desde qué precio (sin redes, solo QvaPay)
const NET_NAME: Record<UsdtNet, string> = { tron: 'TRON (TRC20)', bsc: 'BSC (BEP20)' }
export function storeHtml(packs: Pack[] | null, want = 0, usdt: { nets: UsdtNet[]; min: number; fee?: boolean } = { nets: [], min: 0 }) {
	if (!packs) return `<div class="hero">${PHONE_ICON}<div><h1>Recargas de saldo</h1><p class="sub">La tienda está cerrada ahora mismo. Vuelve en un rato.</p></div></div>`
	const wanted = packs.findIndex((x) => x.id === want && x.available)
	const first = wanted >= 0 ? wanted : packs.findIndex((x) => x.available)
	const cards = packs
		.map(
			(p, i) =>
				`<div><input type="radio" name="pk" id="pk${p.id}" value="${p.id}" data-usd="${usd(p.price_usd)}" data-usdt="${usdt.nets.length && p.price_usd >= usdt.min ? usd(usdtPrice(p.price_usd, usdt.fee)) : ''}" data-saldo="${fmt(p.saldo)}" ${p.available ? '' : 'disabled'} ${i === first ? 'checked' : ''}><label for="pk${p.id}" class="${p.available ? '' : 'off'}"><b>${fmt(p.saldo)}</b><small>CUP de saldo</small><em>${p.available ? `${usd(p.price_usd)} USD` : 'Agotado'}</em></label></div>`,
		)
		.join('')
	const any = first >= 0
	return `<div class="hero">${PHONE_ICON}<div><h1>Recarga saldo a un móvil cubano</h1><p class="sub">Pagas con QvaPay${usdt.nets.length ? ' o USDT' : ''}. Llega en minutos.</p></div></div>
		<form id="f" novalidate><p class="lbl"><i>1</i>Elige el saldo</p><div class="pk">${cards || '<p class="sub">No hay paquetes ahora mismo.</p>'}</div>
		<label class="lbl" for="phone"><i>2</i>¿A qué número?</label>
		<div class="tel" id="telbox"><span>+53</span><input type="tel" id="phone" inputmode="numeric" placeholder="5123 4567" autocomplete="tel-national"><s></s></div>
		<p class="err" id="err"></p>
		<div class="bar"><button id="go" ${any ? '' : 'disabled'}>${any ? 'Ir a pagar' : 'Agotado por ahora'}</button></div></form>
		<div class="sheet" id="sheet" hidden><div role="dialog" aria-modal="true" aria-labelledby="shT">
			<h2 id="shT">¿El número está bien?</h2>
			<div class="big" id="shPhone"></div>
			<div class="row"><span>Saldo</span><b id="shSaldo"></b></div>
			<div class="row"><span>Pagas</span><b id="shUsd"></b></div>
			<p class="hint">Revísalo bien: una recarga enviada no se puede deshacer.</p>
			<button id="shGo">Pagar con QvaPay</button>
			<input id="shRefund" class="usdt" hidden placeholder="Si hubiera que devolverte: tu usuario de QvaPay o dirección (opcional)" autocomplete="off" style="height:48px;border:1.5px solid var(--line);border-radius:14px;background:var(--surface-2);color:var(--text);font:15px var(--sans);padding:0 14px">
			${usdt.nets.map((n) => `<button type="button" class="ghost usdt" data-net="${n}" hidden>USDT · ${NET_NAME[n]}</button>`).join('')}
			<button type="button" class="ghost" id="shBack">Corregir</button>
		</div></div>
		<script>
		const $=(i)=>document.getElementById(i),f=$('f'),err=$('err'),go=$('go'),ph=$('phone'),box=$('telbox'),sheet=$('sheet')
		// Solo cifras; si pegan el número con +53, 53 o 0053 delante, se quita. Se enseña como 5123 4567
		const digits=(v)=>{let d=String(v).replace(/\\D/g,'');if(d.length>8)d=d.replace(/^(?:00)?53(?=\\d{8}$)/,'');return d}
		const valid=(d)=>/^5\\d{7}$/.test(d)
		const show=(d)=>d.length>4?d.slice(0,4)+' '+d.slice(4):d
		const check=()=>{const d=digits(ph.value);box.classList.toggle('ok',valid(d));box.classList.toggle('bad',d.length>=8&&!valid(d));return d}
		// Llegó desde la portada con un paquete elegido: directo al número
		if(new URLSearchParams(location.search).get('p'))box.scrollIntoView({block:'center'})
		ph.addEventListener('input',()=>{const d=digits(ph.value);const v=show(d.slice(0,8));if(ph.value!==v)ph.value=v;err.textContent='';check();if(d.length>8||(d.length===8&&!valid(d)))err.textContent='Los móviles cubanos tienen 8 cifras y empiezan por 5'})
		ph.addEventListener('blur',()=>{const d=check();if(d&&!valid(d))err.textContent='Los móviles cubanos tienen 8 cifras y empiezan por 5'})
		f.onsubmit=(e)=>{e.preventDefault();err.textContent=''
			const d=check();if(!valid(d)){err.textContent=d?'Los móviles cubanos tienen 8 cifras y empiezan por 5':'Pon el número que recibe el saldo';ph.focus();return}
			const pk=f.querySelector('input[name=pk]:checked');if(!pk)return
			$('shPhone').textContent='+53 '+show(d);$('shSaldo').textContent=pk.dataset.saldo+' CUP';$('shUsd').textContent=pk.dataset.usd+' USD'
			// USDT solo en los paquetes que lo admiten (desde el mínimo), con lo que tiene que llegar
			document.querySelectorAll('.usdt').forEach((b)=>{b.hidden=!pk.dataset.usdt;b.dataset.amount=pk.dataset.usdt})
			sheet.hidden=false;$('shGo').focus()}
		$('shBack').onclick=()=>{sheet.hidden=true;ph.focus()}
		sheet.addEventListener('click',e=>{if(e.target===sheet){sheet.hidden=true}})
		// Crea el pedido y pasa a su página: con QvaPay, el botón de la factura; con USDT, la dirección y el monto
		const order=async(b,pay)=>{b.disabled=true
			const pk=f.querySelector('input[name=pk]:checked')
			try{const r=await fetch('/compras/pedir',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({package:pk&&pk.value,phone:'+53'+digits(ph.value),...pay})})
				const j=await r.json();if(!r.ok)throw new Error(j.error||'Algo falló')
				try{localStorage.setItem('tp.recarga',JSON.stringify({id:j.id,k:j.key}))}catch{}
				location.href='/compras/p/'+j.id+'?k='+j.key
			}catch(x){sheet.hidden=true;err.textContent=x.message;b.disabled=false}}
		$('shGo').onclick=()=>order($('shGo'),{})
		document.querySelectorAll('button.usdt').forEach((b)=>{b.onclick=()=>order(b,{method:'usdt',network:b.dataset.net,refund_to:$('shRefund').value.trim()})})
		</script>`
}


// Lo que ve el cliente de su pedido (sin el proveedor ni nada interno)
function orderState(o: Order) {
	const step =
		o.status === 'pending' ? 0 : ['paid', 'published', 'taken'].includes(o.status) ? 1 : ['supplier_paid', 'released', 'confirmed', 'complaint'].includes(o.status) ? 2 : 0
	const text: Record<string, string> = {
		pending: 'Esperando tu pago',
		paid: 'Pagado: procesando tu recarga',
		published: 'Pagado: procesando tu recarga',
		taken: 'Procesando tu recarga',
		supplier_paid: 'Saldo enviado: revisa tu teléfono',
		released: 'Saldo enviado',
		confirmed: 'Listo: confirmaste que te llegó',
		complaint: 'Lo estamos revisando',
		refund: 'No se pudo enviar: te devolvemos el dinero',
		refunded: 'Te devolvimos el dinero',
		expired: 'No se pagó a tiempo',
		cancelled: 'Cancelado',
	}
	const usdtPending = o.pay_method === 'usdt' && o.status === 'pending'
	return {
		status: o.status,
		step,
		text: usdtPending && o.seen_at ? 'Pago recibido: confirmando en la red' : (text[o.status] ?? o.status),
		canConfirm: ['supplier_paid', 'released', 'taken'].includes(o.status) && !o.confirmed_at,
		invoice: o.status === 'pending' && o.pay_method !== 'usdt' ? o.invoice_url : null,
		// Pago en USDT pendiente: la red, la dirección, lo que tiene que llegar, lo que ya llegó y hasta cuándo
		usdt: usdtPending ? { network: o.pay_network, address: o.pay_address, amount: o.pay_usdt, got: o.got_usdt, until: o.created_at + 30 * 60_000 } : null,
		// «¿Pagaste y no aparece?»: mientras el pedido en USDT siga sin pagarse (pendiente, vencido o para devolver)
		hash: o.pay_method === 'usdt' && !o.paid_at && ['pending', 'expired', 'refund'].includes(o.status),
	}
}

function orderPage(o: Order, key: string) {
	return page('Tu recarga', orderHtml(o, key))
}

const phoneText = (p: string) => {
	const m = /^\+?53(\d{4})(\d{4})$/.exec(p.replace(/\s/g, ''))
	return m ? `+53 ${m[1]} ${m[2]}` : p
}

// El QR de una dirección, dibujado aquí como SVG (nada de fuera, también con la CSP estricta). Solo la dirección, sin
// monto ni red: es lo que leen todas las billeteras y los exchanges al retirar
export function qrSvg(text: string) {
	const qr = qrcode(0, 'M')
	qr.addData(text)
	qr.make()
	return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

// El pago en USDT: la red, lo que tiene que llegar, el QR y la dirección para copiar. La hora es la de Cuba
function usdtCard(u: ReturnType<typeof orderState>['usdt']) {
	if (!u) return ''
	const until = new Date(u.until).toLocaleTimeString('es', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })
	const amount = usd(u.amount ?? 0)
	return `<div class="card" id="usdt"><p class="st">Manda exactamente</p>
		<div class="sum"><div><b>${amount}</b><small>USDT por ${NET_NAME[u.network as UsdtNet] ?? esc(String(u.network))}</small></div><button class="ghost" style="width:auto;height:40px;padding:0 14px" data-copy="${amount}">Copiar</button></div>
		<p class="hint" style="margin:14px 0 8px">A esta dirección</p>
		${u.address ? `<div role="img" aria-label="Código QR de la dirección" style="width:200px;max-width:70%;margin:0 auto 12px;padding:8px;background:#fff;border-radius:14px;line-height:0">${qrSvg(u.address)}</div>` : ''}
		<div class="big" style="font:600 15px/1.4 var(--mono);word-break:break-all;background:var(--surface-2);border:1px solid var(--line);border-radius:14px;padding:12px">${esc(u.address ?? '')}</div>
		<button class="ghost" style="margin-top:10px" data-copy="${esc(u.address ?? '')}">Copiar dirección</button>
		<p class="hint" style="margin-top:12px">Antes de las ${until}. Si tu exchange cobra comisión, súmala. Solo USDT por esa red: otra red u otra moneda no llega.</p></div>`
}

export function orderHtml(o: Order, key: string) {
	const s = orderState(o)
	const steps = ['Pagando', 'Procesando', 'Enviado']
	const li = (t: string, i: number, step: number) => {
		const done = i < step || (i === 2 && step === 2)
		return `<li class="${done ? 'done' : i === step ? 'now' : ''}"><i>${done ? '✓' : i + 1}</i>${t}</li>`
	}
	return `<h1>Tu recarga</h1><p class="sub">Esta página se actualiza sola. Guarda el enlace.</p>
		<div class="card sum"><div><b>${fmt(o.saldo)}</b><small>de saldo al ${esc(phoneText(o.phone))}</small></div><span>${usd(o.price_usd)} USD</span></div>
		<div class="card"><p class="st" id="txt">${esc(s.text)}</p><ol class="steps" id="steps">${steps.map((t, i) => li(t, i, s.step)).join('')}</ol></div>
		<div id="conf" ${s.canConfirm ? '' : 'hidden'} class="card"><p class="q">¿Te llegó el saldo?</p><div class="two"><button id="yes">Sí, llegó</button><button id="no" class="ghost">No llegó</button></div></div>
		${usdtCard(s.usdt)}
		<div class="card" id="hashc" ${s.hash ? '' : 'hidden'}><p class="q">¿Pagaste y no aparece?</p>
			<input id="tx" placeholder="Pega el hash de tu transacción" autocomplete="off" style="width:100%;height:48px;border:1.5px solid var(--line);border-radius:14px;background:var(--surface-2);color:var(--text);font:14px var(--mono);padding:0 14px;margin:0 0 10px">
			<button class="ghost" id="txGo">Revisar mi pago</button><p class="hint" id="txMsg" style="margin-top:8px"></p></div>
		<p class="hint" style="text-align:center;margin:18px 0 0">¿Algún problema? <a href="https://t.me/terminalp2p" target="_blank" rel="noopener" style="color:var(--accent)">Escríbenos</a></p>
		<div class="bar" id="pay" ${s.invoice ? '' : 'hidden'}><a class="btn" href="${esc(s.invoice ?? '#')}" target="_blank" rel="noopener">Ir a pagar</a></div>
		<script>
		const id=${JSON.stringify(o.id)},k=${JSON.stringify(key)},steps=${JSON.stringify(steps)}
		async function load(){try{const r=await fetch('/compras/p/'+id+'/estado?k='+k);if(!r.ok)return;const s=await r.json()
			document.getElementById('txt').textContent=s.text
			document.getElementById('steps').innerHTML=steps.map((t,i)=>{const d=i<s.step||(i===2&&s.step===2);return '<li class="'+(d?'done':i===s.step?'now':'')+'"><i>'+(d?'✓':i+1)+'</i>'+t+'</li>'}).join('')
			document.getElementById('pay').hidden=!s.invoice
			const u=document.getElementById('usdt');if(u)u.hidden=!s.usdt
			document.getElementById('hashc').hidden=!s.hash
			document.getElementById('conf').hidden=!s.canConfirm}catch{}}
		document.getElementById('txGo').onclick=async()=>{const b=document.getElementById('txGo'),m=document.getElementById('txMsg');b.disabled=true;m.textContent=''
			try{const r=await fetch('/compras/p/'+id+'/hash?k='+k,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tx:document.getElementById('tx').value.trim()})});const j=await r.json()
				if(!r.ok)throw new Error(j.error||'Algo falló');m.textContent=j.paid?'Listo: encontramos tu pago':j.seen?'Lo vimos: se está confirmando en la red':'No lo encontramos todavía: revisa el hash y la red';load()
			}catch(x){m.textContent=x.message}b.disabled=false}
		document.querySelectorAll('[data-copy]').forEach((b)=>{b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copy);const t=b.textContent;b.textContent='Copiado';setTimeout(()=>{b.textContent=t},1500)}catch{}}})
		async function say(got){await fetch('/compras/p/'+id+'/confirmar?k='+k,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({got})});load()}
		document.getElementById('yes').onclick=()=>say(true);document.getElementById('no').onclick=()=>say(false)
		setInterval(load,10000)
		</script>`
}
