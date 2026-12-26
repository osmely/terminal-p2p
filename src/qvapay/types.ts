// Formas de respuesta de la API P2P de QvaPay (https://www.qvapay.com/docs/p2p/list).
// Los decimales llegan como string en el listado y como number en el detalle.

export type Num = string | number
export type OfferType = 'buy' | 'sell'
export type OfferStatus = 'open' | 'processing' | 'paid' | 'revision' | 'completed' | 'cancelled'

export interface P2PUser {
	uuid: string
	username: string
	name?: string
	// Foto de perfil: ruta en media.qvapay.com (profiles/…) o null
	image?: string | null
	kyc?: boolean
	vip?: boolean
	golden_check?: boolean
	phone_verified?: boolean
	telegram_verified?: boolean
	rating_avg?: number
	rating_count?: number
	_count?: { P2P?: number; P2P_Peer?: number }
}

export interface Pause {
	reason: 'owner' | 'taker_left'
	until: string | null
}

export interface P2POrder {
	uuid: string
	amount: Num
	receive: Num
	status: string
	payment_window_expires_at?: string | null
	tx_id?: string | null
	created_at?: string
	Taker?: P2PUser
	// En el detalle de una oferta por rango: tu valoración de esa orden (o null)
	my_rating?: { rating: string | number; editable_until?: string | null } | null
}

export interface P2POffer {
	uuid: string
	type: OfferType
	coin: string
	amount: Num
	receive: Num
	status: OfferStatus
	only_vip?: boolean
	private?: boolean
	// Mensaje público (lo pone una cuenta GOLD)
	message?: string | null
	// El banco de la tarjeta (CUP, MLC y Tropical): BANDEC, BPA o METROPOLITANO
	bank?: string | null
	// Efectivo (CUP, USD y EUR): dónde es la entrega, de lo que puso quien publica cotejado con las listas oficiales.
	// place: «Playa, La Habana» (o solo la provincia); null si no es efectivo o no se reconoció
	place?: string | null
	place_detail?: { province_code?: string | null; province?: string | null; municipality?: string | null } | null
	offer_kind?: 'fixed' | 'flexible'
	available_amount?: Num | null
	reserved_amount?: Num | null
	order_min?: Num | null
	order_max?: Num | null
	pause?: Pause | null
	requirements?: Record<string, number> | null
	created_at?: string
	updated_at?: string
	// Fin del plazo para pagar una vez tomada la oferta
	payment_window_expires_at?: string | null
	User?: P2PUser
	Peer?: P2PUser | null
	Orders?: P2POrder[]
	// Solo visibles para el creador y la contraparte
	details?: Record<string, string> | { name: string; value: string }[] | null
	tx_id?: string | null
	// Con my=true, en una oferta por rango de la que tomaste una parte
	my_order?: { uuid: string; amount: Num; receive: Num; status: string; created_at?: string; payment_window_expires_at?: string | null } | null
	requirements_met?: boolean
	// Solo en el detalle, si no cumples alguno: cuál, cuánto pide y cuánto tienes
	requirements_missing?: { key: string; required: number; actual: number }[]
	// Solo en el detalle: calificaciones de la operación y el id numérico de quien consulta
	Ratings?: { rater: string | number; rated: string | number; rating: string | number; editable_until?: string | null; order_id?: string | null }[]
	currentUserId?: string | number
}

// Datos de una moneda (GET /coins): working_data son los campos de pago que pide
export interface PaymentField {
	name: string
	type?: string
	label?: string
	placeholder?: string
	required?: boolean
	options?: { value: string }[]
}

export interface Coin {
	tick: string
	name: string
	enabled_p2p?: boolean
	working_data?: PaymentField[] | null
}

export interface CoinCategory {
	name: string
	Coins?: Coin[]
}

export type Requirements = Partial<Record<'min_completed' | 'min_rating' | 'min_account_days' | 'min_trustscore', number>>

export interface CreateOfferBody {
	type: OfferType
	coin: string
	amount: number
	receive: number
	details: { name: string; value: string }[]
	offer_kind?: 'fixed' | 'flexible'
	order_min?: number
	order_max?: number
	requirements?: Requirements
	only_vip?: 0 | 1
	private?: 0 | 1
	message?: string
	idempotency_key?: string
}

export interface EditOfferBody {
	amount?: number
	available_amount?: number
	receive?: number
	order_min?: number
	order_max?: number
	requirements?: Requirements
	message?: string | null
	only_vip?: 0 | 1
	// Solo de privada a pública
	private?: false
	// Convertir una fija en una por partes (no tiene vuelta atrás)
	offer_kind?: 'flexible'
}

export interface Paginated<T> {
	current_page: number
	data: T[]
	per_page: number
	total: number
	promoted?: { slot: unknown; offer: P2POffer | null } | null
}

export interface ListParams {
	page?: number
	take?: number
	type?: OfferType
	coin?: string
	orderBy?: 'updated_at' | 'created_at' | 'amount' | 'receive' | 'ratio' | 'best_rate' | 'rating' | 'trades'
	orderType?: 'asc' | 'desc'
	my?: boolean
	status?: OfferStatus
	offer_kind?: 'fixed' | 'flexible'
	// Con my: días (AAAA-MM-DD, UTC) de updated_at, los dos incluidos; y sin agrupar por estado, para que vengan por fecha
	date_from?: string
	date_to?: string
	sortByStatus?: boolean
	// Solo ofertas publicadas por cuentas VIP
	vip_maker?: 1
	// Solo las ofertas abiertas de ese usuario (UUID o username)
	peer?: string
}

export interface ChatMessage {
	id: string
	peer_id: string
	message: string | null
	image: string | null
	created_at: string
	is_moderator?: boolean
	moderator_name?: string | null
}

// Un comprobante de pago de una operación (GET /p2p/:uuid/attachments). QvaPay nunca devuelve el nombre del archivo
export interface Attachment {
	uuid: string
	kind: string
	mime: string
	size: number
	// Lo subiste tú
	mine: boolean
	created_at: string
}

export interface AttachmentLimits {
	max_bytes: number
	max_per_party: number
	remaining: number
	can_upload: boolean
	// Un comprobante tuyo basta para marcar el pago sin referencia
	proof_replaces_tx_id: boolean
}

export interface Averages {
	[coin: string]: {
		name: string
		average: number
		average_buy: number
		average_sell: number
		median?: number
		median_buy?: number
		median_sell?: number
		count: number
		count_buy?: number
		count_sell?: number
		window_hours?: number
	}
}

// GET /p2p/completed_pairs_average: tasas de las operaciones completadas (48 h, sin fecha)
export interface CompletedRates {
	average: number
	average_buy: number
	average_sell: number
	median_buy: number
	median_sell: number
	count: number
	window_hours: number
	offers: number[]
}

export interface Me {
	uuid: string
	username: string
	balance: number
	kyc: boolean
	golden_check: boolean
	p2p_enabled: boolean
	image?: string | null
	// Cuenta VIP: puede tomar las ofertas «solo VIP»
	vip?: boolean
}

// GET /user/extended: el perfil con sus números de P2P (con los que QvaPay mide min_completed y min_rating)
export interface MeExtended extends Me {
	p2p_completed_count?: number
	p2p_average_rating?: number
	p2p_raters_count?: number
}

export const num = (v: Num | null | undefined): number => (v == null ? 0 : typeof v === 'number' ? v : Number(v))

// Método de pago guardado en QvaPay (GET /user/payment-methods)
export interface SavedMethod {
	id: string
	name: string
	// Los campos del método, con los mismos nombres que pide el formulario de esa moneda («Nro de tarjeta»…)
	details: Record<string, string> | string
	coin?: { tick?: string; name?: string } | null
}

// GET /stocks/portfolio (https://www.qvapay.com/docs/stocks/portfolio): las acciones del usuario en QvaPay, el resumen
// y su historial de compras y ventas. Llega dentro de { success, data }
export interface StockPosition {
	symbol: string
	quantity: Num
	avg_cost: Num
	current_price: Num
	market_value: Num
	cost_basis: Num
	unrealized_pnl: Num
	unrealized_pnl_percent: Num
}
export interface StockTrade {
	uuid?: string
	id?: string
	symbol: string
	type: 'buy' | 'sell' | string
	quantity: Num
	market_price?: Num
	effective_price: Num
	spread_percent?: Num
	fee_amount?: Num
	total_amount: Num
	realized_pnl?: Num | null
	after_hours?: boolean
	created_at: string
}
export interface StockPortfolio {
	positions?: StockPosition[]
	summary?: { total_market_value?: Num; total_cost_basis?: Num; total_unrealized_pnl?: Num; total_unrealized_pnl_percent?: Num; market_open?: boolean }
	trades?: StockTrade[]
	pagination?: { page?: number; take?: number }
}
