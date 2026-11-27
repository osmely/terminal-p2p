// Avisos por correo (Cloudflare Email Sending, dominio terminalp2p.com): el correo de cada cuenta Pro, verificado con un
// código que le mandamos, para los avisos urgentes del radar (tomó una oferta: hay que pagar a tiempo). Con tope por
// cuenta y día para que nadie lo use para mandar correos a otros
import { cubaDate } from './livehistory.ts'
import type { D1 } from './rates.ts'
import { countNotify, type NotifyKind } from './notifystats.ts'

export interface MailBinding {
	send(m: { to: string; from: { email: string; name: string }; subject: string; text: string; html: string }): Promise<{ messageId?: string }>
}
export interface MailEnv {
	DB: D1
	EMAIL?: MailBinding
	MAIL_ON?: string
}

const FROM = { email: 'avisos@terminalp2p.com', name: 'Terminal P2P' }
// Correos por cuenta y día (códigos y avisos juntos)
export const MAIL_DAILY = 50
// Códigos al día: pocos, para que nadie use el terminal para mandar correos a direcciones ajenas
export const MAIL_CODES_DAILY = 5
// Entre un código y el siguiente
const CODE_GAP_MS = 60_000
// Lo que vale un código
const CODE_TTL_MS = 15 * 60_000
const MAX_TRIES = 5

// Encendido solo donde MAIL_ON = 1 y con el envío de correos conectado: así se prueba en staging sin que salga en producción
export const mailOn = (env: Partial<MailEnv>) => env.MAIL_ON === '1' && !!env.EMAIL

export function cleanEmail(v: unknown): string | null {
	const e = String(v ?? '').trim().toLowerCase()
	return e.length <= 120 && /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(e) ? e : null
}
// Para enseñarlo sin el correo entero: os•••@gmail.com
export const maskEmail = (e: string) => {
	const [u, d] = e.split('@')
	return `${u.slice(0, Math.min(2, u.length - 1) || 1)}•••@${d}`
}

interface Row {
	email: string | null
	verified_at: number | null
	pending: string | null
	hash: string | null
	tries: number
	sent_at: number | null
	day: string | null
	sent: number
	codes: number
}
const rowOf = (db: D1, license: string) => db.prepare('SELECT email, verified_at, pending, hash, tries, sent_at, day, sent, codes FROM pro_mail WHERE license = ?').bind(license).first<Row>()

// Lo que ve «Mi cuenta» (y en cuántos segundos puede pedir otro código): el correo verificado (tapado) y si hay uno esperando su código
export async function mailState(db: D1, license: string, now = Date.now()) {
	// Sin la tabla (aún sin migrar) o si falla, como si no tuviera correo
	const r = await rowOf(db, license).catch(() => null)
	return { email: r?.email ? maskEmail(r.email) : null, pending: r?.pending ? maskEmail(r.pending) : null, retryIn: r?.sent_at ? Math.max(0, Math.ceil((r.sent_at + CODE_GAP_MS - now) / 1000)) : 0 }
}

// Cuenta un correo de hoy si queda tope (true) o dice que no (false)
async function spend(db: D1, license: string, now: number) {
	const day = cubaDate(now)
	const r = await db
		.prepare(
			`INSERT INTO pro_mail (license, day, sent) VALUES (?1, ?2, 1)
			 ON CONFLICT (license) DO UPDATE SET day = ?2, sent = CASE WHEN day = ?2 THEN sent + 1 ELSE 1 END
			 WHERE pro_mail.day IS NOT ?2 OR pro_mail.sent < ?3`,
		)
		.bind(license, day, MAIL_DAILY)
		.run()
	return !!r.meta?.changes
}

async function codeHash(license: string, email: string, code: string) {
	const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${license}|${email}|${code}`))
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const newCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
// El cuerpo del correo: el mismo texto con negritas, en una caja sencilla que se lee bien en el móvil
const page = (html: string, link?: { text: string; url: string }) =>
	`<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:16px;line-height:1.5;color:#111;max-width:520px">${html}${
		link ? `<p style="margin-top:24px"><a href="${esc(link.url)}" style="background:#2f6fed;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">${esc(link.text)}</a></p>` : ''
	}<p style="margin-top:28px;font-size:13px;color:#777">Terminal P2P · Quitas los avisos por correo en «Mi cuenta» → ★ Avisos.</p></div>`
// Texto con <b> y saltos de línea (como los avisos de Telegram) a correo: HTML y texto plano
export const fromTelegram = (s: string) => ({
	html: s
		.split('\n')
		.map((l) => (l ? `<p style="margin:0 0 8px">${l.replace(/<(?!\/?b>)[^>]*>/g, '')}</p>` : ''))
		.join(''),
	text: s.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
})

async function deliver(env: MailEnv, to: string, subject: string, text: string, html: string) {
	await env.EMAIL!.send({ to, from: FROM, subject, text, html })
}

// Manda el código de verificación al correo que puso. null si salió; si no, el porqué para enseñarlo
export async function sendMailCode(env: MailEnv, license: string, raw: unknown, now: number): Promise<string | null> {
	if (!mailOn(env)) return 'Los avisos por correo no están disponibles ahora mismo'
	const email = cleanEmail(raw)
	if (!email) return 'Ese correo no parece válido'
	const r = await rowOf(env.DB, license)
	if (r?.email === email) return 'Ese correo ya está verificado'
	if (r?.sent_at && now - r.sent_at < CODE_GAP_MS) return `Puedes pedir otro código en ${Math.ceil((r.sent_at + CODE_GAP_MS - now) / 1000)} s`
	const codes = r?.day === cubaDate(now) ? r.codes : 0
	if (codes >= MAIL_CODES_DAILY) return 'Hoy ya pediste muchos códigos: prueba mañana'
	if (!(await spend(env.DB, license, now))) return 'Hoy ya se mandaron muchos correos a tu cuenta: prueba mañana'
	const code = newCode()
	try {
		await deliver(
			env,
			email,
			`Tu código del Terminal P2P: ${code}`,
			`Tu código para recibir los avisos del Terminal P2P en este correo es ${code}. Vale 15 minutos. Si no lo pediste, ignora este correo.`,
			page(`<p>Tu código para recibir los avisos del Terminal P2P en este correo:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:12px 0">${code}</p><p style="color:#555">Vale 15 minutos. Si no lo pediste, ignora este correo.</p>`),
		)
	} catch (err) {
		await countNotify(env.DB, 'mail', 'code', false, now)
		console.error(`correo: no se mandó el código: ${(err as { code?: string }).code ?? ''} ${(err as Error).message}`)
		return 'No pudimos mandar el correo ahora mismo. Prueba más tarde'
	}
	await countNotify(env.DB, 'mail', 'code', true, now)
	await env.DB.prepare('UPDATE pro_mail SET pending = ?, hash = ?, tries = 0, sent_at = ?, codes = ? WHERE license = ?').bind(email, await codeHash(license, email, code), now, codes + 1, license).run()
	return null
}

// Comprueba el código que escribió: si vale, ese correo queda verificado (y es al que van los avisos)
export async function verifyMailCode(env: MailEnv, license: string, raw: unknown, now: number): Promise<string | null> {
	if (!mailOn(env)) return 'Los avisos por correo no están disponibles ahora mismo'
	const code = String(raw ?? '').replace(/\D/g, '')
	if (code.length !== 6) return 'Escribe el código de 6 cifras que te llegó por correo'
	const r = await rowOf(env.DB, license)
	if (!r?.pending || !r.hash) return 'Primero pide el código'
	if (!r.sent_at || now - r.sent_at > CODE_TTL_MS || r.tries >= MAX_TRIES) return 'Ese código ya no vale: pide otro'
	if ((await codeHash(license, r.pending, code)) !== r.hash) {
		await env.DB.prepare('UPDATE pro_mail SET tries = tries + 1 WHERE license = ?').bind(license).run()
		const left = MAX_TRIES - r.tries - 1
		return left > 0 ? `Código incorrecto. Te quedan ${left} ${left === 1 ? 'intento' : 'intentos'}` : 'Ese código ya no vale: pide otro'
	}
	await env.DB.prepare('UPDATE pro_mail SET email = pending, verified_at = ?, pending = NULL, hash = NULL, tries = 0 WHERE license = ?').bind(now, license).run()
	await countNotify(env.DB, 'mail', 'verified', true, now)
	return null
}

export const removeMail = (db: D1, license: string) => db.prepare('DELETE FROM pro_mail WHERE license = ?').bind(license).run()

// Un aviso al correo verificado de la cuenta (si tiene y queda tope hoy). body: texto como los de Telegram (<b> y \n)
export async function mailUser(env: Partial<MailEnv> & { DB: D1 }, license: string, subject: string, body: string, now: number, link?: { text: string; url: string }, kind: NotifyKind = 'radar'): Promise<boolean> {
	if (!mailOn(env)) return false
	try {
		const r = await rowOf(env.DB, license)
		if (!r?.email) return false
		if (!(await spend(env.DB, license, now))) return false
		const b = fromTelegram(body)
		await deliver(env as MailEnv, r.email, subject, `${b.text}${link ? `\n\n${link.text}: ${link.url}` : ''}`, page(b.html, link))
		await countNotify(env.DB, 'mail', kind, true, now)
		return true
	} catch (err) {
		await countNotify(env.DB, 'mail', kind, false, now)
		console.error(`correo: no se mandó un aviso: ${(err as { code?: string }).code ?? ''} ${(err as Error).message}`)
		return false
	}
}
