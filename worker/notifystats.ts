// Cuántos avisos salen por cada canal (Telegram, SMS, correo) y de qué tipo, por día: para el admin → Avisos.
// Nunca frena un aviso: si no se puede apuntar, se sigue
import { cubaDate } from './livehistory.ts'
import type { D1 } from './rates.ts'

export type NotifyChannel = 'tg' | 'sms' | 'mail' | 'ntfy'
export type NotifyKind = 'code' | 'verified' | 'test' | 'radar' | 'found' | 'offers' | 'token'

export async function countNotify(db: D1, channel: NotifyChannel, kind: NotifyKind, ok: boolean, now: number) {
	try {
		await db
			.prepare(
				`INSERT INTO pro_notify_stats (day, channel, kind, ok, fail) VALUES (?1, ?2, ?3, ?4, ?5)
				 ON CONFLICT (day, channel, kind) DO UPDATE SET ok = ok + ?4, fail = fail + ?5`,
			)
			.bind(cubaDate(now), channel, kind, ok ? 1 : 0, ok ? 0 : 1)
			.run()
	} catch {}
}
