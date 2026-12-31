// Ventana deslizante por bucket. Cada bucket corre sus tareas en serie y
// espera lo necesario para no pasar de `max` llamadas cada `windowMs`.

export interface BucketSpec {
	max: number
	windowMs: number
}

// Límites documentados por QvaPay (vistos en qvapay.com/docs el 30 dic 2026), con algo de margen
export const QVAPAY_BUCKETS = {
	list: { max: 22, windowMs: 60_000 }, // GET /p2p: 25/min por cuenta
	general: { max: 3, windowMs: 5_500 }, // resto: 3 cada 5 s
	chat: { max: 90, windowMs: 60_000 }, // GET /p2p/:uuid/chat: 120/min, sumando todos los chats
	chatSend: { max: 25, windowMs: 60_000 }, // POST /p2p/:uuid/chat, texto: 30 mensajes/min
	chatImage: { max: 8, windowMs: 60_000 }, // POST /p2p/:uuid/chat, imagen: 10/min (aparte: subir una no frena el texto)
	proof: { max: 5, windowMs: 60_000 }, // POST /p2p/:uuid/attachments: 6/min
	rate: { max: 16, windowMs: 60_000 }, // POST y PATCH /p2p/:uuid/rate: 20/min
	cancel: { max: 1, windowMs: 5_500 }, // POST /p2p/:uuid/cancel: 1 cada 5 s
	paid: { max: 1, windowMs: 10_500 }, // POST /p2p/:uuid/paid: 1 cada 10 s
	received: { max: 1, windowMs: 5_500 }, // POST /p2p/:uuid/received: 1 cada 5 s
	averages: { max: 1, windowMs: 60_000 }, // cacheado 60 s del lado del servidor
	completed: { max: 8, windowMs: 60_000 }, // /p2p/completed_pairs_average: 10/min por IP
	create: { max: 1, windowMs: 10_500 }, // POST /p2p/create: 1 cada 10 s
	edit: { max: 1, windowMs: 5_500 }, // POST /p2p/:uuid/edit: 1 cada 5 s
	pause: { max: 5, windowMs: 61_000 }, // POST /p2p/:uuid/pause: 5/min
	apply: { max: 4, windowMs: 61_000 }, // POST /p2p/:uuid/apply: 4/min
	coins: { max: 2, windowMs: 60_000 }, // GET /coins (público)
} satisfies Record<string, BucketSpec>

export type BucketName = keyof typeof QVAPAY_BUCKETS

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Prioridad (más alta, antes): 3 tomar una oferta (se compite por milisegundos); 2 los botones que el usuario pulsa y
// espera (liberar, calificar, comprobante, editar, cambio rápido) y el chat; 1 lo que abre para mirar (una operación,
// una oferta); 0 lo automático (historial, «En curso», mensajes nuevos). true equivale a 1
export type Priority = boolean | 0 | 1 | 2 | 3
const level = (p: Priority) => (p === true ? 1 : p === false ? 0 : p)

interface Job {
	prio: number
	go: () => Promise<unknown>
}

class Bucket {
	private stamps: number[] = []
	// En serie, por orden de llegada; las urgentes (una toma del radar y lo que la sigue) pasan delante de las de fondo
	private queue: Job[] = []
	private busy = false
	private wake: (() => void) | null = null
	// Cuándo pasó la última urgente: justo después suele venir otra (la oferta y luego su chat)
	private lastUrgent = -Infinity
	private readonly spec: BucketSpec
	private readonly now: () => number

	constructor(spec: BucketSpec, now: () => number) {
		this.spec = spec
		this.now = now
	}

	run<T>(fn: () => Promise<T>, priority: Priority = false): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const prio = level(priority)
			const urgent = prio > 0
			const job: Job = { prio, go: () => Promise.resolve().then(fn).then(resolve, reject) }
			// Delante de todas las de menos prioridad (el chat pasa delante del detalle, y este de las de fondo)
			const at = urgent ? this.queue.findIndex((j) => j.prio < prio) : -1
			if (at < 0) this.queue.push(job)
			else this.queue.splice(at, 0, job)
			// Si la cola dormía esperando turno para una de fondo, la urgente la despierta: tiene su hueco reservado
			if (urgent) {
				this.lastUrgent = this.now()
				this.wake?.()
			}
			void this.pump()
		})
	}

	// Lo que esperaría ahora una llamada (una ventana entera si ya hay otras delante)
	waitMs() {
		if (this.queue.length || this.busy) return this.spec.windowMs
		const t = this.now()
		const live = this.stamps.filter((s) => t - s < this.spec.windowMs)
		return live.length < this.spec.max ? 0 : this.spec.windowMs - (t - live[0])
	}

	// Cuántas llamadas llevamos en la ventana, contando las que esperan
	used() {
		const t = this.now()
		return this.stamps.filter((s) => t - s < this.spec.windowMs).length + this.queue.length
	}

	// Tras un 429 nadie más entra hasta que pase `ms`
	penalize(ms: number) {
		const until = this.now() + ms
		this.stamps = Array.from({ length: this.spec.max }, () => until - this.spec.windowMs)
	}

	private async pump() {
		if (this.busy) return
		this.busy = true
		try {
			while (this.queue.length) {
				await this.waitTurn()
				// La que toca se decide después de esperar: una urgente que llegó mientras tanto se lleva el turno
				const job = this.queue.shift()!
				this.stamps.push(this.now())
				// Un fallo no bloquea la cola (lo recibe quien la pidió)
				await job.go()
			}
		} finally {
			this.busy = false
		}
	}

	// Las de fondo dejan siempre un hueco libre (si el cupo es de más de una): lo que el usuario abre o toca
	// (urgente) no espera a que se vacíe una ventana llena por el historial o las operaciones
	private async waitTurn() {
		for (;;) {
			const t = this.now()
			this.stamps = this.stamps.filter((s) => t - s < this.spec.windowMs)
			const urgent = (this.queue[0]?.prio ?? 0) > 0
			// Mientras el usuario está tocando (una urgente hace poco), las de fondo ceden un hueco más
			const busyUser = t - this.lastUrgent < 2 * this.spec.windowMs
			const room = urgent || this.spec.max < 2 ? this.spec.max : Math.max(1, this.spec.max - (busyUser ? 2 : 1))
			if (this.stamps.length < room) return
			const ms = this.spec.windowMs - (t - this.stamps[this.stamps.length - room]) + 5
			await new Promise<void>((r) => {
				const timer = setTimeout(() => ((this.wake = null), r()), ms)
				this.wake = () => (clearTimeout(timer), (this.wake = null), r())
			})
		}
	}
}

export class RateLimiter<K extends string> {
	private buckets = new Map<K, Bucket>()
	private readonly specs: Record<K, BucketSpec>
	private readonly now: () => number

	constructor(specs: Record<K, BucketSpec>, now: () => number = Date.now) {
		this.specs = specs
		this.now = now
	}

	run<T>(key: K, fn: () => Promise<T>, priority: Priority = false): Promise<T> {
		return this.bucket(key).run(fn, priority)
	}

	waitMs(key: K) {
		return this.bucket(key).waitMs()
	}

	used(key: K) {
		return this.bucket(key).used()
	}

	penalize(key: K, ms: number) {
		this.bucket(key).penalize(ms)
	}

	private bucket(key: K): Bucket {
		let b = this.buckets.get(key)
		if (!b) {
			b = new Bucket(this.specs[key], this.now)
			this.buckets.set(key, b)
		}
		return b
	}
}
