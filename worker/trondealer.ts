// Cobro en USDT con TronDealer (www.trondealer.com, la pasarela de QvaPay): una dirección de un solo uso por pedido, en
// TRON (TRC20) o en BSC (BEP20), y un aviso firmado cuando llega el pago. El aviso solo dice qué pedido mirar: el pago
// cuenta cuando su API lo da por confirmado, igual que la factura de QvaPay. TronDealer barre lo cobrado cada 10 minutos
// a la cuenta de QvaPay de la tienda (eso se elige al dar de alta la tienda en TronDealer, no aquí)
import { hex, hmac, same } from './crypto.ts'

export type UsdtNet = 'tron' | 'bsc'
export const USDT_NETS: readonly UsdtNet[] = ['tron', 'bsc']

export interface TronDealerEnv {
	// La API key de la tienda en TronDealer (td_…) y el secreto de sus avisos: npx wrangler secret put … (--env staging)
	TRONDEALER_API_KEY?: string
	TRONDEALER_WEBHOOK_SECRET?: string
	// La cuenta de QvaPay a la que TronDealer debe mandar lo cobrado (variable, no secreto). Se vigila cada hora: si en
	// TronDealer cambia (alguien con la API key podría desviar los cobros), el pago con USDT se apaga
	TRONDEALER_QVAPAY_ACCOUNT?: string
}

const BASE = 'https://www.trondealer.com'
// Solo estables: en TRON, USDT; en BSC, USDT y USDC (TRX, BNB… cambian de precio y no se aceptan)
const STABLE: Record<UsdtNet, ReadonlySet<string>> = { tron: new Set(['USDT']), bsc: new Set(['USDT', 'USDC']) }
const prefix = (net: UsdtNet) => (net === 'tron' ? '/api/v2/tron' : '/api/v2')

export class TronDealerError extends Error {}

async function call<T>(env: TronDealerEnv, path: string, body: unknown, fetcher: typeof fetch, method = 'POST'): Promise<T> {
	if (!env.TRONDEALER_API_KEY) throw new TronDealerError('El pago con USDT aún no está activado')
	const res = await fetcher(`${BASE}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-api-key': env.TRONDEALER_API_KEY },
		...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
	})
	const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string }
	if (!res.ok) throw new TronDealerError(`TronDealer: ${data.error ?? data.message ?? res.status}`)
	return data
}

const validAddress = (net: UsdtNet, a: string) => (net === 'tron' ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a) : /^0x[0-9a-fA-F]{40}$/.test(a))

// Una dirección nueva, de un solo uso, con el pedido como etiqueta (la misma etiqueta devuelve la misma dirección)
export async function assignAddress(env: TronDealerEnv, net: UsdtNet, label: string, fetcher: typeof fetch = fetch): Promise<string> {
	const r = await call<{ wallet?: { address?: string } }>(env, `${prefix(net)}/wallets/assign`, { label, single_use: true }, fetcher)
	const a = String(r.wallet?.address ?? '')
	if (!validAddress(net, a)) throw new TronDealerError('TronDealer no devolvió una dirección válida')
	return a
}

export interface Deposit {
	// Hash de la transacción y su índice: una misma transacción puede traer más de un pago
	key: string
	amount: number
	asset: string
	// Ya cuenta (confirmado en la red); si no, se vio pero aún se está confirmando
	confirmed: boolean
}

// Los pagos en estables que recibió una dirección, según TronDealer
export async function deposits(env: TronDealerEnv, net: UsdtNet, address: string, fetcher: typeof fetch = fetch): Promise<Deposit[]> {
	const r = await call<{ transactions?: Record<string, unknown>[] }>(env, `${prefix(net)}/wallets/transactions`, { address, limit: 50 }, fetcher)
	const mine = (to: unknown) => (net === 'tron' ? String(to ?? address) === address : String(to ?? address).toLowerCase() === address.toLowerCase())
	return (r.transactions ?? [])
		.filter((t) => STABLE[net].has(String(t.asset)) && mine(t.to_address))
		.map((t) => ({
			key: `${String(t.tx_hash ?? t.tx_id ?? '').toLowerCase()}:${String(t.log_index ?? t.event_index ?? 0)}`,
			amount: Number(t.amount),
			asset: String(t.asset),
			confirmed: ['confirmed', 'notified', 'swept'].includes(String(t.status)),
		}))
		.filter((d) => !d.key.startsWith(':') && Number.isFinite(d.amount) && d.amount > 0)
}

// Un hash de transacción bien escrito para la red: TRON, 64 cifras hexadecimales (sin 0x); BSC, 0x y 64. null si no
export function cleanTxHash(net: UsdtNet, v: unknown): string | null {
	const h = String(v ?? '').trim()
	if (net === 'tron') {
		const t = h.replace(/^0x/i, '')
		return /^[0-9a-fA-F]{64}$/.test(t) ? t.toLowerCase() : null
	}
	return /^0x[0-9a-fA-F]{64}$/.test(h) ? h.toLowerCase() : null
}

// Declara un pago por su hash: TronDealer deja de mirar una dirección de un solo uso tras el primer barrido, y un segundo
// pago a ella solo se ve así. Lo comprueba en la red (idempotente; 5 por minuto como mucho)
export async function checkHash(env: TronDealerEnv, net: UsdtNet, address: string, txHash: string, fetcher: typeof fetch = fetch) {
	const r = await call<{ credited?: boolean; confirmations?: number; new_transactions?: number; duplicates?: number }>(
		env,
		`${prefix(net)}/wallets/check-hash`,
		net === 'tron' ? { address, tx_hash: txHash } : { network: net, address, tx_hash: txHash },
		fetcher,
	)
	return { credited: !!r.credited, confirmations: Number(r.confirmations ?? 0) }
}

// La configuración de la tienda en TronDealer: a dónde manda lo cobrado y a dónde avisa
export async function clientConfig(env: TronDealerEnv, fetcher: typeof fetch = fetch) {
	const r = await call<{ client?: Record<string, unknown> } & Record<string, unknown>>(env, '/api/v2/clients/me', null, fetcher, 'GET')
	const c = (r.client ?? r) as Record<string, unknown>
	return { payout: String(c.payout_method ?? ''), account: String(c.qvapay_account ?? ''), webhook: String(c.webhook_url ?? ''), active: c.is_active !== false }
}

// El aviso viene firmado: X-Signature-256 = «sha256=» + HMAC-SHA256 del cuerpo tal cual llegó, con el secreto de la tienda
export async function validSignature(secret: string | undefined, raw: string, header: string | null): Promise<boolean> {
	const m = /^sha256=([0-9a-f]{64})$/i.exec((header ?? '').trim())
	if (!secret || !m) return false
	return same(hex(await hmac(secret, raw)), m[1].toLowerCase())
}

// Lo que tiene que llegar en USDT por un pedido de `usd`. Con el barrido a QvaPay, TronDealer no cobra comisión (llegó
// entero el pago de prueba del 2026-12-13): lo mismo que en USD. Con `fee`, se suma su comisión de los barridos a una
// billetera (0.4 %, y como mínimo 0.30 si el pago es de menos de 10), redondeado arriba al céntimo
export function usdtPrice(usd: number, fee = false) {
	if (!fee) return Math.round(usd * 100) / 100
	const f = usd < 10 ? Math.max(0.3, usd * 0.004) : usd * 0.004
	return Math.ceil((usd + f) * 100 - 1e-9) / 100
}

// El enlace al explorador de una dirección o una transacción (para el panel)
export const explorer = (net: UsdtNet, kind: 'address' | 'tx', id: string) =>
	net === 'tron' ? `https://tronscan.org/#/${kind === 'tx' ? 'transaction' : 'address'}/${id}` : `https://bscscan.com/${kind}/${id}`
