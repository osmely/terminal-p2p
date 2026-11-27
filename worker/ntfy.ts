// Avisos por ntfy (nuestro mini servidor, ntfyhub.ts): cada cuenta Pro tiene un tema propio, largo y al azar (nadie lo
// adivina), al que se suscribe con la app ntfy. Le llega lo urgente con prioridad máxima: suena como alarma
import { cubaDate } from './livehistory.ts'
import { countNotify, type NotifyKind } from './notifystats.ts'
import { fromTelegram } from './mail.ts'
import { ntfyId, ntfyListening, ntfyPublish, type NtfyNamespace } from './ntfyhub.ts'
import type { D1 } from './rates.ts'

export interface NtfyEnv {
	DB: D1
	NTFY?: NtfyNamespace
	NTFY_ON?: string
	STAGING?: string
}

// Avisos por cuenta y día (con las pruebas)
export const NTFY_DAILY = 100
const TEST_GAP_MS = 30_000

export const ntfyOn = (env: Partial<NtfyEnv>) => env.NTFY_ON === '1' && !!env.NTFY
export const ntfyServer = (env: Partial<NtfyEnv>) => (env.STAGING === '1' ? 'https://avisos.staging.terminalp2p.com' : 'https://avisos.terminalp2p.com')

interface Row {
	topic: string
	created_at: number
	tested_at: number | null
}
const rowOf = (db: D1, license: string) => db.prepare('SELECT topic, created_at, tested_at FROM pro_ntfy WHERE license = ?').bind(license).first<Row>()

// Lo que ve «Mi cuenta»: el servidor y su tema (solo él lo ve: con el tema se leen sus avisos), y si su móvil está escuchando ahora
export async function ntfyState(env: NtfyEnv, license: string) {
	const r = await rowOf(env.DB, license).catch(() => null)
	if (!r) return { server: ntfyServer(env), topic: null, listening: 0 }
	const listening = env.NTFY ? await ntfyListening(env.NTFY, r.topic).catch(() => 0) : 0
	return { server: ntfyServer(env), topic: r.topic, listening }
}

export async function ntfyEnable(env: NtfyEnv, license: string, now: number) {
	await env.DB.prepare('INSERT OR IGNORE INTO pro_ntfy (license, topic, created_at) VALUES (?, ?, ?)').bind(license, `tp${ntfyId(22)}`, now).run()
}
export const ntfyRemove = (db: D1, license: string) => db.prepare('DELETE FROM pro_ntfy WHERE license = ?').bind(license).run()

// Cuenta un aviso de hoy si queda tope
async function spend(db: D1, license: string, now: number) {
	const day = cubaDate(now)
	const r = await db
		.prepare(`UPDATE pro_ntfy SET day = ?1, sent = CASE WHEN day = ?1 THEN sent + 1 ELSE 1 END WHERE license = ?2 AND (day IS NOT ?1 OR sent < ?3)`)
		.bind(day, license, NTFY_DAILY)
		.run()
	return !!r.meta?.changes
}

// Un aviso al tema de la cuenta. body: como los de Telegram (<b> y \n); la primera línea es el título
export async function ntfyUser(env: Partial<NtfyEnv> & { DB: D1 }, license: string, body: string | { title: string; message: string }, now: number, o: { kind: NotifyKind; priority?: 3 | 4 | 5; link?: { text: string; url: string } }, fetcher: typeof fetch = fetch): Promise<boolean> {
	if (!ntfyOn(env)) return false
	try {
		const r = await rowOf(env.DB, license)
		if (!r) return false
		if (!(await spend(env.DB, license, now))) return false
		const [title, ...rest] = typeof body === 'string' ? fromTelegram(body).text.split('\n') : [body.title, body.message]
		await ntfyPublish(env.NTFY!, ntfyServer(env), { topic: r.topic, title: title.trim(), message: rest.join('\n').trim() || title.trim(), priority: o.priority ?? 5, ...(o.link ? { click: o.link.url, action: { label: o.link.text, url: o.link.url } } : {}) }, fetcher)
		await countNotify(env.DB, 'ntfy', o.kind, true, now)
		return true
	} catch (err) {
		await countNotify(env.DB, 'ntfy', o.kind, false, now)
		console.error(`ntfy: no se mandó un aviso: ${(err as Error).message}`)
		return false
	}
}

// «Mandarme una prueba» desde «Mi cuenta». null si salió; si no, el porqué
export async function ntfyTest(env: NtfyEnv, license: string, now: number, appUrl: string, fetcher: typeof fetch = fetch): Promise<string | null> {
	if (!ntfyOn(env)) return 'Los avisos por ntfy no están disponibles ahora mismo'
	const r = await rowOf(env.DB, license)
	if (!r) return 'Primero actívalo'
	if (r.tested_at && now - r.tested_at < TEST_GAP_MS) return 'Espera unos segundos antes de otra prueba'
	await env.DB.prepare('UPDATE pro_ntfy SET tested_at = ? WHERE license = ?').bind(now, license).run()
	const ok = await ntfyUser(env, license, '🔔 <b>Aviso de prueba del Terminal P2P</b>\nSi sonó, ya te llegan los avisos por aquí.', now, { kind: 'test', priority: 5, link: { text: 'Abrir el terminal', url: appUrl } }, fetcher)
	return ok ? null : 'No pudimos mandar la prueba. Prueba más tarde'
}
