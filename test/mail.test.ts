import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { cleanEmail, fromTelegram, MAIL_CODES_DAILY, mailState, mailUser, maskEmail, removeMail, sendMailCode, verifyMailCode, type MailEnv } from '../worker/mail.ts'
import { radarMailSubject, radarText } from '../worker/userbot.ts'

function memD1() {
	const db = new DatabaseSync(':memory:')
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	return { prepare: (sql: string) => stmt(sql), batch: async (ss: { run: () => Promise<unknown> }[]) => { for (const x of ss) await x.run() } }
}

// Envío de correos de mentira: guarda lo que se manda
function fakeMail() {
	const sent: { to: string; subject: string; text: string; html: string }[] = []
	return { sent, EMAIL: { send: async (m: { to: string; subject: string; text: string; html: string }) => (sent.push(m), { messageId: 'x' }) } }
}
const T = Date.parse('2026-11-25T20:00:00Z')
const L = 'qp:ana'
const codeOf = (s: { subject: string }) => /(\d{6})$/.exec(s.subject)![1]

test('correo: se limpia, se tapa al enseñarlo y el aviso de Telegram pasa a HTML y texto', () => {
	assert.equal(cleanEmail('  Ana.Perez@Gmail.com '), 'ana.perez@gmail.com')
	assert.equal(cleanEmail('ana@gmail'), null)
	assert.equal(cleanEmail('no es correo'), null)
	assert.equal(maskEmail('osmelyf@gmail.com'), 'os•••@gmail.com')
	assert.equal(maskEmail('a@x.co'), 'a•••@x.co')
	const b = fromTelegram('⚡ <b>Hola</b>\n\nPaga <b>5,000 CUP</b> a <a href="x">@pepe</a>')
	assert.equal(b.text, '⚡ Hola\n\nPaga 5,000 CUP a @pepe')
	assert.ok(b.html.includes('<b>5,000 CUP</b>') && !b.html.includes('<a '))
	const hit = { kind: 'taken' as const, offer: 'o', coin: 'ETECSA', side: 'buy' as const, price: 265, usd: 18.86, peer: 'skymind', limit: 281, pay: 5000, payBy: T }
	assert.equal(radarMailSubject(hit), '⚡ Radar: tomé una oferta por ti · paga antes de las 04:00 p. m.')
	assert.ok(fromTelegram(radarText(hit)).text.includes('Págale 5,000 CUP'))
})

test('correo: pide el código, lo verifica, manda avisos solo al verificado y lo quita', async () => {
	const m = fakeMail()
	const env: MailEnv = { DB: memD1() as never, MAIL_ON: '1', EMAIL: m.EMAIL }
	assert.equal(await mailUser(env, L, 'a', 'b', T), false) // sin correo, nada
	assert.equal(await sendMailCode(env, L, 'malo', T), 'Ese correo no parece válido')
	assert.equal(await sendMailCode(env, L, 'Ana@Gmail.com', T), null)
	assert.equal(m.sent[0].to, 'ana@gmail.com')
	assert.deepEqual(await mailState(env.DB, L, T + 59_500), { email: null, pending: 'an•••@gmail.com', retryIn: 1 })
	assert.equal(await sendMailCode(env, L, 'ana@gmail.com', T + 1000), 'Espera un minuto antes de pedir otro código')
	const code = codeOf(m.sent[0])
	const wrong = code === '000000' ? '111111' : '000000'
	assert.equal(await verifyMailCode(env, L, wrong, T + 5000), 'Código incorrecto. Te quedan 4 intentos')
	assert.equal(await verifyMailCode(env, L, code, T + 6000), null)
	assert.deepEqual(await mailState(env.DB, L, T + 60_000), { email: 'an•••@gmail.com', pending: null, retryIn: 0 })
	assert.equal(await mailUser(env, L, 'Asunto', '<b>Hola</b>', T + 7000, { text: 'Abrir', url: 'https://app.terminalp2p.com' }), true)
	assert.equal(m.sent[1].subject, 'Asunto')
	assert.ok(m.sent[1].text.includes('Abrir: https://app.terminalp2p.com'))
	await removeMail(env.DB, L)
	assert.equal(await mailUser(env, L, 'a', 'b', T + 8000), false)
})

test('correo: el código caduca, se agota con 5 fallos y hay tope al día', async () => {
	const m = fakeMail()
	const env: MailEnv = { DB: memD1() as never, MAIL_ON: '1', EMAIL: m.EMAIL }
	await sendMailCode(env, L, 'ana@gmail.com', T)
	assert.equal(await verifyMailCode(env, L, codeOf(m.sent[0]), T + 16 * 60_000), 'Ese código ya no vale: pide otro')
	await sendMailCode(env, L, 'ana@gmail.com', T + 20 * 60_000)
	const code = codeOf(m.sent[1])
	const wrong = code === '000000' ? '111111' : '000000'
	for (let i = 0; i < 5; i++) await verifyMailCode(env, L, wrong, T + 21 * 60_000)
	assert.equal(await verifyMailCode(env, L, code, T + 21 * 60_000), 'Ese código ya no vale: pide otro')
	// Apagado o sin envío conectado: no hace nada
	assert.equal(await sendMailCode({ ...env, MAIL_ON: undefined }, L, 'ana@gmail.com', T + 30 * 60_000), 'Los avisos por correo no están disponibles ahora mismo')
	// Tope de códigos al día (ya van 2): para no mandar correos a direcciones ajenas
	for (let i = 2; i < MAIL_CODES_DAILY; i++) assert.equal(await sendMailCode(env, L, `x${i}@gmail.com`, T + 40 * 60_000 + i * 61_000), null)
	assert.equal(await sendMailCode(env, L, 'y@gmail.com', T + 90 * 60_000), 'Hoy ya pediste muchos códigos: prueba mañana')
	// Al otro día, vuelve
	assert.equal(await sendMailCode(env, L, 'y@gmail.com', T + 86_400_000), null)
})

test('correo: los avisos de tus ofertas van por el canal que elija (Telegram, correo o los dos)', async () => {
	const { offerChannels, offerWatchers, setOfferAlerts, deliverNotice } = await import('../worker/offeralerts.ts')
	const m = fakeMail()
	const DB = memD1() as never as MailEnv['DB']
	const env = { DB, MAIL_ON: '1', EMAIL: m.EMAIL, STAGING: '1' } as never
	await DB.prepare("INSERT INTO pro_licenses (uuid, username, plan, expires_at, created_at) VALUES ('qp:ana', 'ana', 'week', ?, ?)").bind(T + 86_400_000, T).run().catch(() => {})
	// Solo por correo: cuenta como quien lo tiene activado aunque no tenga Telegram
	await setOfferAlerts(DB, L, 'U-ANA', true, T, 'mail')
	assert.deepEqual(await offerChannels(DB, L), { tg: false, mail: true, ntfy: false })
	// Sin correo verificado no sale nada; con él, el asunto es la primera línea
	await sendMailCode(env, L, 'ana@gmail.com', T)
	await verifyMailCode(env, L, codeOf(m.sent[0]), T)
	await deliverNotice(env, L, '🤝 <b>Tomaron tu venta</b> · CUP Transferencia\n100.00 QUSD', T)
	assert.equal(m.sent.at(-1)!.subject, '🤝 Tomaron tu venta · CUP Transferencia')
	assert.ok(m.sent.at(-1)!.text.includes('Abrir mis operaciones: https://app.staging.terminalp2p.com/#ops'))
	// Encender Telegram no apaga el correo; apagar los dos borra la fila
	await setOfferAlerts(DB, L, '', true, T, 'tg')
	assert.deepEqual(await offerChannels(DB, L), { tg: true, mail: true, ntfy: false })
	await setOfferAlerts(DB, L, '', false, T, 'mail')
	await setOfferAlerts(DB, L, '', false, T, 'tg')
	assert.deepEqual(await offerChannels(DB, L), { tg: false, mail: false, ntfy: false })
	assert.equal((await offerWatchers(DB, T)).size, 0)
})
