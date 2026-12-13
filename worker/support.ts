// Soporte: tickets privados entre un usuario y el equipo. El usuario escribe desde el terminal (con su cuenta, la que
// confirmó QvaPay); el equipo responde desde el panel (/admin/pro?view=soporte). Cada ticket nuevo o respuesta del
// usuario avisa al grupo de Telegram; cada respuesta del equipo le llega al usuario al buzón (y le salta si tiene el
// terminal abierto)

import { pageHead, panel } from './admin.ts'
import { notify, tgEsc, type AlertEnv } from './alerts.ts'
import { sendInbox, type InboxEnv } from './inbox.ts'
import { inCuba, type D1 } from './rates.ts'

export const SUBJECT_MAX = 80
export const SUPPORT_BODY_MAX = 2000
// Tickets abiertos a la vez por cuenta, y mensajes por hora (para que nadie llene el panel)
export const OPEN_MAX = 3
export const PER_HOUR = 12

export type SupportStatus = 'open' | 'answered' | 'closed'
export class SupportError extends Error {
	status: number
	constructor(status: number, message: string) {
		super(message)
		this.status = status
	}
}

interface TicketRow {
	id: number
	account: string
	subject: string
	status: SupportStatus
	created_at: number
	updated_at: number
	user_seen_at: number
	team_seen_at: number
}
interface MessageRow {
	id: number
	ticket: number
	from_team: number
	body: string
	at: number
	images: string | null
}

// ── Imágenes ──────────────────────────────────────────────────────────
// Hasta IMG_MAX por mensaje. Llegan como data URL (el terminal las reduce antes) y se guardan en el KV PRO
// (support/img/<id>) durante un año; el mensaje solo guarda sus ids
export const IMG_MAX = 3
export const IMG_BYTES = 2 * 1024 * 1024
const IMG_TTL_S = 365 * 86_400
export interface SupportKV {
	get(key: string): Promise<string | null>
	put?(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
}
const IMG_RE = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/

// Las imágenes que manda el usuario (data URLs). Lo que no es una imagen válida se rechaza
export function parseImages(raw: unknown): string[] {
	if (raw == null) return []
	if (!Array.isArray(raw)) throw new SupportError(400, 'Imágenes no válidas')
	if (raw.length > IMG_MAX) throw new SupportError(400, `Como mucho ${IMG_MAX} imágenes por mensaje`)
	return raw.map((v) => {
		const m = IMG_RE.exec(String(v ?? ''))
		if (!m) throw new SupportError(400, 'Solo se pueden subir imágenes (JPG, PNG, WEBP o GIF)')
		if (Math.floor((m[2].length * 3) / 4) > IMG_BYTES) throw new SupportError(413, 'Una imagen es demasiado grande (más de 2 MB)')
		return String(v)
	})
}

async function storeImages(kv: SupportKV | undefined, imgs: string[]) {
	if (!imgs.length) return null
	if (!kv?.put) throw new SupportError(503, 'Ahora no se pueden subir imágenes')
	const ids: string[] = []
	for (const img of imgs) {
		const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('')
		await kv.put(`support/img/${id}`, img, { expirationTtl: IMG_TTL_S })
		ids.push(id)
	}
	return JSON.stringify(ids)
}

const idsOf = (v: string | null): string[] => {
	try {
		const a = JSON.parse(v ?? '[]')
		return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && /^[0-9a-f]{24}$/.test(x)) : []
	} catch {
		return []
	}
}

// La imagen como respuesta HTTP (para el usuario dueño del ticket o para el panel)
export async function imageResponse(kv: SupportKV | undefined, id: string) {
	if (!/^[0-9a-f]{24}$/.test(id) || !kv) return null
	const m = IMG_RE.exec((await kv.get(`support/img/${id}`)) ?? '')
	if (!m) return null
	const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0))
	return new Response(bytes, { headers: { 'Content-Type': `image/${m[1]}`, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } })
}

// ¿Esa imagen es de un ticket de esta cuenta?
export async function ownsImage(db: D1, account: string, id: string) {
	if (!/^[0-9a-f]{24}$/.test(id)) return false
	return !!(await db
		.prepare('SELECT 1 AS x FROM support_messages m JOIN support_tickets t ON t.id = m.ticket WHERE t.account = ? AND m.images LIKE ? LIMIT 1')
		.bind(acc(account), `%"${id}"%`)
		.first())
}

const clean = (v: unknown, max: number) =>
	String(v ?? '')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
		.replace(/\r\n?/g, '\n')
		.trim()
		.slice(0, max)

const acc = (a: string) => a.trim().replace(/^@/, '').toLowerCase()

async function checkRate(db: D1, account: string, now: number) {
	const n = (
		await db
			.prepare('SELECT COUNT(*) AS n FROM support_messages m JOIN support_tickets t ON t.id = m.ticket WHERE t.account = ? AND m.from_team = 0 AND m.at > ?')
			.bind(account, now - 3_600_000)
			.first<{ n: number }>()
	)?.n ?? 0
	if (n >= PER_HOUR) throw new SupportError(429, 'Has escrito muchos mensajes en poco tiempo. Prueba dentro de un rato')
}

// ── Lo del usuario ────────────────────────────────────────────────────

export interface TicketSummary {
	id: number
	subject: string
	status: SupportStatus
	createdAt: number
	updatedAt: number
	unread: boolean
}

export async function listTickets(db: D1, account: string): Promise<TicketSummary[]> {
	const a = acc(account)
	const { results } = await db
		.prepare(
			`SELECT t.*, (SELECT MAX(at) FROM support_messages WHERE ticket = t.id AND from_team = 1) AS team_at FROM support_tickets t WHERE t.account = ? ORDER BY t.updated_at DESC LIMIT 50`,
		)
		.bind(a)
		.all<TicketRow & { team_at: number | null }>()
	return results.map((t) => ({ id: t.id, subject: t.subject, status: t.status, createdAt: t.created_at, updatedAt: t.updated_at, unread: (t.team_at ?? 0) > t.user_seen_at }))
}

export const unreadTickets = async (db: D1, account: string) => (await listTickets(db, account)).filter((t) => t.unread).length

async function ownTicket(db: D1, account: string, id: number) {
	const t = await db.prepare('SELECT * FROM support_tickets WHERE id = ? AND account = ?').bind(Number(id) || 0, acc(account)).first<TicketRow>()
	if (!t) throw new SupportError(404, 'Ese ticket no existe')
	return t
}

const messagesOf = async (db: D1, ticket: number) =>
	(await db.prepare('SELECT * FROM support_messages WHERE ticket = ? ORDER BY at, id').bind(ticket).all<MessageRow>()).results.map((m) => ({ id: m.id, team: m.from_team === 1, body: m.body, at: m.at, images: idsOf(m.images) }))

// Un ticket con sus mensajes; al verlo, lo del equipo queda leído
export async function getTicket(db: D1, account: string, id: number, now: number) {
	const t = await ownTicket(db, account, id)
	await db.prepare('UPDATE support_tickets SET user_seen_at = ? WHERE id = ?').bind(now, t.id).run()
	return { id: t.id, subject: t.subject, status: t.status, createdAt: t.created_at, messages: await messagesOf(db, t.id) }
}

const teamPath = (id: number) => `/admin/pro?view=soporte&ticket=${id}`

// defer: el aviso a Telegram sale en segundo plano (ctx.waitUntil) para que el usuario no espere por él
export type Defer = (p: Promise<unknown>) => void
const later = (defer: Defer | undefined, p: Promise<unknown>) => (defer ? (defer(p), undefined) : p)

type UserEnv = AlertEnv & { DB: D1; PRO?: SupportKV }
const pics = (n: number) => (n ? `\n📎 ${n === 1 ? '1 imagen' : `${n} imágenes`}` : '')

export async function createTicket(env: UserEnv, account: string, subject: unknown, body: unknown, now: number, fetcher: typeof fetch = fetch, defer?: Defer, images?: unknown) {
	const db = env.DB
	const a = acc(account)
	const s = clean(subject, SUBJECT_MAX).replace(/\s+/g, ' ')
	const b = clean(body, SUPPORT_BODY_MAX)
	const imgs = parseImages(images)
	if (!s) throw new SupportError(400, 'Escribe el asunto')
	if (!b && !imgs.length) throw new SupportError(400, 'Cuéntanos qué pasa')
	const open = (await db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE account = ? AND status != 'closed'").bind(a).first<{ n: number }>())?.n ?? 0
	if (open >= OPEN_MAX) throw new SupportError(409, `Ya tienes ${OPEN_MAX} tickets abiertos. Escribe en uno de ellos o ciérralo`)
	await checkRate(db, a, now)
	const row = await db
		.prepare("INSERT INTO support_tickets (account, subject, status, created_at, updated_at, user_seen_at) VALUES (?, ?, 'open', ?, ?, ?) RETURNING id")
		.bind(a, s, now, now, now)
		.first<{ id: number }>()
	const id = row!.id
	const stored = await storeImages(env.PRO, imgs).catch(async (e) => {
		await db.prepare('DELETE FROM support_tickets WHERE id = ?').bind(id).run()
		throw e
	})
	await db.prepare('INSERT INTO support_messages (ticket, from_team, body, at, images) VALUES (?, 0, ?, ?, ?)').bind(id, b, now, stored).run()
	await later(defer, notify(env, `🆘 <b>Soporte</b>: ticket nuevo de @${tgEsc(a)}\n<b>${tgEsc(s)}</b>\n${tgEsc(b.slice(0, 600))}${b.length > 600 ? '…' : ''}${pics(imgs.length)}`, teamPath(id), fetcher).catch(() => false))
	return getTicket(db, a, id, now)
}

export async function replyTicket(env: UserEnv, account: string, id: number, body: unknown, now: number, fetcher: typeof fetch = fetch, defer?: Defer, images?: unknown) {
	const db = env.DB
	const t = await ownTicket(db, account, id)
	const b = clean(body, SUPPORT_BODY_MAX)
	const imgs = parseImages(images)
	if (!b && !imgs.length) throw new SupportError(400, 'Escribe tu mensaje')
	await checkRate(db, t.account, now)
	const stored = await storeImages(env.PRO, imgs)
	await db.prepare('INSERT INTO support_messages (ticket, from_team, body, at, images) VALUES (?, 0, ?, ?, ?)').bind(t.id, b, now, stored).run()
	// Escribir en uno cerrado lo vuelve a abrir
	await db.prepare("UPDATE support_tickets SET status = 'open', updated_at = ?, user_seen_at = ? WHERE id = ?").bind(now, now, t.id).run()
	await later(defer, notify(env, `💬 <b>Soporte</b>: @${tgEsc(t.account)} respondió${t.status === 'closed' ? ' (lo reabrió)' : ''}\n<b>${tgEsc(t.subject)}</b>\n${tgEsc(b.slice(0, 600))}${b.length > 600 ? '…' : ''}${pics(imgs.length)}`, teamPath(t.id), fetcher).catch(() => false))
	return getTicket(db, t.account, t.id, now)
}

export async function closeTicket(db: D1, account: string, id: number, now: number) {
	const t = await ownTicket(db, account, id)
	await db.prepare("UPDATE support_tickets SET status = 'closed', updated_at = ? WHERE id = ?").bind(now, t.id).run()
	return getTicket(db, t.account, t.id, now)
}

// ── Lo del equipo (panel) ─────────────────────────────────────────────

// Los que esperan respuesta del equipo (para el número del menú)
export const waitingTickets = async (db: D1) => (await db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'").first<{ n: number }>().catch(() => null))?.n ?? 0

export async function teamReply(env: InboxEnv & AlertEnv & { PRO?: SupportKV }, id: number, body: string, now: number, fetcher: typeof fetch = fetch, images: string[] = []) {
	const db = env.DB
	const t = await db.prepare('SELECT * FROM support_tickets WHERE id = ?').bind(Number(id) || 0).first<TicketRow>()
	if (!t) throw new SupportError(404, 'Ese ticket no existe')
	const b = clean(body, SUPPORT_BODY_MAX)
	const imgs = parseImages(images)
	if (!b && !imgs.length) throw new SupportError(400, 'Escribe la respuesta')
	const stored = await storeImages(env.PRO, imgs)
	await db.prepare('INSERT INTO support_messages (ticket, from_team, body, at, images) VALUES (?, 1, ?, ?, ?)').bind(t.id, b, now, stored).run()
	await db.prepare("UPDATE support_tickets SET status = 'answered', updated_at = ?, team_seen_at = ? WHERE id = ?").bind(now, now, t.id).run()
	// Al buzón del usuario (y al móvil si activó los avisos): el botón abre el ticket
	const r = await sendInbox(
		env,
		{ to: [t.account], title: 'Te respondimos en soporte', body: `${t.subject}: ${b ? `${b.slice(0, 200)}${b.length > 200 ? '…' : ''}` : '📎 imagen'}`, cta: `soporte:${t.id}`, ctaLabel: 'Ver respuesta', kind: 'system', actor: 'soporte', push: true, days: 14 },
		now,
		fetcher,
	).catch(() => null)
	return { account: t.account, live: r?.live ?? 0, pushed: r?.pushed ?? 0 }
}

export async function setTicketStatus(db: D1, id: number, status: 'closed' | 'open', now: number) {
	const r = await db.prepare('UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?').bind(status, now, Number(id) || 0).run()
	if (!r.meta?.changes) throw new SupportError(404, 'Ese ticket no existe')
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const when = (ms: number) => inCuba(ms).toLocaleString('es', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const STATUS: Record<SupportStatus, [string, string]> = {
	open: ['Espera respuesta', 'warn'],
	answered: ['Respondido', 'ok'],
	closed: ['Cerrado', ''],
}
const pill = (s: SupportStatus) => `<span class="pill${STATUS[s][1] ? ` ${STATUS[s][1]}` : ''}">${STATUS[s][0]}</span>`

// La página del panel: la lista (por estado) o un ticket (?ticket=)
export async function supportPage(db: D1, notice: string, now: number, url?: URL) {
	const id = Number(url?.searchParams.get('ticket'))
	if (Number.isInteger(id) && id > 0) {
		const t = await db.prepare('SELECT * FROM support_tickets WHERE id = ?').bind(id).first<TicketRow>()
		if (!t) return `<a class="crumb" href="/admin/pro?view=soporte">← Soporte</a>${pageHead('Soporte')}${notice}<p class="note">Ese ticket no existe.</p>`
		await db.prepare('UPDATE support_tickets SET team_seen_at = ? WHERE id = ?').bind(now, t.id).run()
		const msgs = await messagesOf(db, t.id)
		const thread = msgs
			.map(
				(m) =>
					`<div style="max-width:640px;margin:${m.team ? '0 0 10px auto' : '0 auto 10px 0'};padding:10px 12px;border-radius:10px;border:1px solid var(--line,#333);${m.team ? 'background:color-mix(in srgb, var(--accent,#2bd) 12%, transparent)' : ''}"><div class="note" style="margin-bottom:4px">${m.team ? 'Equipo' : `@${esc(t.account)}`} · ${when(m.at)}</div>${m.body ? `<div style="white-space:pre-wrap;word-break:break-word">${esc(m.body)}</div>` : ''}${m.images.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">${m.images.map((i) => `<a href="/admin/pro?support-img=${i}" target="_blank" rel="noopener"><img src="/admin/pro?support-img=${i}" alt="Imagen" loading="lazy" style="width:120px;height:120px;object-fit:cover;border-radius:8px;border:1px solid var(--line,#333)"></a>`).join('')}</div>` : ''}</div>`,
			)
			.join('')
		const reply = `<form method="post" enctype="multipart/form-data" style="display:grid;gap:10px;max-width:720px"><input type="hidden" name="action" value="support-reply"><input type="hidden" name="id" value="${t.id}">
			<textarea name="body" maxlength="${SUPPORT_BODY_MAX}" style="min-height:110px;font:inherit" placeholder="Tu respuesta"></textarea>
			<label class="note">Imágenes (opcional, hasta ${IMG_MAX}, 2 MB cada una)<br><input type="file" name="img" accept="image/jpeg,image/png,image/webp,image/gif" multiple></label>
			<div><button>Responder</button> <span class="note">Le llega al buzón del terminal y al móvil si activó los avisos.</span></div></form>`
		const toggle = `<form method="post" style="display:inline"><input type="hidden" name="action" value="${t.status === 'closed' ? 'support-reopen' : 'support-close'}"><input type="hidden" name="id" value="${t.id}"><button class="ghost">${t.status === 'closed' ? 'Reabrir' : 'Cerrar ticket'}</button></form>`
		return `<a class="crumb" href="/admin/pro?view=soporte">← Soporte</a>${pageHead(`#${t.id} · ${esc(t.subject)}`, `De <a href="/admin/pro?u=${encodeURIComponent(t.account)}">@${esc(t.account)}</a> · abierto el ${when(t.created_at)} · ${pill(t.status)}`, toggle)}${notice}
			${panel('Conversación', `<div class="panel-b">${thread}</div>`)}
			${panel('Responder', `<div class="panel-b">${reply}</div>`)}`
	}
	const tab = (url?.searchParams.get('estado') ?? 'open') as SupportStatus | 'all'
	const where = tab === 'all' ? '' : 'WHERE t.status = ?'
	const stmt = db.prepare(
		`SELECT t.*, (SELECT COUNT(*) FROM support_messages WHERE ticket = t.id) AS n, (SELECT body FROM support_messages WHERE ticket = t.id ORDER BY at DESC, id DESC LIMIT 1) AS last,
			(SELECT MAX(at) FROM support_messages WHERE ticket = t.id AND from_team = 0) AS user_at FROM support_tickets t ${where} ORDER BY t.updated_at DESC LIMIT 100`,
	)
	const { results } = await (tab === 'all' ? stmt : stmt.bind(tab)).all<TicketRow & { n: number; last: string | null; user_at: number | null }>()
	const counts = Object.fromEntries(((await db.prepare('SELECT status, COUNT(*) AS n FROM support_tickets GROUP BY status').all<{ status: string; n: number }>()).results ?? []).map((r) => [r.status, r.n]))
	const tabs = (
		[
			['open', 'Esperan respuesta'],
			['answered', 'Respondidos'],
			['closed', 'Cerrados'],
			['all', 'Todos'],
		] as const
	)
		.map(([k, label]) => {
			const n = k === 'all' ? Object.values(counts).reduce((a: number, b) => a + Number(b), 0) : (counts[k] ?? 0)
			return `<a class="btn" href="/admin/pro?view=soporte&amp;estado=${k}"${tab === k ? ' style="border-color:var(--accent);color:var(--accent);font-weight:600"' : ''}>${label} (${Number(n).toLocaleString('en-US')})</a>`
		})
		.join(' ')
	const rows = results
		.map((t) => {
			const fresh = (t.user_at ?? 0) > t.team_seen_at
			return `<tr><td><a href="/admin/pro?view=soporte&amp;ticket=${t.id}"><b>${fresh ? '● ' : ''}#${t.id} ${esc(t.subject)}</b></a><br><span class="note">${esc((t.last ?? '').slice(0, 120))}${(t.last ?? '').length > 120 ? '…' : ''}</span></td><td><a href="/admin/pro?u=${encodeURIComponent(t.account)}">@${esc(t.account)}</a></td><td>${pill(t.status)}</td><td class="num">${t.n}</td><td>${when(t.updated_at)}</td></tr>`
		})
		.join('')
	return `${pageHead('Soporte', 'Los tickets que abren los usuarios desde el terminal. Cada uno nuevo o cada respuesta del usuario avisa a Telegram; tu respuesta le llega al buzón.')}${notice}
		${panel('Tickets', `<div class="wrap"><table class="left"><thead><tr><th>Ticket</th><th>Usuario</th><th>Estado</th><th class="num">Mensajes</th><th>Último</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="empty">No hay tickets aquí.</td></tr>'}</tbody></table></div>`, { flush: true, actions: tabs })}`
}
