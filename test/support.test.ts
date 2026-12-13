import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { closeTicket, createTicket, getTicket, imageResponse, listTickets, OPEN_MAX, ownsImage, replyTicket, supportPage, SupportError, teamReply, waitingTickets } from '../worker/support.ts'
import { listInbox } from '../worker/inbox.ts'

function memD1() {
	const db = new DatabaseSync(':memory:')
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	return { prepare: (sql: string) => stmt(sql), batch: async (ss: { run: () => Promise<unknown> }[]) => Promise.all(ss.map((s) => s.run())) }
}

const NOW = Date.parse('2026-12-13T16:00:00Z')

function setup() {
	const sent: string[] = []
	const fetcher = (async (_u: string, init?: RequestInit) => {
		sent.push(JSON.parse(String(init?.body)).text)
		return new Response('{}')
	}) as typeof fetch
	const kv = new Map<string, string>()
	const PRO = { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) }
	const env = { DB: memD1() as never, TELEGRAM_BOT_TOKEN: 't', ALERT_CHAT: '1', PRO }
	return { env, sent, fetcher }
}

test('soporte: abrir, responder el equipo (al buzón), contestar el usuario (reabre) y cerrar; avisos a Telegram', async () => {
	const { env, sent, fetcher } = setup()
	const t = await createTicket(env, '@Ana', ' No me deja  publicar ', 'Sale un error al publicar', NOW, fetcher)
	assert.equal(t.subject, 'No me deja publicar')
	assert.equal(t.status, 'open')
	assert.equal(t.messages.length, 1)
	assert.match(sent[0], /ticket nuevo de @ana/)
	assert.equal(await waitingTickets(env.DB), 1)

	const r = await teamReply(env as never, t.id, 'Prueba a reconectar tu cuenta', NOW + 1000, fetcher)
	assert.equal(r.account, 'ana')
	assert.deepEqual(
		(await listTickets(env.DB, 'ana')).map((x) => [x.status, x.unread]),
		[['answered', true]],
	)
	const box = await listInbox(env.DB, 'ana', NOW + 2000)
	assert.equal(box.items[0].cta, `soporte:${t.id}`)
	assert.equal(await waitingTickets(env.DB), 0)

	// Al verlo, queda leído
	const seen = await getTicket(env.DB, 'ana', t.id, NOW + 3000)
	assert.deepEqual(seen.messages.map((m) => m.team), [false, true])
	assert.equal((await listTickets(env.DB, 'ana'))[0].unread, false)

	await closeTicket(env.DB, 'ana', t.id, NOW + 4000)
	const back = await replyTicket(env, 'ana', t.id, 'Sigue igual', NOW + 5000, fetcher)
	assert.equal(back.status, 'open')
	assert.match(sent.at(-1)!, /@ana respondió \(lo reabrió\)/)

	// El panel lo enseña
	assert.match(await supportPage(env.DB, '', NOW + 6000), /No me deja publicar/)
	assert.match(await supportPage(env.DB, '', NOW + 6000, new URL(`https://x/admin/pro?view=soporte&ticket=${t.id}`)), /Sigue igual/)
})

test('soporte: cada uno solo ve los suyos, hay tope de abiertos y no se aceptan vacíos', async () => {
	const { env, fetcher } = setup()
	const t = await createTicket(env, 'ana', 'Hola', 'Texto', NOW, fetcher)
	await assert.rejects(getTicket(env.DB, 'pepe', t.id, NOW), (e: SupportError) => e.status === 404)
	await assert.rejects(replyTicket(env, 'pepe', t.id, 'x', NOW, fetcher), (e: SupportError) => e.status === 404)
	assert.deepEqual(await listTickets(env.DB, 'pepe'), [])
	await assert.rejects(createTicket(env, 'ana', '', 'x', NOW, fetcher), (e: SupportError) => e.status === 400)
	await assert.rejects(createTicket(env, 'ana', 'x', '   ', NOW, fetcher), (e: SupportError) => e.status === 400)
	for (let i = 1; i < OPEN_MAX; i++) await createTicket(env, 'ana', `T${i}`, 'x', NOW + i, fetcher)
	await assert.rejects(createTicket(env, 'ana', 'Otro', 'x', NOW + 10, fetcher), (e: SupportError) => e.status === 409)
})

// Un PNG de 1×1
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('soporte: imágenes en el mensaje (solo las ve su dueño), sin texto vale si hay imagen, y no se aceptan otras cosas', async () => {
	const { env, sent, fetcher } = setup()
	const t = await createTicket(env, 'ana', 'Captura', '', NOW, fetcher, undefined, [PNG])
	const [id] = t.messages[0].images
	assert.match(id, /^[0-9a-f]{24}$/)
	assert.match(sent[0], /📎 1 imagen/)
	assert.equal(await ownsImage(env.DB, 'ana', id), true)
	assert.equal(await ownsImage(env.DB, 'pepe', id), false)
	const r = await imageResponse(env.PRO, id)
	assert.equal(r?.headers.get('Content-Type'), 'image/png')
	assert.equal((await r!.arrayBuffer()).byteLength > 50, true)
	await assert.rejects(replyTicket(env, 'ana', t.id, 'x', NOW, fetcher, undefined, ['data:text/html;base64,PGI+']), (e: SupportError) => e.status === 400)
	await assert.rejects(replyTicket(env, 'ana', t.id, 'x', NOW, fetcher, undefined, [PNG, PNG, PNG, PNG]), (e: SupportError) => e.status === 400)
	const r2 = await teamReply(env as never, t.id, '', NOW + 1, fetcher, [PNG])
	assert.equal(r2.account, 'ana')
	assert.match(await supportPage(env.DB, '', NOW + 2, new URL(`https://x/admin/pro?view=soporte&ticket=${t.id}`)), /support-img=[0-9a-f]{24}/)
})
