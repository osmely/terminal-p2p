import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { clientIp, readWho, tokenPrint, whoCookie, whoToken } from '../worker/session.ts'
import { jsAttr, proAdmin as proAdminRaw, proApi, requestRefund, type ProEnv } from '../worker/pro.ts'
import { setBlock } from '../worker/blocks.ts'

// El panel responde a cada acción con una redirección (303) y lo que dijo en una cookie: se sigue como el navegador
async function proAdmin(req: Request, env: ProEnv, now?: number, fetcher?: typeof fetch) {
	const res = await proAdminRaw(req, env, now, fetcher)
	if (res.status !== 303) return res
	const cookie = res.headers.get('set-cookie')?.split(';')[0]
	return proAdminRaw(new Request(new URL(res.headers.get('location')!, req.url), { headers: { Authorization: req.headers.get('authorization')!, ...(cookie ? { Cookie: cookie } : {}) } }), env, now, fetcher)
}

// La cookie que deja el relé cuando QvaPay devuelve el perfil de ese token: aquí, del `username` del cuerpo
async function whoHeader(body: unknown, now = Date.now()): Promise<Record<string, string>> {
	const b = (body ?? {}) as { print?: string; username?: string }
	if (!b.print || !b.username) return {}
	const n = b.username.replace(/^@/, '')
	return { Cookie: `tpw=${await whoToken(b.print, `u-${n.toLowerCase()}`, n, 'clave', now)}` }
}


// D1 sobre SQLite en memoria, con las migraciones del proyecto
function memD1() {
	// Como D1: no más de 5 términos por UNION ni más de 100 valores por consulta
	const db = new DatabaseSync(':memory:', { limits: { compoundSelect: 5, variableNumber: 100 } })
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	// Pro encendido en el panel (las pruebas de Pro apagado lo apagan)
	db.exec("INSERT INTO app_flags (key, value, updated_at) VALUES ('pro', '1', 0)")
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	return { db, d1: { prepare: (sql: string) => stmt(sql), batch: async (ss: { run: () => Promise<unknown> }[]) => Promise.all(ss.map((s) => s.run())) } }
}

// QvaPay de comerciante simulado: crea facturas y dice quién pagó cada una
function fakeQvaPay() {
	const invoices = new Map<string, { remote_id: string; amount: number; status: string; PaidBy: { uuid: string; username: string } | null }>()
	const calls: string[] = []
	// Transferencias desde la cuenta de la app (devoluciones): una por clave de idempotencia, como QvaPay
	const transfers: { amount: number; to: string; key: string; tx: string }[] = []
	const transferMode = { value: 'ok' as 'ok' | 'noperm' | 'busy' }
	// Avisos a Telegram: se apuntan aquí
	const telegram: { chat_id: string; text: string; url: string }[] = []
	// Precio de cada acción en QvaPay (worker/stocks.ts)
	const stocks = new Map<string, number>()
	const fetcher = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input)
		if (url.startsWith('https://api.telegram.org/')) {
			if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'TerminalP2PBot' } })
			const b = JSON.parse(String(init?.body))
			if (url.endsWith('/setWebhook')) {
				telegram.push({ chat_id: 'webhook', text: b.url, url: b.secret_token })
				return Response.json({ ok: true, description: 'Webhook was set' })
			}
			if (url.endsWith('/setMyCommands')) {
				telegram.push({ chat_id: 'menu', text: b.commands.map((c: { command: string }) => c.command).join(' '), url: '' })
				return Response.json({ ok: true })
			}
			if (url.endsWith('/setChatMenuButton')) {
				telegram.push({ chat_id: 'menu-button', text: b.menu_button.text, url: b.menu_button.web_app.url })
				return Response.json({ ok: true })
			}
			telegram.push({ chat_id: b.chat_id, text: b.text, url: b.reply_markup?.inline_keyboard?.[0]?.[0]?.url })
			return Response.json({ ok: true })
		}
		// Cotización pública de una acción (sin cuenta): la que diga stocks
		const sq = url.match(/\/stocks\/([A-Z]+)\?type=quote$/)
		if (sq) return stocks.has(sq[1]) ? Response.json({ symbol: sq[1], name: sq[1], price: stocks.get(sq[1]) }) : new Response('{}', { status: 404 })
		const h = new Headers(init?.headers)
		calls.push(url.replace('https://api.qvapay.com', ''))
		if (h.get('app-id') !== 'app' || h.get('app-secret') !== 'secreto') return new Response('{"error":"credenciales"}', { status: 401 })
		if (url.endsWith('/v2/create_invoice')) {
			const b = JSON.parse(String(init?.body))
			const uuid = `inv-${invoices.size + 1}`
			invoices.set(uuid, { remote_id: b.remote_id, amount: b.amount, status: 'pending', PaidBy: null })
			return Response.json({ transaction_uuid: uuid, url: `https://www.qvapay.com/pay/${uuid}` })
		}
		// Listado de facturas de la app, las más recientes primero (como QvaPay)
		if (url.endsWith('/v2/transactions')) {
			const { page = 1, take = 30 } = JSON.parse(String(init?.body ?? '{}'))
			const list = [...invoices].reverse().map(([uuid, i]) => ({ uuid, remote_id: i.remote_id, amount: i.amount, status: i.status, created_at: new Date(T0).toISOString() }))
			return Response.json({ transactions: list.slice((page - 1) * take, page * take) })
		}
		if (url.endsWith('/transaction/transfer')) {
			if (transferMode.value === 'noperm') return Response.json({ error: 'App no tiene habilitado el envío de transferencias. Activa allowed_transfer para esta app.' }, { status: 403 })
			if (transferMode.value === 'busy') return Response.json({ error: 'En proceso', code: 'DUPLICATE_REQUEST' }, { status: 409 })
			const b = JSON.parse(String(init?.body))
			const had = transfers.find((t) => t.key === b.idempotency_key)
			if (had) return Response.json({ success: true, transaction: had.tx, duplicate: true })
			const tx = `tx-${transfers.length + 1}`
			transfers.push({ amount: b.amount, to: b.to, key: b.idempotency_key, tx })
			return Response.json({ success: true, message: 'Transferencia completada correctamente', transaction: tx })
		}
		const m = url.match(/\/v2\/transactions\/(.+)$/)
		if (m) return Response.json({ transaction: invoices.get(decodeURIComponent(m[1])) ?? null })
		return new Response('{}', { status: 404 })
	}) as typeof fetch
	const pay = (uuid: string, username = 'ana', amount?: number) => Object.assign(invoices.get(uuid)!, { status: 'paid', PaidBy: { uuid: `u-${username}`, username }, ...(amount ? { amount } : {}) })
	return { fetcher, pay, calls, invoices, telegram, transfers, transferMode, stocks }
}

const T0 = Date.parse('2026-10-25T12:00:00Z')
const P1 = 'a'.repeat(64)
const P2 = 'b'.repeat(64)
const P3 = 'c'.repeat(64)
const P4 = 'd'.repeat(64)

// Una devolución pedida por el usuario, de cuando aún podía pedirla desde «Mi cuenta»
const oldRequest = (s: { env: ProEnv; now: () => number }, user: string, checkout: string, reason: string) => requestRefund(s.env.DB!, `qp:${user}`, checkout, reason, 'user', s.now())

function setup(extra: Partial<ProEnv> = {}) {
	const { db, d1 } = memD1()
	const q = fakeQvaPay()
	const env: ProEnv = { DB: d1, QVAPAY_APP_ID: 'app', QVAPAY_APP_SECRET: 'secreto', PRO_KEY: 'clave', METRICS_KEY: 'panel', ...extra }
	let now = T0
	// `username` en el cuerpo hace de la cuenta que QvaPay confirmó al pasar el perfil por el relé (cookie tpw). El
	// navegador la guarda: las siguientes peticiones con esa huella la llevan aunque no digan `username` (s.forget la
	// quita, como un navegador sin la cookie)
	const kept = new Map<string, string>()
	const call = async (method: string, path: string, body?: unknown) => {
		const b = (body ?? {}) as { print?: string; username?: string }
		if (b.print && b.username) kept.set(b.print, b.username)
		const as = b.print && !b.username && kept.has(b.print) ? { ...b, username: kept.get(b.print) } : body
		const req = new Request(`https://app.terminalp2p.com${path}`, { method, headers: { 'Content-Type': 'application/json', ...(await whoHeader(as, now)) }, body: body === undefined ? undefined : JSON.stringify(body) })
		const res = (await proApi(req, new URL(req.url), env, now, q.fetcher))!
		return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() }
	}
	return {
		db,
		env,
		q,
		call,
		tick: (ms: number) => (now += ms),
		forget: (print: string) => kept.delete(print),
		now: () => now,
		post: (p: string, b: unknown) => call('POST', p, b),
		// Conecta la cuenta en el terminal y activa sus días gratis (no empiezan solos)
		trial: async (print: string, username: string) => (await call('POST', '/pro/status', { print, username }), call('POST', '/pro/trial', { print, username })),
		get: (p: string) => call('GET', p),
		status: (id: string, print = P1) => call('POST', '/pro/checkout/status', { id, print }),
	}
}

// Compra completa: factura, pago en QvaPay y el navegador recoge el resultado
async function buy(s: ReturnType<typeof setup>, print = P1, plan = 'month', username = 'ana') {
	const c = await s.post('/pro/checkout', { print, plan, username })
	const inv = [...s.q.invoices.keys()].at(-1)!
	s.q.pay(inv, username)
	return { checkout: c.body, result: (await s.status(c.body.id, print)).body }
}

test('comprar: factura de QvaPay y quién pagó lo confirma QvaPay', async () => {
	const s = setup()
	const c = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	assert.equal(c.status, 200)
	assert.match(c.body.url, /^https:\/\/www\.qvapay\.com\/pay\/inv-1$/)
	assert.deepEqual(s.q.invoices.get('inv-1')?.amount, 3.99)
	// Sin pagar sigue pendiente y no es Pro
	assert.equal((await s.status(c.body.id)).body.status, 'pending')
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	s.q.pay('inv-1', 'ana')
	const r = (await s.status(c.body.id)).body
	assert.equal(r.status, 'paid')
	assert.equal(r.pro, true)
	assert.equal(r.username, 'ana')
	assert.equal(r.expiresAt, T0 + 30 * 86_400_000)
	// Ya no hay códigos de respaldo: Pro va con la cuenta
	assert.equal('backupCode' in r, false)
	const st = (await s.post('/pro/status', { print: P1 })).body
	assert.deepEqual([st.pro, st.username, st.plan], [true, 'ana', 'month'])
	// En la base: el usuario y la huella, nunca un token
	assert.deepEqual({ ...s.db.prepare('SELECT username, plan FROM pro_licenses').get() }, { username: 'ana', plan: 'month' })
})

test('el paquete de 1 día: factura de 1 USD y un día de Pro; se avisa al acabarse, no nada más comprarlo', async () => {
	const { expiryReminders } = await import('../worker/userbot.ts')
	const s = setup()
	const { result } = await buy(s, P1, 'day')
	assert.equal(s.q.invoices.get('inv-1')?.amount, 1)
	assert.equal(result.expiresAt, T0 + 86_400_000)
	s.db.exec("INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES ('qp:ana', 77, 0)")
	const env = { ...s.env, TELEGRAM_BOT_TOKEN: 'x' }
	assert.equal(await expiryReminders(env, T0 + 3_600_000, s.q.fetcher), 0)
	assert.equal(await expiryReminders(env, T0 + 25 * 3_600_000, s.q.fetcher), 1)
	// Al día siguiente puede comprar otro
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'day', username: 'ana' })).status, 200)
})

test('el paquete de 7 días: factura de 1,99 USD y una semana de Pro', async () => {
	const s = setup()
	const { result } = await buy(s, P1, 'week')
	assert.equal(s.q.invoices.get('inv-1')?.amount, 1.99)
	assert.equal(result.expiresAt, T0 + 7 * 86_400_000)
})

test('el paquete de 90 días: factura de 12,99 USD y tres meses de Pro', async () => {
	const s = setup()
	const { result } = await buy(s, P1, 'quarter')
	assert.equal(s.q.invoices.get('inv-1')?.amount, 9.99)
	assert.equal(result.expiresAt, T0 + 90 * 86_400_000)
})

test('renovar suma el periodo', async () => {
	const s = setup()
	await buy(s)
	s.tick(26 * 86_400_000)
	const { result } = await buy(s, P1, 'quarter')
	assert.equal(result.expiresAt, T0 + (30 + 90) * 86_400_000)
})

test('con días de Pro de sobra no se compran más hasta que queden 5; una factura pendiente de los mismos días se reutiliza', async () => {
	const s = setup()
	// Dos clics en «Mensual»: la misma factura, no dos
	const a = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body
	assert.deepEqual((await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body, a)
	assert.equal(s.q.invoices.size, 1)
	// Otro plan sí es otra factura
	assert.notEqual((await s.post('/pro/checkout', { print: P1, plan: 'quarter', username: 'ana' })).body.id, a.id)
	s.q.pay('inv-1', 'ana')
	assert.equal((await s.status(a.id)).body.status, 'paid')
	// Ya es Pro con 30 días: no puede pagar otra vez
	const r = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	assert.equal(r.status, 409)
	assert.match(r.body.error, /cuando te queden 5 o menos/)
	// En los últimos 5 días, sí
	s.tick(26 * 86_400_000)
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).status, 200)
})

test('no se da por pagada si QvaPay no lo confirma, si paga menos o si el aviso es falso', async () => {
	const s = setup()
	const c = await s.post('/pro/checkout', { print: P1, plan: 'quarter', username: 'ana' })
	// Un aviso cualquiera no basta: se consulta a QvaPay y sigue pendiente
	await s.post('/api/pro/webhook', { remote_id: c.body.id, status: 'paid' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	// Pagó menos de lo que vale el plan
	s.q.pay('inv-1', 'ana', 1)
	assert.equal((await s.status(c.body.id)).body.status, 'pending')
	// Pagado de verdad: el aviso de QvaPay lo activa
	s.q.pay('inv-1', 'ana', 9.99)
	await s.post('/api/pro/webhook', { transaction_uuid: 'inv-1' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
})

test('cambiar de token: la huella vieja pasa a la nueva solo si QvaPay confirma que es la misma cuenta', async () => {
	const s = setup()
	await buy(s)
	// Sin saber de quién es el token nuevo, nada
	assert.equal((await s.post('/pro/rotate', { from: P1, to: P2 })).body.pro, false)
	// Otra cuenta que entra en el mismo navegador: tampoco (antes así se podía regalar el Pro a cualquiera)
	assert.equal((await s.post('/pro/rotate', { from: P1, to: P2, print: P2, username: 'leo' })).body.pro, false)
	assert.equal((await s.post('/pro/status', { print: P2, username: 'leo' })).body.pro, false)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
	// La misma cuenta con un token nuevo: pasa, y la huella vieja deja de valer
	const r = await s.post('/pro/rotate', { from: P1, to: P3, print: P3, username: 'ana' })
	assert.equal(r.body.pro, true)
	assert.equal((await s.post('/pro/status', { print: P3 })).body.pro, true)
	// La huella vieja sola (sin la cuenta confirmada en ese navegador) ya no da nada
	s.forget(P1)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	// Una huella que no es Pro no autoriza nada
	assert.equal((await s.post('/pro/rotate', { from: P2, to: P4, print: P4, username: 'leo' })).body.pro, false)
})

test('el módulo Pro sale firmado con el usuario, y nunca sin licencia válida o revocada', async () => {
	const store = new Map([['module.js', 'console.log("pro")']])
	const s = setup({ PRO: { get: async (k) => store.get(k) ?? null } })
	const { result } = await buy(s)
	const mod = await s.get(`/pro/module.js?l=${encodeURIComponent(result.license)}`)
	assert.equal(mod.status, 200)
	assert.match(mod.body, /licencia de @ana \(qp:ana\)/)
	assert.match(mod.body, /window\.TPProUser="ana"/)
	assert.match(mod.body, /console\.log\("pro"\)$/)
	assert.equal((await s.get('/pro/module.js?l=falsa')).status, 403)
	// Otra firma nuestra sin las dos fechas de la licencia (como la de la cuenta) no sirve de licencia
	const { sign } = await import('../worker/crypto.ts')
	const noX = await sign({ u: 'qp:ana', n: 'ana', e: s.now() + 86_400_000 }, 'clave')
	assert.equal((await s.get(`/pro/module.js?l=${encodeURIComponent(noX)}`)).status, 403)
	// La licencia firmada caduca en un día
	s.tick(86_400_000 + 1)
	assert.equal((await s.get(`/pro/module.js?l=${encodeURIComponent(result.license)}`)).status, 403)
})

test('panel: dar días con motivo (se activan al conectar su cuenta), quitarlos, suspender y reactivar', async () => {
	const s = setup()
	const form = (fields: Record<string, string>, auth = 'panel') =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa(`x:${auth}`)}` }, body: new URLSearchParams(fields) }), s.env, T0)
	assert.equal((await form({ action: 'days', username: 'leo', days: '7', note: 'x' }, 'mala')).status, 401)
	// Sin motivo no se apunta
	assert.match(await (await form({ action: 'days', username: '@leo', days: '7' })).text(), /Escribe el motivo/)
	assert.match(await (await form({ action: 'days', username: '@leo', days: '7', note: 'compensación por el fallo del 3/11' })).text(), /7 días para <b>@leo<\/b>/)
	const st = (await s.post('/pro/status', { print: P1, username: 'leo' })).body
	assert.deepEqual([st.pro, st.plan, st.canTrial, st.expiresAt], [true, 'gift', false, T0 + 7 * 86_400_000])
	// Quitar días: no lo deja antes de hoy
	await form({ action: 'days', username: 'leo', days: '-3', note: 'me pasé' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.expiresAt, T0 + 4 * 86_400_000)
	await form({ action: 'days', username: 'leo', days: '-30', note: 'quitar todo' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	await form({ action: 'days', username: 'leo', days: '10', note: 'otra vez' })
	// Suspender corta Pro sin tocar sus días ni dispositivos; reactivar lo deja igual
	await form({ action: 'revoke', uuid: 'qp:leo' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	await form({ action: 'restore', uuid: 'qp:leo' })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.expiresAt, T0 + 10 * 86_400_000)
	// Todo queda en el libro, con motivo y saldo de antes y después
	const moves = s.db.prepare("SELECT kind, days, note, actor FROM pro_days WHERE license = 'qp:leo' ORDER BY id").all().map((r) => ({ ...r }))
	assert.deepEqual(moves, [
		{ kind: 'gift', days: 7, note: 'compensación por el fallo del 3/11', actor: 'admin' },
		{ kind: 'adjust', days: -3, note: 'me pasé', actor: 'admin' },
		{ kind: 'adjust', days: -30, note: 'quitar todo', actor: 'admin' },
		{ kind: 'gift', days: 10, note: 'otra vez', actor: 'admin' },
	])
})

test('devolver una compra quita solo los días de esa compra; el resto y los dispositivos se quedan', async () => {
	const s = setup()
	const form = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now())
	await buy(s, P1, 'month')
	s.tick(26 * 86_400_000)
	const { checkout } = await buy(s, P1, 'quarter')
	// 4 días del mes + 90 del trimestre; devuelve el trimestre: le quedan sus 4 días
	assert.match(await (await form({ action: 'refund', checkout: checkout.id, note: 'no le convenció' })).text(), /págale <b>9.99 USD<\/b> a <b>@ana<\/b>/)
	const st = (await s.post('/pro/status', { print: P1 })).body
	assert.deepEqual([st.pro, st.expiresAt], [true, T0 + 30 * 86_400_000])
	assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM pro_prints WHERE license = ?').get('qp:ana') as { n: number }).n, 1)
	const last = { ...s.db.prepare("SELECT kind, days, checkout, note FROM pro_days WHERE license = 'qp:ana' ORDER BY id DESC LIMIT 1").get() }
	assert.deepEqual(last, { kind: 'refund', days: -90, checkout: checkout.id, note: 'no le convenció' })
})

test('sin credenciales de QvaPay no se puede comprar, y una huella mal formada se rechaza', async () => {
	const s = setup({ QVAPAY_APP_SECRET: undefined })
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).status, 503)
	assert.equal((await s.post('/pro/status', { print: 'token-en-claro' })).status, 400)
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'vitalicio', username: 'ana' })).status, 400)
})

test('huella del token: siempre la misma para el mismo token, distinta entre tokens y sin revelarlo', async () => {
	const { tokenPrint } = await import('../web/accounts.ts')
	const a = await tokenPrint('1234|secreto')
	assert.match(a, /^[0-9a-f]{64}$/)
	assert.equal(await tokenPrint('1234|secreto'), a)
	assert.notEqual(await tokenPrint('1234|otro'), a)
	assert.ok(!a.includes('secreto'))
})

test('7 días gratis cuando el usuario los activa: nunca solos, una vez por usuario de QvaPay y por dispositivo; si compra, se suman', async () => {
	const s = setup()
	// Sin usuario conectado (solo la huella) no hay nada
	const anon = (await s.post('/pro/status', { print: P1 })).body
	// …y tampoco se le dice que ya los usó: no se sabe de quién es el token
	assert.deepEqual([anon.pro, anon.canTrial, anon.trialUsed], [false, false, false])
	// Conectar la cuenta no da Pro ni crea nada: se le ofrece activarlo
	const st = (await s.post('/pro/status', { print: P1, username: 'Ana' })).body
	assert.deepEqual([st.pro, st.canTrial, st.started], [false, true, undefined])
	assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM pro_licenses').get() as { n: number }).n, 0)
	// Activarlos pide la cuenta confirmada por QvaPay
	s.forget(P1)
	const noWho = await s.post('/pro/trial', { print: P1 })
	// …y dice por qué, para que el terminal pida el perfil otra vez y reintente
	assert.deepEqual([noWho.status, noWho.body.code], [403, 'TP_WHO'])
	const r = await s.post('/pro/trial', { print: P1, username: 'Ana' })
	assert.deepEqual([r.body.pro, r.body.plan, r.body.expiresAt, r.body.started, r.body.canTrial], [true, 'trial', T0 + 7 * 86_400_000, true, false])
	assert.equal((await s.post('/pro/trial', { print: P1, username: 'Ana' })).status, 409)
	// Cuando se le acaben, sí se le dice que ya los usó
	s.tick(15 * 86_400_000)
	assert.deepEqual([(await s.post('/pro/status', { print: P1, username: 'Ana' })).body].map((b) => [b.pro, b.canTrial, b.trialUsed])[0], [false, false, true])
	s.tick(-15 * 86_400_000)
	// Otro token (otro dispositivo) con la misma cuenta: entra solo en sus mismos días, sin ofrecerle otros
	const other = (await s.post('/pro/status', { print: P2, username: 'ana' })).body
	assert.deepEqual([other.pro, other.canTrial, other.expiresAt], [true, false, T0 + 7 * 86_400_000])
	// Ni otro usuario desde un dispositivo que ya los usó
	assert.equal((await s.post('/pro/trial', { print: P3, username: 'leo' })).status, 200)
	assert.equal((await s.post('/pro/status', { print: P3, username: 'eva' })).body.canTrial, false)
	assert.match((await s.post('/pro/trial', { print: P3, username: 'eva' })).body.error, /Ya usaste tus 7 días gratis/)
	// A los 3 días compra 30 días: le quedaban 4 gratis, que se suman
	s.tick(3 * 86_400_000)
	const c = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay([...s.q.invoices.keys()].at(-1)!, 'ana')
	const paid = (await s.status(c.body.id)).body
	assert.equal(paid.plan, 'month')
	assert.equal(paid.expiresAt, T0 + 7 * 86_400_000 + 30 * 86_400_000)
})

test('panel: devolver el único pago deja sin Pro y dice cuánto transferir', async () => {
	const s = setup()
	const { checkout } = await buy(s)
	const form = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, T0)
	const html = await (await form({ action: 'refund', checkout: checkout.id })).text()
	assert.match(html, /págale <b>3.99 USD<\/b> a <b>@ana<\/b>/)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	// No se devuelve dos veces
	assert.match(await (await form({ action: 'refund', checkout: checkout.id })).text(), /ya se devolvió/)
})

test('factura pagada sin que nadie la mire: la confirma la consulta de estado del dispositivo o el cron', async () => {
	const { settlePending } = await import('../worker/pro.ts')
	const s = setup()
	// Pide la factura, cierra la pestaña y paga desde el móvil: al volver, la consulta de estado la confirma
	await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana')
	const st = (await s.post('/pro/status', { print: P1 })).body
	assert.deepEqual([st.pro, st.username], [true, 'ana'])
	// Otro dispositivo paga y nadie vuelve: el cron la confirma igual
	await s.post('/pro/checkout', { print: P2, plan: 'month', username: 'leo' })
	s.q.pay('inv-2', 'leo')
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	assert.equal(s.db.prepare("SELECT status FROM pro_checkouts WHERE invoice = 'inv-2'").get()?.status, 'paid')
	// Las facturas de hace más de una hora (y su margen de 15 min) ya no se consultan
	await s.post('/pro/checkout', { print: P3, plan: 'month', username: 'eva' })
	s.tick(76 * 60_000)
	const before = s.q.calls.length
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	assert.equal(s.q.calls.length, before)
})

test('si la base falla al sumar los días, el pago no queda como pagado sin ellos: vuelve a pendiente y se activa luego', async () => {
	const { settlePending } = await import('../worker/pro.ts')
	const s = setup()
	await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana')
	const batch = s.env.DB.batch
	s.env.DB.batch = async () => {
		throw new Error('D1 caída')
	}
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	assert.equal(s.db.prepare("SELECT status FROM pro_checkouts WHERE invoice = 'inv-1'").get()?.status, 'pending')
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pro_days').get()?.n, 0)
	s.env.DB.batch = batch
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	assert.equal(s.db.prepare("SELECT status FROM pro_checkouts WHERE invoice = 'inv-1'").get()?.status, 'paid')
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
})

test('dos cambios de días a la vez en la misma cuenta se suman los dos (ninguno pisa al otro)', async () => {
	const { addDays } = await import('../worker/pro.ts')
	const s = setup()
	const day = 86_400_000
	await addDays(s.env.DB, 'ana', { kind: 'gift', days: 3, note: 'antes', actor: 'admin' }, s.now())
	// Otro cambio se cuela entre la lectura de la cuenta y la escritura de este
	const batch = s.env.DB.batch
	let first = true
	s.env.DB.batch = async (ss: Parameters<typeof batch>[0]) => {
		if (first) {
			first = false
			await addDays(s.env.DB, 'ana', { kind: 'gift', days: 5, note: 'a la vez', actor: 'admin' }, s.now())
		}
		return batch(ss)
	}
	const r = await addDays(s.env.DB, 'ana', { kind: 'gift', days: 7, note: 'este', actor: 'admin' }, s.now())
	s.env.DB.batch = batch
	assert.equal(s.db.prepare("SELECT expires_at FROM pro_licenses WHERE uuid = 'qp:ana'").get()?.expires_at, s.now() + 15 * day)
	assert.equal(r.before, s.now() + 8 * day)
	assert.equal(r.after, s.now() + 15 * day)
	// Cada movimiento con su saldo de antes y después, encadenados
	const moves = s.db.prepare("SELECT days, expires_before AS b, expires_after AS a FROM pro_days WHERE license = 'qp:ana' ORDER BY id").all() as { days: number; b: number | null; a: number }[]
	assert.deepEqual(moves.map((m) => [m.days, m.b === null ? null : (m.b - s.now()) / day, (m.a - s.now()) / day]), [[3, null, 3], [5, 3, 8], [7, 8, 15]])
})

test('una factura pagada en su último minuto se activa aunque no llegue el aviso de QvaPay', async () => {
	const { settlePending } = await import('../worker/pro.ts')
	const s = setup()
	await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana')
	await settlePending(s.env, s.now() + 65 * 60_000, {}, s.q.fetcher)
	assert.equal(s.db.prepare("SELECT status FROM pro_checkouts WHERE invoice = 'inv-1'").get()?.status, 'paid')
})

test('si la base guarda los días pero se pierde su respuesta, el pago no se activa dos veces ni la devolución resta dos veces', async () => {
	const { settlePending, approveRefund, requestRefund } = await import('../worker/pro.ts')
	const s = setup()
	await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana')
	const batch = s.env.DB.batch
	// Escribe y luego falla, como una respuesta que no llega
	const lost = async (ss: Parameters<typeof batch>[0]) => {
		await batch(ss)
		throw new Error('D1: se perdió la respuesta')
	}
	s.env.DB.batch = lost
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	s.env.DB.batch = batch
	await settlePending(s.env, s.now(), {}, s.q.fetcher)
	assert.equal(s.db.prepare("SELECT status FROM pro_checkouts WHERE invoice = 'inv-1'").get()?.status, 'paid')
	assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM pro_days WHERE kind = 'purchase'").get()?.n, 1)
	const id = s.db.prepare("SELECT id FROM pro_checkouts WHERE invoice = 'inv-1'").get()!.id as string
	const until = s.db.prepare("SELECT expires_at FROM pro_licenses WHERE uuid = 'qp:ana'").get()!.expires_at as number
	assert.equal(until, s.now() + 30 * 86_400_000)

	// Devolución: si la base falla sin quitar los días, sigue pedida y se puede aprobar luego
	const rf = await requestRefund(s.env.DB, 'qp:ana', id, 'no lo uso', 'user', s.now())
	s.env.DB.batch = async () => {
		throw new Error('D1 caída')
	}
	await assert.rejects(approveRefund(s.env.DB, rf, null, s.now()))
	assert.equal(s.db.prepare('SELECT refunded_at FROM pro_checkouts WHERE id = ?').get(id)?.refunded_at, null)
	// Y si los quita pero se pierde la respuesta, no se le quitan otra vez
	s.env.DB.batch = lost
	await assert.rejects(approveRefund(s.env.DB, rf, null, s.now()))
	s.env.DB.batch = batch
	assert.equal((await approveRefund(s.env.DB, rf, null, s.now())).status, 'approved')
	assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM pro_days WHERE kind = 'refund'").get()?.n, 1)
	assert.equal(s.db.prepare("SELECT expires_at FROM pro_licenses WHERE uuid = 'qp:ana'").get()?.expires_at, s.now())
})

test('pide una factura, luego otra, y paga la primera: la pantalla que espera la segunda también se entera', async () => {
	const s = setup()
	const first = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body
	s.tick(60_000)
	const second = (await s.post('/pro/checkout', { print: P1, plan: 'quarter', username: 'ana' })).body
	s.tick(60_000)
	s.q.pay('inv-1', 'ana')
	const r = (await s.status(second.id)).body
	assert.deepEqual([r.status, r.pro], ['paid', true])
	assert.equal((await s.status(first.id)).body.status, 'paid')
	// Al renovar, el pago anterior (de antes de pedir esta) no cuenta como pago de esta
	s.tick(26 * 86_400_000)
	const renewal = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body
	assert.equal((await s.status(renewal.id)).body.status, 'pending')
})

test('el estado de una factura solo se lo da a quien la pidió', async () => {
	const s = setup()
	const c = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body
	s.q.pay('inv-1', 'ana')
	assert.equal((await s.status(c.id, P2)).status, 404)
	assert.equal((await s.status(c.id)).body.status, 'paid')
	// Ya no hay consulta por GET con solo el identificador
	assert.equal((await s.get(`/pro/checkout?id=${c.id}`)).status, 404)
})

test('panel: quién pagó, desde dónde se pidió, facturas sin pagar (comprobables a mano) y licencias con su detalle', async () => {
	const s = setup()
	// @leo la pide en el terminal y la paga otra cuenta de QvaPay (@pepe)
	await s.post('/pro/checkout', { print: P2, plan: 'month', username: 'leo' })
	s.q.pay('inv-1', 'pepe')
	// @ana pide otra y no la paga (nadie la mira y pasa más de una hora)
	await s.post('/pro/checkout', { print: P1, plan: 'quarter', username: 'ana' })
	s.tick(2 * 60 * 60_000)
	const panel = (fields?: Record<string, string>, query = '') =>
		proAdmin(
			new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
			s.q.fetcher,
		).then((r) => r.text())
	let html = await panel(undefined, '?view=pagos')
	assert.match(html, /Facturas sin pagar/)
	assert.match(html, /Terminal · @leo/)
	assert.match(html, /Terminal · @ana/)
	assert.match(html, /caducada/)
	// Comprobar a mano: QvaPay la da por pagada y se activa
	const id = (s.db.prepare("SELECT id FROM pro_checkouts WHERE invoice = 'inv-1'").get() as { id: string }).id
	assert.match(await panel({ action: 'check', checkout: id }, '?view=pagos'), /ya está activada/)
	assert.match(await panel(undefined, '?view=pagos'), /<b>@leo<\/b><\/a> <span class="note">pagó @pepe<\/span>/)
	assert.match(await panel(), /Ingresos totales<\/span><b>3.99 USD/)
	// Buscar por usuario
	assert.doesNotMatch(await panel(undefined, '?q=nadie'), /pagó @pepe/)
	assert.match(await panel(undefined, '?q=PEPE'), /pagó @pepe/)
})

test('paga otra cuenta (otra sesión abierta en qvapay.com): Pro queda a nombre de la conectada y la devolución va a quien pagó', async () => {
	const s = setup()
	// Conectado como @Ana en el terminal, pero en qvapay.com estaba abierta la sesión de @pepe
	const c = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: '@Ana' })).body
	s.q.pay('inv-1', 'pepe')
	const r = (await s.status(c.id)).body
	assert.deepEqual([r.status, r.pro, r.username], ['paid', true, 'Ana'])
	// En el panel: pagó @pepe para @Ana; devolver ese pago es transferir a @pepe. A los 2 días: 3.99 − 2 × 1.99 / 7 = 3.42
	const form = (fields?: Record<string, string>) =>
		proAdmin(
			new Request('https://app.terminalp2p.com/admin/pro?view=pagos', { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
		).then((x) => x.text())
	s.tick(2 * 86_400_000)
	assert.match(await form(), /<b>@Ana<\/b><\/a> <span class="note">pagó @pepe<\/span>/)
	assert.match(await form(), /Devolver 3.42 USD a @pepe/)
	// Si luego Ana paga con su propia cuenta, renueva la misma licencia
	s.tick(25 * 86_400_000)
	const c2 = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'Ana' })).body
	s.q.pay('inv-2', 'ana')
	assert.equal((await s.status(c2.id)).body.expiresAt, T0 + 60 * 86_400_000)
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pro_licenses').get()?.n, 1)
	// Del primer pago ya usó 27 días, que valen más que lo que pagó: no queda nada. El segundo, aún sin empezar, entero a @ana
	assert.match(await form({ action: 'refund', checkout: c.id }), /no queda nada que devolver/)
	assert.match(await form({ action: 'refund', checkout: c2.id }), /págale <b>3.99 USD<\/b> a <b>@ana<\/b>/)
})

test('panel: comprobar una factura por su uuid (la que trae quien dice que pagó) y activarla si está pagada y sin activar', async () => {
	const s = setup()
	const U = (n: number) => `${n}`.repeat(8) + '-aaaa-4aaa-8aaa-' + 'a'.repeat(12)
	// Pagada en QvaPay y aquí no consta; una sin pagar; una pagada que no es de Pro
	s.q.invoices.set(U(1), { remote_id: 'pro-perdida', amount: 3.99, status: 'paid', PaidBy: { uuid: 'u-leo', username: 'leo' } })
	s.q.invoices.set(U(2), { remote_id: 'pro-otra', amount: 1.99, status: 'pending', PaidBy: null })
	s.q.invoices.set(U(3), { remote_id: 'otra-cosa', amount: 5, status: 'paid', PaidBy: { uuid: 'u-eva', username: 'eva' } })
	const admin = (fields?: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro?view=pagos', { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }), s.env, s.now(), s.q.fetcher).then((r) => r.text())
	const check = (invoice: string) => admin({ action: 'invoice-check', invoice })
	assert.match(await admin(), /Comprobar una factura/)
	// Vale el enlace de la factura, en mayúsculas o no
	let html = await check(`https://www.qvapay.com/pay/${U(1).toUpperCase()}`)
	assert.match(html, /3.99 USD[\s\S]*pagada por <b>@leo<\/b> y <b>sin activar<\/b> \(no consta aquí\)/)
	assert.match(html, /Activar para @leo/)
	assert.match(await check(U(2)), /<b>no está pagada<\/b> \(estado «pending»\)/)
	assert.match(await check(U(3)), /pagada por <b>@eva<\/b>, pero <b>no es una factura de Pro<\/b>/)
	assert.match(await check(U(4)), /QvaPay no la encuentra/)
	assert.match(await check('no sé'), /Pega el uuid/)
	// Solo mirar no queda en el registro; activarla sí
	assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM pro_audit WHERE action = 'invoice-check'").get()?.n, 0)
	assert.match(await admin({ action: 'recover', invoice: U(1) }), /Recuperada: 30 días para @leo/)
	assert.match(await check(U(1)), /<b>ya está activada<\/b>: 30 días para <a href="\/admin\/pro\?u=leo"><b>@leo<\/b><\/a> desde el/)
})

test('repaso diario con QvaPay: activa un pago que se quedó sin activar y recupera uno que aquí no consta', async () => {
	const { reconcile, recover } = await import('../worker/pro.ts')
	const s = setup()
	// Se pide y se paga, pero nadie lo mira en la primera hora (y el cron ya no lo revisa)
	await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana')
	s.tick(5 * 60 * 60_000)
	// Otro pago cuya fila se perdió aquí (como si se perdiera la base)
	await s.post('/pro/checkout', { print: P2, plan: 'quarter', username: 'leo' })
	s.q.pay('inv-2', 'leo')
	s.db.prepare("DELETE FROM pro_checkouts WHERE invoice = 'inv-2'").run()
	const r = await reconcile(s.env, s.now(), s.q.fetcher)
	assert.equal(r.checked, 2)
	assert.equal(r.activated.length, 1)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
	assert.deepEqual(r.unknown.map((u) => [u.invoice, u.payer, u.amount]), [['inv-2', 'leo', 9.99]])
	// Se recupera desde lo que dice QvaPay: 90 días para quien pagó, con la devolución posible
	assert.deepEqual(await recover(s.env, 'inv-2', s.now(), s.q.fetcher), { username: 'leo', plan: 'quarter' })
	const lic = s.db.prepare("SELECT username, plan, expires_at FROM pro_licenses WHERE uuid = 'qp:leo'").get() as { username: string; plan: string; expires_at: number }
	assert.deepEqual([lic.username, lic.plan, lic.expires_at], ['leo', 'quarter', s.now() + 90 * 86_400_000])
	assert.equal((s.db.prepare("SELECT payer FROM pro_checkouts WHERE invoice = 'inv-2'").get() as { payer: string }).payer, 'leo')
	// Un segundo repaso ya no encuentra nada pendiente
	const again = await reconcile(s.env, s.now(), s.q.fetcher)
	assert.deepEqual([again.activated.length, again.unknown.length], [0, 0])
})

test('copias: CSV de pagos con quién pagó, copia completa sin códigos de respaldo y copia diaria en el KV', async () => {
	const { backupPro } = await import('../worker/pro.ts')
	const kv = new Map<string, { value: string; ttl?: number }>()
	const s = setup({ PRO: { get: async (k: string) => kv.get(k)?.value ?? null, put: async (k: string, value: string, o?: { expirationTtl?: number }) => void kv.set(k, { value, ttl: o?.expirationTtl }) } })
	const c = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'Ana' })).body
	s.q.pay('inv-1', 'pepe')
	await s.status(c.id)
	const get = (q: string) => proAdmin(new Request(`https://app.terminalp2p.com/admin/pro?${q}`, { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now())
	const csv = await (await get('export=pagos')).text()
	const [head, row] = csv.trim().split('\n')
	assert.equal(head, 'pagado,pago,pago_uuid,para,dias,importe_usd,factura_qvapay,id,devuelto,devolucion,transferido,ref_transferencia')
	assert.match(row, /,pepe,u-pepe,Ana,30,3.99,inv-1,pro-/)
	const copy = JSON.parse(await (await get('export=copia')).text())
	assert.equal(copy.v, 2)
	assert.equal(copy.tables.pro_checkouts.length, 1)
	assert.equal('backup_code' in copy.tables.pro_checkouts[0], false)
	assert.equal(copy.tables.pro_licenses[0].uuid, 'qp:ana')
	// Sin la clave del panel no se descarga nada
	assert.equal((await proAdmin(new Request('https://app.terminalp2p.com/admin/pro?export=pagos'), s.env, s.now())).status, 401)
	const key = await backupPro(s.env, s.now())
	assert.equal(key, `backup/pro/${new Date(s.now()).toISOString().slice(0, 10)}`)
	assert.equal(kv.get(key!)?.ttl, 120 * 86_400)
	assert.equal(JSON.parse(kv.get(key!)!.value).tables.pro_checkouts[0].payer, 'pepe')
})

test('ningún código ni migración borra licencias, pagos o días gratis usados', () => {
	const sources = [...readdirSync('worker').map((f) => `worker/${f}`), ...readdirSync('migrations').map((f) => `migrations/${f}`)]
	for (const f of sources) {
		const text = readFileSync(f, 'utf8')
		assert.doesNotMatch(text, /DELETE\s+FROM\s+pro_(licenses|checkouts|trials)\b/i, f)
		assert.doesNotMatch(text, /DROP\s+TABLE\s+(IF\s+EXISTS\s+)?pro_/i, f)
	}
})

test('topes contra abusos: días gratis por IP y día y facturas pendientes en total', async () => {
	const { TRIAL_PER_IP_DAY, PENDING_MAX } = await import('../worker/pro.ts')
	const s = setup()
	// Desde la misma IP, solo TRIAL_PER_IP_DAY cuentas nuevas reciben días gratis ese día
	const got: boolean[] = []
	for (let i = 0; i < TRIAL_PER_IP_DAY + 2; i++) got.push((await s.post('/pro/trial', { print: i.toString(16).padStart(64, 'e'), username: `nuevo${i}` })).status === 200)
	assert.equal(got.filter(Boolean).length, TRIAL_PER_IP_DAY)
	assert.deepEqual(got.slice(-2), [false, false])
	// Al día siguiente, vuelve a haber cupo (y la limpieza borra las huellas viejas)
	s.tick(86_400_000)
	assert.equal((await s.post('/pro/trial', { print: 'f'.repeat(64), username: 'otroDia' })).body.started, true)
	const { cleanupPro } = await import('../worker/pro.ts')
	s.tick(3 * 86_400_000)
	await cleanupPro(s.env.DB, s.now())
	assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM pro_trial_ips').get() as { n: number }).n, 0)
	// Con demasiadas facturas pendientes en la última hora, no se crean más
	const ins = s.db.prepare("INSERT INTO pro_checkouts (id, print, plan, amount, invoice, status, created_at) VALUES (?, ?, 'month', 3.99, ?, 'pending', ?)")
	for (let i = 0; i < PENDING_MAX; i++) ins.run(`pro-x${i}`, 'x', `inv-x${i}`, s.now())
	const r = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	assert.equal(r.status, 503)
	// Las rutas de códigos ya no existen
	assert.deepEqual([(await s.post('/pro/claim', { print: P1, code: '123 456' })).status, (await s.post('/pro/pair', { print: P1 })).status], [404, 404])
})

test('la cuenta la confirma QvaPay: el usuario que diga el navegador no cuenta, y un dispositivo nuevo con tu cuenta entra solo en tu Pro', async () => {
	const s = setup()
	// Un usuario escrito en el cuerpo, sin la cookie del relé, no activa días gratis ni gasta los de nadie
	const req = new Request('https://app.terminalp2p.com/pro/trial', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ print: P4, username: 'ana' }) })
	assert.equal((await proApi(req, new URL(req.url), s.env, s.now(), s.q.fetcher))!.status, 403)
	assert.equal((await s.trial(P1, 'ana')).body.started, true)
	// Una cookie de identidad de otra huella (otro token) no vale para esta
	const stolen = await whoToken(P1, 'u-ana', 'ana', 'clave', s.now())
	const req2 = new Request('https://app.terminalp2p.com/pro/status', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `tpw=${stolen}` }, body: JSON.stringify({ print: P3 }) })
	assert.equal((await (await proApi(req2, new URL(req2.url), s.env, s.now(), s.q.fetcher))!.json()).pro, false)
	// Ana compra en P1; en P2 conecta su cuenta y ya es Pro, sin código de 6 cifras
	await buy(s, P1, 'month', 'ana')
	const p2 = (await s.post('/pro/status', { print: P2, username: 'ana' })).body
	assert.deepEqual([p2.pro, p2.plan], [true, 'month'])
	// Sin tope de dispositivos para los suyos: P1 sigue dentro, y un tercero también
	assert.equal((await s.post('/pro/status', { print: P4, username: 'Ana' })).body.pro, true)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
	// Comprar «para otra cuenta» ya no se puede: la factura va a la cuenta confirmada de quien la pide
	const c = (await s.post('/pro/checkout', { print: P3, plan: 'month', username: 'leo' })).body
	s.q.pay([...s.q.invoices.keys()].at(-1)!, 'leo')
	await s.status(c.id, P3)
	assert.deepEqual({ ...s.db.prepare("SELECT license FROM pro_prints WHERE print = ?").get(P3) }, { license: "qp:leo" })
})

test('el relé deja firmada la cuenta del perfil de QvaPay junto a la huella de ese mismo token', async () => {
	const url = new URL('https://app.terminalp2p.com/qp/user')
	const token = '123|tokenDePrueba'
	const set = (await whoCookie(url, `Bearer ${token}`, { uuid: '9d7c6f2e-1111-4222-8333-944455556666', username: 'Ana', balance: 5 }, 'clave', T0))!
	assert.match(set, /^tpw=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+; Domain=terminalp2p\.com; Secure$/)
	const cookie = set.split(';')[0]
	const print = await tokenPrint(token)
	assert.deepEqual(await readWho(cookie, print, 'clave', T0), { print, uuid: '9d7c6f2e-1111-4222-8333-944455556666', username: 'Ana' })
	// Ni con otra huella, ni firmada con otra clave (staging/producción), ni caducada
	assert.equal(await readWho(cookie, P1, 'clave', T0), null)
	assert.equal(await readWho(cookie, print, 'otra', T0), null)
	assert.equal(await readWho(cookie, print, 'clave', T0 + 31 * 86_400_000), null)
	// Sin token o con una respuesta que no es un perfil, nada
	assert.equal(await whoCookie(url, null, { uuid: '9d7c6f2e-1111-4222-8333-944455556666', username: 'Ana' }, 'clave'), null)
	assert.equal(await whoCookie(url, `Bearer ${token}`, { error: 'Unauthenticated' }, 'clave'), null)
})

test('migración al libro de movimientos: las licencias sueltas de un usuario se juntan sumando lo que les quedaba', () => {
	const db = new DatabaseSync(':memory:', { limits: { compoundSelect: 5 } }) // como D1: no más de 5 términos por UNION
	const files = readdirSync('migrations').sort()
	for (const f of files.filter((f) => f < '0019')) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const now = Date.now()
	const ins = db.prepare('INSERT INTO pro_licenses (uuid, username, plan, expires_at, revoked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)')
	ins.run('qp:ana', 'Ana', 'month', now + 20 * 86_400_000, 0)
	ins.run('trial:qp:ana', 'Ana', 'trial', now + 10 * 86_400_000, 0)
	ins.run('gift:ana', 'ana', 'gift', now + 5 * 86_400_000, 0)
	ins.run('trial:qp:leo', 'Leo', 'trial', now + 3 * 86_400_000, 0)
	ins.run('gift:eva', 'eva', 'gift', now - 86_400_000, 0) // vencida
	db.prepare('INSERT INTO pro_prints (print, license, added_at, seen_at) VALUES (?, ?, 0, 0)').run('p1', 'trial:qp:ana')
	db.prepare('INSERT INTO pro_prints (print, license, added_at, seen_at) VALUES (?, ?, 0, 0)').run('p2', 'trial:qp:leo')
	db.prepare('INSERT INTO pro_trials (key, license, created_at) VALUES (?, ?, 0)').run('qp:leo', 'trial:qp:leo')
	db.exec(readFileSync(`migrations/${files.find((f) => f.startsWith('0019'))}`, 'utf8'))
	const acc = (id: string) => db.prepare('SELECT expires_at, merged_into, revoked FROM pro_licenses WHERE uuid = ?').get(id) as { expires_at: number; merged_into: string | null; revoked: number }
	const days = (id: string) => Math.round((acc(id).expires_at - now) / 86_400_000)
	assert.equal(days('qp:ana'), 35)
	assert.equal(days('qp:leo'), 3)
	assert.ok(acc('qp:eva').expires_at < now) // nada que sumar: queda vencida
	// Las viejas no se borran: apuntan a la cuenta y ya no cuentan
	assert.deepEqual({ ...acc('trial:qp:ana') }.merged_into, 'qp:ana')
	assert.equal(acc('gift:ana').revoked, 1)
	assert.deepEqual(db.prepare('SELECT print, license FROM pro_prints ORDER BY print').all().map((r) => ({ ...r })), [
		{ print: 'p1', license: 'qp:ana' },
		{ print: 'p2', license: 'qp:leo' },
	])
	assert.equal((db.prepare("SELECT license FROM pro_trials WHERE key = 'qp:leo'").get() as { license: string }).license, 'qp:leo')
	// Cada cuenta empieza el libro con su saldo
	assert.deepEqual(
		db.prepare("SELECT license, kind, days FROM pro_days ORDER BY license").all().map((r) => ({ ...r })),
		[
			{ license: 'qp:ana', kind: 'import', days: 35 },
			{ license: 'qp:eva', kind: 'import', days: 0 },
			{ license: 'qp:leo', kind: 'import', days: 3 },
		],
	)
})

test('devoluciones: el terminal ya no las pide (410); una pedida de antes se aprueba (se le quitan los días) y se marca transferida', async () => {
	const s = setup()
	const admin = (fields?: Record<string, string>, query = '') =>
		proAdmin(
			new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
		).then((r) => r.text())
	await s.trial(P1, 'ana') // 7 días gratis
	const { checkout } = await buy(s, P1, 'month', 'ana')
	// «Mi cuenta»: su compra, sin nada para pedir la devolución; el terminal viejo que aún la pida recibe la política
	let acc = (await s.post('/pro/account', { print: P1, username: 'ana' })).body
	assert.deepEqual([acc.account.username, acc.purchases.length, 'canRefund' in acc.purchases[0], 'quote' in acc.purchases[0]], ['ana', 1, false, false])
	assert.deepEqual(acc.moves.map((m: { kind: string; days: number }) => [m.kind, m.days]), [['purchase', 30], ['trial', 7]])
	const old = await s.post('/pro/refund', { print: P1, username: 'ana', checkout: checkout.id, reason: 'no la uso' })
	assert.deepEqual([old.status, old.body.error], [410, 'Las compras no se reembolsan. Si tienes alguna dificultad, consúltanos en el grupo de Telegram: t.me/terminalp2p'])
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pro_refunds').get()?.n, 0)
	// Una que pidió cuando aún se podía (no dos veces, ni de una compra ajena)
	await oldRequest(s, 'ana', checkout.id, 'no la uso')
	acc = (await s.post('/pro/account', { print: P1, username: 'ana' })).body
	assert.equal(acc.purchases[0].refund.status, 'requested')
	await assert.rejects(oldRequest(s, 'ana', checkout.id, 'otra vez'), /Ya pediste/)
	await assert.rejects(oldRequest(s, 'leo', checkout.id, 'mía no'), /no es tuya/)
	// En el panel aparece abierta; al aprobarla se le quitan esos 30 días (compró sobre los gratis: aún no los empezó y se
	// le devuelve todo) y le quedan los gratis
	assert.match(await admin(), /Pendientes <span class="count">1<\/span>/)
	const id = (s.db.prepare('SELECT id FROM pro_refunds').get() as { id: string }).id
	assert.match(await admin({ action: 'refund-approve', id, note: 'ok' }), /págale <b>3.99 USD<\/b> a <b>@ana<\/b>/)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.expiresAt, T0 + 7 * 86_400_000)
	// No se aprueba dos veces
	assert.match(await admin({ action: 'refund-approve', id }), /no está pendiente de aprobar/)
	assert.match(await admin({ action: 'refund-transfer', id, ref: 'TX-123' }), /transferida/)
	assert.deepEqual({ ...s.db.prepare('SELECT status, transfer_ref FROM pro_refunds').get() }, { status: 'transferred', transfer_ref: 'TX-123' })
	// El usuario ve cuándo se le devolvió y la referencia de la transferencia
	acc = (await s.post('/pro/account', { print: P1, username: 'ana' })).body
	assert.deepEqual(acc.purchases[0].refund, { status: 'transferred', usd: 3.99, note: null, at: T0, transferredAt: T0, ref: 'TX-123' })
	assert.match(await admin(), /Nada pendiente/)
})

test('devolución rechazada: el usuario ve el motivo', async () => {
	const s = setup()
	const admin = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now()).then((r) => r.text())
	const { checkout } = await buy(s, P1, 'month', 'ana')
	await oldRequest(s, 'ana', checkout.id, 'quiero')
	const id = (s.db.prepare('SELECT id FROM pro_refunds').get() as { id: string }).id
	assert.match(await admin({ action: 'refund-reject', id }), /Escribe el motivo del rechazo/)
	await admin({ action: 'refund-reject', id, note: 'ya usaste la orden inteligente 20 veces' })
	const acc = (await s.post('/pro/account', { print: P1, username: 'ana' })).body
	assert.deepEqual(acc.purchases[0].refund, { status: 'rejected', usd: 3.99, note: 'ya usaste la orden inteligente 20 veces', at: T0 })
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, true)
})

test('panel: la ficha del cliente lo reúne todo, guarda notas y no acepta formularios de otra web', async () => {
	const s = setup()
	const req = (init: RequestInit, query = '') => proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, init), s.env, s.now())
	const auth = { Authorization: `Basic ${btoa('x:panel')}` }
	await s.trial(P1, 'ana')
	await buy(s, P1, 'month', 'ana')
	// Desde otra web (o sin origen), nada
	assert.equal((await req({ method: 'POST', headers: { ...auth, Origin: 'https://malo.example' }, body: new URLSearchParams({ action: 'days', username: 'ana', days: '999', note: 'x' }) })).status, 403)
	assert.equal((await req({ method: 'POST', headers: auth, body: new URLSearchParams({ action: 'pro-off' }) })).status, 403)
	const r = await req({ method: 'POST', headers: { ...auth, Origin: 'https://app.terminalp2p.com' }, body: new URLSearchParams({ action: 'note', license: 'qp:ana', text: 'escribió por Telegram', u: 'ana' }) })
	const html = await r.text()
	assert.match(html, /<h1>@ana <span class="pill approved-ok">Pro · 37 días<\/span><\/h1>/)
	assert.match(html, /Nota guardada/)
	assert.match(html, /escribió por Telegram/)
	assert.match(html, /<h2>Movimientos de días<\/h2>/)
	assert.match(html, /Días gratis/)
	assert.match(html, /Compra/)
	assert.doesNotMatch(html, /En plazo/)
	// Un usuario sin cuenta: se le pueden dar días
	assert.match(await (await req({ headers: auth }, '?u=nadie')).text(), /No tiene cuenta Pro todavía/)
})

test('avisos a Telegram: pago nuevo y devolución pedida, con el botón a la ficha; sin configurar no se manda nada', async () => {
	const quiet = setup()
	await buy(quiet, P1, 'month', 'ana')
	assert.equal(quiet.q.telegram.length, 0)
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	const { checkout } = await buy(s, P1, 'month', 'ana')
	assert.equal(s.q.telegram.length, 1)
	assert.match(s.q.telegram[0].text, /Pago nuevo[\s\S]*@ana compró <b>30 días<\/b> · 3.99 USD/)
	assert.deepEqual([s.q.telegram[0].chat_id, s.q.telegram[0].url], ['-100', 'https://app.terminalp2p.com/admin/pro?u=ana'])
	// Staging avisa con su etiqueta y lleva al panel de staging
	const st = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100', STAGING: '1' })
	await buy(st, P1, 'month', 'ana')
	assert.match(st.q.telegram[0].text, /^🧪 <b>STAGING<\/b>/)
	assert.equal(st.q.telegram[0].url, 'https://app.staging.terminalp2p.com/admin/pro?u=ana')
})

test('pagos cobrados sin activar: quedan en «Pendientes» hasta activarlos, y el repaso diario lo cuenta', async () => {
	const { recordIssues, dailyDigest, pendingWork } = await import('../worker/pro.ts')
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	// Una factura pagada en QvaPay que aquí no consta (p. ej. se perdió la base)
	s.q.invoices.set('inv-x', { remote_id: 'pro-perdida', amount: 3.99, status: 'paid', PaidBy: { uuid: 'u-leo', username: 'leo' } })
	await recordIssues(s.env.DB, { checked: 1, activated: [], unknown: [{ invoice: 'inv-x', remoteId: 'pro-perdida', amount: 3.99, payer: 'leo', paidAt: null }] }, s.now())
	assert.equal((await pendingWork(s.env.DB)).count, 1)
	await dailyDigest(s.env, null, s.now(), s.q.fetcher)
	assert.match(s.q.telegram.at(-1)!.text, /Repaso diario[\s\S]*1 pago cobrado en QvaPay sin activar/)
	const admin = (fields?: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }), s.env, s.now(), s.q.fetcher).then((r) => r.text())
	assert.match(await admin(), /Cobrado sin activar/)
	assert.match(await admin({ action: 'recover', invoice: 'inv-x' }), /Recuperada/)
	assert.equal((await pendingWork(s.env.DB)).count, 0)
	assert.equal((await s.post('/pro/status', { print: P2, username: 'leo' })).body.plan, 'month')
	// Sin nada pendiente, el repaso dice que todo está en orden
	await dailyDigest(s.env, null, s.now(), s.q.fetcher)
	assert.match(s.q.telegram.at(-1)!.text, /todo en orden[\s\S]*Últimas 24 h: 1 pago \(3.99 USD\)/)
	// El botón del panel manda un aviso de prueba
	assert.match(await admin({ action: 'alert-test' }), /Aviso de prueba enviado/)
	assert.match(s.q.telegram.at(-1)!.text, /Aviso de prueba/)
})

test('informes por meses (cobrado, devuelto, neto, nuevos y los que repiten) y registro de lo hecho en el panel', async () => {
	const s = setup()
	const admin = (fields?: Record<string, string>, query = '') =>
		proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }), s.env, s.now(), s.q.fetcher)
	await s.trial(P1, 'ana') // días gratis
	await buy(s, P1, 'month', 'ana')
	s.tick(33 * 86_400_000) // le quedan 4 días (7 gratis + 30 comprados): ya puede comprar más
	const second = await buy(s, P1, 'month', 'ana') // repite
	await buy(s, P2, 'quarter', 'leo') // nuevo, sin días gratis
	await admin({ action: 'refund', checkout: second.checkout.id, note: 'se equivocó' })
	const { proReport } = await import('../worker/pro.ts')
	const r = await proReport(s.env.DB, s.now())
	assert.deepEqual([r.buyers, r.repeat, r.trialAccounts, r.converted, r.paidCount, r.refundedCount], [2, 1, 1, 1, 3, 1])
	const total = r.months.reduce((t, m) => ({ gross: t.gross + m.gross, refunded: t.refunded + m.refunded, newPaying: t.newPaying + m.newPaying, renewals: t.renewals + m.renewals }), { gross: 0, refunded: 0, newPaying: 0, renewals: 0 })
	assert.deepEqual([Math.round(total.gross * 100) / 100, total.refunded, total.newPaying, total.renewals], [17.97, 3.99, 2, 1])
	// Una devolución parcial cuenta lo que se devolvió, no el pago entero
	s.db.prepare('UPDATE pro_checkouts SET refund_usd = 2.5 WHERE id = ?').run(second.checkout.id)
	const partial = (await proReport(s.env.DB, s.now())).months.reduce((t, m) => t + m.refunded, 0)
	assert.equal(partial, 2.5)
	const page = await (await admin(undefined, '?view=informes')).text()
	assert.match(page, /<h1>Informes<\/h1>/)
	assert.match(page, /Repiten compra<\/span><b>50 %/)
	const csv = await (await admin(undefined, '?export=informe')).text()
	assert.match(csv.split('\n')[0], /^mes,pagos,cobrado_usd,devoluciones,devuelto_usd,neto_usd,nuevos,repiten,dias_gratis$/)
	// El registro: la devolución y una nota quedan; lo que falla no
	await admin({ action: 'note', license: 'qp:ana', text: 'le escribí', u: 'ana' })
	await admin({ action: 'refund', checkout: second.checkout.id })
	const log = s.db.prepare('SELECT action, target FROM pro_audit ORDER BY id').all().map((x) => ({ ...x }))
	assert.deepEqual(log, [
		{ action: 'refund', target: second.checkout.id },
		{ action: 'note', target: 'ana' },
	])
	assert.match(await (await admin(undefined, '?view=registro')).text(), /Nota[\s\S]*Devolución \(directa\)/)
})

test('renovaciones: quién vuelve a comprar antes de quedarse sin días, quién vuelve después y quién se fue, por paquete', async () => {
	const s = setup()
	await buy(s, P1, 'month', 'ana')
	await buy(s, P2, 'week', 'leo')
	await buy(s, P3, 'week', 'eva')
	s.tick(26 * 86_400_000)
	await buy(s, P1, 'month', 'ana') // le quedaban 4 días
	await buy(s, P2, 'quarter', 'leo') // 19 días sin Pro, y a uno más largo
	// eva no volvió; las segundas compras de ana y leo aún no acaban
	const { renewalReport } = await import('../worker/pro.ts')
	const r = await renewalReport(s.env.DB, s.now())
	assert.deepEqual([r.due, r.renewed, r.onTime, r.late, r.lapsed, r.medianGap], [3, 2, 1, 1, 1, 19])
	const plan = (p: string) => r.byPlan.find((x) => x.plan === p)
	assert.deepEqual({ ...plan('week') }, { plan: 'week', bought: 2, due: 2, renewed: 1, longer: 1 })
	assert.deepEqual({ ...plan('month') }, { plan: 'month', bought: 2, due: 1, renewed: 1, longer: 0 })
	assert.deepEqual({ ...plan('quarter') }, { plan: 'quarter', bought: 1, due: 0, renewed: 0, longer: 0 })
	assert.deepEqual(r.usage.paid, { total: 2, recent: 2 })
	assert.deepEqual(r.clients.map((c) => [c.username, c.buys]).sort(), [['ana', 2], ['eva', 1], ['leo', 2]])
	const page = await (
		await proAdmin(new Request('https://app.terminalp2p.com/admin/pro?view=informes', { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now())
	).text()
	assert.match(page, /Renuevan al acabar<\/span><b>67 %/)
	assert.match(page, /Vuelven después<\/span><b>1<\/b><small>tras 19 días sin Pro/)
	// «Con días pagados ahora» cuenta también los paquetes de 7 y 90 días
	assert.match(page, /Con días pagados ahora<\/span><b>2</)
})

test('panel: tras una acción redirige a la página y el aviso sale una sola vez (recargar no repite nada)', async () => {
	const s = setup()
	const auth = { Authorization: `Basic ${btoa('x:panel')}` }
	const res = await proAdminRaw(
		new Request('https://app.terminalp2p.com/admin/pro?u=ana', { method: 'POST', headers: { ...auth, Origin: 'https://app.terminalp2p.com' }, body: new URLSearchParams({ action: 'days', username: 'ana', days: '7', note: 'regalo', u: 'ana' }) }),
		s.env,
		s.now(),
	)
	assert.equal(res.status, 303)
	assert.equal(res.headers.get('location'), '/admin/pro?u=ana')
	const cookie = res.headers.get('set-cookie')!
	assert.match(cookie, /^tpflash=.+; HttpOnly; SameSite=Strict; Path=\/admin; Max-Age=60; Secure$/)
	const get = (headers: Record<string, string>) => proAdminRaw(new Request('https://app.terminalp2p.com/admin/pro?u=ana', { headers: { ...auth, ...headers } }), s.env, s.now())
	const page = await get({ Cookie: cookie.split(';')[0] })
	assert.match(await page.text(), /7 días para <b>@ana<\/b>/)
	assert.match(page.headers.get('set-cookie')!, /^tpflash=; .*Max-Age=0/)
	assert.doesNotMatch(await (await get({})).text(), /7 días para/)
	// Una cookie inventada no mete nada en la página
	assert.doesNotMatch(await (await get({ Cookie: 'tpflash=eyJrIjoiZmxhc2gifQ.falsa' })).text(), /class="ok"/)
	// Y la acción se hizo una sola vez
	assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM pro_days WHERE license = 'qp:ana'").get() as { n: number }).n, 1)
})

test('avisos al usuario por Telegram: se conecta desde «Mi cuenta» y recibe su pago, sus devoluciones y el fin de sus días', async () => {
	const { webhookSecret, expiryReminders } = await import('../worker/userbot.ts')
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	const tg = async (text: string, chat = { id: 555, type: 'private' }, secret?: string) => {
		const res = await proApi(
			new Request('https://app.terminalp2p.com/pro/telegram/webhook', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret ?? (await webhookSecret(s.env)) },
				body: JSON.stringify({ message: { text, chat } }),
			}),
			new URL('https://app.terminalp2p.com/pro/telegram/webhook'),
			s.env,
			s.now(),
			s.q.fetcher,
		)
		return { status: res!.status, body: (await res!.json().catch(() => null)) as { method?: string; chat_id?: number; text?: string } | null }
	}
	const toUser = () => s.q.telegram.filter((m) => String(m.chat_id) === '555')
	await s.trial(P1, 'ana') // días gratis
	// Sin cuenta conectada no hay enlace
	assert.equal((await s.post('/pro/telegram/link', { print: P2 })).status, 403)
	const { url } = (await s.post('/pro/telegram/link', { print: P1, username: 'ana' })).body
	const code = url.match(/^https:\/\/t\.me\/TerminalP2PBot\?start=([A-Za-z0-9_-]{24})$/)?.[1]
	assert.ok(code, url)
	// Sin la clave de Telegram, nada
	assert.equal((await tg(`/start ${code}`, undefined, 'falsa')).status, 401)
	// En grupos no contesta
	assert.deepEqual((await tg(`/start ${code}`, { id: -100, type: 'supergroup' })).body, { ok: true })
	const hi = (await tg(`/start ${code}`)).body!
	assert.deepEqual([hi.method, hi.chat_id], ['sendMessage', 555])
	assert.match(hi.text!, /¡Hola, @ana! Tu cuenta quedó conectada[\s\S]*\/stop[\s\S]*Tienes Pro hasta el/)
	assert.equal((await s.post('/pro/account', { print: P1, username: 'ana' })).body.telegram, true)
	// El enlace sirve una sola vez
	assert.match((await tg(`/start ${code}`)).body!.text!, /caducó/)
	assert.match((await tg('/start')).body!.text!, /Recibir avisos en Telegram/)
	assert.match((await tg('hola?')).body!.text!, /No leo los mensajes: solo contesto comandos/)

	// Compra: el aviso al grupo y la confirmación al usuario
	const { checkout } = await buy(s, P1, 'month', 'ana')
	assert.match(toUser()[0].text, /Pago confirmado[\s\S]*Recibimos tus 3.99 QUSD: <b>30 días de Pro<\/b> para @ana/)
	// Devolución: pedida (no se le avisa: ya lo ve en «Mi cuenta»), aprobada y transferida
	await oldRequest(s, 'ana', checkout.id, 'no la uso')
	const admin = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now(), s.q.fetcher).then((r) => r.text())
	const id = (s.db.prepare('SELECT id FROM pro_refunds').get() as { id: string }).id
	await admin({ action: 'refund-approve', id })
	assert.match(toUser()[1].text, /Devolución aprobada[\s\S]*3.99 QUSD<\/b> a la cuenta de QvaPay @ana/)
	await admin({ action: 'refund-transfer', id, ref: 'TX-9' })
	assert.match(toUser()[2].text, /Devolución enviada[\s\S]*Referencia: <code>TX-9<\/code>/)

	// Devuelta la compra, le quedan los 7 días gratis (y vuelven a ser gratis): a 2 días, el aviso (una vez); al terminar, otro
	s.tick(5 * 86_400_000)
	assert.equal(await expiryReminders(s.env, s.now(), s.q.fetcher), 1)
	assert.match(toUser()[3].text, /A tus días gratis de Pro les quedan 2 días<\/b>[\s\S]*compra días desde el terminal/)
	assert.equal(await expiryReminders(s.env, s.now(), s.q.fetcher), 0)
	s.tick(2 * 86_400_000 + 60_000)
	assert.equal(await expiryReminders(s.env, s.now(), s.q.fetcher), 1)
	assert.match(toUser()[4].text, /Terminaron tus días gratis de Pro[\s\S]*tu historial siguen guardados/)

	// /stop lo desconecta y no le llega nada más
	assert.match((await tg('/stop')).body!.text!, /ya no te escribiremos/)
	assert.equal((await s.post('/pro/account', { print: P1, username: 'ana' })).body.telegram, false)
	await buy(s, P1, 'month', 'ana')
	assert.equal(toUser().length, 5)

	// El panel conecta el bot a este entorno, con la clave
	assert.match(await admin({ action: 'bot-connect' }), /El bot ya responde desde app\.terminalp2p\.com/)
	assert.deepEqual(s.q.telegram.at(-3), { chat_id: 'webhook', text: 'https://app.terminalp2p.com/pro/telegram/webhook', url: await webhookSecret(s.env) })
	// Y le pone el menú de «/» con los comandos del bot del dólar y el botón «Libro» de la mini app
	assert.deepEqual(s.q.telegram.slice(-2), [
		{ chat_id: 'menu', text: 'dolar tasas mlc zelle clasica etecsa tropical ayuda', url: '' },
		{ chat_id: 'menu-button', text: 'Libro', url: 'https://terminalp2p.com/mini/?tg' },
	])
})

test('importe con comisión: se activa; importe que no cuadra: el repaso lo deja en «Pendientes» y se resuelve a mano', async () => {
	const { reconcile, recordIssues, pendingWork } = await import('../worker/pro.ts')
	const s = setup()
	const admin = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now(), s.q.fetcher).then((r) => r.text())
	// QvaPay informa el importe tras una comisión pequeña: cuenta como pagada
	const a = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	s.q.pay('inv-1', 'ana', 4.95)
	assert.equal((await s.status(a.body.id)).body.status, 'paid')
	// Pagada en QvaPay pero con un importe que no cuadra: no se activa sola, y el repaso no se la salta
	const b = await s.post('/pro/checkout', { print: P2, plan: 'quarter', username: 'leo' })
	s.q.pay('inv-2', 'leo', 5)
	assert.equal((await s.status(b.body.id, P2)).body.status, 'pending')
	const r = await reconcile(s.env, s.now(), s.q.fetcher)
	assert.deepEqual(r.unknown.map((u) => [u.invoice, u.payer]), [['inv-2', 'leo']])
	await recordIssues(s.env.DB, r, s.now())
	assert.equal((await pendingWork(s.env.DB)).count, 1)
	// «Activar» no la da por resuelta si no se pudo activar
	assert.match(await admin({ action: 'recover', invoice: 'inv-2' }), /no se pudo activar sola/)
	assert.equal((await pendingWork(s.env.DB)).count, 1)
	// Le das los días a mano y la marcas resuelta
	await admin({ action: 'days', username: 'leo', days: '365', note: 'pago de 5 USD que no cuadraba' })
	assert.match(await admin({ action: 'issue-done', invoice: 'inv-2' }), /Marcado como resuelto/)
	assert.equal((await pendingWork(s.env.DB)).count, 0)
})

test('aviso de fin de días: si Telegram falla no se da por enviado y sale en el siguiente repaso', async () => {
	const { webhookSecret, expiryReminders } = await import('../worker/userbot.ts')
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	await s.trial(P1, 'ana')
	const { url } = (await s.post('/pro/telegram/link', { print: P1, username: 'ana' })).body
	const code = url.split('start=')[1]
	await proApi(
		new Request('https://app.terminalp2p.com/pro/telegram/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': await webhookSecret(s.env) }, body: JSON.stringify({ message: { text: `/start ${code}`, chat: { id: 555, type: 'private' } } }) }),
		new URL('https://app.terminalp2p.com/pro/telegram/webhook'),
		s.env,
		s.now(),
		s.q.fetcher,
	)
	s.tick(5 * 86_400_000)
	const down = (async () => new Response('{}', { status: 502 })) as unknown as typeof fetch
	assert.equal(await expiryReminders(s.env, s.now(), down), 0)
	s.tick(86_400_000)
	assert.equal(await expiryReminders(s.env, s.now(), s.q.fetcher), 1)
	assert.equal(await expiryReminders(s.env, s.now(), s.q.fetcher), 0)
})

test('fin de días: aviso al móvil aunque no tenga Telegram, y al acabarse el terminal lo dice una semana', async () => {
	const { expiryReminders } = await import('../worker/userbot.ts')
	const { newVapidJwk, b64u } = await import('../worker/webpush.ts')
	const s = setup({ VAPID_PRIVATE_JWK: JSON.stringify(await newVapidJwk()) } as Partial<ProEnv>)
	await s.trial(P1, 'ana')
	// Activó los avisos en un navegador (no conectó Telegram)
	const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair
	const p256dh = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey)))
	const auth = b64u(crypto.getRandomValues(new Uint8Array(16)))
	s.db.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, owner, username, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('https://fcm.googleapis.com/fcm/send/x', p256dh, auth, 'u-ana', 'Ana', s.now())
	const pushes: string[] = []
	const f = (async (url: string, init?: RequestInit) => (url.startsWith('https://fcm.googleapis.com/') ? (pushes.push(url), new Response(null, { status: 201 })) : s.q.fetcher(url, init))) as typeof fetch
	// A 2 días del fin: un aviso (una vez)
	s.tick(5 * 86_400_000)
	assert.equal(await expiryReminders(s.env as never, s.now(), f), 1)
	assert.equal(await expiryReminders(s.env as never, s.now(), f), 0)
	assert.equal(pushes.length, 1)
	// Si el móvil no lo recibe, no se da por enviado
	s.tick(2 * 86_400_000 + 60_000)
	const down = (async (url: string, init?: RequestInit) => (url.startsWith('https://fcm.googleapis.com/') ? new Response(null, { status: 500 }) : s.q.fetcher(url, init))) as typeof fetch
	assert.equal(await expiryReminders(s.env as never, s.now(), down), 0)
	assert.equal(await expiryReminders(s.env as never, s.now(), f), 1)
	assert.equal(pushes.length, 2)
	// Ya sin Pro, el terminal sabe que se le acabaron (y de qué eran) durante una semana
	const st = (await s.post('/pro/status', { print: P1, username: 'ana' })).body
	assert.equal(st.pro, false)
	assert.equal(st.ended.plan, 'trial')
	assert.ok(st.ended.at < s.now())
	s.tick(7 * 86_400_000)
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.ended, undefined)
	// Otra cuenta en el mismo navegador no ve el aviso de la primera
	assert.equal((await s.post('/pro/status', { print: P2, username: 'leo' })).body.ended, undefined)
})

test('invitación a probar Pro: solo a quien usa mucho el terminal y aún puede probarlo', async () => {
	const s = setup()
	const seen = (user: string, days: number, minutes: number) => {
		for (let i = 0; i < days; i++) {
			const day = new Date(s.now() - 4 * 3600_000 - i * 86_400_000).toISOString().slice(0, 10)
			s.db.prepare('INSERT INTO live_seen (day, account, name, first_at, last_at, minutes, pro) VALUES (?, ?, ?, ?, ?, ?, 0)').run(day, user, user, s.now(), s.now(), minutes)
		}
	}
	seen('ana', 4, 120) // 4 días, 8 horas
	seen('leo', 2, 400) // muchas horas, pocos días
	seen('eva', 5, 30) // muchos días, poco rato
	const st = async (print: string, username: string) => (await s.post('/pro/status', { print, username })).body
	assert.deepEqual((await st(P1, 'ana')).usage, { days: 4, hours: 8 })
	assert.equal((await st(P2, 'leo')).usage, undefined)
	assert.equal((await st(P3, 'eva')).usage, undefined)
	// Lo de hace más de 2 semanas no cuenta
	s.tick(15 * 86_400_000)
	assert.equal((await st(P1, 'ana')).usage, undefined)
	seen('ana', 3, 120)
	assert.deepEqual((await st(P1, 'ana')).usage, { days: 3, hours: 6 })
	// Con los días gratis activados (o ya usados) no se le invita
	await s.trial(P1, 'ana')
	assert.equal((await st(P1, 'ana')).usage, undefined)
})

test('radar: avisa por Telegram solo con Pro, una vez por oferta, con el texto escrito aquí y tope por hora', async () => {
	const { webhookSecret } = await import('../worker/userbot.ts')
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot' })
	const offer = '0b0e1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d'
	const hit = { kind: 'found', offer, coin: 'BANK_CUP', side: 'buy', price: 478, usd: 50, peer: 'leo', limit: 480 }
	// Sin Pro, nada
	assert.equal((await s.post('/pro/radar/alert', { print: P1, ...hit })).status, 403)
	await s.trial(P1, 'ana')
	const { url } = (await s.post('/pro/telegram/link', { print: P1, username: 'ana' })).body
	const code = url.split('start=')[1]
	await proApi(
		new Request('https://app.terminalp2p.com/pro/telegram/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': await webhookSecret(s.env) }, body: JSON.stringify({ message: { text: `/start ${code}`, chat: { id: 555, type: 'private' } } }) }),
		new URL('https://app.terminalp2p.com/pro/telegram/webhook'),
		s.env,
		s.now(),
		s.q.fetcher,
	)
	const toUser = () => s.q.telegram.filter((m) => String(m.chat_id) === '555')
	// Mercado que no existe: no se manda
	assert.equal((await s.post('/pro/radar/alert', { print: P1, ...hit, coin: 'NADA' })).status, 400)
	// Sin saber de quién es (oferta recién llegada por el feed) o con un nombre raro: sale igual, sin el nombre
	const fresh = { ...hit, offer: '0b0e1c2d-3e4f-4a5b-8c6d-bbbbbbbbbbbb' }
	assert.deepEqual((await s.post('/pro/radar/alert', { print: P1, ...fresh, peer: '—' })).body, { ok: true, sent: true })
	assert.match(toUser()[0].text, /Puedes comprar <b>50 QUSD<\/b>[\s\S]*de alguien con oferta recién publicada\./)
	await s.post('/pro/radar/alert', { print: P1, ...fresh, offer: '0b0e1c2d-3e4f-4a5b-8c6d-cccccccccccc', peer: '<b>hola</b>' })
	assert.doesNotMatch(toUser()[1].text, /hola/)
	s.q.telegram.length = 0
	const r = await s.post('/pro/radar/alert', { print: P1, ...hit })
	assert.deepEqual(r.body, { ok: true, sent: true })
	assert.match(toUser()[0].text, /Radar: oferta para ti[\s\S]*Puedes comprar <b>50 QUSD<\/b> a <b>478 CUP<\/b> por QUSD en CUP Transferencia, de @leo\.[\s\S]*Tu límite: 480/)
	assert.equal(toUser()[0].url, `https://app.terminalp2p.com/#p2p/${offer}`)
	// La misma oferta desde otra pestaña: no se repite. Tomada después: ese aviso sí sale
	assert.equal((await s.post('/pro/radar/alert', { print: P1, ...hit })).body.repeated, true)
	await s.post('/pro/radar/alert', { print: P1, ...hit, kind: 'taken', pay: 23900, payBy: Date.parse('2026-10-25T16:30:00Z') })
	assert.match(toUser()[1].text, /tomé una oferta por ti[\s\S]*Compraste <b>50 QUSD<\/b>[\s\S]*Págale <b>23,900 CUP<\/b> antes de las <b>12:30<\/b> \(hora de Cuba\)/)
	assert.equal(toUser().length, 2)
	// De una oferta por rango más grande: se dice cuánto tiene
	await s.post('/pro/radar/alert', { print: P1, ...hit, offer: '0b0e1c2d-3e4f-4a5b-8c6d-aaaaaaaaaaaa', total: 500 })
	assert.match(toUser()[2].text, /Puedes comprar <b>50 QUSD<\/b>[\s\S]*\(oferta por rango de 500 QUSD\)/)
	// Tope por hora
	for (let i = 0; i < 40; i++) await s.post('/pro/radar/alert', { print: P1, ...hit, offer: `0b0e1c2d-3e4f-4a5b-8c6d-${String(i).padStart(12, '0')}` })
	// 30 por hora: estos y los dos del principio
	assert.equal(toUser().length, 28)
	assert.equal((await s.post('/pro/radar/alert', { print: P1, ...hit, offer: '0b0e1c2d-3e4f-4a5b-8c6d-ffffffffffff' })).status, 429)
	// Al día siguiente se limpia y vuelve a avisar
	s.tick(25 * 3_600_000)
	assert.equal((await s.post('/pro/radar/alert', { print: P1, ...hit })).body.sent, true)
})

// El panel con la clave: cada acción como un formulario del propio panel (sigue la redirección)
const panelOf = (s: ReturnType<typeof setup>) => (fields?: Record<string, string>, query = '') =>
	proAdmin(
		new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
		s.env,
		s.now(),
		s.q.fetcher,
	).then((r) => r.text())

test('pedir factura exige la cuenta de QvaPay confirmada y tiene tope por cuenta: un abuso solo frena a quien lo hace', async () => {
	const { PENDING_PER_ACCOUNT } = await import('../worker/pro.ts')
	const s = setup()
	// Con una huella inventada y sin la cookie del relé: ni factura ni llamada a QvaPay
	const r = await s.post('/pro/checkout', { print: P1, plan: 'month' })
	assert.equal(r.status, 403)
	assert.match(r.body.error, /Conecta tu cuenta de QvaPay/)
	assert.equal(s.q.invoices.size, 0)
	// La misma cuenta desde muchos dispositivos: hasta PENDING_PER_ACCOUNT facturas sin pagar en la hora
	const prints = Array.from({ length: PENDING_PER_ACCOUNT + 1 }, (_, i) => i.toString(16).padStart(64, '7'))
	const got = []
	for (const print of prints) got.push((await s.post('/pro/checkout', { print, plan: 'month', username: 'ana' })).status)
	assert.deepEqual(got, [...Array(PENDING_PER_ACCOUNT).fill(200), 429])
	// Otra cuenta compra sin problema
	assert.equal((await s.post('/pro/checkout', { print: P2, plan: 'month', username: 'leo' })).status, 200)
	// Pasada la hora, @ana puede volver a pedir
	s.tick(61 * 60_000)
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).status, 200)
})

test('pagar no levanta una suspensión: no puede pedir factura, y si paga una de antes sigue suspendida y te avisa', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	s.db.prepare("INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES ('qp:ana', 555, 0)").run()
	const panel = panelOf(s)
	const before = (await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })).body
	await buy(s, P2, 'week', 'leo')
	// @ana tiene cuenta (con días gratis) y la suspendes
	await s.trial(P3, 'ana')
	await panel({ action: 'revoke', uuid: 'qp:ana' })
	const r = await s.post('/pro/checkout', { print: P1, plan: 'quarter', username: 'ana' })
	assert.equal(r.status, 403)
	assert.match(r.body.error, /suspendida/)
	// Paga la factura que pidió antes: los días se suman, pero no es Pro y no se le dice que lo es
	s.q.pay('inv-1', 'ana')
	await s.status(before.id)
	const l = s.db.prepare("SELECT revoked, expires_at FROM pro_licenses WHERE uuid = 'qp:ana'").get() as { revoked: number; expires_at: number }
	assert.deepEqual([l.revoked, l.expires_at], [1, T0 + 37 * 86_400_000])
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.pro, false)
	assert.match(s.q.telegram.at(-1)!.text, /Pagó una cuenta suspendida[\s\S]*@ana compró <b>30 días<\/b>[\s\S]*sigue suspendida/)
	assert.equal(s.q.telegram.filter((m) => String(m.chat_id) === '555').length, 0)
	// Reactivada, vuelve a ser Pro con todos sus días
	await panel({ action: 'restore', uuid: 'qp:ana' })
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.expiresAt, T0 + 37 * 86_400_000)
})

test('regalar o quitar días avisa al usuario por Telegram (si lo marcas), con tu motivo', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	s.db.prepare("INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES ('qp:ana', 555, 0)").run()
	const toUser = () => s.q.telegram.filter((m) => String(m.chat_id) === '555')
	const panel = panelOf(s)
	assert.match(await panel({ action: 'days', username: 'ana', days: '7', note: 'compensación por la caída del lunes', tell: '1' }), /Le avisamos por Telegram/)
	assert.match(toUser()[0].text, /Te regalamos 7 días de Pro[\s\S]*Motivo: «compensación por la caída del lunes»/)
	assert.match(await panel({ action: 'days', username: 'ana', days: '-2', note: 'se dieron de más', tell: '1' }), /2 días menos/)
	assert.match(toUser()[1].text, /Ajuste en tus días de Pro[\s\S]*se quitaron 2 días/)
	// Sin marcar, no se le escribe
	await panel({ action: 'days', username: 'ana', days: '1', note: 'corrección' })
	assert.equal(toUser().length, 2)
})

test('devoluciones: una rechazada se puede devolver luego desde el panel, y aprobar nunca deja una «aprobada» sin quitar los días', async () => {
	const s = setup()
	const panel = panelOf(s)
	const { checkout } = await buy(s, P1, 'month', 'ana')
	await oldRequest(s, 'ana', checkout.id, 'no la uso')
	const id = (s.db.prepare('SELECT id FROM pro_refunds').get() as { id: string }).id
	await panel({ action: 'refund-reject', id, note: 'ya la usó' })
	// Cambias de idea: la misma devolución pasa a aprobada y se le quitan los días
	assert.match(await panel({ action: 'refund', checkout: checkout.id, note: 'al final sí' }), /Devolución aprobada/)
	assert.deepEqual({ ...s.db.prepare('SELECT status, requested_by, decision_note FROM pro_refunds').get() }, { status: 'approved', requested_by: 'admin', decision_note: 'al final sí' })
	assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM pro_days WHERE kind = 'refund'").get() as { n: number }).n, 1)
	// Una pedida cuya compra ya no se puede devolver sigue pedida, no aprobada sin quitar nada
	const { approveRefund, requestRefund } = await import('../worker/pro.ts')
	const b = await buy(s, P2, 'month', 'leo')
	const rid = await requestRefund(s.env.DB, 'qp:leo', b.checkout.id, 'no', 'user', s.now())
	s.db.prepare('UPDATE pro_checkouts SET refunded_at = 1 WHERE id = ?').run(b.checkout.id)
	await assert.rejects(approveRefund(s.env.DB, rid, null, s.now()), /ya se devolvió/)
	assert.equal((s.db.prepare('SELECT status FROM pro_refunds WHERE id = ?').get(rid) as { status: string }).status, 'requested')
})

test('los precios salen del servidor: el terminal los recibe con el estado de Pro', async () => {
	const s = setup()
	const st = (await s.post('/pro/status', { print: P1, username: 'ana' })).body
	assert.deepEqual(st.plans.map((p: { id: string; usd: number; days: number }) => [p.id, p.usd, p.days]), [['day', 1, 1], ['week', 1.99, 7], ['month', 3.99, 30], ['quarter', 9.99, 90]])
	// El de 365 días ya no existe
	const y = await s.post('/pro/checkout', { print: P1, plan: 'year', username: 'ana' })
	assert.deepEqual([y.status, y.body.error], [400, 'Plan no válido'])
})

test('pagar la devolución con QvaPay: lo que pagó esa compra, a la cuenta que la pagó, una sola vez; si QvaPay no puede, sigue aprobada', async () => {
	const s = setup()
	const admin = (fields?: Record<string, string>) =>
		proAdmin(
			new Request('https://app.terminalp2p.com/admin/pro', { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
			s.q.fetcher,
		).then((r) => r.text())
	// Pro a nombre de ana, pero la pagó pepe desde otra sesión: se le devuelve a pepe, por su uuid
	const c = (await s.post('/pro/checkout', { print: P1, plan: 'week', username: 'ana' })).body
	s.q.pay('inv-1', 'pepe')
	await s.status(c.id)
	await oldRequest(s, 'ana', c.id, 'no la uso')
	const id = (s.db.prepare('SELECT id FROM pro_refunds').get() as { id: string }).id
	// Sin aprobar no se paga
	assert.match(await admin({ action: 'refund-pay', id }), /no está aprobada pendiente de transferir/)
	assert.equal(s.q.transfers.length, 0)
	// Aprobada: sale el botón con el monto y a quién
	assert.match(await admin({ action: 'refund-approve', id }), /Pagar 1.99 USD a @pepe con QvaPay/)
	// La app sin el permiso de transferir: lo dice y sigue aprobada
	s.q.transferMode.value = 'noperm'
	assert.match(await admin({ action: 'refund-pay', id }), /no tiene activadas las transferencias/)
	assert.equal((s.db.prepare('SELECT status FROM pro_refunds').get() as { status: string }).status, 'approved')
	// QvaPay aún procesando una igual: que se vuelva a pulsar
	s.q.transferMode.value = 'busy'
	assert.match(await admin({ action: 'refund-pay', id }), /todavía está procesando/)
	// Ahora sí: 1.99 USD al uuid de pepe, con la devolución como clave de idempotencia
	s.q.transferMode.value = 'ok'
	const html = await admin({ action: 'refund-pay', id })
	assert.match(html, /Devolución pagada: 1.99 USD a <b>@pepe<\/b>[\s\S]*tx-1/)
	assert.deepEqual(s.q.transfers, [{ amount: 1.99, to: 'u-pepe', key: `tp-refund-${id}`, tx: 'tx-1' }])
	assert.deepEqual({ ...s.db.prepare('SELECT status, transfer_ref FROM pro_refunds').get() }, { status: 'transferred', transfer_ref: 'tx-1' })
	// Otro clic: ya está transferida, no se paga otra vez
	assert.match(await admin({ action: 'refund-pay', id }), /no está aprobada pendiente de transferir/)
	assert.equal(s.q.transfers.length, 1)
	// En el registro
	assert.match(await (await proAdmin(new Request('https://app.terminalp2p.com/admin/pro?view=registro', { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now())).text(), /Devolución pagada con QvaPay/)
})

test('comprar sobre los días gratis y devolverlo: le quedan los gratis y vuelven a ser gratis (puede comprar cuando quiera)', async () => {
	const s = setup()
	const form = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now(), s.q.fetcher)
	await s.trial(P1, 'ana')
	const { checkout, result } = await buy(s, P1, 'week')
	assert.equal(result.expiresAt, T0 + 14 * 86_400_000)
	assert.equal((s.db.prepare('SELECT plan FROM pro_licenses').get() as { plan: string }).plan, 'week')
	await form({ action: 'refund', checkout: checkout.id, note: 'prueba' })
	const st = (await s.post('/pro/status', { print: P1, username: 'ana' })).body
	assert.deepEqual([st.plan, st.expiresAt], ['trial', T0 + 7 * 86_400_000])
	// Con días gratis puede volver a comprar ya
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'week', username: 'ana' })).status, 200)
})

test('con días regalados (como con los gratis) se pueden comprar más cuando quiera; con comprados, en los últimos 5', async () => {
	const s = setup()
	const form = (fields: Record<string, string>) =>
		proAdmin(new Request('https://app.terminalp2p.com/admin/pro', { method: 'POST', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: new URLSearchParams(fields) }), s.env, s.now(), s.q.fetcher)
	await s.post('/pro/status', { print: P1, username: 'ana' })
	await form({ action: 'days', username: 'ana', days: '30', note: 'compensación' })
	// 30 días regalados por delante: igual puede comprar
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'week', username: 'ana' })).status, 200)
	// Pagada esa compra, sus días ya son comprados: hasta los últimos 5, no
	s.q.pay('inv-1', 'ana')
	await s.status([...s.db.prepare('SELECT id FROM pro_checkouts').all()].map((r) => (r as { id: string }).id)[0])
	assert.equal((await s.post('/pro/checkout', { print: P1, plan: 'week', username: 'ana' })).status, 409)
})

test('traceo: lo que el servidor hace con cada cuenta queda en su línea de tiempo, sin repetir lo que se repite solo', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot', ALERT_CHAT: '-100' })
	const log = () => s.db.prepare('SELECT account, kind, ok, detail FROM user_log ORDER BY id').all() as { account: string; kind: string; ok: number; detail: string }[]
	// Abrir el terminal tres veces en la misma hora: una sola línea
	for (let i = 0; i < 3; i++) await s.post('/pro/status', { print: P1, username: 'Ana' })
	assert.deepEqual(log().map((r) => [r.account, r.kind]), [['ana', 'status']])
	assert.match(log()[0].detail, /sin Pro \(puede probarlo gratis\)/)
	// Lo que hace sí, y también cuando el servidor dice que no (con el motivo)
	await s.post('/pro/trial', { print: P1, username: 'Ana' })
	await s.post('/pro/trial', { print: P1, username: 'Ana' })
	s.forget(P1)
	await s.post('/pro/checkout', { print: P1, plan: 'month' })
	const rows = log().slice(1)
	assert.deepEqual(rows.map((r) => [r.kind, r.ok]), [['trial', 1], ['trial', 0], ['checkout', 0]])
	assert.match(rows[0].detail, /Activó sus 7 días gratis, hasta el/)
	assert.match(rows[1].detail, /409: Ya tienes Pro activo/)
	// Sin cookie, la cuenta sale de su licencia (la huella ya es de ana)
	assert.equal(rows[2].account, 'ana')
	assert.match(rows[2].detail, /403: Conecta tu cuenta de QvaPay para comprar Pro/)
	// La pregunta por una factura se repite cada pocos segundos: no se apunta
	await s.status('nada')
	assert.equal(log().length, 4)
	// A la hora siguiente, abrir el terminal vuelve a contar
	s.tick(3_600_000)
	await s.post('/pro/status', { print: P1, username: 'Ana' })
	assert.match(log().at(-1)!.detail, /Pro gratis hasta el/)
})

test('traceo: ya no se mandan diagnósticos (410, se consulta en el grupo); los que hay siguen en la ficha del panel con lo de otras tablas', async () => {
	const s = setup()
	const admin = (query: string) =>
		proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now()).then((r) => r.text())
	await s.trial(P1, 'ana')
	await buy(s, P1, 'week', 'ana')
	// Un terminal viejo que aún lo manda: no se guarda nada y le dice dónde consultar
	const r = await s.post('/pro/diag', { print: P1, username: 'ana', note: 'no pude tomar la oferta', entries: [] })
	assert.deepEqual([r.status, r.body.error], [410, 'Consúltanos en el grupo de Telegram: t.me/terminalp2p'])
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM user_diag').get()?.n, 0)
	// Uno de los de antes: su página y su línea en la ficha
	const body = JSON.stringify([{ t: T0, kind: 'api', msg: 'POST /take → 400: Saldo insuficiente', data: { ok: false } }])
	const id = (s.db.prepare("INSERT INTO user_diag (at, account, print, note, body, entries) VALUES (?, 'ana', ?, 'no pude tomar la oferta', ?, 1) RETURNING id").get(s.now(), P1, body) as { id: number }).id
	const page = await admin(`?diag=${id}`)
	assert.match(page, /Diagnóstico de <a href="\/admin\/pro\?u=ana"><b>@ana<\/b><\/a>/)
	assert.match(page, /POST \/take → 400: Saldo insuficiente/)
	// La ficha junta el diagnóstico con los días, el pago y lo que hizo en el terminal
	const card = await admin('?u=ana&actf=all')
	assert.match(card, /id="actividad"/)
	for (const what of ['📋 Diagnóstico', '💵 Pagó', '📅 Días gratis', '📅 Compra', '🎁 Días gratis', '🧾 Factura', '👁 Terminal']) assert.ok(card.includes(what), what)
	// «Lo que hizo» deja fuera abrir el terminal
	assert.ok(!(await admin('?u=ana')).includes('👁 Terminal'))
})

test('en vivo: el historial del día guarda quién estuvo (primera y última vez, minutos, Pro) y el máximo de cada 10 minutos; nunca qué miraba', async () => {
	const s = setup()
	const { recordLive, cubaDate } = await import('../worker/livehistory.ts')
	const admin = (query: string) =>
		proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now()).then((r) => r.text())
	// 12:00 UTC = 8:00 en Cuba: @ana con dos pestañas y Pro, @leo sin Pro; un minuto después solo @ana
	const t0 = T0
	await recordLive(s.env.DB, [
		{ u: 'Ana', pro: true, subs: ['BANK_CUP'], at: t0, seen: t0 },
		{ u: 'ana', pro: false, subs: [], at: t0, seen: t0 },
		{ u: 'leo', pro: false, subs: ['ETECSA'], at: t0, seen: t0 },
	], t0)
	await recordLive(s.env.DB, [{ u: 'Ana', pro: true, subs: [], at: t0, seen: t0 }], t0 + 60_000)
	assert.deepEqual(s.db.prepare('SELECT accounts, tabs, pro FROM live_slots').all().map((r) => ({ ...r })), [{ accounts: 2, tabs: 3, pro: 1 }])
	assert.deepEqual(s.db.prepare('SELECT account, name, first_at, last_at, minutes, pro FROM live_seen ORDER BY account').all().map((r) => ({ ...r })), [
		{ account: 'ana', name: 'Ana', first_at: t0, last_at: t0 + 60_000, minutes: 2, pro: 1 },
		{ account: 'leo', name: 'leo', first_at: t0, last_at: t0, minutes: 1, pro: 0 },
	])
	// Nada de los mercados que miraban
	assert.doesNotMatch(JSON.stringify(s.db.prepare('SELECT * FROM live_seen').all()), /BANK_CUP|ETECSA/)
	// Ese día en el panel: cuántas, el pico y quién (aquí no hay libro en vivo: «Ahora» dice que no responde)
	const day = cubaDate(t0)
	const page = await admin(`?view=envivo&d=${day}`)
	assert.match(page, /Cuentas hoy<\/span><b class="kpi-v">2</)
	assert.match(page, /Pico a la vez<\/span><b class="kpi-v">2<\/b>[\s\S]*?a las 08:00/)
	assert.match(page, /<a href="\/admin\/pro\?u=Ana"><b>@Ana<\/b><\/a>[\s\S]*?2 min/)
	// Sin radar: ningún tramo naranja
	assert.doesNotMatch(page, /class="rd"/)
	// Un día que no existe o del futuro: hoy
	assert.match(await admin('?view=envivo&d=2099-01-01'), /<h1>En vivo<\/h1>/)
})

test('en vivo: los tramos con el radar encendido se guardan por franjas de 10 min y se pintan en la barra del día', async () => {
	const s = setup()
	const { recordLive, cubaDate, SLOT_MS } = await import('../worker/livehistory.ts')
	const admin = (query: string) =>
		proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now()).then((r) => r.text())
	const t0 = Math.floor(T0 / SLOT_MS) * SLOT_MS
	// @ana: radar en una pestaña (cuenta para la cuenta) durante dos franjas seguidas, luego lo apaga; @leo nunca
	for (const i of [0, 1, 2, 3])
		await recordLive(s.env.DB, [
			{ u: 'ana', pro: true, subs: ['BANK_CUP'], radar: i < 2, at: t0, seen: t0 },
			{ u: 'Ana', pro: true, subs: [], at: t0, seen: t0 },
			{ u: 'leo', pro: false, subs: [], at: t0, seen: t0 },
		], t0 + i * SLOT_MS)
	assert.deepEqual(s.db.prepare('SELECT account, slot FROM live_radar ORDER BY slot').all().map((r) => ({ ...r })), [
		{ account: 'ana', slot: t0 },
		{ account: 'ana', slot: t0 + SLOT_MS },
	])
	const page = await admin(`?view=envivo&d=${cubaDate(t0)}`)
	// Las dos franjas seguidas son un solo tramo, de 20 min
	assert.equal(page.match(/class="rd"/g)?.length, 1)
	assert.match(page, /radar 20 min/)
	assert.match(page, /Radar encendido/)
})

test('avisos de tasa por Telegram: solo con Pro, hasta 5; avisan una vez al cruzar y se rearman al volver con margen; nunca con una tasa vieja', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot' })
	const { checkAlerts } = await import('../worker/ratealerts.ts')
	const rate = (median: number, t = s.now()) => s.db.prepare('INSERT OR REPLACE INTO rates (coin, t, median) VALUES (?, ?, ?)').run('BANK_CUP', Math.floor(t / 600_000) * 600_000, median)
	// Sin Pro, no
	assert.equal((await s.post('/pro/alerts', { print: P1, username: 'ana' })).status, 403)
	await s.trial(P1, 'ana')
	s.db.prepare('INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES (?, ?, ?)').run('qp:ana', 555, s.now())
	rate(1100)
	const add = (b: Record<string, unknown>) => s.post('/pro/alerts/add', { print: P1, username: 'ana', ...b })
	assert.equal((await add({ coin: 'NADA', dir: 'up', price: 1 })).body.error, 'Elige un mercado')
	const r = await add({ coin: 'BANK_CUP', dir: 'up', price: 1150 })
	assert.deepEqual([r.body.alerts.length, r.body.telegram, r.body.rates.BANK_CUP, r.body.max], [1, true, 1100, 5])
	for (let i = 0; i < 4; i++) await add({ coin: 'ETECSA', dir: 'down', price: 500 + i })
	assert.match((await add({ coin: 'BANK_CUP', dir: 'down', price: 1000 })).body.error, /hasta 5 avisos/)
	// Por debajo de 1,150 no avisa; al cruzar, una vez
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	s.tick(600_000)
	rate(1152.3)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 1)
	const msg = s.q.telegram.at(-1)!
	assert.equal(msg.chat_id, 555)
	assert.match(msg.text, /Tasa QvaPay · CUP Transferencia[\s\S]*subió a <b>1,152.30 CUP<\/b>[\s\S]*cuando suba de 1,150.00/)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	// Baja un poco (dentro del margen): sigue sin rearmarse; baja más del 0.5 %: se rearma y avisa al volver a cruzar
	s.tick(600_000)
	rate(1148)
	await checkAlerts(s.env, s.now(), s.q.fetcher)
	rate(1151)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	rate(1140)
	await checkAlerts(s.env, s.now(), s.q.fetcher)
	rate(1155)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 1)
	// La lista dice cuándo avisó
	const list = (await s.post('/pro/alerts', { print: P1, username: 'ana' })).body.alerts
	assert.deepEqual([list[0].armed, list[0].fired_rate], [0, 1155])
	// Con una tasa de hace más de 30 minutos no avisa nada
	const id = list.find((x: { coin: string }) => x.coin === 'ETECSA').id
	s.db.prepare('INSERT OR REPLACE INTO rates (coin, t, median) VALUES (?, ?, ?)').run('ETECSA', s.now() - 3600_000, 400)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	// Quitar uno
	assert.equal((await s.post('/pro/alerts/delete', { print: P1, username: 'ana', id })).body.alerts.length, 4)
	// Sin Pro (se acabaron los días), sus avisos no salen
	s.tick(8 * 86_400_000)
	rate(1300)
	s.db.prepare('UPDATE pro_rate_alerts SET armed = 1').run()
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
})

test('avisos de acciones por Telegram (stock:NVDA): con su precio en QvaPay, el mismo cupo de 5 y un enlace a la acción en el terminal', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot' })
	const { checkAlerts } = await import('../worker/ratealerts.ts')
	await s.trial(P1, 'ana')
	s.db.prepare('INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES (?, ?, ?)').run('qp:ana', 555, s.now())
	s.q.stocks.set('NVDA', 165.11)
	const add = (b: Record<string, unknown>) => s.post('/pro/alerts/add', { print: P1, username: 'ana', ...b })
	// Una que QvaPay no vende, no
	assert.equal((await add({ coin: 'stock:XYZ', dir: 'up', price: 1 })).body.error, 'Elige un mercado')
	assert.equal((await add({ coin: 'stock:NVDA', dir: 'down', price: 0 })).body.error, 'Pon el precio al que quieres el aviso')
	const r = await add({ coin: 'stock:NVDA', dir: 'down', price: 160 })
	assert.deepEqual([r.body.alerts.length, r.body.rates['stock:NVDA']], [1, 165.11])
	// Por encima de 160 no avisa; al bajar de 160, una vez, con el enlace a NVDA
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	s.q.stocks.set('NVDA', 158.4)
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 1)
	const msg = s.q.telegram.at(-1)!
	assert.match(msg.text, /NVDA · NVIDIA[\s\S]*bajó a <b>158.40 USD<\/b> en QvaPay[\s\S]*cuando baje de 160.00/)
	assert.equal(msg.url, 'https://app.terminalp2p.com/#acciones/NVDA')
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	// Sin cotización (QvaPay no responde), ni avisa ni se rearma
	s.q.stocks.delete('NVDA')
	assert.equal(await checkAlerts(s.env, s.now(), s.q.fetcher), 0)
	assert.equal((await s.post('/pro/alerts', { print: P1, username: 'ana' })).body.rates['stock:NVDA'], undefined)
	// Comparten el cupo con los de tasa
	for (let i = 0; i < 4; i++) await add({ coin: 'ETECSA', dir: 'down', price: 500 + i })
	assert.match((await add({ coin: 'stock:TSLA', dir: 'up', price: 400 })).body.error, /hasta 5 avisos/)
})

test('avisos de tus ofertas por Telegram: se activan con Pro y la cuenta confirmada; cada evento del feed, con su texto, solo a quien los activó', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot' })
	const { offerNotice, offerWatchers, sendNotice } = await import('../worker/offeralerts.ts')
	// Sin Pro, no
	assert.equal((await s.post('/pro/alerts/offers', { print: P1, username: 'ana', on: true })).status, 403)
	await s.trial(P1, 'ana')
	// Sin la cookie del relé (no se sabe su uuid de QvaPay), no se activan
	const req = new Request('https://app.terminalp2p.com/pro/alerts/offers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ print: P1, on: true }) })
	const bare = (await proApi(req, new URL(req.url), s.env, s.now(), s.q.fetcher))!
	assert.equal(bare.status, 403)
	const on = await s.post('/pro/alerts/offers', { print: P1, username: 'ana', on: true })
	assert.deepEqual([on.status, on.body.offers, on.body.telegram], [200, true, false])
	// Sin el bot de Telegram conectado, nadie a quien avisar
	assert.equal((await offerWatchers(s.env.DB, s.now())).size, 0)
	s.db.prepare('INSERT INTO pro_telegram (license, chat_id, linked_at) VALUES (?, ?, ?)').run('qp:ana', 555, s.now())
	const w = await offerWatchers(s.env.DB, s.now())
	assert.deepEqual([...w], [['u-ana', 'qp:ana']])

	const now = s.now()
	const at = new Date(now - 5000).toISOString()
	const ev = (event: string, d: Record<string, unknown> = {}) => ({
		event,
		data: { uuid: 'o1', type: 'sell', coin: 'BANK_CUP', amount: '100', receive: '113500', status: 'open', updated_at: at, offer_kind: 'fixed', owner_uuid: 'u-ana', ...d },
	}) as never
	const text = (event: string, d?: Record<string, unknown>, trade: unknown = null) => offerNotice(ev(event, d), trade as never, now)?.text ?? null
	assert.match(text('p2p.applied')!, /Tomaron tu venta<\/b> · CUP Transferencia\n100.00 QUSD a <b>1,135.00 CUP<\/b>[\s\S]*Espera el pago y libera/)
	assert.match(text('p2p.applied', { type: 'buy' })!, /Tomaron tu compra[\s\S]*Te toca pagar/)
	assert.match(text('p2p.paid')!, /Te marcaron pagada tu venta[\s\S]*libera desde el terminal/)
	// Lo que hizo el dueño no se le avisa: marcar pagada su compra o liberar su venta
	assert.equal(text('p2p.paid', { type: 'buy' }), null)
	assert.equal(text('p2p.completed', { status: 'completed' }), null)
	assert.match(text('p2p.completed', { type: 'buy', status: 'completed' })!, /Te liberaron 100.00 QUSD/)
	assert.match(text('p2p.reopened')!, /Tu venta quedó libre otra vez[\s\S]*unos minutos en pausa para que revises la tasa[\s\S]*Sigue publicada/)
	// La pausa y la vuelta al libro no se avisan (la automática ya va en el aviso de arriba; la suya la hizo él)
	assert.equal(text('p2p.paused', { pause: { reason: 'taker_left', until: '2026-10-27T20:10:00.000Z' } }), null)
	assert.equal(text('p2p.resumed'), null)
	assert.equal(text('p2p.created'), null)
	assert.equal(text('p2p.cancelled'), null)
	// Rango: lo que te tomaron y lo que queda; lo que vuelve; sin cambio de lo tomado, nada
	const range = { offer_kind: 'flexible', amount: '300', receive: '340500', available_amount: '250', change: 'taken' }
	assert.match(text('p2p.range_updated', range, { t: now, side: 'ask', ops: 1, usd: 50 })!, /Te tomaron 50.00 QUSD<\/b> de tu venta por rango[\s\S]*Quedan 250.00 QUSD publicados/)
	assert.match(text('p2p.range_closed', { ...range, available_amount: '0' }, { t: now, side: 'ask', ops: 1, usd: 250 })!, /Era lo que quedaba/)
	assert.match(text('p2p.range_updated', { ...range, change: 'returned' }, { t: now, side: 'ask', ops: -1, usd: 50 })!, /Volvieron 50.00 QUSD a tu venta por rango/)
	assert.equal(text('p2p.range_updated', range), null)
	// Un evento viejo (tras un corte del feed) o sin dueño: nada
	assert.equal(text('p2p.applied', { updated_at: new Date(now - 3600_000).toISOString() }), null)
	assert.equal(text('p2p.applied', { owner_uuid: undefined }), null)
	// El mismo evento repetido tiene la misma clave (el libro en vivo lo manda una vez)
	assert.equal(offerNotice(ev('p2p.applied'), null, now)!.key, offerNotice(ev('p2p.applied'), null, now)!.key)

	assert.equal(await sendNotice(s.env, 'qp:ana', text('p2p.applied')!, s.q.fetcher), true)
	const msg = s.q.telegram.at(-1)!
	assert.deepEqual([msg.chat_id, msg.url], [555, 'https://app.terminalp2p.com/#ops'])

	// Se acabaron sus días: ya no le llegan. Y desactivarlos los quita
	s.tick(8 * 86_400_000)
	assert.equal((await offerWatchers(s.env.DB, s.now())).size, 0)
	s.tick(-8 * 86_400_000)
	const off = await s.post('/pro/alerts/offers', { print: P1, username: 'ana', on: false })
	assert.equal(off.body.offers, false)
	assert.equal((await offerWatchers(s.env.DB, s.now())).size, 0)
})

test('cuánto se devuelve (solo por error en el pago): lo pagado menos los días usados a precio de semana, recalculado al aprobarla, y se quitan solo los que no usó', async () => {
	const s = setup()
	const { quoteOf, purchasesLeft } = await import('../worker/pro.ts')
	const D = 86_400_000
	const admin = (fields?: Record<string, string>, query = '') =>
		proAdmin(
			new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
			s.q.fetcher,
		).then((r) => r.text())
	const refundOf = (user: string) => s.db.prepare('SELECT r.id, r.amount, r.status, c.refund_usd FROM pro_refunds r JOIN pro_checkouts c ON c.id = r.checkout WHERE r.license = ?').get(`qp:${user}`) as { id: string; amount: number; status: string; refund_usd: number | null }

	// El cálculo, sobre un libro de días como el que escribe addDays (restar nunca deja la cuenta antes de hoy)
	const book = () => {
		const rows: Parameters<typeof purchasesLeft>[0] = []
		let e: number | null = null
		const self = {
			add(kind: string, days: number, t: number, checkout: string | null = null) {
				const after = days >= 0 ? Math.max(t, e ?? 0) + days * D : e !== null && e > t ? Math.max(t, e + days * D) : (e ?? t)
				rows.push({ license: 'x', kind, days, expires_before: e, expires_after: after, checkout, created_at: t })
				e = after
				return self
			},
			quote: (checkout: string, amount: number, now: number) => quoteOf(amount, purchasesLeft(rows, now).get(checkout)),
		}
		return self
	}
	// Lo pagado menos los días usados, cada uno a lo que vale un día de la semana (1.99 / 7); solo los días completos
	// cuentan como usados; centavos hacia abajo. Nunca más que la parte de sus días sin usar
	const one = (plan: number, at = T0) => book().add('purchase', plan, at, 'a')
	assert.deepEqual(one(7).quote('a', 1.99, T0), { days: 7, used: 0, unused: 7, usd: 1.99 })
	assert.deepEqual(one(7).quote('a', 1.99, T0 + 23 * 3600_000), { days: 7, used: 0, unused: 7, usd: 1.99 })
	assert.deepEqual(one(7).quote('a', 1.99, T0 + 6 * D + 3600_000), { days: 7, used: 6, unused: 1, usd: 0.28 })
	assert.deepEqual(one(30).quote('a', 3.99, T0 + 3 * D), { days: 30, used: 3, unused: 27, usd: 3.13 })
	assert.deepEqual(one(90).quote('a', 9.99, T0 + 6 * D), { days: 90, used: 6, unused: 84, usd: 8.28 })
	// Un paquete largo usado unos días no sale más barato que la semana: 6 días cuestan lo mismo en los tres
	for (const [d, usd] of [[7, 1.99], [30, 3.99], [90, 9.99]]) assert.equal(Math.round((usd - one(d).quote('a', usd, T0 + 6 * D + 3600_000).usd) * 100) / 100, 1.71)
	// Con tantos días usados que valen más que lo pagado, no queda nada (aunque le queden días)
	assert.deepEqual(one(30).quote('a', 3.99, T0 + 15 * D), { days: 30, used: 15, unused: 15, usd: 0 })
	assert.deepEqual(one(90).quote('a', 9.99, T0 + 45 * D), { days: 90, used: 45, unused: 45, usd: 0 })
	// El precio del día usado es el guardado en la compra (si mañana cambia la semana, las compras viejas siguen igual)
	assert.equal(quoteOf(3.99, { days: 30, ms: 27 * D }, 0.2).usd, 3.39)
	assert.equal(quoteOf(3.99, { days: 30, ms: 27 * D }, 0.1).usd, 3.59)
	assert.deepEqual(one(7).quote('a', 1.99, T0 + 9 * D), { days: 7, used: 7, unused: 0, usd: 0 })
	assert.deepEqual(one(7).quote('b', 1.99, T0), { days: 0, used: 0, unused: 0, usd: 0 })
	// Comprada sobre los días gratis: empieza cuando se acaban esos
	const trial = () => book().add('trial', 5, T0).add('purchase', 7, T0 + D, 'a')
	assert.equal(trial().quote('a', 1.99, T0 + 4 * D).usd, 1.99)
	assert.deepEqual(trial().quote('a', 1.99, T0 + 8 * D), { days: 7, used: 3, unused: 4, usd: 1.13 })
	// Días regalados después de comprar van detrás: no alargan la compra
	assert.equal(one(7).add('gift', 3, T0 + D).quote('a', 1.99, T0 + 6 * D + 3600_000).usd, 0.28)
	// Una compra vieja ya gastada y una nueva tras quedarse sin Pro: cada una lo suyo
	const two = () => one(7).add('purchase', 7, T0 + 20 * D, 'b')
	assert.equal(two().quote('a', 1.99, T0 + 21 * D).usd, 0)
	assert.deepEqual(two().quote('b', 1.99, T0 + 21 * D), { days: 7, used: 1, unused: 6, usd: 1.7 })
	// Mezcladas: 30 días y 7 encima. Devolver la de 30 adelanta la de 7, que empieza a gastarse en ese momento
	const mixed = () => book().add('purchase', 30, T0, 'a').add('purchase', 7, T0, 'b')
	assert.equal(mixed().quote('b', 1.99, T0 + 3 * D).usd, 1.99)
	const m1 = mixed()
	assert.deepEqual(m1.quote('a', 3.99, T0 + 3 * D), { days: 30, used: 3, unused: 27, usd: 3.13 })
	m1.add('refund', -27, T0 + 3 * D, 'a')
	assert.deepEqual(m1.quote('b', 1.99, T0 + 6 * D), { days: 7, used: 3, unused: 4, usd: 1.13 })
	assert.equal(m1.quote('a', 3.99, T0 + 6 * D).usd, 0)
	// Al revés: devolver primero la de 7 (sin empezar, entera) no le cambia nada a la de 30
	const m2 = mixed().add('refund', -7, T0 + 3 * D, 'b')
	assert.deepEqual(m2.quote('a', 3.99, T0 + 3 * D), { days: 30, used: 3, unused: 27, usd: 3.13 })
	// Devolver con el día en curso a medias le quita ese día entero: a la de detrás le toca esa media jornada
	const m3 = mixed().add('refund', -24, T0 + 6.5 * D, 'a')
	assert.deepEqual(m3.quote('b', 1.99, T0 + 6.5 * D), { days: 7, used: 0, unused: 7, usd: 1.99 })
	assert.deepEqual(m3.quote('b', 1.99, T0 + 7 * D), { days: 7, used: 1, unused: 6, usd: 1.7 })
	// Días que entraron sin movimiento en el libro (una licencia juntada): van delante, como dice expires_before
	assert.equal(quoteOf(1.99, purchasesLeft([{ license: 'x', kind: 'purchase', days: 7, expires_before: T0 + 10 * D, expires_after: T0 + 17 * D, checkout: 'a', created_at: T0 }], T0 + 12 * D).get('a')).usd, 1.42)

	// El caso que se quiere evitar: compra 7 días y pide la devolución el día 6. Ve lo que le tocaría
	const w = await buy(s, P1, 'week', 'ana')
	s.tick(6 * D + 3600_000)
	assert.match(await admin(undefined, '?u=ana'), /Devolver 0.28 USD/)
	await oldRequest(s, 'ana', w.checkout.id, 'no me convence')
	assert.equal(refundOf('ana').amount, 0.28)
	// El panel la enseña con ese monto; al aprobarla se le quita el día que quedaba (no queda antes de hoy) y se le paga
	assert.match(await admin(), /0.28 USD/)
	assert.match(await admin({ action: 'refund-approve', id: refundOf('ana').id }), /págale <b>0.28 USD<\/b> a <b>@ana<\/b>/)
	assert.equal((await s.post('/pro/status', { print: P1 })).body.pro, false)
	assert.match(await admin({ action: 'refund-pay', id: refundOf('ana').id }), /Devolución pagada: 0.28 USD/)
	assert.deepEqual(s.q.transfers.map((t) => t.amount), [0.28])
	assert.deepEqual({ ...refundOf('ana') }, { id: refundOf('ana').id, amount: 0.28, status: 'transferred', refund_usd: 0.28 })

	// 30 días: la pide a los 3 días (3.13) y la apruebas a los 5: se recalcula con lo usado entonces (5 días, 2.56) y
	// se le quitan esos 25. La que pidió primero lo ve en «Mi cuenta» con su monto
	const m = await buy(s, P2, 'month', 'leo')
	const ends = (await s.post('/pro/status', { print: P2 })).body.expiresAt
	s.tick(3 * D)
	await oldRequest(s, 'leo', m.checkout.id, 'caro')
	assert.equal(refundOf('leo').amount, 3.13)
	s.tick(2 * D)
	assert.match(await admin({ action: 'refund-approve', id: refundOf('leo').id }), /págale <b>2.56 USD<\/b>/)
	assert.equal(refundOf('leo').refund_usd, 2.56)
	assert.equal((await s.post('/pro/status', { print: P2 })).body.pro, false)
	const days = s.db.prepare("SELECT days FROM pro_days WHERE license = 'qp:leo' AND kind = 'refund'").get() as { days: number }
	assert.equal(days.days, -25)
	assert.equal(ends - 25 * D, s.now())
	const acc = (await s.post('/pro/account', { print: P2, username: 'leo' })).body
	assert.deepEqual([acc.purchases[0].refund.status, acc.purchases[0].refund.usd], ['approved', 2.56])

	// Con otros días por delante, quitar solo los no usados no le toca los demás: compra 7 días sobre 30 que ya tenía y
	// devuelve la de 7 (aún sin empezar): entera, y sigue con sus 30
	const P3x = 'c'.repeat(64)
	await buy(s, P3x, 'month', 'eva')
	const before = (await s.post('/pro/status', { print: P3x })).body.expiresAt
	s.tick(26 * D) // le quedan 4: ya puede comprar más
	const w2 = await buy(s, P3x, 'week', 'eva')
	assert.equal(w2.result.expiresAt, before + 7 * D)
	s.tick(D)
	assert.match(await admin(undefined, '?u=eva'), /Devolver 1.99 USD/)
	await admin({ action: 'refund', checkout: w2.checkout.id, note: 'se equivocó' })
	assert.equal((await s.post('/pro/status', { print: P3x })).body.expiresAt, before)
	assert.equal((s.db.prepare('SELECT refund_usd FROM pro_checkouts WHERE id = ?').get(w2.checkout.id) as { refund_usd: number }).refund_usd, 1.99)

	// Mezcladas por la API: 7 días y, en sus últimos 5, 30 más. Devuelve la de 7 al tercer día (1.13, se le quitan los 4
	// que le quedaban) y la de 30 se adelanta: empieza a gastarse ya. Dos días después, de la de 30 ha usado 2 (antes se
	// hubiera devuelto entera)
	const P4x = 'e'.repeat(64)
	const w4 = await buy(s, P4x, 'week', 'ivy')
	s.tick(2 * D)
	const m4 = await buy(s, P4x, 'month', 'ivy')
	s.tick(D)
	await admin({ action: 'refund', checkout: w4.checkout.id, note: 'x' })
	const usdOf = (id: string) => (s.db.prepare('SELECT refund_usd FROM pro_checkouts WHERE id = ?').get(id) as { refund_usd: number }).refund_usd
	assert.equal(usdOf(w4.checkout.id), 1.13)
	s.tick(2 * D)
	assert.match(await admin(undefined, '?u=ivy'), /Devolver 3.42 USD/)
	await admin({ action: 'refund', checkout: m4.checkout.id, note: 'x' })
	assert.equal(usdOf(m4.checkout.id), 3.42)
	assert.equal((await s.post('/pro/status', { print: P4x })).body.pro, false)
	// Cada compra guarda lo que vale su día usado
	assert.equal((s.db.prepare('SELECT day_usd FROM pro_checkouts WHERE id = ?').get(m4.checkout.id) as { day_usd: number }).day_usd, 1.99 / 7)

	// Ya usados todos los días: el panel no ofrece devolverla y no se puede aprobar
	const old = await buy(s, 'd'.repeat(64), 'week', 'max')
	s.tick(8 * D)
	assert.match(await admin(undefined, '?u=max'), /ya usó todos sus días/)
	assert.match(await admin({ action: 'refund', checkout: old.checkout.id, note: 'x' }), /no queda nada que devolver/)
})

test('buzón: el panel escribe a usuarios concretos, a un grupo o a todos; salta en vivo y cada uno ve solo lo suyo', async () => {
	const pings: unknown[] = []
	const LIVE = { idFromName: () => 'book', get: () => ({ fetch: async (_u: string, init?: RequestInit) => (pings.push(JSON.parse(String(init?.body))), Response.json({ sent: 1 })) }) }
	const s = setup({ LIVE } as never)
	const admin = (fields?: Record<string, string>, query = '') =>
		proAdmin(
			new Request(`https://app.terminalp2p.com/admin/pro${query}`, { method: fields ? 'POST' : 'GET', headers: { Origin: 'https://app.terminalp2p.com', Authorization: `Basic ${btoa('x:panel')}` }, body: fields ? new URLSearchParams(fields) : undefined }),
			s.env,
			s.now(),
		).then((r) => r.text())
	const box = async (print: string, username: string) => (await s.post('/pro/inbox', { print, username })).body
	// Sin saber de quién es el token, nada
	assert.equal((await s.post('/pro/inbox', { print: P1 })).status, 403)
	assert.deepEqual(await box(P1, 'ana'), { items: [], unread: 0 })
	// A una cuenta (con @ y mayúsculas da igual): solo ella lo ve, y el libro en vivo avisa solo a su terminal
	assert.match(await admin({ action: 'inbox-send', audience: 'users', to: '@Ana', title: 'Hola', body: 'Prueba Pro', cta: 'pro', cta_label: 'Probar' }), /Mensaje mandado a 1 cuenta: le saltó al momento a 1 terminal abierto/)
	assert.deepEqual(pings.at(-1), { users: ['ana'] })
	let a = await box(P1, 'ana')
	assert.deepEqual([a.unread, a.items[0].title, a.items[0].cta, a.items[0].ctaLabel, a.items[0].kind], [1, 'Hola', 'pro', 'Probar', 'admin'])
	assert.equal((await box(P2, 'leo')).unread, 0)
	// A todos: le llega también a quien aún no existía en ninguna lista
	await admin({ action: 'inbox-send', audience: 'all', title: 'Novedad', body: 'Mercado nuevo' })
	assert.deepEqual(pings.at(-1), { users: null })
	assert.deepEqual((await box(P2, 'leo')).items.map((i: { title: string }) => i.title), ['Novedad'])
	a = await box(P1, 'ana')
	assert.deepEqual([a.unread, a.items.map((i: { title: string }) => i.title)], [2, ['Novedad', 'Hola']])
	// Leer: solo cuenta para quien lo lee
	a = (await s.post('/pro/inbox/read', { print: P1, username: 'ana', ids: a.items.map((i: { id: number }) => i.id) })).body
	assert.equal(a.unread, 0)
	assert.equal((await box(P2, 'leo')).unread, 1)
	// El botón solo abre Pro o una dirección https; sin texto no se manda
	assert.match(await admin({ action: 'inbox-send', audience: 'all', title: 'x', body: 'y', cta: 'javascript:alert(1)' }), /solo puede abrir Pro/)
	assert.match(await admin({ action: 'inbox-send', audience: 'all', title: '', body: 'y' }), /Falta el título/)
	// Un grupo: los que usan mucho el terminal sin haber probado Pro (se resuelve al mandar)
	for (let i = 0; i < 3; i++) s.db.prepare('INSERT INTO live_seen (day, account, name, first_at, last_at, minutes, pro) VALUES (?, ?, ?, ?, ?, ?, 0)').run(new Date(s.now() - 4 * 3600_000 - i * 86_400_000).toISOString().slice(0, 10), 'eva', 'eva', s.now(), s.now(), 200)
	assert.match(await admin(undefined, '?view=buzon'), /Usan mucho el terminal y nunca probaron Pro \(1\)/)
	assert.match(await admin({ action: 'inbox-send', audience: 'seg:heavy', title: 'Te invitamos', body: '7 días gratis' }), /a 1 cuenta/)
	assert.deepEqual((await box(P3, 'eva')).items.map((i: { title: string }) => i.title), ['Te invitamos', 'Novedad'])
	assert.match(await admin({ action: 'inbox-send', audience: 'seg:trial', title: 'x', body: 'y' }), /Nadie en/)
	// El panel lo lista con cuántos lo leyeron, y se puede retirar
	const page = await admin(undefined, '?view=buzon')
	assert.match(page, /Te invitamos/)
	const id = (s.db.prepare("SELECT id FROM inbox WHERE title = 'Novedad'").get() as { id: number }).id
	assert.match(await admin({ action: 'inbox-retire', id: String(id) }), /Mensaje retirado/)
	assert.deepEqual((await box(P2, 'leo')).items, [])
	// Caduca a los 30 días y se borra
	s.tick(31 * 86_400_000)
	const { cleanupInbox } = await import('../worker/inbox.ts')
	await cleanupInbox(s.env.DB, s.now())
	assert.deepEqual([s.db.prepare('SELECT COUNT(*) AS n FROM inbox').get()?.n, s.db.prepare('SELECT COUNT(*) AS n FROM inbox_to').get()?.n, s.db.prepare('SELECT COUNT(*) AS n FROM inbox_read').get()?.n], [0, 0, 0])
})

test('buzón: el fin de los días de Pro llega también al buzón, aunque no tenga Telegram ni avisos al móvil, una vez', async () => {
	const { expiryReminders } = await import('../worker/userbot.ts')
	const s = setup()
	await s.trial(P1, 'ana')
	s.tick(5 * 86_400_000) // le quedan 2 días
	await expiryReminders(s.env as never, s.now())
	await expiryReminders(s.env as never, s.now())
	const a = (await s.post('/pro/inbox', { print: P1, username: 'ana' })).body
	assert.deepEqual(a.items.map((i: { kind: string; title: string; cta: string; ctaLabel: string }) => [i.kind, i.title, i.cta, i.ctaLabel]), [['system', 'A tus días gratis de Pro les quedan 2 días', 'pro', 'Comprar días']])
})

test('buzón: cada uno borra de su buzón (uno o todos) sin tocar el de los demás', async () => {
	const s = setup()
	const { sendInbox } = await import('../worker/inbox.ts')
	await sendInbox(s.env as never, { to: 'all', title: 'Para todos', body: 'a' }, s.now())
	await sendInbox(s.env as never, { to: ['ana'], title: 'Para ana', body: 'b' }, s.now())
	const box = async (print: string, username: string) => (await s.post('/pro/inbox', { print, username })).body
	const ids = (await box(P1, 'ana')).items.map((i: { id: number }) => i.id)
	const forAll = ids[1]
	const forAna = ids[0]
	// Leo no puede borrar el de ana (no es suyo): no pasa nada
	await s.post('/pro/inbox/hide', { print: P2, username: 'leo', ids: [forAna] })
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM inbox_read').get()?.n, 0)
	// Ana borra el de todos: a ella no le sale (y cuenta como leído); a leo sí
	const a = (await s.post('/pro/inbox/hide', { print: P1, username: 'ana', ids: [forAll] })).body
	assert.deepEqual([a.items.map((i: { title: string }) => i.title), a.unread], [['Para ana'], 1])
	assert.deepEqual((await box(P2, 'leo')).items.map((i: { title: string }) => i.title), ['Para todos'])
	// Leo tampoco puede marcar como leído el de ana, ni uno que aún no existe
	await s.post('/pro/inbox/read', { print: P2, username: 'leo', ids: [forAna, 999] })
	assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM inbox_read WHERE account = 'leo'").get()?.n, 0)
	// Leer y luego borrar también vale; borrar todos deja el buzón vacío
	await s.post('/pro/inbox/read', { print: P1, username: 'ana', ids: [forAna] })
	assert.deepEqual((await s.post('/pro/inbox/hide', { print: P1, username: 'ana', ids: [forAna] })).body, { items: [], unread: 0 })
})

test('buzón: con aviso al móvil a más de 100 cuentas (D1 no deja más de 100 valores por consulta), llega a todos sus móviles', async () => {
	const { newVapidJwk, b64u } = await import('../worker/webpush.ts')
	const { sendInbox } = await import('../worker/inbox.ts')
	const s = setup({ VAPID_PRIVATE_JWK: JSON.stringify(await newVapidJwk()) } as Partial<ProEnv>)
	const to = Array.from({ length: 130 }, (_, i) => `u${i}`)
	// Móviles de u5 y de u120 (en el segundo trozo); el de u120 con dos cuentas que también reciben: un solo aviso
	for (const [endpoint, owner, username] of [['https://fcm.googleapis.com/fcm/send/a', 'uuid-5', 'U5'], ['https://fcm.googleapis.com/fcm/send/b', 'uuid-120', 'u120'], ['https://fcm.googleapis.com/fcm/send/c', 'uuid-120', 'u7']]) {
		const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair
		const p256dh = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey)))
		s.db.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, owner, username, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(endpoint, p256dh, b64u(crypto.getRandomValues(new Uint8Array(16))), owner, username, s.now())
	}
	const pushes: string[] = []
	const f = (async (url: string, init?: RequestInit) => (url.startsWith('https://fcm.googleapis.com/') ? (pushes.push(url), new Response(null, { status: 201 })) : s.q.fetcher(url, init))) as typeof fetch
	const r = await sendInbox(s.env as never, { to, title: 'Novedad', body: 'x', push: true }, s.now(), f)
	assert.deepEqual([r.recipients, r.pushed], [130, 3])
	assert.deepEqual(pushes.sort(), ['https://fcm.googleapis.com/fcm/send/a', 'https://fcm.googleapis.com/fcm/send/b', 'https://fcm.googleapis.com/fcm/send/c'])
})

test('tiempo a la vista: una pestaña en segundo plano (sin mercados) cuenta como conectada pero no como uso', async () => {
	const { recordLive } = await import('../worker/livehistory.ts')
	const { heavyUse } = await import('../worker/pro.ts')
	const s = setup()
	const c = (u: string, subs: string[]) => ({ u, pro: false, subs, at: s.now(), seen: s.now() })
	// ana: una pestaña a la vista y otra en segundo plano (cuenta a la vista); leo: solo en segundo plano
	for (let i = 0; i < 3; i++) await recordLive(s.env.DB, [c('Ana', ['BANK_CUP']), c('ana', []), c('leo', [])], s.now() + i * 60_000)
	const rows = s.db.prepare('SELECT account, minutes, active FROM live_seen ORDER BY account').all().map((r) => ({ ...r }))
	assert.deepEqual(rows, [
		{ account: 'ana', minutes: 3, active: 3 },
		{ account: 'leo', minutes: 3, active: 0 },
	])
	// Un día de antes de contarlo (active NULL) vale lo que estuvo abierto; uno contado, solo lo que estuvo a la vista
	const day = (i: number) => new Date(s.now() - 4 * 3600_000 - i * 86_400_000).toISOString().slice(0, 10)
	for (const i of [1, 2, 3]) s.db.prepare('INSERT INTO live_seen (day, account, name, first_at, last_at, minutes, active, pro) VALUES (?, ?, ?, ?, ?, ?, ?, 0)').run(day(i), 'leo', 'leo', s.now(), s.now(), 600, 0)
	assert.equal(await heavyUse(s.env.DB, 'leo', s.now()), null)
	for (const i of [1, 2, 3]) s.db.prepare('INSERT INTO live_seen (day, account, name, first_at, last_at, minutes, active, pro) VALUES (?, ?, ?, ?, ?, ?, NULL, 0)').run(day(i), 'eva', 'eva', s.now(), s.now(), 120)
	assert.deepEqual(await heavyUse(s.env.DB, 'eva', s.now()), { days: 3, hours: 6 })
})

test('el mes del panel empieza a las 00:00 de Cuba, no de UTC', async () => {
	const { cubaMonthStart } = await import('../worker/pro.ts')
	// 30 nov 2026 a las 21:00 de Cuba (1 dic 01:00 UTC): sigue siendo noviembre
	assert.equal(new Date(cubaMonthStart(Date.parse('2026-12-01T01:00:00Z'))).toISOString(), '2026-11-01T04:00:00.000Z')
	assert.equal(new Date(cubaMonthStart(Date.parse('2026-12-01T04:30:00Z'))).toISOString(), '2026-12-01T04:00:00.000Z')
	// En invierno (desde nov 2027), UTC-5
	assert.equal(new Date(cubaMonthStart(Date.parse('2027-12-15T12:00:00Z'))).toISOString(), '2027-12-01T05:00:00.000Z')
})

// Lo que pide una huella sin la cuenta confirmada por QvaPay en ese navegador (cookie tpw)
async function bare(s: ReturnType<typeof setup>, path: string, body: Record<string, unknown>, cookie?: string) {
	const req = new Request(`https://app.terminalp2p.com${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) })
	const res = (await proApi(req, new URL(req.url), s.env, s.now(), s.q.fetcher))!
	return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

test('la huella sola no basta: sin la cuenta confirmada no da licencia, ni la cuenta, ni sus avisos ni su Telegram', async () => {
	const s = setup({ TELEGRAM_BOT_TOKEN: 'bot' })
	await buy(s)
	// Quien se queda con la huella (p. ej. el siguiente en ese navegador tras desconectar), sin la cookie
	const st = await bare(s, '/pro/status', { print: P1 })
	assert.equal(st.body.pro, false)
	assert.equal('license' in st.body, false)
	for (const path of ['/pro/account', '/pro/telegram/link', '/pro/telegram/unlink', '/pro/alerts', '/pro/alerts/add', '/pro/alerts/delete', '/pro/alerts/offers', '/pro/radar/alert']) {
		const r = await bare(s, path, { print: P1, coin: 'BANK_CUP', dir: 'up', price: 1, id: 1, on: false })
		assert.deepEqual([path, r.status, r.body.code], [path, 403, 'TP_WHO'])
	}
	// Ni pasando la huella a otra suya con /pro/rotate
	assert.equal('license' in (await bare(s, '/pro/rotate', { from: P2, to: P1 })).body, false)
	// Con su cuenta confirmada, todo sigue igual
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.pro, true)
	assert.equal(((await s.post('/pro/account', { print: P1 })).body.account as { username: string }).username, 'ana')
})

test('una cuenta bloqueada no saca licencias por /pro/rotate ni al mirar una factura pagada', async () => {
	const s = setup()
	const { checkout } = await buy(s)
	assert.equal((await s.status(checkout.id)).body.pro, true)
	await setBlock(s.env.DB, 'ana', 'blocked', 'estafa', null, s.now())
	const paid = (await s.status(checkout.id)).body
	assert.deepEqual([paid.status, paid.pro, paid.blocked, 'license' in paid], ['paid', false, true, false])
	const rot = (await s.post('/pro/rotate', { from: P2, to: P1, print: P1, username: 'ana' })).body
	assert.deepEqual([rot.pro, rot.blocked, 'license' in rot], [false, true, false])
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.blocked, true)
})

test('la licencia queda atada al uuid de QvaPay: otra cuenta con el mismo usuario no la usa', async () => {
	const s = setup()
	await buy(s)
	assert.equal((await s.post('/pro/status', { print: P1, username: 'ana' })).body.pro, true)
	assert.equal(s.db.prepare("SELECT qp_uuid FROM pro_licenses WHERE uuid = 'qp:ana'").get()?.qp_uuid, 'u-ana')
	// Otra cuenta de QvaPay (otro uuid) que un día tiene el usuario «ana»
	const other = `tpw=${await whoToken(P2, 'u-otra-cuenta', 'ana', 'clave', s.now())}`
	assert.equal((await bare(s, '/pro/status', { print: P2 }, other)).body.pro, false)
	assert.equal((await bare(s, '/pro/account', { print: P2 }, other)).body.code, 'TP_WHO')
	assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pro_prints WHERE print = ?').get(P2)?.n, 0)
	// La de verdad sigue con su Pro
	assert.equal((await s.post('/pro/status', { print: P3, username: 'ana' })).body.pro, true)
})

test('panel: un usuario de QvaPay dentro de un confirm(…) no puede cerrar la cadena de JS', () => {
	const evil = "x');alert(1);//\\"
	const out = jsAttr(evil)
	// Ni comillas ni lo que cierra el atributo; la barra solo como inicio de \\uXXXX
	assert.doesNotMatch(out, /['"<>&]/)
	assert.doesNotMatch(out.replace(/\\u[0-9a-f]{4}/g, ''), /\\/)
	// Lo que ve el operador al confirmar es el mismo texto
	assert.equal(JSON.parse(`"${out}"`), evil)
	assert.equal(jsAttr('ana_99.x-y'), 'ana_99.x-y')
})

test('aviso de pago sin firma: una factura pendiente se consulta a QvaPay como mucho cada 15 s, y una vieja o pagada no', async () => {
	const s = setup()
	const c = await s.post('/pro/checkout', { print: P1, plan: 'month', username: 'ana' })
	const asks = () => s.q.calls.filter((u) => u.startsWith('/v2/transactions/')).length
	const before = asks()
	for (let i = 0; i < 5; i++) await s.post('/api/pro/webhook', { remote_id: c.body.id })
	assert.equal(asks(), before + 1)
	s.tick(15_000)
	await s.post('/api/pro/webhook', { remote_id: c.body.id })
	assert.equal(asks(), before + 2)
	// Pasado un día ya no se mira desde aquí
	s.tick(86_400_000)
	await s.post('/api/pro/webhook', { remote_id: c.body.id })
	assert.equal(asks(), before + 2)
})

test('panel: el CSV no deja que un texto de fuera se abra como fórmula; los números quedan igual', async () => {
	const s = setup()
	await buy(s)
	s.db.prepare("UPDATE pro_checkouts SET payer = '=HYPERLINK(\"https://x\",\"y\")'").run()
	const csv = await (await proAdmin(new Request('https://app.terminalp2p.com/admin/pro?export=pagos', { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now())).text()
	const row = csv.split('\n')[1]
	assert.match(row, /,"'=HYPERLINK\(""https:\/\/x"",""y""\)",/)
	assert.match(row, /,3\.99,/)
})

test('topes por IP: IPv4 tal cual, IPv6 por su red /64', () => {
	const ip = (v?: string) => clientIp(new Request('https://x/', { headers: v ? { 'cf-connecting-ip': v } : {} }))
	assert.equal(ip('152.206.1.2'), '152.206.1.2')
	assert.equal(ip('2001:0db8:0a0b:12f0:0000:0000:0000:0001'), '2001:db8:a0b:12f0::/64')
	// Toda la /64 cuenta como una
	assert.equal(ip('2001:db8:a0b:12f0::1'), ip('2001:db8:a0b:12f0:ffff:1:2:3'))
	assert.equal(ip('2001:db8::1'), '2001:db8:0:0::/64')
	assert.equal(ip('::1'), '0:0:0:0::/64')
	assert.equal(ip(), 'sin-ip')
})

test('admin → Avisos: quién tiene SMS o correo y cuántos avisos salen por canal y día', async () => {
	const s = setup()
	const admin = (query: string) =>
		proAdmin(new Request(`https://app.terminalp2p.com/admin/pro${query}`, { headers: { Authorization: `Basic ${btoa('x:panel')}` } }), s.env, s.now()).then((r) => r.text())
	const { countNotify } = await import('../worker/notifystats.ts')
	assert.match(await admin('?view=avisos'), /Todavía no ha salido ningún aviso/)
	await s.trial(P1, 'ana')
	s.db.prepare("INSERT INTO pro_sms (license, phone, verified_at, sent) VALUES ('qp:ana', '+5351234567', ?, 1)").run(s.now())
	s.db.prepare("INSERT INTO pro_mail (license, email, verified_at, sent) VALUES ('qp:ana', 'ana@gmail.com', ?, 1)").run(s.now())
	await countNotify(s.env.DB, 'sms', 'radar', true, s.now())
	await countNotify(s.env.DB, 'sms', 'radar', false, s.now())
	await countNotify(s.env.DB, 'mail', 'offers', true, s.now())
	const page = await admin('?view=avisos')
	assert.match(page, /SMS · Radar tomó/)
	assert.match(page, /<td>1 <span class="ask">\(1 fallaron\)<\/span><\/td>/)
	assert.match(page, /Correo · Tus ofertas/)
	assert.match(page, /@ana/)
	// El número y el correo nunca se enseñan en el panel
	assert.ok(!page.includes('5351234567') && !page.includes('ana@gmail.com'))
})
