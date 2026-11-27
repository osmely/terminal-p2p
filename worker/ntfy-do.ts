// El objeto que guarda los avisos de ntfy y la parte que habla con la app (ver ntfyhub.ts)
import { DurableObject } from 'cloudflare:workers'
import { hub, KEEPALIVE_MS, NTFY_KEEP_MS, ntfyId, sec, sinceOf, TOPIC, type NtfyMessage, type NtfyNamespace, type NtfyPublish } from './ntfyhub.ts'

export class NtfyHub extends DurableObject {
	private ready = false
	private init() {
		if (this.ready) return
		this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS msg (id TEXT PRIMARY KEY, topic TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL)')
		this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS msg_topic ON msg (topic, at)')
		this.ready = true
	}

	async fetch(req: Request): Promise<Response> {
		this.init()
		const url = new URL(req.url)
		const topic = url.searchParams.get('topic') ?? ''
		if (url.pathname === '/pub' && req.method === 'POST') {
			const p = (await req.json()) as NtfyPublish
			if (!TOPIC.test(p.topic)) return new Response('topic', { status: 400 })
			const now = Date.now()
			const m: NtfyMessage = {
				id: ntfyId(),
				time: sec(now),
				expires: sec(now + NTFY_KEEP_MS),
				event: 'message',
				topic: p.topic,
				title: p.title,
				message: p.message,
				priority: p.priority,
				...(p.tags?.length ? { tags: p.tags } : {}),
				...(p.click ? { click: p.click } : {}),
				...(p.action ? { actions: [{ id: ntfyId(10), action: 'view' as const, label: p.action.label, url: p.action.url, clear: false }] } : {}),
			}
			const json = JSON.stringify(m)
			this.ctx.storage.sql.exec('DELETE FROM msg WHERE at < ?', now - NTFY_KEEP_MS)
			this.ctx.storage.sql.exec('INSERT INTO msg (id, topic, at, json) VALUES (?, ?, ?, ?)', m.id, m.topic, now, json)
			let listening = 0
			for (const ws of this.ctx.getWebSockets(p.topic))
				try {
					ws.send(json)
					listening++
				} catch {}
			return Response.json({ id: m.id, listening })
		}
		if (!TOPIC.test(topic)) return new Response('topic', { status: 400 })
		if (url.pathname === '/poll') return Response.json(this.since(topic, sinceOf(url.searchParams.get('since'), Date.now()), url.searchParams.get('id')))
		if (url.pathname === '/listening') return Response.json({ listening: this.ctx.getWebSockets(topic).length })
		if (url.pathname === '/ws' && req.headers.get('Upgrade') === 'websocket') {
			const pair = new WebSocketPair()
			this.ctx.acceptWebSocket(pair[1], [topic])
			return new Response(null, { status: 101, webSocket: pair[0] })
		}
		return new Response('no', { status: 404 })
	}

	// Lo guardado de un tema: desde «since» o el mensaje «id» (lo que pide el iPhone tras el poll_request)
	private since(topic: string, since: { at?: number; id?: string } | null, id: string | null): NtfyMessage[] {
		const now = Date.now()
		const rows = [...this.ctx.storage.sql.exec<{ id: string; at: number; json: string }>('SELECT id, at, json FROM msg WHERE topic = ? AND at >= ? ORDER BY at, id', topic, now - NTFY_KEEP_MS)]
		if (id) return rows.filter((r) => r.id === id).map((r) => JSON.parse(r.json))
		if (!since) return []
		let from = 0
		if (since.id) {
			const i = rows.findIndex((r) => r.id === since.id)
			// Un id que ya no está (viejo): se manda todo lo guardado
			from = i < 0 ? 0 : i + 1
		} else from = rows.findIndex((r) => r.at >= (since.at ?? 0))
		return from < 0 ? [] : rows.slice(from).map((r) => JSON.parse(r.json))
	}

	async webSocketMessage() {}
	async webSocketClose(ws: WebSocket, code: number) {
		try {
			ws.close(code === 1005 ? 1000 : code)
		} catch {}
	}
}

const event = (topic: string, kind: 'open' | 'keepalive') => JSON.stringify({ id: ntfyId(), time: sec(Date.now()), event: kind, topic })
const CORS = { 'Access-Control-Allow-Origin': '*' }

// avisos.terminalp2p.com: lo que pide la app ntfy
export async function ntfyServe(req: Request, ns: NtfyNamespace | undefined): Promise<Response> {
	const url = new URL(req.url)
	if (req.method === 'OPTIONS') return new Response(null, { headers: { ...CORS, 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET' } })
	if (!ns) return new Response('no', { status: 404 })
	if (url.pathname === '/' || url.pathname === '/v1/health') return Response.json({ healthy: true }, { headers: CORS })
	if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n')
	const [, topics, what] = /^\/([^/]+)\/(json|ws|auth|sse|raw)$/.exec(url.pathname) ?? []
	if (!topics) return req.method === 'GET' ? Response.json({ code: 40401, http: 404, error: 'page not found' }, { status: 404, headers: CORS }) : Response.json({ code: 40301, http: 403, error: 'forbidden' }, { status: 403, headers: CORS })
	const list = topics.split(',')
	if (list.length > 1 || !TOPIC.test(list[0])) return Response.json({ code: 40009, http: 400, error: 'invalid topic' }, { status: 400, headers: CORS })
	const topic = list[0]
	if (what === 'auth') return Response.json({ success: true }, { headers: CORS })
	if (what !== 'json' && what !== 'ws') return Response.json({ code: 40401, http: 404, error: 'page not found' }, { status: 404, headers: CORS })
	if (req.method !== 'GET') return Response.json({ code: 40301, http: 403, error: 'forbidden' }, { status: 403, headers: CORS })

	const q = url.searchParams
	const poll = q.has('poll') && q.get('poll') !== '0'
	const stored = async () => {
		const p = new URLSearchParams({ topic, since: q.get('since') ?? (poll ? 'all' : ''), ...(q.get('id') ? { id: q.get('id')! } : {}) })
		return (await (await hub(ns).fetch(new Request(`https://ntfy/poll?${p}`))).json()) as NtfyMessage[]
	}
	if (poll) {
		const msgs = await stored()
		return new Response(msgs.map((m) => `${JSON.stringify(m)}\n`).join(''), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', ...CORS } })
	}

	// En vivo: el Worker hace de puente entre el teléfono y el objeto, y manda los keepalive
	const up = (await hub(ns).fetch(new Request(`https://ntfy/ws?topic=${topic}`, { headers: { Upgrade: 'websocket' } }))).webSocket
	if (!up) return new Response('no', { status: 503 })
	up.accept()
	const first = [event(topic, 'open'), ...(await stored()).map((m) => JSON.stringify(m))]

	if (what === 'ws') {
		if (req.headers.get('Upgrade') !== 'websocket') return new Response('websocket', { status: 400 })
		const pair = new WebSocketPair()
		const phone = pair[1]
		phone.accept()
		const ka = setInterval(() => {
			try {
				phone.send(event(topic, 'keepalive'))
			} catch {}
		}, KEEPALIVE_MS)
		const end = () => {
			clearInterval(ka)
			try {
				up.close()
			} catch {}
			try {
				phone.close()
			} catch {}
		}
		for (const m of first) phone.send(m)
		up.addEventListener('message', (e) => {
			try {
				phone.send(String(e.data))
			} catch {}
		})
		up.addEventListener('close', end)
		phone.addEventListener('close', end)
		phone.addEventListener('error', end)
		return new Response(null, { status: 101, webSocket: pair[0] })
	}

	// JSON en flujo: una línea por mensaje
	const enc = new TextEncoder()
	let ka: ReturnType<typeof setInterval> | null = null
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			const send = (s: string) => {
				try {
					c.enqueue(enc.encode(`${s}\n`))
				} catch {}
			}
			for (const m of first) send(m)
			up.addEventListener('message', (e) => send(String(e.data)))
			up.addEventListener('close', () => {
				clearInterval(ka)
				try {
					c.close()
				} catch {}
			})
			ka = setInterval(() => send(event(topic, 'keepalive')), KEEPALIVE_MS)
		},
		cancel() {
			clearInterval(ka)
			try {
				up.close()
			} catch {}
		},
	})
	return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache', ...CORS } })
}
