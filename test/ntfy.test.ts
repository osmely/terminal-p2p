import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { NTFY_DAILY, ntfyEnable, ntfyRemove, ntfyState, ntfyTest, ntfyUser, type NtfyEnv } from '../worker/ntfy.ts'
import { sinceOf, type NtfyPublish } from '../worker/ntfyhub.ts'
import { radarText } from '../worker/userbot.ts'

function memD1() {
	const db = new DatabaseSync(':memory:')
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	return { prepare: (sql: string) => stmt(sql) }
}
// El objeto de ntfy de mentira: guarda lo publicado
function fakeHub() {
	const pubs: NtfyPublish[] = []
	const stub = {
		fetch: async (req: Request) => {
			const u = new URL(req.url)
			if (u.pathname === '/pub') return (pubs.push((await req.json()) as NtfyPublish), Response.json({ id: `m${pubs.length}`, listening: 1 }))
			if (u.pathname === '/listening') return Response.json({ listening: 1 })
			return new Response('no', { status: 404 })
		},
	}
	return { pubs, NTFY: { idFromName: () => 'x', get: () => stub } }
}
const T = Date.parse('2026-11-25T20:00:00Z')
const L = 'qp:ana'

test('ntfy: «since» como en ntfy (all, id, unix, duración)', () => {
	assert.deepEqual(sinceOf('all', T), { at: 0 })
	assert.deepEqual(sinceOf('1795787042', T), { at: 1795787042000 })
	assert.deepEqual(sinceOf('10m', T), { at: T - 600_000 })
	assert.deepEqual(sinceOf('aB3dE5gH9kLm', T), { id: 'aB3dE5gH9kLm' })
	assert.equal(sinceOf(null, T), null)
	assert.equal(sinceOf('../x', T), null)
})

test('ntfy: se activa con un tema al azar, avisa con título y prioridad, avisa al iPhone por ntfy.sh y tiene tope', async () => {
	const h = fakeHub()
	const up: { url: string; poll: string | null }[] = []
	const fetcher = (async (url: string, init: RequestInit) => (up.push({ url, poll: (init.headers as Record<string, string>)['X-Poll-ID'] }), new Response('{}'))) as typeof fetch
	const env: NtfyEnv = { DB: memD1() as never, NTFY: h.NTFY, NTFY_ON: '1', STAGING: '1' }
	assert.equal(await ntfyUser(env, L, 'hola', T, { kind: 'radar' }, fetcher), false) // sin activar, nada
	await ntfyEnable(env, L, T)
	const s = await ntfyState(env, L)
	assert.match(s.topic!, /^tp[A-Za-z0-9]{22}$/)
	assert.deepEqual([s.server, s.listening], ['https://avisos.staging.terminalp2p.com', 1])
	await ntfyEnable(env, L, T + 1) // otra vez: el mismo tema
	assert.equal((await ntfyState(env, L)).topic, s.topic)
	const hit = { kind: 'taken' as const, offer: 'o', coin: 'ETECSA', side: 'buy' as const, price: 265.11, usd: 18.86, peer: 'skymind', limit: 281, pay: 5000, payBy: T }
	assert.equal(await ntfyUser(env, L, radarText(hit), T, { kind: 'radar', priority: 5, link: { text: 'Ver mis operaciones', url: 'https://app.staging.terminalp2p.com' } }, fetcher), true)
	const p = h.pubs[0]
	assert.equal(p.topic, s.topic)
	assert.equal(p.title, '⚡ Radar: tomé una oferta por ti')
	assert.match(p.message, /^Compraste 18.86 QUSD a 265.11 CUP[\s\S]*Págale 5,000 CUP/)
	assert.equal(p.priority, 5)
	assert.deepEqual(p.action, { label: 'Ver mis operaciones', url: 'https://app.staging.terminalp2p.com' })
	// El iPhone: a ntfy.sh, al SHA-256 de la dirección del tema, con el id del mensaje
	const hash = createHash('sha256').update(`https://avisos.staging.terminalp2p.com/${s.topic}`).digest('hex')
	assert.deepEqual(up[0], { url: `https://ntfy.sh/${hash}`, poll: 'm1' })
	// La prueba, con pausa entre una y otra
	assert.equal(await ntfyTest(env, L, T, 'https://app', fetcher), null)
	assert.equal(h.pubs[1].title, '🔔 Aviso de prueba del Terminal P2P')
	assert.equal(await ntfyTest(env, L, T + 5000, 'https://app', fetcher), 'Espera unos segundos antes de otra prueba')
	// Tope al día
	for (let i = 2; i < NTFY_DAILY; i++) await ntfyUser(env, L, 'x', T, { kind: 'radar' }, fetcher)
	assert.equal(await ntfyUser(env, L, 'x', T, { kind: 'radar' }, fetcher), false)
	await ntfyRemove(env.DB, L)
	assert.equal((await ntfyState(env, L)).topic, null)
})

test('ntfy: el aviso del radar va con el detalle y los pasos', async () => {
	const { radarNtfy } = await import('../worker/userbot.ts')
	const b = { kind: 'taken' as const, offer: 'o', coin: 'ETECSA', side: 'buy' as const, price: 265.11, usd: 18.86, peer: 'skymind', limit: 281, pay: 5000, payBy: Date.parse('2026-11-27T07:21:00Z') }
	const buy = radarNtfy(b)
	assert.equal(buy.title, '⚡ Radar: compraste 18.86 QUSD · paga antes de las 03:21 a. m.')
	assert.match(buy.message, /Total a pagar: 5,000 CUP\nPlazo: hasta las 03:21 a\. m\. \(hora de Cuba\)[\s\S]*1\. Abre «Mis operaciones»[\s\S]*3\. Marca el pago como hecho antes de las 03:21 a\. m\.\nSi no pagas/)
	const sell = radarNtfy({ ...b, side: 'sell' })
	assert.match(sell.message, /Libera los QUSD solo cuando veas el dinero/)
})
