// Avisos por SMS (OTP Cuba, otp.noxcreation.dev): el teléfono de cada cuenta Pro, verificado con un código por SMS, para
// los avisos urgentes del radar (tomó una oferta: hay que pagar a tiempo). Cada SMS cuesta: con tope por cuenta y día
import { cubaDate } from './livehistory.ts'
import type { D1 } from './rates.ts'
import { countNotify, type NotifyKind } from './notifystats.ts'

export interface SmsEnv {
	DB: D1
	OTP_API_KEY?: string
	OTP_TOKEN_SECRET?: string
	SMS_ON?: string
}

const OTP = 'https://otp.noxcreation.dev/api/v2'
// SMS por cuenta y día (códigos y avisos juntos)
export const SMS_DAILY = 10
// Entre un código y el siguiente
const CODE_GAP_MS = 60_000

// Encendido solo donde SMS_ON = 1 (y con las claves de OTP Cuba): así se puede probar en staging sin que salga en producción
export const smsOn = (env: Partial<SmsEnv>) => env.SMS_ON === '1' && !!(env.OTP_API_KEY && env.OTP_TOKEN_SECRET)

// Un móvil cubano: +53 y 8 dígitos que empiezan por 5 o 6 (con o sin +53, espacios o guiones)
export function cleanPhone(v: unknown): string | null {
	const d = String(v ?? '').replace(/[\s\-().]/g, '')
	const m = /^(?:\+?53)?([56]\d{7})$/.exec(d)
	return m ? `+53${m[1]}` : null
}
// Para enseñarlo sin el número entero: +53 5•••• 567
export const maskPhone = (p: string) => `+53 ${p[3]}•••• ${p.slice(-3)}`

// El SMS va sin tildes (con ellas el teléfono lo manda en otra codificación y caben menos letras) y en 160 caracteres
export const smsPlain = (s: string) =>
	s
		.normalize('NFD')
		.replace(/([nN])\u0303/g, (_, c: string) => (c === 'n' ? 'ñ' : 'Ñ'))
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[¡¿]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 160)

interface Row {
	phone: string | null
	verified_at: number | null
	pending: string | null
	hash: string | null
	sent_at: number | null
	day: string | null
	sent: number
	wait_until: number | null
}
const rowOf = (db: D1, license: string) => db.prepare('SELECT phone, verified_at, pending, hash, sent_at, day, sent, wait_until FROM pro_sms WHERE license = ?').bind(license).first<Row>()

// Segundos que faltan para poder pedir otro código: el minuto nuestro o lo que diga OTP Cuba, lo que sea más
const waitOf = (r: Pick<Row, 'sent_at' | 'wait_until'>, now: number) => Math.max(0, Math.ceil((Math.max((r.sent_at ?? 0) + CODE_GAP_MS, r.wait_until ?? 0) - now) / 1000))
const inWords = (s: number) => (s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`)
// OTP Cuba no deja pedir otro mientras el anterior vale (lo mandamos con 10 min). Si dice cuánto falta, eso
const CODE_LIFE_MS = 600_000
export class WaitError extends Error {}

// Lo que ve «Mi cuenta» (y en cuántos segundos puede pedir otro código): el número verificado (tapado) y si hay uno esperando su código
export async function smsState(db: D1, license: string, now = Date.now()) {
	// Sin la tabla (aún sin migrar) o si falla, como si no tuviera número
	const r = await rowOf(db, license).catch(() => null)
	return { phone: r?.phone ? maskPhone(r.phone) : null, pending: r?.pending ? maskPhone(r.pending) : null, retryIn: r ? waitOf(r, now) : 0 }
}

// Cuenta un SMS de hoy si queda tope (true) o dice que no (false)
async function spend(db: D1, license: string, now: number) {
	const day = cubaDate(now)
	const r = await db
		.prepare(
			`INSERT INTO pro_sms (license, day, sent) VALUES (?1, ?2, 1)
			 ON CONFLICT (license) DO UPDATE SET day = ?2, sent = CASE WHEN day = ?2 THEN sent + 1 ELSE 1 END
			 WHERE pro_sms.day IS NOT ?2 OR pro_sms.sent < ?3`,
		)
		.bind(license, day, SMS_DAILY)
		.run()
	return !!r.meta?.changes
}

const otp = (env: SmsEnv, path: string, body: unknown, fetcher: typeof fetch, app = true) =>
	fetcher(`${OTP}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'x-token-secret': env.OTP_TOKEN_SECRET!, ...(app ? { 'x-api-key': env.OTP_API_KEY! } : {}) },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(10_000),
	})
const errOf = async (res: Response) => {
	const j = (await res.json().catch(() => ({}))) as { error?: unknown; attemptsLeft?: unknown }
	return { error: typeof j.error === 'string' ? j.error.slice(0, 160) : '', left: typeof j.attemptsLeft === 'number' ? j.attemptsLeft : null }
}

// Manda el código de verificación al número que puso. null si salió; si no, el porqué para enseñarlo
export async function sendCode(env: SmsEnv, license: string, raw: unknown, now: number, fetcher: typeof fetch = fetch): Promise<string | null> {
	if (!smsOn(env)) return 'Los avisos por SMS no están disponibles ahora mismo'
	const phone = cleanPhone(raw)
	if (!phone) return 'Pon un móvil cubano: +53 y 8 dígitos (por ejemplo +53 5123 4567)'
	const r = await rowOf(env.DB, license)
	if (r?.phone === phone) return 'Ese número ya está verificado'
	if (r && waitOf(r, now) > 0) return `Puedes pedir otro código en ${inWords(waitOf(r, now))}`
	if (!(await spend(env.DB, license, now))) return 'Hoy ya se mandaron muchos SMS a tu cuenta: prueba mañana'
	try {
		const res = await otp(env, '/send', { phoneNumber: phone, expiresInSeconds: CODE_LIFE_MS / 1000, digits: 6 }, fetcher)
		if (res.status === 429) {
			// Cuánto hay que esperar: lo que diga OTP Cuba o, si no lo dice, hasta que venza el código anterior
			const text = await res.text().catch(() => '')
			const said = Number(res.headers.get('retry-after')) || Number(/"(?:retryAfter|retry_after|wait|seconds|remaining)"\s*:\s*(\d+)/.exec(text)?.[1]) || 0
			const until = said ? now + said * 1000 : Math.max((r?.sent_at ?? now) + CODE_LIFE_MS, now + CODE_GAP_MS)
			await env.DB.prepare('UPDATE pro_sms SET wait_until = ?, sent = MAX(sent - 1, 0) WHERE license = ?').bind(until, license).run()
			console.error(`sms: OTP Cuba no dejó mandar otro código (429): ${text.slice(0, 200)}`)
			throw new WaitError(`Ya te mandamos un código hace poco: úsalo o pide otro en ${inWords(Math.ceil((until - now) / 1000))}`)
		}
		await countNotify(env.DB, 'sms', 'code', res.ok, now)
		if (!res.ok) {
			const e = await errOf(res)
			if (res.status === 400) return 'Ese número no parece válido'
			console.error(`sms: OTP Cuba respondió ${res.status} al mandar el código${e.error ? `: ${e.error}` : ''}`)
			return 'No pudimos mandar el SMS ahora mismo. Prueba más tarde'
		}
		const j = (await res.json().catch(() => ({}))) as { hash?: unknown }
		if (typeof j.hash !== 'string' || !j.hash) return 'No pudimos mandar el SMS ahora mismo. Prueba más tarde'
		await env.DB.prepare('UPDATE pro_sms SET pending = ?, hash = ?, sent_at = ?, wait_until = NULL WHERE license = ?').bind(phone, j.hash, now, license).run()
		return null
	} catch (err) {
		if (err instanceof WaitError) return err.message
		console.error(`sms: ${(err as Error).message}`)
		return 'No pudimos mandar el SMS ahora mismo. Prueba más tarde'
	}
}

// Comprueba el código que escribió: si vale, ese número queda verificado (y es al que van los avisos)
export async function verifyCode(env: SmsEnv, license: string, raw: unknown, now: number, fetcher: typeof fetch = fetch): Promise<string | null> {
	if (!smsOn(env)) return 'Los avisos por SMS no están disponibles ahora mismo'
	const code = String(raw ?? '').replace(/\D/g, '')
	if (code.length < 4 || code.length > 8) return 'Escribe el código que te llegó por SMS'
	const r = await rowOf(env.DB, license)
	if (!r?.pending || !r.hash) return 'Primero pide el código'
	try {
		const res = await otp(env, '/verify', { hash: r.hash, code }, fetcher)
		if (!res.ok) {
			const e = await errOf(res)
			if (res.status === 404) return 'Ese código ya no vale: pide otro'
			if (e.left !== null) return `Código incorrecto. Te quedan ${e.left} ${e.left === 1 ? 'intento' : 'intentos'}`
			if (res.status === 400 && e.error) return e.error
			console.error(`sms: OTP Cuba respondió ${res.status} al verificar${e.error ? `: ${e.error}` : ''}`)
			return 'No pudimos comprobar el código ahora mismo. Prueba más tarde'
		}
		await env.DB.prepare('UPDATE pro_sms SET phone = pending, verified_at = ?, pending = NULL, hash = NULL WHERE license = ?').bind(now, license).run()
		await countNotify(env.DB, 'sms', 'verified', true, now)
		return null
	} catch (err) {
		console.error(`sms: ${(err as Error).message}`)
		return 'No pudimos comprobar el código ahora mismo. Prueba más tarde'
	}
}

export const removeSms = (db: D1, license: string) => db.prepare('DELETE FROM pro_sms WHERE license = ?').bind(license).run()

// Un aviso al número verificado de la cuenta (si tiene y queda tope hoy). OTP Cuba cobra el intento aunque falle
export async function smsUser(env: Partial<SmsEnv> & { DB: D1 }, license: string, text: string, now: number, fetcher: typeof fetch = fetch, kind: NotifyKind = 'radar'): Promise<boolean> {
	if (!smsOn(env)) return false
	try {
		const r = await rowOf(env.DB, license)
		if (!r?.phone) return false
		if (!(await spend(env.DB, license, now))) return false
		const res = await otp(env as SmsEnv, '/sms/send', { phoneNumber: r.phone, message: smsPlain(text) }, fetcher, false)
		await countNotify(env.DB, 'sms', kind, res.ok, now)
		if (!res.ok) {
			const e = await errOf(res)
			console.error(`sms: OTP Cuba respondió ${res.status} al mandar un aviso${e.error ? `: ${e.error}` : ''}`)
		}
		return res.ok
	} catch (err) {
		console.error(`sms: ${(err as Error).message}`)
		return false
	}
}
