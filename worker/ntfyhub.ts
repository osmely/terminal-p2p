// Mini servidor ntfy (avisos.terminalp2p.com): la app ntfy del móvil se suscribe a su tema y recibe los avisos del
// terminal con prioridad (la máxima suena como alarma). Solo la parte del protocolo de ntfy que usa la app: suscribirse
// (WebSocket o JSON en flujo), pedir lo guardado (poll / since) y comprobar el acceso. Publicar solo puede el terminal.
//
// Los avisos los guarda un Durable Object (NtfyHub) 12 horas. El teléfono no se conecta al objeto: se conecta al Worker,
// que abre un WebSocket con el objeto (que hiberna mientras no hay avisos) y le manda al teléfono un «keepalive» cada
// 45 s. Así el objeto solo despierta al publicar. En iPhone, Apple solo deja despertar la app por su sistema de avisos:
// se le pide a ntfy.sh que mande el «poll_request» (como hace ntfy con upstream-base-url) y la app viene a leerlo aquí

export const NTFY_KEEP_MS = 12 * 3600_000
export const KEEPALIVE_MS = 45_000
export const TOPIC = /^[A-Za-z0-9_-]{1,64}$/
const UPSTREAM = 'https://ntfy.sh'

export interface NtfyMessage {
	id: string
	time: number
	expires?: number
	event: 'message' | 'open' | 'keepalive'
	topic: string
	title?: string
	message?: string
	priority?: number
	tags?: string[]
	click?: string
	actions?: { id: string; action: 'view'; label: string; url: string; clear: boolean }[]
}
export interface NtfyPublish {
	topic: string
	title: string
	message: string
	priority: 1 | 2 | 3 | 4 | 5
	tags?: string[]
	click?: string
	action?: { label: string; url: string }
}
interface NtfyStub {
	fetch(req: Request): Promise<Response>
}
export interface NtfyNamespace {
	idFromName(name: string): unknown
	get(id: unknown): NtfyStub
}

const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
export const ntfyId = (n = 12) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => ID_CHARS[b % ID_CHARS.length]).join('')
export const sec = (ms: number) => Math.floor(ms / 1000)

// «since» de ntfy: all, un id de mensaje, un instante unix (s) o una duración (10m, 2h, 30s)
export function sinceOf(v: string | null, now: number): { at?: number; id?: string } | null {
	if (!v) return null
	if (v === 'all') return { at: 0 }
	if (/^\d{9,11}$/.test(v)) return { at: Number(v) * 1000 }
	const d = /^(\d+)([smhd])$/.exec(v)
	if (d) return { at: now - Number(d[1]) * { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[d[2] as 's' | 'm' | 'h' | 'd'] }
	if (/^[A-Za-z0-9]{1,20}$/.test(v)) return { id: v }
	return null
}

export const hub = (ns: NtfyNamespace) => ns.get(ns.idFromName('ntfy'))

// Publica en un tema (lo usa el terminal, nunca desde fuera). base: la dirección del servidor, para el aviso al iPhone
export async function ntfyPublish(ns: NtfyNamespace, base: string, p: NtfyPublish, fetcher: typeof fetch = fetch) {
	const res = await hub(ns).fetch(new Request('https://ntfy/pub', { method: 'POST', body: JSON.stringify(p) }))
	if (!res.ok) throw new Error(`ntfy: ${res.status}`)
	const r = (await res.json()) as { id: string; listening: number }
	// El iPhone: ntfy.sh le manda a Apple un aviso «hay algo» con el id, y la app lo viene a buscar aquí
	const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${base}/${p.topic}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')
	const up = await fetcher(`${UPSTREAM}/${hash}`, { method: 'POST', headers: { 'X-Poll-ID': r.id }, body: '', signal: AbortSignal.timeout(5000) }).catch((e: Error) => e)
	if (up instanceof Error || !up.ok) console.error(`ntfy: ntfy.sh no aceptó el aviso para iPhone: ${up instanceof Error ? up.message : up.status}`)
	return r
}

export const ntfyListening = async (ns: NtfyNamespace, topic: string) =>
	((await (await hub(ns).fetch(new Request(`https://ntfy/listening?topic=${encodeURIComponent(topic)}`))).json()) as { listening: number }).listening

