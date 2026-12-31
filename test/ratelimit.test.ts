import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QVAPAY_BUCKETS, RateLimiter } from '../src/ratelimit.ts'

test('no pasa de max llamadas por ventana y respeta el orden (las de fondo dejan un hueco libre)', async () => {
	const limiter = new RateLimiter({ k: { max: 3, windowMs: 200 } })
	const t0 = Date.now()
	const done: [number, number][] = []
	await Promise.all([0, 1, 2, 3].map((i) => limiter.run('k', async () => void done.push([i, Date.now() - t0]))))
	assert.deepEqual(
		done.map(([i]) => i),
		[0, 1, 2, 3],
	)
	assert.ok(done[1][1] < 100, 'las dos primeras salen de inmediato')
	assert.ok(done[2][1] >= 195, `la tercera espera la ventana (${done[2][1]} ms)`)
})

test('el hueco reservado: una urgente sale al momento aunque las de fondo llenen la cola', async () => {
	const limiter = new RateLimiter({ k: { max: 3, windowMs: 300 } })
	for (let i = 0; i < 6; i++) void limiter.run('k', async () => {})
	await new Promise((r) => setTimeout(r, 30))
	const t0 = Date.now()
	await limiter.run('k', async () => {}, true)
	assert.ok(Date.now() - t0 < 60, `la urgente no espera la ventana (${Date.now() - t0} ms)`)
})

test('un fallo no bloquea la cola', async () => {
	const limiter = new RateLimiter({ k: { max: 5, windowMs: 1000 } })
	await assert.rejects(limiter.run('k', async () => Promise.reject(new Error('boom'))))
	assert.equal(await limiter.run('k', async () => 42), 42)
})

test('penalize bloquea el bucket tras un 429', async () => {
	const limiter = new RateLimiter({ k: { max: 5, windowMs: 1000 } })
	limiter.penalize('k', 150)
	const t0 = Date.now()
	await limiter.run('k', async () => {})
	assert.ok(Date.now() - t0 >= 140)
})

test('las urgentes pasan delante de las que esperan, sin pasar del cupo', async () => {
	const limiter = new RateLimiter({ k: { max: 1, windowMs: 120 } })
	const done: string[] = []
	const job = (name: string, urgent = false) => limiter.run('k', async () => void done.push(name), urgent)
	const all = [job('a'), job('b'), job('c')]
	// Llega mientras b y c esperan su turno
	await new Promise((r) => setTimeout(r, 20))
	all.push(job('radar', true))
	assert.ok(limiter.waitMs('k') > 0, 'con cola, hay que esperar')
	await Promise.all(all)
	assert.deepEqual(done, ['a', 'radar', 'b', 'c'])
	await new Promise((r) => setTimeout(r, 130))
	assert.equal(limiter.waitMs('k'), 0)
})

test('prioridades: el chat (2) sale antes que el detalle de la oferta (1), y este antes que lo de fondo', async () => {
	const limiter = new RateLimiter({ k: { max: 1, windowMs: 100 } })
	const done: string[] = []
	const job = (name: string, p: 0 | 1 | 2 = 0) => limiter.run('k', async () => void done.push(name), p)
	const all = [job('a'), job('b'), job('c')]
	await new Promise((r) => setTimeout(r, 20))
	all.push(job('detalle', 1), job('chat', 2), job('detalle2', 1))
	await Promise.all(all)
	assert.deepEqual(done, ['a', 'chat', 'detalle', 'detalle2', 'b', 'c'])
})

test('prioridades: tomar una oferta (3) sale antes que el chat (2) y que todo lo demás', async () => {
	const limiter = new RateLimiter({ k: { max: 1, windowMs: 100 } })
	const done: string[] = []
	const job = (name: string, p: 0 | 1 | 2 | 3 = 0) => limiter.run('k', async () => void done.push(name), p)
	const all = [job('a'), job('b')]
	await new Promise((r) => setTimeout(r, 20))
	all.push(job('chat', 2), job('detalle', 1), job('tomar', 3))
	await Promise.all(all)
	assert.deepEqual(done, ['a', 'tomar', 'chat', 'detalle', 'b'])
})

// Cuántas salen como mucho en cualquier ventana de `per` ms, con mucha cola y todas urgentes (sin hueco reservado)
async function burst(name: keyof typeof QVAPAY_BUCKETS, jobs: number, per: number) {
	let now = 0
	const real = globalThis.setTimeout
	const at: number[] = []
	// El reloj de mentira avanza lo que cada espera pide: así un minuto de cola se prueba al momento
	globalThis.setTimeout = ((fn: () => void, ms = 0) => real(() => ((now += ms), fn()), 0)) as typeof setTimeout
	try {
		const l = new RateLimiter(QVAPAY_BUCKETS, () => now)
		await Promise.all(Array.from({ length: jobs }, () => l.run(name, async () => void at.push(now), 1)))
	} finally {
		globalThis.setTimeout = real
	}
	return Math.max(...at.map((t) => at.filter((x) => x >= t && x < t + per).length))
}

test('los cupos no pasan de lo que QvaPay deja en ninguna ventana', async () => {
	const allowed: [keyof typeof QVAPAY_BUCKETS, number, number][] = [
		['list', 25, 60_000], ['general', 3, 5_000], ['chat', 120, 60_000], ['chatSend', 30, 60_000], ['chatImage', 10, 60_000], ['proof', 6, 60_000], ['rate', 20, 60_000],
		['cancel', 1, 5_000], ['received', 1, 5_000], ['edit', 1, 5_000], ['paid', 1, 10_000], ['create', 1, 10_000], ['pause', 5, 60_000], ['apply', 4, 60_000], ['completed', 10, 60_000],
	]
	for (const [name, max, per] of allowed) {
		const got = await burst(name, max * 3 + 2, per)
		assert.ok(got <= max && got >= 1, `${name}: ${got} en ${per} ms (QvaPay deja ${max})`)
	}
})

test('used: cuenta las de la ventana y las que esperan', async () => {
	const l = new RateLimiter({ k: { max: 1, windowMs: 80 } })
	assert.equal(l.used('k'), 0)
	const all = [l.run('k', async () => {}), l.run('k', async () => {})]
	await new Promise((r) => setTimeout(r, 10))
	assert.equal(l.used('k'), 2)
	await Promise.all(all)
	await new Promise((r) => setTimeout(r, 90))
	assert.equal(l.used('k'), 0)
})
