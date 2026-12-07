import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { cleanLook, proApi, type ProEnv } from '../worker/pro.ts'
import { whoToken } from '../worker/session.ts'

test('apariencia: solo se guarda lo conocido (tema, colores #rrggbb de los parámetros, letras de la lista)', () => {
	const l = cleanLook({ preset: 'terminal', vars: { bg: '#AABBCC', accent: 'red', evil: '#000000', bid: '#12345' }, sans: 'comic', num: 'narrow', cb: 'yes', extra: 1 }, 5)
	assert.deepEqual(l, { preset: 'terminal', vars: { bg: '#aabbcc' }, sans: 'system', num: 'narrow', at: 5 })
	assert.equal(cleanLook({ preset: 'otro' }, 5), null)
	assert.equal(cleanLook(null, 5), null)
	assert.deepEqual(cleanLook({ preset: 'light', cb: true }, 7), { preset: 'light', vars: {}, sans: 'system', num: 'mono', at: 7 })
})

test('apariencia: se guarda con la cuenta y la lee otro dispositivo de la misma cuenta; sin cuenta, no', async () => {
	const db = new DatabaseSync(':memory:', { limits: { compoundSelect: 5 } })
	for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'))
	const stmt = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) as never[] }),
		first: async () => (db.prepare(sql).get(...(args as never[])) ?? null) as never,
		run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
	})
	const kv = new Map<string, string>()
	const env = { DB: { prepare: (sql: string) => stmt(sql) }, PRO_KEY: 'clave', PRO: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) } } as unknown as ProEnv
	const call = async (path: string, print: string, body: Record<string, unknown>, username?: string) => {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' }
		if (username) headers.Cookie = `tpw=${await whoToken(print, `u-${username}`, username, 'clave', 1000)}`
		const req = new Request(`https://app.terminalp2p.com${path}`, { method: 'POST', headers, body: JSON.stringify({ print, ...body }) })
		const res = (await proApi(req, new URL(req.url), env, 2000, fetch))!
		return { status: res.status, body: (await res.json()) as { look?: { preset: string; vars: Record<string, string> } | null } }
	}
	const p1 = 'a'.repeat(64)
	const p2 = 'b'.repeat(64)
	assert.equal((await call('/pro/look/save', p1, { look: { preset: 'midnight' } })).status, 403)
	assert.equal((await call('/pro/look/save', p1, { look: { preset: 'midnight', vars: { accent: '#ff00aa' } } }, 'Ana')).status, 200)
	const other = await call('/pro/look', p2, {}, 'ana')
	assert.equal(other.body.look?.preset, 'midnight')
	assert.equal(other.body.look?.vars.accent, '#ff00aa')
	assert.equal((await call('/pro/look', p2, {}, 'leo')).body.look, null)
})
