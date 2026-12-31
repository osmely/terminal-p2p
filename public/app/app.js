// Terminal P2P — interfaz. Lee la API local (/api/*), nunca habla con QvaPay directamente.
const $ = (id) => document.getElementById(id)
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

const store = {
	get(k, d) {
		try {
			const v = localStorage.getItem(k)
			return v === null ? d : JSON.parse(v)
		} catch {
			return d
		}
	},
	set(k, v) {
		try {
			localStorage.setItem(k, JSON.stringify(v))
		} catch {}
	},
	// Lo que es de cada cuenta (datos de cobro, la factura en curso): con dos cuentas en el mismo navegador, cada una
	// ve lo suyo. Sin cuenta conectada no hay nada. Lo guardado antes de separarlo pasa a la primera cuenta que lo lee
	mineKey(k) {
		const u = typeof bk !== 'undefined' ? String(bk.acct?.username ?? '').toLowerCase() : ''
		return u ? `${k}:${u}` : null
	},
	getMine(k, d) {
		const key = this.mineKey(k)
		if (!key) return d
		const v = this.get(key, undefined)
		if (v !== undefined) return v
		const old = this.get(k, undefined)
		if (old === undefined) return d
		this.set(key, old)
		try {
			localStorage.removeItem(k)
		} catch {}
		return old
	},
	setMine(k, v) {
		const key = this.mineKey(k)
		if (key) this.set(key, v)
	},
}

// ?coin=ETECSA (el enlace «Operar» de la mini app de QvaPay): abre ese mercado y se queda como el elegido
const urlCoin = (() => {
	const q = new URLSearchParams(location.search)
	const c = q.get('coin')
	if (!c) return null
	q.delete('coin')
	history.replaceState(null, '', `${location.pathname}${q.toString() ? `?${q}` : ''}${location.hash}`)
	if (!/^[A-Z_]{2,20}$/.test(c)) return null
	store.set('coin', c)
	return c
})()

const state = {
	coin: urlCoin ?? store.get('coin', 'BANK_CUP'),
	chart: store.get('chart', 'history'),
	range: store.get('range', 7),
	// Rango de «Operaciones», en horas (48: el de QvaPay)
	done: [1, 6, 12, 24, 48, 72, 168].includes(store.get('doneH', 48)) ? store.get('doneH', 48) : 48,
	frame: store.get('frame', '1h'),
	candles: null,
	view: store.get('view', 'book'),
	grouped: store.get('grouped', false),
	marketsClosed: store.get('marketsClosed', false),
	// Lo que enseña la columna de mercados: los del P2P ('p2p') o las acciones de QvaPay ('stocks', stocks.js)
	marketKind: store.get('marketKind', 'p2p'),
	filters: { vip: true, outlier: true, take: false, ops: 0, usd: 0, ageH: 0, bank: '', prov: '', muni: '', ...store.get('filters', {}) },
	book: null,
	history: [],
	overview: [],
	// El filtro ★ junto al buscador: solo los mercados favoritos
	favOnly: store.get('favOnly', false),
	informal: null,
	ranking: null,
	actScope: store.get('actScope', 'coin') === 'all' ? 'all' : 'coin',
	// Actividad de un usuario (vacío: de todos). No se guarda: al volver se ve todo
	actUser: '',
	rank: { crit: store.get('rankCrit', 'liquidity'), scope: store.get('rankScope', 'all'), side: store.get('rankSide', '') },
}

// Mercados en CUP por USD de QvaPay, comparables con el USD y el USDT del mercado informal
const INFORMAL_MARKETS = new Set(['BANK_CUP', 'CUPCASH', 'BOLSATM'])

// ── Formato ───────────────────────────────────────────────────────────
const decimals = (p) => (p >= 100 ? 2 : 4)
const fmtP = (p) => (p == null || !isFinite(p) ? '—' : p.toLocaleString('en-US', { minimumFractionDigits: decimals(p), maximumFractionDigits: decimals(p) }))
// Números con coma para los miles y punto decimal (1,050.25). Para el libro, gráficos y estadísticas: desde 1,000, sin decimales
const fmtU = (n) => (n >= 1000 ? Math.round(n).toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 2 }))
// El dinero de una operación (lo que publicas, pagas o recibes) siempre exacto, con sus céntimos: 22.999,82 CUP
// no puede salir como 23.000, porque eso es lo que se transfiere
const fmtM = (n) => n.toLocaleString('en-US', { minimumFractionDigits: Math.round(n * 100) % 100 ? 2 : 0, maximumFractionDigits: 2 })
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
const ago = (ms) =>
	ms < 60_000
		? `${Math.round(ms / 1000)} s`
		: ms < 3600_000
			? `${Math.round(ms / 60_000)} min`
			: ms < 48 * 3600_000
				? `${Math.round(ms / 3600_000)} h`
				: `${Math.round(ms / 86_400_000)} d`
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
// Si está en línea: 'term' con el terminal abierto (verde, aunque también tenga QvaPay abierto), 'qp' solo con la web o
// la app de QvaPay abierta (amarillo); en ninguno, gris. La lista llega por el WebSocket del libro en vivo (main.ts) y
// cada elemento con data-online se enciende o apaga solo al cambiar, sin volver a pintar nada
const onlineOf = (user) => (user ? (window.TPOnline?.get(String(user).toLowerCase()) ?? null) : null)
const isOnline = (user) => !!onlineOf(user)
const ONLINE_TITLE = { term: tl('app.onlineTerm'), qp: tl('app.onlineQp') }
// Gris (off) si no está en ninguno, pero solo cuando ya llegó la lista: sin ella no se sabe
const onlineCls = (user) => (onlineOf(user) ? ` on ${onlineOf(user)}` : window.TPOnline ? ' off' : '')
const onlineAttr = (user) => (user && user !== '—' ? ` data-online="${esc(String(user).toLowerCase())}"` : '')
function paintOnline() {
	for (const el of document.querySelectorAll('[data-online]')) {
		const where = onlineOf(el.dataset.online)
		el.classList.toggle('on', !!where)
		el.classList.toggle('off', !where && !!window.TPOnline)
		el.classList.toggle('term', where === 'term')
		el.classList.toggle('qp', where === 'qp')
		if (el.classList.contains('avatar')) el.title = ONLINE_TITLE[where] ?? (window.TPOnline ? tl('app.offline') : '')
	}
}
window.addEventListener('tp:online', paintOnline)

// La tesorería de QvaPay: sus ofertas salen marcadas. Quién es lo dice QvaPay en lo que firma en Nostr (["maker",
// "platform"]); el servidor lo deja en /data/platform (worker/qpnostr.ts) y aquí se lee al entrar y cada 10 minutos
let platformUsers = new Set()
const isPlatform = (user) => !!user && platformUsers.has(String(user).toLowerCase())
async function loadPlatform() {
	try {
		const r = await fetch('/data/platform')
		if (!r.ok) return
		const users = (await r.json()).users
		const next = new Set(Array.isArray(users) ? users.map((u) => String(u).toLowerCase()) : [])
		const changed = next.size !== platformUsers.size || [...next].some((u) => !platformUsers.has(u))
		platformUsers = next
		if (changed && state.book) render()
	} catch {
		// sin la lista, nada sale marcado
	}
}

// Con el lado, también «Solo las que puedo tomar» (canTake, en broker.js); sin él (referencias de precio, puesto de una
// oferta tuya), ese filtro no aplica
// Las tarjetas de CUP, MLC y Tropical son de un banco (QvaPay lo dice en cada oferta): se ve en el libro y se puede filtrar
const BANK_MARKETS = new Set(['BANK_CUP', 'BANK_MLC', 'BANDECPREPAGO'])
// Efectivo: QvaPay dice dónde es la entrega (provincia y municipio)
const CASH_MARKETS = new Set(['CUPCASH', 'USDCASH', 'EURCASH'])
const placeText = (pl) => (pl ? (pl.muni ? `${pl.muni}, ${pl.prov}` : pl.prov) : '')
const BANK_NAMES = { BANDEC: 'BANDEC', BPA: 'BPA', METROPOLITANO: 'Metropolitano' }
const bankName = (b) => BANK_NAMES[b] ?? b
const bankShort = (b) => (b === 'METROPOLITANO' ? 'METRO' : b)

function filtered(levels, side) {
	const f = state.filters
	const bank = f.bank && BANK_MARKETS.has(state.coin) ? f.bank : ''
	// Por lugar: solo las de ese lugar (las que no dicen dónde, no)
	const prov = f.prov && CASH_MARKETS.has(state.coin) ? f.prov : ''
	const muni = prov ? f.muni : ''
	const take = f.take && side && typeof canTake === 'function'
	// Antigüedad medida contra el reloj del servidor, no el del navegador
	const now = state.book?.serverTime ?? Date.now()
	const maxAge = f.ageH ? f.ageH * 3600_000 : Infinity
	return levels.filter(
		(l) =>
			!(f.vip && l.vipOnly) &&
			!(f.outlier && l.outlier) &&
			l.ops >= f.ops &&
			l.usd >= f.usd &&
			(l.updatedAt == null || now - l.updatedAt <= maxAge) &&
			(!bank || l.bank === bank) &&
			(!prov || (l.place?.prov === prov && (!muni || l.place.muni === muni))) &&
			(!take || canTake(l, side)),
	)
}

const median = (xs) => {
	if (!xs.length) return null
	const s = [...xs].sort((a, b) => a - b)
	const m = Math.floor(s.length / 2)
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// ── Carga de datos ────────────────────────────────────────────────────
// Las rutas /api/* las atiende data.js aquí mismo, en el navegador
async function getJSON(url) {
	const r = await TPApi.fetch(url)
	if (!r.ok) throw new Error(`${r.status}`)
	return r.json()
}

async function loadBook() {
	try {
		state.book = await getJSON(`/api/book?coin=${state.coin}`)
		render()
	} catch (e) {
		// Sin conexión: se queda el último libro
	}
}

async function loadOverview() {
	try {
		state.overview = await getJSON('/api/overview')
		renderMarkets()
		if (!state.book) render()
	} catch {}
}

// Histórico público de la tasa: lo guarda el servidor (solo agregados de QvaPay). Con Pro, con la licencia: el reparto
// en compras y ventas y los USD de cada barra solo llegan así
let historyPro = false
async function loadHistory() {
	const pro = window.TPPro
	historyPro = !!(pro?.enabled && pro?.active && pro?.license)
	const { coin, range } = state
	try {
		const r = await fetch(`/data/rates?coin=${coin}&days=${range}${historyPro ? `&l=${encodeURIComponent(pro.license)}` : ''}`, { cache: 'no-cache' })
		if (!r.ok) throw new Error(String(r.status))
		const d = await r.json()
		// Una respuesta que llega tarde, de otro mercado o rango, no pisa la de ahora
		if (coin !== state.coin || range !== state.range) return
		state.history = d
		if (state.chart === 'history') drawHistory()
	} catch {}
}

// Velas de lo completado (worker/candles.ts), del modo Pro: todas las del intervalo al abrirlas y, desde la última (la
// que está en curso), cada 10 s o, con el libro en vivo de Pro, cada minuto: ahí cada operación llega al momento
// (tp:candle) y se suma a la vela en curso. Las cuenta el servidor desde el feed de QvaPay, desde el 6 de noviembre de
// 2026
const candlesPro = () => !!(window.TPPro?.enabled && window.TPPro?.active && window.TPPro?.license)
const candlesLicense = () => encodeURIComponent(window.TPPro.license)
const CANDLE_MS = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 }
// El inicio de la vela en la que cae t (como frameStart del servidor: las de 4 h y de un día, a la hora de Cuba)
function candleStart(t, tf) {
	const ms = CANDLE_MS[tf]
	const off = ms > 3_600_000 ? cubaOffset(t) : 0
	return Math.floor((t + off) / ms) * ms - off
}
// La operación sumada a la última vela o en una nueva detrás; a una de antes no (la arregla la siguiente lectura)
function candleAdd(list, tf, x) {
	const t = candleStart(x.at, tf)
	const last = list.at(-1)
	if (last && t < last.t) return null
	const same = last?.t === t ? last : null
	const p = x.price
	const c = { t, o: same?.o ?? p, h: Math.max(same?.h ?? p, p), l: Math.min(same?.l ?? p, p), c: p, ops: (same?.ops ?? 0) + 1, usd: Math.round(((same?.usd ?? 0) + x.usd) * 100) / 100 }
	return same ? [...list.slice(0, -1), c] : [...list, c]
}
// Las que llegaron en vivo y se apuntaron después de leer las velas (w > at, también si la lectura venía de la caché
// del borde): esas aún no están en lo leído y se vuelven a sumar
let candleLive = []
function withLiveCandles(coin, tf, list, at) {
	candleLive = candleLive.filter((x) => x.coin === coin && x.w > at)
	for (const x of candleLive) list = candleAdd(list, tf, x) ?? list
	return list
}
let candlesPolled = 0
async function loadCandles() {
	const coin = state.coin
	const tf = state.frame
	if (!candlesPro()) return
	try {
		const r = await fetch(`/data/candles?coin=${coin}&tf=${tf}&l=${candlesLicense()}`)
		if (!r.ok) throw new Error(String(r.status))
		const d = await r.json()
		if (coin !== state.coin || tf !== state.frame) return
		state.candles = { coin, tf, list: withLiveCandles(coin, tf, d.candles ?? [], d.at ?? 0) }
		candlesPolled = Date.now()
		if (state.chart === 'candles') drawCandles()
	} catch {}
}
async function pollCandles() {
	const c = state.candles
	if (state.chart !== 'candles' || document.hidden || !c || c.coin !== state.coin || c.tf !== state.frame || !candlesPro()) return
	const live = window.TPApi?.live?.state()
	if (live?.connected && live.pro && Date.now() - candlesPolled < 55_000) return
	candlesPolled = Date.now()
	const since = c.list.at(-1)?.t ?? Math.floor(nowMs())
	try {
		const r = await fetch(`/data/candles?coin=${c.coin}&tf=${c.tf}&since=${since}&l=${candlesLicense()}`)
		if (!r.ok) return
		const d = await r.json()
		const got = d.candles ?? []
		if (state.candles !== c || !got.length) return
		const keep = c.list.filter((x) => x.t < (got[0].t < since ? got[0].t : since))
		const list = withLiveCandles(c.coin, c.tf, [...keep, ...got], d.at ?? 0)
		state.candles = { ...c, list }
		if (state.chart === 'candles') drawCandles(list.slice(keep.length))
	} catch {}
}
window.addEventListener('tp:candle', (e) => {
	const x = e.detail
	if (x.coin !== state.coin || !(x.price > 0)) return
	candleLive = [...candleLive, x].slice(-200)
	const c = state.candles
	if (!c || c.coin !== x.coin) return
	const list = candleAdd(c.list, c.tf, x)
	if (!list) return
	state.candles = { ...c, list }
	if (state.chart === 'candles') drawCandles(list.slice(-1))
})

// Tasa del mercado informal de hoy según elTOQUE (la guarda el servidor, es pública)
async function loadInformal() {
	try {
		const r = await fetch('/data/informal', { cache: 'no-cache' })
		if (!r.ok) throw new Error(String(r.status))
		state.informal = await r.json()
		if (state.book) render()
	} catch {}
}

function selectCoin(tick, keepSheet = false) {
	// Desde las acciones de QvaPay (stocks.js) se vuelve a los mercados del P2P
	window.TPStocks?.leave()
	setMarketKind('p2p')
	state.coin = tick
	store.set('coin', tick)
	releaseBook()
	$('asks').classList.remove('all')
	$('bids').classList.remove('all')
	state.book = null
	state.history = null
	closeMenus()
	if (!keepSheet) closeMarketSheet()
	renderMarkets()
	render()
	loadBook()
	loadHistory()
	state.candles = null
	if (state.chart === 'candles') loadCandles()
	if (state.rank.scope === 'coin') loadRanking()
}

// ── Render ────────────────────────────────────────────────────────────
// Precio en vivo; si aún no hay, el promedio público de 24 h (atenuado)
function price(live, avg, cls) {
	if (live) return `<span class="num ${cls}">${fmtP(live)}</span>`
	if (avg) return `<span class="num avg" title="${tl('app.avg24h')}">${fmtP(avg)}</span>`
	return '<span class="num">—</span>'
}

// El icono del mercado: el de QvaPay (media.qvapay.com, permitido en la CSP), o su inicial si no carga. Las dos redes
// de USDT tienen el mismo icono: llevan la suya en una esquina
const coinIcon = (c) =>
	`<span class="coin-ic" data-i="${esc((c?.name ?? '?').charAt(0))}">${c?.logo ? `<img src="https://media.qvapay.com/coins/${esc(c.logo)}.svg" alt="" loading="lazy" />` : ''}${c?.net ? `<i>${esc(c.net)}</i>` : ''}</span>`
// La CSP no deja onerror en línea: un icono que no carga se quita aquí y queda la inicial
document.addEventListener('error', (e) => e.target?.matches?.('.coin-ic img') && e.target.remove(), true)

const showingStocks = () => state.marketKind === 'stocks' && !!window.TPStocks

function marketRows(query) {
	if (showingStocks()) return window.TPStocks.rows(query)
	const q = (query ?? '').trim().toLowerCase()
	// También por el nombre traducido (CUP bank transfer)
	const rows = state.overview.filter((c) => !q || c.name.toLowerCase().includes(q) || TPI18N.coin(c.tick, c.name).toLowerCase().includes(q) || c.tick.toLowerCase().includes(q) || c.unit.toLowerCase().includes(q))
	if (!rows.length) return `<div class="empty">${tl('app.noResults')}</div>`
	const here = (c) => c.tick === state.coin && !window.TPStocks?.on
	const fav = favMarkets()
	// La estrellita tras el nombre marca o quita el favorito; con el filtro ★ encendido (y sin buscar) solo salen ellos
	const row = (c) => {
		const on = fav.has(c.tick)
		return `<button class="mrow has-fav ${here(c) ? 'active' : ''}" data-tick="${c.tick}" role="option" aria-selected="${here(c)}">
				<span class="mmeta">${coinIcon(c)}<span class="mname"><b>${esc(TPI18N.coin(c.tick, c.name))}</b><span>QUSD/${esc(c.unit)}${c.count24h ? ` · ${tl('app.ops24h', { n: String(c.count24h) })}` : ''}</span></span></span>
				${price(c.bid, c.avgBuy, 'bid')}${price(c.ask, c.avgSell, 'ask')}<span class="mfav ${on ? 'on' : ''}" data-fav="${c.tick}" role="button" aria-pressed="${on}" title="${tl(on ? 'app.favOff' : 'app.favOn')}" aria-label="${tl(on ? 'app.favOff' : 'app.favOn')}">${on ? '★' : '☆'}</span></button>`
	}
	if (state.favOnly && !q) {
		const top = rows.filter((c) => fav.has(c.tick))
		return top.length ? top.map(row).join('') : `<div class="empty">${tl('app.favEmpty')}</div>`
	}
	return rows.map(row).join('')
}

// Mercados favoritos: se guardan en el navegador. Ordenan también la columna colapsada
const favMarkets = () => new Set(store.get('favMarkets', []))
const byFav = (list) => {
	const fav = favMarkets()
	return state.favOnly && fav.size ? list.filter((c) => fav.has(c.tick) || c.tick === state.coin) : list
}
function toggleFav(tick) {
	const fav = favMarkets()
	if (fav.has(tick)) fav.delete(tick)
	else fav.add(tick)
	store.set('favMarkets', [...fav])
	renderMarkets()
}

// Tira horizontal de mercados (pantallas sin la columna de mercados)
function renderMarkets() {
	const stocks = showingStocks()
	for (const t of $('marketKind').querySelectorAll('[data-kind]')) {
		const on = t.dataset.kind === (stocks ? 'stocks' : 'p2p')
		t.classList.toggle('active', on)
		t.setAttribute('aria-selected', String(on))
	}
	$('marketKind').hidden = !window.TPStocks
	$('marketCols').innerHTML = stocks
		? `<span>${tl('app.colStock')}</span><span>${tl('app.colPrice')}</span><span>${tl('app.colToday')}</span>`
		: `<span>${tl('app.colMarket')}</span><span>${tl('app.colBuy')}</span><span>${tl('app.colSell')}</span><span></span>`
	$('marketCols').classList.toggle('has-fav', !stocks)
	$('favEdit').hidden = stocks
	$('favEdit').classList.toggle('on', state.favOnly)
	$('favEdit').setAttribute('aria-pressed', String(state.favOnly))
	$('favEdit').textContent = state.favOnly ? '★' : '☆'
	$('marketList').innerHTML = marketRows($('marketSearch').value)
	renderRail()
}

// El selector de arriba de la columna (y su botón en la columna colapsada): cambia la lista y lo de en medio, a la última
// acción o al último mercado que se miró. La hoja del móvil sigue abierta para elegir otro
function switchMarketKind(kind) {
	if (kind === 'stocks' && window.TPStocks) window.TPStocks.open(null, true)
	else if (kind === 'p2p' && window.TPStocks?.on) selectCoin(state.coin, true)
	else setMarketKind(kind)
}

function setMarketKind(kind) {
	if (kind === state.marketKind) return
	state.marketKind = kind
	store.set('marketKind', kind)
	renderMarkets()
	$('marketList').scrollTop = 0
}

// La columna colapsada: la misma lista, solo con su icono (el nombre y los precios, al pasar el ratón), y al final el
// botón que cambia a la otra (el selector de arriba no se ve). Solo se rehace si cambia, para no recargar los iconos
// en cada refresco del libro
let railKey = ''
function renderRail() {
	const stocks = showingStocks()
	const coin = state.overview.find((c) => c.tick === state.coin)
	const html = stocks
		? `${window.TPStocks.rail()}<button class="rail-btn rail-kind" data-kind="p2p" title="${tl('app.p2pMarkets')}" aria-label="${tl('app.p2pMarkets')}">${coinIcon(coin)}</button>`
		: byFav(state.overview)
				.map((c) => {
					const here = c.tick === state.coin && !window.TPStocks?.on
					const name = TPI18N.coin(c.tick, c.name)
					const tip = `${name}${c.bid ? ` · ${tl('app.railBid', { p: fmtP(c.bid) })}` : ''}${c.ask ? ` · ${tl('app.railAsk', { p: fmtP(c.ask) })}` : ''}`
					return `<button class="rail-btn ${here ? 'active' : ''}" data-tick="${c.tick}" title="${esc(tip)}" aria-label="${esc(name)}" aria-pressed="${here}">${coinIcon(c)}</button>`
				})
				.join('') + (window.TPStocks?.railSwitch() ?? '')
	if (html === railKey) return
	railKey = html
	$('marketRail').innerHTML = html
}

// Sin la columna de mercados (móvil y pantallas medianas), la misma lista se abre como una hoja desde abajo
const wideLayout = () => matchMedia('(min-width: 1281px)').matches
function openMarketSheet() {
	document.body.classList.add('mk-sheet')
	$('marketsBackdrop').hidden = false
	$('marketList').querySelector('.mrow.active')?.scrollIntoView({ block: 'center' })
}
function closeMarketSheet() {
	if (!document.body.classList.contains('mk-sheet')) return
	document.body.classList.remove('mk-sheet')
	$('marketsBackdrop').hidden = true
	if ($('marketSearch').value) {
		$('marketSearch').value = ''
		renderMarkets()
	}
}

// En el móvil se ve una sección a la vez
function showView(name) {
	state.view = name
	store.set('view', name)
	$('layout').dataset.view = name
	document.body.dataset.view = name
	for (const t of document.querySelectorAll('[data-view]')) {
		t.classList.toggle('active', t.dataset.view === name)
		t.setAttribute('aria-selected', String(t.dataset.view === name))
	}
	if (name === 'chart') requestAnimationFrame(drawActive)
}

function render() {
	const b = state.book
	const meta = b?.coin ?? state.overview.find((c) => c.tick === state.coin) ?? { name: state.coin, unit: '' }
	// En el teléfono se ve solo el mercado (el «QUSD /» no cabía y cortaba el nombre)
	$('pairName').innerHTML = `<span class="pair-q">QUSD / </span>${esc(TPI18N.coin(state.coin, meta.name))}`
	// Se rehace al cambiar de mercado o al llegar su icono (al arrancar aún no está la lista de mercados)
	const iconOf = state.overview.find((c) => c.tick === state.coin) ?? meta
	if ($('pairIcon').dataset.key !== `${state.coin}:${iconOf.logo ?? ''}`) {
		$('pairIcon').dataset.key = `${state.coin}:${iconOf.logo ?? ''}`
		$('pairIcon').innerHTML = coinIcon(iconOf)
	}
	$('pairSub').textContent = tl('app.pairSub', { unit: meta.unit })
	$('fBankRow').hidden = !BANK_MARKETS.has(state.coin)
	paintPlaceFilter(b)
	if (window.TPStocks?.on) window.TPStocks.pair()
	if (!b) {
		$('asks').innerHTML = $('bids').innerHTML = `<div class="empty">${tl('app.loading')}</div>`
		return
	}
	const asks = filtered(b.ask.levels, 'ask')
	const bids = filtered(b.bid.levels, 'bid')
	const offline = !b.live && !b.ask.levels.length && !b.bid.levels.length
	document.querySelector('.area-book').classList.toggle('offline', offline)
	if (offline) {
		$('anonHint').hidden = true
		const msg = `<div class="empty">${tl('app.bookNeedsAccount')}</div>`
		$('asks').innerHTML = msg
		$('bids').innerHTML = ''
		$('spread').className = 'spread'
		$('spread').textContent = tl('app.noLiveBook')
		renderStats(b, asks, bids)
		renderInsight(b, asks, bids)
		renderActivity(b)
		drawActive()
		return
	}
	// Sin cuenta: el libro público con los nombres tapados, y una línea para conectarla
	if ($('anonHint').hidden === !!b.anon) {
		$('anonHint').hidden = !b.anon
		$('anonHint').textContent = tl('app.anonBook')
	}
	renderStats(b, asks, bids)
	renderBook(b, asks, bids)
	renderInsight(b, asks, bids)
	renderActivity(b)
	drawActive()
}

// La mediana de lo completado que se enseña: la de QvaPay, normalmente de 24 h (la lista de completadas es de 48 h y en un
// día de subida se queda muy por detrás). Sin ella, con menos de 3 operaciones o si su ventana es más larga, la de 48 h
function doneMedianOf(b) {
	const a = b.averages24h
	const done = b.completed
	const h = done?.window_hours ?? 48
	if (a?.median && a.count >= 3 && a.windowHours && a.windowHours <= h) return { value: a.median, h: a.windowHours }
	return { value: done ? median(done.offers) : null, h }
}

function renderStats(b, asks, bids) {
	const ask = asks[0]?.price
	const bid = bids[0]?.price
	const mid = ask && bid ? (ask + bid) / 2 : (ask ?? bid)
	const done = b.completed
	const doneMedian = done ? median(done.offers) : null
	const shown = doneMedianOf(b)
	const within = (levels, side) =>
		mid ? levels.filter((l) => (side === 'ask' ? l.price <= mid * 1.02 : l.price >= mid * 0.98)).reduce((s, l) => s + l.usd, 0) : 0
	const crossed = ask && bid && bid > ask
	const items = [
		[tl('app.statBestAsk'), fmtP(ask), 'ask'],
		[tl('app.statBestBid'), fmtP(bid), 'bid'],
		[tl('app.statSpread'), ask && bid ? pct(ask / bid - 1) : '—', crossed ? 'warn' : ''],
		[tl('app.statMid'), fmtP(mid), ''],
		[tl('app.statMedian', { h: shown.h }), fmtP(shown.value), '', tl('app.statMedianShort', { h: shown.h })],
		[tl('app.statOps', { h: done?.window_hours ?? 48 }), done ? done.count.toLocaleString('en-US') : '—', ''],
		[tl('app.statDepth'), mid ? `${fmtU(within(bids, 'bid'))} / ${fmtU(within(asks, 'ask'))}<small class="unit"> QUSD</small>` : '—', '', tl('app.statDepthShort')],
	]
	$('stats').innerHTML = items
		// En el móvil, una etiqueta más corta si la hay (con tres columnas no caben las largas)
		.map(([k, v, cls, short]) => `<div class="stat"><label>${short ? `<span class="lg">${k}</span><span class="sh">${short}</span>` : k}</label><b class="${cls === 'warn' ? '' : cls}">${cls === 'warn' ? `<span class="badge warn">${v}</span>` : v}</b></div>`)
		.join('')
	// Con el libro del servidor, la intención la calcula él (con el libro completo, igual para todos). Si no, aquí; y sin
	// las completadas aún, la aguja espera (con media cuenta saldría otro valor y luego saltaría)
	const si = b.stats?.intent
	if (b.stats) si ? renderIntent(si.bidUsd, si.askUsd, si.mid, si.doneMedian, si) : renderIntent(0, 0, null, null)
	else if (b.completedReady === false) renderIntent(0, 0, null, null)
	else renderIntent(mid ? within(bids, 'bid') : 0, mid ? within(asks, 'ask') : 0, mid, doneMedian)
	renderPulse(b)
}

// Actividad del mercado en la última hora: ofertas del libro publicadas, editadas o reabiertas en ese
// tiempo (cada oferta trae su última actividad) más las que salieron del libro mientras lo miras.
// Se compara con el ritmo normal, las operaciones completadas por hora en la ventana de QvaPay.
// Si nada se movió en 30 minutos, el mercado está quieto
const PULSE = tl('app.pulseLevels').split('|')
function pulseScore(b) {
	const levels = [...b.ask.levels, ...b.bid.levels].filter((l) => !l.outlier)
	if (!levels.length) return null
	const now = b.serverTime ?? Date.now()
	const hour = 3_600_000
	const fresh = levels.filter((l) => l.updatedAt && now - l.updatedAt < hour).length
	// Lo que salió o se tomó en la última hora (del feed, también lo tomado en parte)
	const gone = b.activity.filter((a) => (a.kind === 'gone' || a.kind === 'taken' || a.kind === 'partial' || a.kind === 'cancelled') && now - a.t < hour).length
	const last = Math.max(0, ...levels.map((l) => l.updatedAt ?? 0), ...b.activity.map((a) => a.t))
	const done = b.completed
	// Las barras miden lo mismo que el número (operaciones por minuto) frente al ritmo normal de ese mercado: las
	// operaciones completadas por minuto en la ventana de QvaPay. Sin ese ritmo, por umbrales fijos
	const pace = b.stats?.pace ?? (done?.count && done.window_hours ? done.count / done.window_hours / 60 : null)
	const ops = opsPerMin(b)
	const ratio = pace ? ops / pace : null
	const level = !ops ? 0 : ratio != null ? (ratio >= 2 ? 4 : ratio >= 1 ? 3 : ratio >= 0.4 ? 2 : 1) : ops >= 3 ? 4 : ops >= 1 ? 3 : ops >= 0.3 ? 2 : 1
	return { level, fresh, gone, last: last ? now - last : null, pace, ratio, ops }
}
// Operaciones por minuto: lo que se tomó (entero o en parte) en los últimos minutos, pesando más lo reciente (cada toma
// pesa e^(-edad/OPS_TAU_MS)). Así el número es el real y se mueve de verdad: baja poco a poco entre tomas y sube en
// cuanto alguien toma. Con la actividad del feed se sabe qué se tomó; sin ella, se cuenta lo que salió del libro
// (tomado o retirado: QvaPay no lo dice)
const OPS_TAU_MS = 5 * 60_000
const OPS_HORIZON_MS = 30 * 60_000
function opsPerMin(b) {
	const now = nowMs()
	const taken = (a) => (b.activitySource === 'feed' ? a.kind === 'taken' || a.kind === 'partial' : a.kind === 'gone')
	// Con el libro del servidor, sus tomas (todas las de la última media hora); si no, la actividad que hay aquí
	const times = b.stats ? b.stats.takes : b.activity.filter(taken).map((a) => a.t)
	const weight = times.filter((t) => now - t <= OPS_HORIZON_MS).reduce((sum, t) => sum + Math.exp(-Math.max(0, now - t) / OPS_TAU_MS), 0)
	const r = weight / (OPS_TAU_MS / 60_000)
	return r < 0.01 ? 0 : r
}
// o/m: operaciones por minuto
const opsText = (r) => tl('app.opsPerMin', { n: `${r >= 10 ? Math.round(r) : r.toLocaleString('en-US', { minimumFractionDigits: r ? 2 : 0, maximumFractionDigits: 2 })}` })

function renderPulse(b) {
	const el = $('pulse')
	const r = pulseScore(b)
	el.classList.toggle('off', !r)
	el.dataset.level = r ? String(r.level) : ''
	const label = r ? opsText(r.ops) : '—'
	el.setAttribute('aria-label', r ? tl('app.pulseAria', { label, level: PULSE[r.level].toLowerCase() }) : tl('app.pulseAriaOff'))
	// Se arma una vez; luego solo cambian las barras encendidas y el número
	if (!el.querySelector('.pulse-body'))
		el.innerHTML = `<label>${tl('app.pulseLabel')}</label><div class="pulse-body" aria-hidden="true">${[1, 2, 3, 4].map((i) => `<i style="height:${6 + i * 4}px"></i>`).join('')}<span></span></div>`
	el.querySelectorAll('.pulse-body i').forEach((bar, i) => bar.classList.toggle('on', !!r && r.level >= i + 1))
	el.querySelector('.pulse-body span').textContent = label
	el.removeAttribute('title')
}

// Intención del mercado (0 = más venden, 100 = más compran): un 70% sale de la profundidad a ±2%
// del medio (USD que se quieren comprar frente a los que se quieren vender) y un 30% de dónde está
// el medio respecto a lo completado (±2% llena la escala). Sin libro en vivo no se calcula
function intentScore(bidUsd, askUsd, mid, doneMedian) {
	if (!(bidUsd + askUsd > 0)) return null
	const depth = bidUsd / (bidUsd + askUsd)
	const drift = mid && doneMedian ? Math.max(-1, Math.min(1, (mid / doneMedian - 1) / 0.02)) : 0
	return { score: Math.round((0.7 * depth + 0.3 * (drift + 1) / 2) * 100), depth, drift: mid && doneMedian ? mid / doneMedian - 1 : null }
}
// Semicírculo de 180°: la aguja apunta hacia arriba y gira de -90° (0, a la izquierda) a 90° (100, a la derecha)
const needleDeg = (score) => `rotate(${((score - 50) * 1.8).toFixed(1)}deg)`
// Como una aguja de verdad, oscila un poco (±INTENT_WOBBLE de 100) alrededor del valor real; el valor exacto está en
// la explicación. Sin oscilación con «reducir movimiento» o la pestaña oculta
const INTENT_WOBBLE = 2
const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)')
setInterval(() => {
	const el = $('intent')
	const line = el?.querySelector('.g-needle')
	if (!line || document.hidden || calm?.matches || el.dataset.score === '') return
	const real = Number(el.dataset.score)
	line.style.transform = needleDeg(Math.max(0, Math.min(100, real + (Math.random() * 2 - 1) * INTENT_WOBBLE)))
}, 700)

// given: la intención ya calculada (la del servidor); si no, se calcula aquí
function renderIntent(bidUsd, askUsd, mid, doneMedian, given) {
	const el = $('intent')
	const r = given ?? intentScore(bidUsd, askUsd, mid, doneMedian)
	const s = r?.score ?? 50
	const [label, cls] = !r ? ['—', ''] : s >= 60 ? [tl('app.intentBuy'), 'bid'] : s <= 40 ? [tl('app.intentSell'), 'ask'] : [tl('app.intentEven'), '']
	const arc = (from, to) => {
		const p = (t) => [(23 + 19 * Math.cos(Math.PI * (1 - t))).toFixed(1), (23 - 19 * Math.sin(Math.PI * (1 - t))).toFixed(1)]
		const [x1, y1] = p(from)
		const [x2, y2] = p(to)
		return `M${x1} ${y1} A19 19 0 0 1 ${x2} ${y2}`
	}
	el.classList.toggle('off', !r)
	el.dataset.side = cls
	el.dataset.score = r ? String(s) : ''
	el.setAttribute('aria-label', r ? tl('app.intentAria', { label, s }) : tl('app.intentAriaOff'))
	el.innerHTML = `<label>${tl('app.intentLabel')}</label><div class="intent-body">
		<svg class="gauge" viewBox="0 0 46 27" width="46" height="27" aria-hidden="true">
			<path class="g-ask" d="${arc(0, 0.39)}"/><path class="g-mid" d="${arc(0.41, 0.59)}"/><path class="g-bid" d="${arc(0.61, 1)}"/>
			<line class="g-needle" x1="23" y1="23" x2="23" y2="8" style="transform:${needleDeg(s)}"/><circle class="g-hub" cx="23" cy="23" r="2.6"/>
		</svg></div>`
	el.title = r
		? tl('app.intentTitle', { s, label })
		: tl('app.intentTitleOff')
}

// Lo que cambió desde el último libro pintado destella: verde si la oferta es nueva o sube su monto, rojo si baja,
// azul si cambió el precio; la que se toma entera o se retira se queda un momento tachada y se apaga en su sitio. Cada
// marca dura FLASH_MS aunque el libro se repinte entretanto (la animación sigue por donde iba)
const FLASH_MS = 1200
const seen = { coin: null, rows: new Map(), best: null }
const marks = new Map()

function diffBook(b) {
	const now = Date.now()
	for (const [k, m] of marks) if (now - m.t > FLASH_MS) marks.delete(k)
	const rows = new Map()
	for (const s of ['ask', 'bid']) for (const l of b[s].levels) rows.set(l.uuid, { l, side: s })
	// Un lado que aún no se había leído llega entero de golpe: eso no es un cambio del mercado
	const had = new Set([...seen.rows.values()].map((r) => r.side))
	if (seen.coin !== state.coin) {
		marks.clear()
	} else {
		for (const [uuid, { l, side }] of rows) {
			if (!had.has(side)) continue
			const was = seen.rows.get(uuid)?.l
			const kind = !was ? 'up' : l.price !== was.price ? 'edit' : l.usd > was.usd ? 'up' : l.usd < was.usd ? 'down' : null
			if (kind) marks.set(uuid, { kind, t: now })
		}
		const has = new Set([...rows.values()].map((r) => r.side))
		for (const [uuid, was] of seen.rows) if (!rows.has(uuid) && has.has(was.side)) marks.set(uuid, { kind: 'gone', t: now, ...was })
	}
	seen.coin = state.coin
	seen.rows = rows
}

const markOf = (uuid) => {
	const m = marks.get(uuid)
	const age = m ? Date.now() - m.t : FLASH_MS
	return age < FLASH_MS ? { cls: m.kind === 'gone' ? 'gone' : `flash-${m.kind}`, style: `--fd:-${age}ms;` } : null
}

// Desde cuántas veces tomada y soltada se marca una oferta (↺): casi siempre hay algún problema para pagarle
const REOPEN_MARK = 3
// Tu cuenta es VIP (broker.js lo sabe): las «solo VIP» no se apagan
const vipMe = () => typeof myVip === 'function' && myVip()

// Ofertas por rango: mínimo ↔ máximo de una orden en vez de lo disponible; el acumulado sigue sumando lo disponible.
// En el teléfono no hay tooltip que lo diga
function usdCell(l) {
	if (l.kind !== 'flexible') return `<span class="u">${fmtU(l.usd)}</span>`
	const max = Math.min(l.orderMax ?? l.usd, l.usd)
	return `<span class="u rng">${fmtU(l.orderMin ?? 0.1)}<i>↔</i>${fmtU(max)}</span>`
}

function levelRow(l, side, cum, maxCum) {
	const color = side === 'ask' ? 'var(--ask-bg)' : 'var(--bid-bg)'
	const w = maxCum ? Math.max(2, (cum / maxCum) * 100) : 0
	const flags = [l.promoted ? '★' : '', l.requirements ? '🔒' : '', l.vipOnly ? '👑' : '', l.outlier ? '⚠️' : '', l.message ? '💬' : '']
		.filter(Boolean)
		.join('')
	const bank = l.bank ? `<span class="bank-tag" title="${tl('app.tipBank', { bank: esc(bankName(l.bank)) })}">${esc(bankShort(l.bank))}</span>` : ''
	// Efectivo: dónde es la entrega, en una segunda línea debajo del nombre («Playa, La Habana»)
	const cash = CASH_MARKETS.has(state.coin)
	const place = cash
		? l.place
			? `<span class="place-line" title="${esc(placeText(l.place))}">📍 ${esc(placeText(l.place))}</span>`
			: `<span class="place-line none">📍 ${tl('app.noPlaceShort')}</span>`
		: ''
	// Tus propias ofertas se marcan en el libro (broker.js sabe quién eres)
	const mine = typeof myUsername === 'function' && myUsername() === l.user
	const medal = rankMedal(l.user)
	const mark = markOf(l.uuid)
	// Tomada y soltada varias veces: rayas amarillas en la fila y la marca aparte, que se vea
	const reop = (l.reopens ?? 0) >= REOPEN_MARK
	const reopTag = reop ? `<span class="reop-tag" title="${esc(tl('app.tipReopens', { n: String(l.reopens) }))}">↺${l.reopens}</span>` : ''
	return `<div class="lvl${cash ? ' tall' : ''} ${l.outlier || (l.vipOnly && !vipMe()) ? 'dim' : ''} ${mine ? 'mine' : ''} ${reop ? 'reop' : ''} ${mark?.cls ?? ''}" data-uuid="${l.uuid}" data-side="${side}"
		style="${mark?.style ?? ''}background-image:linear-gradient(to left, ${color} ${w}%, transparent ${w}%)">
		<span class="p">${fmtP(l.price)}</span>${usdCell(l)}<span class="c">${fmtU(cum)}</span>
		<span class="who${cash ? ' two' : ''}">${cash ? '<span class="who-main">' : ''}${reopTag}${mine ? `<b class="you">${tl('app.you')}</b>` : ''}${medal}<em${l.user === '—' ? ' class="anon"' : `${mine ? '' : onlineAttr(l.user)}${!mine && onlineCls(l.user) ? ` class="${onlineCls(l.user).trim()}"` : ''} title="${tl('app.seeProfileOf', { user: esc(l.user) })}"`}>${esc(l.user)}</em>${isPlatform(l.user) ? ` <span class="plat" title="${tl('app.platTitle')}">🏦</span>` : ''} ${l.ops}${bank}${flags ? `<span class="flag">${flags}</span>` : ''}${cash ? `</span>${place}` : ''}</span></div>`
}

// ── Libro agrupado por rangos de precio ───────────────────────────────
// El rango sale del precio: un 0,5 % redondeado a 1, 2 o 5 (5 CUP en CUP Transferencia, 0,005 en MLC). Las ventas se
// agrupan hacia arriba y las compras hacia abajo, como en los exchanges: el rango «1.075» de las ventas va de 1.070 a 1.075
function stepOf(price) {
	const raw = price * 0.005
	const pow = 10 ** Math.floor(Math.log10(raw))
	return [1, 2, 5, 10].map((m) => m * pow).find((x) => x >= raw * 0.75) ?? 10 * pow
}
const fmtStep = (x) => x.toLocaleString('en-US', { maximumFractionDigits: 4 })

const groups = { ask: new Map(), bid: new Map() }

function groupOf(levels, side, step) {
	const bucket = (p) => (side === 'ask' ? Math.ceil(p / step - 1e-9) : Math.floor(p / step + 1e-9))
	const out = new Map()
	for (const l of levels) {
		const k = bucket(l.price)
		const g = out.get(k) ?? { key: k, price: k * step, step, usd: 0, members: [], gone: [] }
		g.usd += l.usd
		g.members.push(l)
		out.set(k, g)
	}
	// Las que se acaban de ir también hacen destellar su rango (en rojo)
	for (const m of marks.values()) if (m.kind === 'gone' && m.side === side) out.get(bucket(m.l.price))?.gone.push(m)
	return out
}

function groupMark(g) {
	const ms = [...g.members.map((l) => marks.get(l.uuid)).filter((m) => m && m.kind !== 'gone'), ...g.gone]
	const m = ms.sort((a, b) => b.t - a.t)[0]
	const age = m ? Date.now() - m.t : FLASH_MS
	return age < FLASH_MS ? { cls: `flash-${m.kind === 'gone' ? 'down' : m.kind}`, style: `--fd:-${age}ms;` } : null
}

function groupRow(g, side, cum, maxCum) {
	const color = side === 'ask' ? 'var(--ask-bg)' : 'var(--bid-bg)'
	const w = maxCum ? Math.max(2, (cum / maxCum) * 100) : 0
	const best = g.members[0]
	const dim = g.members.every((l) => l.outlier || (l.vipOnly && !vipMe()))
	const mine = typeof myUsername === 'function' && g.members.some((l) => myUsername() === l.user)
	const mark = groupMark(g)
	const n = g.members.length
	// Soltadas varias veces: si lo son todas las del rango (o la única), rayas como en una oferta suelta; si solo
	// algunas, la marca sin rayas (que no se raye lo que está bien)
	const bad = g.members.filter((l) => (l.reopens ?? 0) >= REOPEN_MARK)
	const reop = bad.length > 0 && bad.length === n
	const reopTag = !bad.length
		? ''
		: n === 1
			? `<span class="reop-tag" title="${esc(tl('app.tipReopens', { n: String(best.reopens) }))}">↺${best.reopens}</span>`
			: `<span class="reop-tag" title="${esc(tl('app.tipReopensSome', { n: String(bad.length), total: String(n) }))}">↺${bad.length === n ? '' : `${bad.length}/${n}`}</span>`
	return `<div class="lvl grp ${dim ? 'dim' : ''} ${mine ? 'mine' : ''} ${reop ? 'reop' : ''} ${mark?.cls ?? ''}" data-uuid="${best.uuid}" data-side="${side}" data-group="${g.key}"
		style="${mark?.style ?? ''}background-image:linear-gradient(to left, ${color} ${w}%, transparent ${w}%)">
		<span class="p">${fmtP(g.price)}</span><span class="u">${fmtU(g.usd)}</span><span class="c">${fmtU(cum)}</span>
		<span class="who">${reopTag}${tl('app.nOffers', { n })}${mine ? ` · <b class="you">${tl('app.you')}</b>` : ''} · <em${best.user === '—' ? ' class="anon"' : ` title="${tl('app.seeProfileOf', { user: esc(best.user) })}"`}>${esc(best.user)}</em></span></div>`
}

function groupTip(g, side) {
	const unit = state.book.coin.unit
	const prices = g.members.map((l) => l.price)
	const lo = side === 'ask' ? g.price - g.step : g.price
	const hi = side === 'ask' ? g.price : g.price + g.step
	const best = g.members[0]
	return [
		`<div><b>${fmtP(lo)} – ${fmtP(hi)}</b> ${unit}/QUSD</div>`,
		`<div>${tl(side === 'ask' ? 'app.grpAsk' : 'app.grpBid', { n: g.members.length, usd: fmtU(g.usd) })}</div>`,
		g.members.length > 1 ? `<div>${tl('app.grpPrices', { lo: fmtP(Math.min(...prices)), hi: fmtP(Math.max(...prices)) })}</div>` : '',
		`<div>${tl('app.grpBest', { user: esc(best.user), price: fmtP(best.price), usd: fmtU(best.usd) })}</div>`,
		`<div class="muted">${tl('app.grpClick')}</div>`,
	].join('')
}

function renderGroupBtn(price) {
	$('groupBtn').setAttribute('aria-pressed', String(state.grouped))
	// Solo el icono: el tamaño del rango va en la descripción del botón
	const step = price ? `${fmtStep(stepOf(price))} ${state.book?.coin.unit ?? ''}`.trimEnd() : ''
	$('groupBtn').title = state.grouped ? tl(step ? 'app.groupedStep' : 'app.grouped', { step }) : tl('app.groupTitle')
	$('bookWho').textContent = state.grouped ? tl('app.whoGrouped') : tl('app.whoPeer')
}

// En el móvil el libro baja con la página: se ven las 10 ventas y 15 compras más cerca del precio, y «Ver más» enseña el resto
const BOOK_SHOW = { asks: 10, bids: 15 }
function paintBookMore() {
	for (const b of document.querySelectorAll('.book-more')) {
		const box = $(b.dataset.more)
		b.hidden = box.classList.contains('all') || box.querySelectorAll(':scope > .lvl').length <= BOOK_SHOW[b.dataset.more]
	}
}

// Con el botón apretado sobre el libro (arrastrando su barra o a mitad de un clic) o mientras se desplaza, no se repinta:
// al soltar o parar se pone al día. Al arrastrar la barra el navegador no siempre avisa de que se soltó: vale también el
// primer movimiento sin botón y, si no llega nada, HOLD_MS sin desplazarse
const HOLD_MS = 5000
const SCROLL_HOLD_MS = 150
const bookHold = { timer: 0, pressed: false, coin: '', late: false }
function holdBook() {
	clearTimeout(bookHold.timer)
	bookHold.coin = state.coin
	bookHold.timer = setTimeout(releaseBook, bookHold.pressed ? HOLD_MS : SCROLL_HOLD_MS)
}
function releaseBook() {
	clearTimeout(bookHold.timer)
	const { late } = bookHold
	Object.assign(bookHold, { timer: 0, pressed: false, late: false })
	// Después del clic, que viene justo detrás de soltar: si la fila cambiara antes, se perdería
	if (late) setTimeout(render, 50)
}

// Pinta un lado sin mover lo que se está mirando: la primera fila visible que siga en el libro se queda a la misma altura.
// En la punta (el mejor precio, o a menos de una fila) no: ahí lo que se quiere ver es siempre lo mejor
const TIP_PX = 30
const selfScroll = new Map()
function paintSide(box, html) {
	const rowsOf = () => [...box.querySelectorAll(':scope > .lvl')].map((el) => ({ id: el.dataset.group ?? el.dataset.uuid, el }))
	let kept = []
	if (Math.abs(box.scrollTop) > TIP_PX) {
		const top = box.getBoundingClientRect().top
		const end = top + box.clientHeight
		kept = rowsOf().map(({ id, el }) => ({ id, box: el.getBoundingClientRect() })).filter((r) => r.box.bottom > top && r.box.top < end).sort((x, y) => x.box.top - y.box.top)
	}
	box.innerHTML = html
	if (!kept.length) return
	const now = new Map(rowsOf().map(({ id, el }) => [id, el]))
	const keep = kept.find((r) => now.has(r.id))
	const moved = keep ? now.get(keep.id).getBoundingClientRect().top - keep.box.top : 0
	if (Math.abs(moved) < 1) return
	const was = box.scrollTop
	box.scrollTop += moved
	// El aviso de desplazamiento que provoca esto no es del usuario: se reconoce por dónde quedó
	if (box.scrollTop !== was) selfScroll.set(box, box.scrollTop)
}

function renderBook(b, asks, bids) {
	if (bookHold.timer && bookHold.coin === state.coin) return void (bookHold.late = true)
	diffBook(b)
	// Mismo rango para los dos lados, según el primer precio del libro
	const step = stepOf(asks[0]?.price ?? bids[0]?.price ?? 1)
	// Las que se fueron hace nada (y pasarían los filtros) se intercalan en su precio, sin contar en el acumulado
	const goneOf = (s) => filtered([...marks.values()].filter((m) => m.kind === 'gone' && m.side === s && Date.now() - m.t < FLASH_MS).map((m) => m.l), s)
	const side = (levels, s) => {
		if (!levels.length)
			return `<div class="empty">${b[s].error ? `${tl('app.bookRefused')}<br><b>${esc(b[s].error)}</b>` : tl('app.noOffersFiltered')}</div>`
		let cum = 0
		if (state.grouped) {
			// Agrupado y sin agrupar enseñan las mismas ofertas: todas las que hay leídas de ese lado (hasta 60)
			groups[s] = groupOf(levels, s, step)
			const rows = [...groups[s].values()].map((g) => ({ g, cum: (cum += g.usd) }))
			return rows.map(({ g, cum }) => groupRow(g, s, cum, rows.at(-1).cum)).join('')
		}
		const rows = levels.map((l) => ({ l, cum: (cum += l.usd) }))
		const max = rows.at(-1).cum
		const worse = (x, y) => (s === 'ask' ? x > y : x < y)
		for (const l of goneOf(s)) {
			if (worse(l.price, rows.at(-1).l.price)) continue
			const i = rows.findIndex((r) => worse(r.l.price, l.price))
			const at = i < 0 ? rows.length : i
			rows.splice(at, 0, { l, cum: at ? rows[at - 1].cum : 0 })
		}
		return rows.map(({ l, cum }) => levelRow(l, s, cum, max)).join('')
	}
	paintSide($('asks'), side(asks, 'ask'))
	paintSide($('bids'), side(bids, 'bid'))
	paintBookMore()
	renderGroupBtn(asks[0]?.price ?? bids[0]?.price)
	const hidden = b.ask.levels.length + b.bid.levels.length - asks.length - bids.length
	$('bookCount').textContent = `${tl('app.bookCount', { ask: String(b.ask.total), bid: String(b.bid.total) })}${hidden ? ` · ${tl('app.bookHidden', { n: String(hidden) })}` : ''}`
	$('bookCount').title = tl('app.bookCountTitle', { ask: String(b.ask.total), bid: String(b.bid.total) })

	const ask = asks[0]?.price
	const bid = bids[0]?.price
	const el = $('spread')
	// El diferencial destella cuando se mueve la mejor venta o la mejor compra
	const best = `${state.coin}:${ask}:${bid}`
	if (seen.best && seen.best !== best && seen.best.startsWith(`${state.coin}:`)) marks.set('spread', { kind: 'edit', t: Date.now() })
	seen.best = best
	const flash = markOf('spread')
	el.style.cssText = flash?.style ?? ''
	if (ask && bid) {
		// Con los decimales del precio del mercado (en CUP, 2): un diferencial de 0 es «0,00», no «0,0000»
		const crossed = bid > ask
		el.className = `spread ${crossed ? 'crossed' : ''} ${flash?.cls ?? ''}`
		el.innerHTML = crossed
			? `<span class="lbl">${tl('app.crossed')}</span><span>${fmtP(bid)} &gt; ${fmtP(ask)} · ${pct(bid / ask - 1)}</span>`
			: `<span class="lbl">${tl('app.statSpread')}</span><span>${(ask - bid).toLocaleString('en-US', { minimumFractionDigits: decimals(ask), maximumFractionDigits: decimals(ask) })} · ${pct(ask / bid - 1)}</span>`
	} else {
		el.className = `spread ${flash?.cls ?? ''}`
		el.textContent = tl('app.oneSided')
	}
}

// Un usuario nombrado en Actividad o en la lectura del mercado: al tocarlo se abre su ficha
const peerLink = (user) => (user && user !== '—' ? `<button type="button" class="link peer-link" data-peer="${esc(user)}" title="${tl('app.seeProfile')}">@${esc(user)}</button>` : '@—')

function renderInsight(b, asks, bids) {
	const out = []
	const ask = asks[0]
	const bid = bids[0]
	const unit = b.coin.unit
	// Sin Pro, la primera venta y la primera compra del libro. Con Pro, el módulo privado (TPProCross) dice solo lo que
	// puedes tomar, cuántos USD encajan y cuánto te queda
	const pro = window.TPPro
	if (ask && bid && bid.price > ask.price && !window.TPProCross) {
		const net = bid.price / ask.price - 1 - 0.002
		const legs = tl('app.crossLegs', { ask: fmtP(ask.price), askUser: peerLink(ask.user), askOps: String(ask.ops), bid: fmtP(bid.price), bidUser: peerLink(bid.user), bidOps: String(bid.ops) })
		const more = pro?.enabled ? ` ${tl('app.crossPro')}` : ''
		out.push(
			net > 0
				? `<li class="warn">${tl('app.crossGain', { legs, net: pct(net) })}${more}</li>`
				: `<li>${tl('app.crossLoss', { legs, net: pct(net) })}</li>`,
		)
	} else if (ask && bid && bid.price > ask.price) out.push(window.TPProCross(b, asks, bids))
	const done = b.completed
	const m = done ? median(done.offers) : null
	const shown = doneMedianOf(b)
	if (shown.value && ask) out.push(`<li>${tl('app.askVsMedian', { pct: pct(ask.price / shown.value - 1), median: fmtP(shown.value), unit, h: shown.h })}</li>`)
	if (shown.value && bid) out.push(`<li>${tl('app.bidVsMedian', { pct: pct(bid.price / shown.value - 1) })}</li>`)
	const top = (levels) => {
		const total = levels.reduce((s, l) => s + l.usd, 0)
		if (!total) return null
		const by = new Map()
		for (const l of levels) by.set(l.user, (by.get(l.user) ?? 0) + l.usd)
		const [user, usd] = [...by].sort((a, b) => b[1] - a[1])[0]
		return { user, share: usd / total }
	}
	const ta = top(asks)
	if (ta && ta.share > 0.3) out.push(`<li>${tl('app.topSeller', { user: peerLink(ta.user), share: String(Math.round(ta.share * 100)) })}</li>`)
	const outliers = [...b.ask.levels, ...b.bid.levels].filter((l) => l.outlier).length
	if (outliers) out.push(`<li>${tl('app.outliers', { n: String(outliers) })}</li>`)
	const ref = m ?? (ask && bid ? (ask.price + bid.price) / 2 : (b.averages24h?.average ?? null))
	out.push(...informalInsight(b.coin.tick, ref))
	// Solo si cambió: repintar con cada repaso del libro haría perder el toque en un nombre
	const html = out.length ? `<ul class="insight-list">${out.join('')}</ul>` : `<div class="empty">${tl('app.noInsights')}</div>`
	if ($('insight').dataset.html !== html) {
		$('insight').dataset.html = html
		$('insight').innerHTML = html
	}
}

// Mercado informal según elTOQUE: cómo cotiza este mercado frente a él, la tendencia y la
// relación entre divisas. Las tasas son de elTOQUE; aquí solo se comparan
const INFORMAL_CURS = [
	['usd', 'USD'],
	['eur', 'EUR'],
	['mlc', 'MLC'],
	['usdt', 'USDT'],
]
function informalInsight(tick, ref) {
	const inf = state.informal
	const now = inf?.last
	if (!now?.usd) return []
	const out = [`<li class="head">${tl('app.infHead')} · <a href="${esc(inf.url)}" target="_blank" rel="noopener">elTOQUE</a></li>`]
	const ratio = (a, b) => (a > 0 && b > 0 ? a / b : null)

	// Este mercado frente al informal
	if (ref && INFORMAL_MARKETS.has(tick) && now.usdt)
		out.push(`<li>${tl('app.infHere', { usdPct: pct(ref / now.usd - 1), usd: fmtP(now.usd), usdtPct: pct(ref / now.usdt - 1), usdt: fmtP(now.usdt) })}</li>`)
	const usdMlc = ratio(now.usd, now.mlc)
	if (ref && tick === 'BANK_MLC' && usdMlc)
		out.push(`<li>${tl('app.infRel', { v: fmtP(usdMlc), cur: 'MLC', pct: pct(ref / usdMlc - 1) })}</li>`)
	const usdEur = ratio(now.usd, now.eur)
	if (ref && tick === 'TROPIPAY' && usdEur)
		out.push(`<li>${tl('app.infRel', { v: fmtP(usdEur), cur: 'EUR', pct: pct(ref / usdEur - 1) })}</li>`)

	// Tasas de hoy y tendencia: 7 y 30 días o, mientras no estén guardados, desde ayer
	out.push(`<li>${tl('app.infToday', { list: INFORMAL_CURS.filter(([k]) => now[k] > 0).map(([k, l]) => `${l} <b>${fmtP(now[k])}</b>`).join(' · ') })}</li>`)
	const trend = (past, label) => {
		const parts = INFORMAL_CURS.filter(([k]) => now[k] > 0 && past?.[k] > 0).map(([k, l]) => `${l} <b>${pct(now[k] / past[k] - 1)}</b>`)
		return parts.length ? `${label}: ${parts.join(' · ')}` : null
	}
	const lines = [trend(inf.d7, tl('app.in7d')), trend(inf.d30, tl('app.in30d'))].filter(Boolean)
	if (!lines.length && inf.prev) lines.push(trend(inf.prev, tl('app.sinceYesterday')))
	const fast = inf.d7?.usd > 0 && Math.abs(now.usd / inf.d7.usd - 1) >= 0.03
	if (lines.length) out.push(`<li${fast ? ' class="warn"' : ''}>${lines.filter(Boolean).join('; ')}.${fast ? ` ${tl('app.infFast')}` : ''}</li>`)

	// El dólar digital frente al efectivo y la relación entre divisas
	const digital = ratio(now.usdt, now.usd)
	if (digital)
		out.push(`<li>${tl(digital >= 1 ? 'app.infDigitalUp' : 'app.infDigitalDown', { pct: pct(digital - 1) })}</li>`)
	const eurUsd = ratio(now.eur, now.usd)
	if (eurUsd || usdMlc)
		out.push(
			`<li>${[eurUsd ? `1 EUR = <b>${fmtP(eurUsd)}</b> USD` : '', usdMlc ? tl('app.infMlc', { v: fmtP(usdMlc), pct: pct(1 / usdMlc - 1) }) : ''].filter(Boolean).join(tl('app.and'))}.</li>`,
		)
	return out
}

// Lo que pasa en el libro. Si el mercado llega desde el servidor, del feed de QvaPay: ofertas nuevas, tomadas (enteras o
// en parte), retiradas, editadas y operaciones completadas. Si no, comparando lecturas: solo se ve qué entra y qué sale
// (y de una que sale no se sabe si la tomaron o la retiró su dueño)
const ACT_PATH = {
	plus: 'M12 6v12M6 12h12',
	out: 'M14 5h4a1 1 0 011 1v12a1 1 0 01-1 1h-4M9 16l-4-4 4-4M5 12h10',
	hand: 'M5 12h10M11 8l4 4-4 4M19 5v14',
	part: 'M4 12h7M15 12h5M11 8l4 4-4 4',
	back: 'M19 12H9M13 8l-4 4 4 4',
	edit: 'M4 20h4L19 9l-4-4L4 16v4z',
	done: 'M5 12.5l4.5 4.5L19 7',
	pause: 'M9 6v12M15 6v12',
}
const actIcon = (d) => `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`
// [icono, texto («una venta» o «una compra» va en {s}), explicación al pasar el ratón]
const actText = (kind) => [tl(`app.act.${kind}`), tl(`app.act.${kind}Tip`)]
const ACT = {
	new: ['plus', ...actText('new')],
	reopened: ['plus', ...actText('reopened')],
	taken: ['hand', ...actText('taken')],
	partial: ['part', ...actText('partial')],
	returned: ['back', ...actText('returned')],
	cancelled: ['out', ...actText('cancelled')],
	edited: ['edit', ...actText('edited')],
	done: ['done', ...actText('done')],
	paused: ['pause', ...actText('paused')],
	autopaused: ['pause', ...actText('autopaused')],
	resumed: ['plus', ...actText('resumed')],
	gone: ['out', ...actText('gone')],
}
const ACT_OUT = new Set(['gone', 'taken', 'partial', 'cancelled', 'paused', 'autopaused'])
// Lo que se va viendo de la actividad mientras la página está abierta (el libro solo trae lo último): así el filtro por
// usuario encuentra más atrás. Por mercado (o «all»), lo más nuevo primero
const ACT_KEEP = 400
const actHist = new Map()
const actId = (a) => `${a.coin ?? ''}:${a.t}:${a.kind}:${a.user}:${a.price}:${a.usd}`
function actMerge(scope, list) {
	const old = actHist.get(scope) ?? []
	const seen = new Set(old.map(actId))
	const fresh = (list ?? []).filter((a) => !seen.has(actId(a)))
	const all = fresh.length ? [...fresh, ...old].sort((a, b) => b.t - a.t).slice(0, ACT_KEEP) : old
	actHist.set(scope, all)
	return all
}
// Filtro por usuario: lo que se escribe (sin la @) dentro de su nombre, sin mirar mayúsculas
const actMatch = (a) => !state.actUser || (!!a.user && a.user !== '—' && a.user.toLowerCase().includes(state.actUser))
// Los nombres que salen en la actividad, para elegirlos en el filtro (solo se toca la lista si cambió)
function actUsers(list) {
	const names = [...new Set((list ?? []).map((a) => a.user).filter((u) => u && u !== '—'))].sort((a, b) => a.localeCompare(b))
	const key = names.join('|')
	const dl = $('actUsers')
	if (dl.dataset.key === key) return
	dl.dataset.key = key
	dl.innerHTML = names.map((u) => `<option value="${esc(u)}"></option>`).join('')
}
const actEmpty = () => `<li><span></span><span class="muted">${state.actUser ? tl('app.actNoUser', { u: esc(state.actUser) }) : tl('app.actWaiting')}</span><span></span></li>`
// «Todos los mercados» junta lo que manda el servidor (solo lo último de todos) con lo visto en cada mercado, y lo
// que llega de todos se apunta también en su mercado: así uno y otro filtro enseñan lo mismo de cada mercado
function actAll() {
	const fresh = window.TPActAll ?? []
	const byCoin = new Map()
	for (const { coin, ...a } of fresh) if (coin) byCoin.set(coin, [...(byCoin.get(coin) ?? []), a])
	for (const [coin, list] of byCoin) actMerge(coin, list)
	const all = actMerge('all', fresh)
	const seen = new Set(all.map(actId))
	const more = [...actHist].filter(([k]) => k !== 'all').flatMap(([coin, list]) => list.map((a) => ({ ...a, coin }))).filter((a) => !seen.has(actId(a)))
	return more.length ? [...all, ...more].sort((a, b) => b.t - a.t).slice(0, ACT_KEEP) : all
}
// «Todos los mercados»: la manda el servidor del libro en vivo (solo con la cuenta conectada)
function renderActivityAll() {
	const live = window.TPApi?.live?.state?.().connected
	const hist = live ? actAll() : []
	actUsers(hist)
	const items = live ? hist.filter(actMatch).slice(0, state.actUser ? ACT_KEEP : 40) : null
	const key = `all|${live}|${state.actUser}|${(items ?? []).map((a) => `${a.coin}:${a.t}:${a.kind}:${a.user}:${a.price}:${a.usd}`).join('|')}`
	if ($('activity').dataset.key === key) return
	$('activity').dataset.key = key
	if (!live) return ($('activity').innerHTML = `<li><span></span><span class="muted">${tl('app.actAllConnect')}</span><span></span></li>`)
	if (!items?.length) return ($('activity').innerHTML = actEmpty())
	$('activity').innerHTML = items.map((a) => actRow(a, a.coin)).join('')
}

function actRow(a, coin) {
	const [icon, text, tip] = ACT[a.kind] ?? ACT.gone
	// Con milisegundos: lo que pasa en el libro va a ritmo de bots
	const t = `${cubaFmt(a.t, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}.${String(new Date(a.t).getUTCMilliseconds()).padStart(3, '0')}`
	const what = text.replace('{s}', tl(a.side === 'ask' ? 'app.actSell' : 'app.actBuy'))
	const who = a.user && a.user !== '—' ? ` · ${peerLink(a.user)}` : ''
	// Con todos los mercados, cada línea dice de cuál es
	const mkt = coin ? ` · <b class="act-mkt">${esc(TPI18N.coin(coin, state.overview.find((c) => c.tick === coin)?.name ?? coin))}</b>` : ''
	return `<li title="${tip}"><time>${t}</time><span class="act"><i class="act-ic ${ACT_OUT.has(a.kind) ? 'gone' : ''} ${a.side}">${actIcon(ACT_PATH[icon])}</i><span>${what} · ${fmtU(a.usd)} QUSD${mkt}${who}</span></span><span class="px ${a.side}">${fmtP(a.price)}</span></li>`
}

function renderActivity(b) {
	if (state.actScope === 'all') return renderActivityAll()
	// Sin el feed (comparando lecturas) cada lectura trae su propia lista: no se junta
	const hist = b.activitySource === 'feed' ? actMerge(state.coin, b.activity) : b.activity
	actUsers(hist)
	const items = hist.filter(actMatch).slice(0, state.actUser ? ACT_KEEP : 40)
	// Solo se repinta si cambió algo: repintar con cada lectura del libro haría perder el clic en un nombre
	const key = `${b.activitySource}|${state.actUser}|${items.map((a) => `${a.t}:${a.kind}:${a.user}:${a.price}:${a.usd}`).join('|')}`
	if ($('activity').dataset.key === key) return
	$('activity').dataset.key = key
	// Sin el feed de QvaPay, lo que sale del libro no se sabe si se tomó o se retiró: se avisa
	const note = b.activitySource === 'feed' ? '' : `<li class="act-note">${tl('app.actNoteDiff')}</li>`
	$('activity').innerHTML = items.length
		? note + items.map((a) => actRow(a)).join('')
		: actEmpty()
}

// ── Gráficos ──────────────────────────────────────────────────────────
function setupCanvas(canvas) {
	const dpr = window.devicePixelRatio || 1
	const { width, height } = canvas.getBoundingClientRect()
	canvas.width = Math.round(width * dpr)
	canvas.height = Math.round(height * dpr)
	const ctx = canvas.getContext('2d')
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
	ctx.clearRect(0, 0, width, height)
	ctx.font = '11px JetBrains Mono, monospace'
	return { ctx, width, height }
}

function emptyChart(ctx, width, height, text) {
	ctx.fillStyle = css('--muted')
	ctx.textAlign = 'center'
	ctx.fillText(text, width / 2, height / 2)
}

function drawDepth() {
	const { ctx, width, height } = setupCanvas($('depth'))
	const b = state.book
	if (!b) return
	const asks = filtered(b.ask.levels, 'ask')
	const bids = filtered(b.bid.levels, 'bid')
	if (!asks.length && !bids.length) return emptyChart(ctx, width, height, tl('app.noOffers'))
	const mid = asks[0] && bids[0] ? (asks[0].price + bids[0].price) / 2 : (asks[0] ?? bids[0]).price
	const range = 0.06
	const lo = mid * (1 - range)
	const hi = mid * (1 + range)
	const cum = (levels) => {
		let c = 0
		return levels.filter((l) => l.price >= lo && l.price <= hi).map((l) => ({ p: l.price, c: (c += l.usd) }))
	}
	const A = cum(asks)
	const B = cum(bids)
	const maxC = Math.max(A.at(-1)?.c ?? 0, B.at(-1)?.c ?? 0, 1)
	const pad = { l: 36, r: 64, t: 14, b: 26 }
	const x = (p) => pad.l + ((p - lo) / (hi - lo)) * (width - pad.l - pad.r)
	const y = (c) => height - pad.b - (c / maxC) * (height - pad.t - pad.b)

	// Rejilla y ejes
	ctx.strokeStyle = css('--line')
	ctx.fillStyle = css('--muted')
	ctx.lineWidth = 1
	ctx.textAlign = 'left'
	for (let i = 0; i <= 4; i++) {
		const c = (maxC / 4) * i
		ctx.beginPath()
		ctx.moveTo(pad.l, y(c))
		ctx.lineTo(width - pad.r, y(c))
		ctx.stroke()
		ctx.fillText(fmtU(c), width - pad.r + 6, y(c) + 4)
	}
	ctx.textAlign = 'center'
	// Tantas etiquetas como quepan sin pisarse (~90 px cada una)
	const ticks = Math.max(2, Math.min(6, Math.floor((width - pad.l - pad.r) / 90)))
	for (let i = 0; i <= ticks; i++) {
		const p = lo + ((hi - lo) / ticks) * i
		ctx.fillText(fmtP(p), x(p), height - 8)
	}

	const area = (pts, color, fill, dir) => {
		if (!pts.length) return
		ctx.beginPath()
		ctx.moveTo(x(pts[0].p), y(0))
		let prev = 0
		for (const pt of pts) {
			ctx.lineTo(x(pt.p), y(prev))
			ctx.lineTo(x(pt.p), y(pt.c))
			prev = pt.c
		}
		ctx.lineTo(x(dir > 0 ? hi : lo), y(prev))
		ctx.lineTo(x(dir > 0 ? hi : lo), y(0))
		ctx.closePath()
		ctx.fillStyle = fill
		ctx.fill()
		ctx.strokeStyle = color
		ctx.lineWidth = 1.6
		ctx.stroke()
	}
	area(B, css('--bid'), css('--bid-bg'), -1)
	area(A, css('--ask'), css('--ask-bg'), 1)

	ctx.setLineDash([4, 4])
	ctx.strokeStyle = css('--muted')
	ctx.beginPath()
	ctx.moveTo(x(mid), pad.t)
	ctx.lineTo(x(mid), height - pad.b)
	ctx.stroke()
	ctx.setLineDash([])
	ctx.fillStyle = css('--text')
	ctx.fillText(tl('app.depthMid', { p: fmtP(mid) }), x(mid), pad.t - 2)
	$('chartNote').textContent = tl('app.depthNote', { r: range * 100 })
	$('chartNote').title = $('chartNote').textContent
}

// «Operaciones»: los precios de lo que se completó de 1 h a una semana, ya resumidos por el servidor
// (worker/completed.ts): barras de ventas y compras y sus cifras. De 1 h a 24 h, con Pro.
// Lo último que llegó, con su mercado y rango, para no mezclar
let doneRange = { key: null, data: null, loading: null }
let doneView = null
const DONE_PRO = [1, 6, 12, 24]
const doneKey = () => `${state.coin}:${state.done}`
const doneLocked = (h = state.done) => DONE_PRO.includes(h) && !!window.TPPro?.enabled && !window.TPPro?.active
async function loadDone() {
	const key = doneKey()
	if (doneRange.loading === key) return
	doneRange.loading = key
	const pro = window.TPPro
	const l = DONE_PRO.includes(state.done) && pro?.license ? `&l=${encodeURIComponent(pro.license)}` : ''
	try {
		const r = await fetch(`/data/completed?coin=${state.coin}&h=${state.done}${l}`, { cache: 'no-cache' })
		// Un rango de Pro sin Pro (o con la licencia vencida): vuelve al de 48 h
		if (r.status === 403 && state.done !== 48) {
			doneRange.loading = null
			state.done = 48
			for (const o of document.querySelectorAll('[data-done]')) o.setAttribute('aria-checked', String(Number(o.dataset.done) === 48))
			$('donePickBtn').textContent = '48 h'
			if (state.chart === 'completed') drawCompleted()
			return
		}
		if (!r.ok) throw new Error(String(r.status))
		const d = await r.json()
		if (key !== doneKey()) return
		doneRange = { key, data: d, at: Date.now(), loading: null }
		if (state.chart === 'completed') drawCompleted()
	} catch {
		if (doneRange.loading === key) doneRange.loading = null
	}
}

function drawCompleted() {
	const { ctx, width, height } = setupCanvas($('completed'))
	doneView = null
	// Sin Pro, los rangos de Pro vuelven al de 48 h
	if (doneLocked()) {
		state.done = 48
		$('donePickBtn').textContent = '48 h'
	}
	const fresh = doneRange.key === doneKey() && Date.now() - (doneRange.at ?? 0) < 5 * 60_000
	if (!fresh) loadDone()
	if (doneRange.key !== doneKey()) {
		$('chartNote').textContent = ''
		return emptyChart(ctx, width, height, tl('app.loading'))
	}
	const d = doneRange.data
	if (!d?.count || d.median == null) {
		$('chartNote').textContent = ''
		return emptyChart(ctx, width, height, tl('app.noRecentDone'))
	}
	const { lo, hi } = d
	const n = d.sell.bins.length
	const totals = d.sell.bins.map((v, i) => v + d.buy.bins[i])
	const maxB = Math.max(...totals, 1)
	const compact = width < 520
	// La primera línea va a la altura del botón de rango (arriba a la derecha), sin pasar por debajo de él
	const top0 = 31
	const pickW = ($('donePick').offsetWidth || 90) + 16
	const pad = { l: 12, r: 12, t: top0 + (compact ? 94 : 58), b: 26 }
	const W = width - pad.l - pad.r
	const bw = W / n
	const x = (v) => pad.l + ((v - lo) / (hi - lo)) * W
	const y = (v) => height - pad.b - (v / maxB) * (height - pad.t - pad.b)

	// Las cifras arriba: mediana, promedio, dónde está el 80 % del medio y cuántas ventas y compras
	ctx.textAlign = 'left'
	ctx.font = `600 13px ${css('--sans')}`
	ctx.fillStyle = css('--text')
	const hrs = d.window_hours
	const span = hrs === 168 ? tl('app.doneWeek') : hrs >= 72 ? tl('app.doneDays', { d: String(Math.round(hrs / 24)) }) : `${hrs} h`
	const head = [`${tl('app.doneMedian')} ${fmtP(d.median)}`, `${tl('app.doneAvg')} ${fmtP(d.average)}`, `${tl('app.done80')} ${fmtP(d.p10)} – ${fmtP(d.p90)}`]
	// Primero cuántas y en cuánto tiempo (y las que no caben en las barras), con la misma letra que las cifras
	// Si «fuera del gráfico» no cabe junto al botón: en la computadora va al final de las cifras; en el teléfono no se pone
	const count = tl('app.doneNote2', { n: fmtU(d.count), span })
	const out = d.outside ? tl('app.doneOutside', { n: fmtU(d.outside) }) : ''
	const fits = !out || ctx.measureText(`${count}  ·  ${out}`).width <= width - pad.l - pickW
	ctx.fillText(fits && out ? `${count}  ·  ${out}` : count, pad.l, top0)
	if (!fits && !compact) head.push(out)
	// Las cifras, en las líneas que hagan falta según el ancho
	const lines = []
	for (const part of head) {
		const last = lines[lines.length - 1]
		if (last && ctx.measureText(`${last}  ·  ${part}`).width <= width - pad.l - pad.r) lines[lines.length - 1] = `${last}  ·  ${part}`
		else lines.push(part)
	}
	lines.forEach((t, i) => ctx.fillText(t, pad.l, top0 + 18 * (i + 1)))

	ctx.font = `12px ${css('--sans')}`
	const ly = top0 + 18 * lines.length + 22
	pad.t = ly + (compact ? 17 : 0) + 20
	const legend = [
		[css('--ask'), `${tl('app.doneSells')} ${fmtU(d.sell.count)}${d.sell.median ? ` · ${tl('app.doneMedianShort')} ${fmtP(d.sell.median)}` : ''}`],
		[css('--bid'), `${tl('app.doneBuys')} ${fmtU(d.buy.count)}${d.buy.median ? ` · ${tl('app.doneMedianShort')} ${fmtP(d.buy.median)}` : ''}`],
	]
	// En el teléfono, una línea para cada lado
	let lx = pad.l
	let lyy = ly
	for (const [c, t] of legend) {
		ctx.fillStyle = c
		ctx.fillRect(lx, lyy - 9, 10, 10)
		ctx.fillStyle = css('--text-2')
		ctx.fillText(t, lx + 15, lyy)
		if (compact) lyy += 17
		else lx += ctx.measureText(t).width + 34
	}

	// Barras: ventas abajo y compras encima
	const bars = []
	for (let i = 0; i < n; i++) {
		const s = d.sell.bins[i]
		const b = d.buy.bins[i]
		if (!s && !b) continue
		const bx = pad.l + i * bw + 1
		ctx.globalAlpha = 0.85
		ctx.fillStyle = css('--ask')
		ctx.fillRect(bx, y(s), bw - 2, height - pad.b - y(s))
		ctx.fillStyle = css('--bid')
		ctx.fillRect(bx, y(s + b), bw - 2, y(s) - y(s + b))
		bars.push({ x0: pad.l + i * bw, x1: pad.l + (i + 1) * bw, from: lo + ((hi - lo) / n) * i, to: lo + ((hi - lo) / n) * (i + 1), s, b })
	}
	ctx.globalAlpha = 1
	// La franja del 80 % del medio, suave por debajo
	if (d.p10 != null && d.p90 != null) {
		ctx.fillStyle = css('--accent-bg')
		const a = Math.max(pad.l, x(d.p10))
		const z = Math.min(width - pad.r, x(d.p90))
		ctx.fillRect(a, height - pad.b + 2, Math.max(0, z - a), 4)
	}
	ctx.fillStyle = css('--muted')
	ctx.textAlign = 'center'
	for (let i = 0; i <= 4; i++) {
		const v = lo + ((hi - lo) / 4) * i
		ctx.fillText(fmtP(v), Math.min(width - pad.r - 24, Math.max(pad.l + 24, x(v))), height - 8)
	}

	const vline = (v, color, label, row) => {
		if (v == null || v < lo || v > hi) return
		const top = pad.t - 6 + row * 13
		ctx.strokeStyle = color
		ctx.setLineDash([4, 4])
		ctx.beginPath()
		ctx.moveTo(x(v), top + 3)
		ctx.lineTo(x(v), height - pad.b)
		ctx.stroke()
		ctx.setLineDash([])
		ctx.fillStyle = color
		ctx.textAlign = x(v) > width / 2 ? 'right' : 'left'
		ctx.fillText(label, x(v) + (ctx.textAlign === 'right' ? -4 : 4), top + 10)
	}
	const asks = filtered(state.book?.ask?.levels ?? [], 'ask')
	const bids = filtered(state.book?.bid?.levels ?? [], 'bid')
	vline(d.median, css('--text'), tl('app.lineMedian', { p: fmtP(d.median) }), 0)
	vline(bids[0]?.price, css('--bid'), tl('app.lineBestBid', { p: fmtP(bids[0]?.price) }), 1)
	vline(asks[0]?.price, css('--ask'), tl('app.lineBestAsk', { p: fmtP(asks[0]?.price) }), 2)
	doneView = { bars, top: pad.t, bottom: height - pad.b }
	$('chartNote').textContent = ''
	$('chartNote').title = ''
}

// Al pasar por una barra: su tramo de precio y cuántas ventas y compras
function bindCompleted() {
	const cv = $('completed')
	const tip = $('tip')
	cv.addEventListener('pointermove', (e) => {
		if (!doneView) return void (tip.hidden = true)
		const r = cv.getBoundingClientRect()
		const px = e.clientX - r.left
		const bar = doneView.bars.find((b) => px >= b.x0 && px < b.x1)
		if (!bar) return void (tip.hidden = true)
		tip.innerHTML = `<div><b>${fmtP(bar.from)} – ${fmtP(bar.to)}</b></div><div style="color:var(--ask)">${tl('app.doneSells')}: ${fmtU(bar.s)}</div><div style="color:var(--bid)">${tl('app.doneBuys')}: ${fmtU(bar.b)}</div>`
		tip.hidden = false
		tip.style.left = `${Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8)}px`
		tip.style.top = `${Math.min(e.clientY + 14, window.innerHeight - tip.offsetHeight - 8)}px`
	})
	cv.addEventListener('pointerleave', () => (tip.hidden = true))
}
bindCompleted()

// ── Ofertas ─────────────────────────────────────────────────────────────
// Cada oferta del libro es una burbuja: su altura es el precio (ventas arriba, compras abajo), de izquierda a derecha
// cuánto lleva publicada (a la derecha, las que acaban de salir) y su tamaño, los QUSD. Una línea con el precio de
// ahora (lo cerrado) y las líneas de precio del mercado abierto (TPChartLines), que se arrastran si traen drag.
// Tocar una burbuja abre la oferta para tomarla
let offerView = null
let offerDrag = null
// Al soltar una línea, el clic que llega después no abre la burbuja que quedó debajo
let offerDragged = false
const OFFER_RANGE = 0.04
// Hasta dónde llega el eje de la antigüedad: una semana; las más viejas se quedan en el borde
const OFFER_AGE_MAX = 7 * 24 * 60
const ageX = (min, maxMin) => Math.log1p(Math.min(min, maxMin)) / Math.log1p(maxMin)
function drawOffers() {
	const { ctx, width, height } = setupCanvas($('offers'))
	offerView = null
	const b = state.book
	if (!b) return
	const clean = (xs) => xs.filter((l) => !l.outlier && l.price > 0)
	const asks = clean(filtered(b.ask.levels, 'ask'))
	const bids = clean(filtered(b.bid.levels, 'bid'))
	if (!asks.length && !bids.length) return emptyChart(ctx, width, height, tl('app.noOffers'))
	const done = b.completed?.offers?.length ? median(b.completed.offers) : null
	const ref = done ?? (asks[0] && bids[0] ? (asks[0].price + bids[0].price) / 2 : (asks[0] ?? bids[0]).price)
	const lines = [...linesHere('ask'), ...linesHere('bid')].map((l) => (offerDrag && l.drag?.id === offerDrag.id ? { ...l, price: offerDrag.price, title: offerDrag.title, note: offerDrag.note } : l))
	// Lo de ±4 % de lo cerrado, ampliado para que quepan la mejor venta, la mejor compra y las líneas (si no están lejísimos)
	let lo = ref * (1 - OFFER_RANGE)
	let hi = ref * (1 + OFFER_RANGE)
	for (const p of [asks[0]?.price, bids[0]?.price, ...lines.map((l) => l.price)])
		if (p > ref * 0.75 && p < ref * 1.25) (lo = Math.min(lo, p * 0.995)), (hi = Math.max(hi, p * 1.005))
	const pad = { l: 10, r: 66, t: 14, b: 24 }
	const W = width - pad.l - pad.r
	const H = height - pad.t - pad.b
	const y = (p) => pad.t + ((hi - p) / (hi - lo)) * H
	const priceAt = (py) => hi - ((py - pad.t) / H) * (hi - lo)
	const now = b.serverTime ?? Date.now()
	const ageMin = (l) => Math.max(0, (now - (l.updatedAt ?? l.createdAt ?? now)) / 60_000)
	const all = [...asks.map((l) => ({ l, side: 'ask' })), ...bids.map((l) => ({ l, side: 'bid' }))].filter((d) => d.l.price >= lo && d.l.price <= hi)
	const maxMin = Math.max(60, Math.min(OFFER_AGE_MAX, Math.max(...all.map((d) => ageMin(d.l)), 0)))
	const x = (min) => pad.l + (1 - ageX(min, maxMin)) * W
	const maxUsd = Math.max(...all.map((d) => d.l.usd), 1)

	// Precios a la derecha y la antigüedad abajo
	ctx.strokeStyle = css('--line')
	ctx.fillStyle = css('--muted')
	ctx.lineWidth = 1
	ctx.textAlign = 'left'
	for (let i = 0; i <= 4; i++) {
		const p = lo + ((hi - lo) / 4) * i
		ctx.beginPath()
		ctx.moveTo(pad.l, y(p))
		ctx.lineTo(width - pad.r, y(p))
		ctx.stroke()
		ctx.fillText(fmtP(p), width - pad.r + 6, y(p) + 4)
	}
	ctx.textAlign = 'center'
	for (const [min, label] of [[0, tl('app.offNew')], [60, '1 h'], [1440, tl('app.offDay')], [10080, tl('app.offWeek')]])
		if (min <= maxMin) ctx.fillText(label, Math.min(Math.max(x(min), pad.l + 16), width - pad.r - 16), height - 8)

	// El precio de ahora
	ctx.strokeStyle = css('--accent')
	ctx.lineWidth = 2
	ctx.beginPath()
	ctx.moveTo(pad.l, y(ref))
	ctx.lineTo(width - pad.r, y(ref))
	ctx.stroke()

	// Las burbujas: las grandes primero, así las pequeñas quedan encima y se pueden tocar
	const dots = all
		.map((d) => ({ ...d, x: x(ageMin(d.l)), y: y(d.l.price), r: 4 + 14 * Math.sqrt(d.l.usd / maxUsd) }))
		.sort((a, b2) => b2.r - a.r)
	for (const d of dots) {
		const color = css(d.side === 'ask' ? '--ask' : '--bid')
		ctx.globalAlpha = d.l.vipOnly ? 0.25 : 0.55
		ctx.fillStyle = color
		ctx.beginPath()
		ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2)
		ctx.fill()
		ctx.globalAlpha = 1
		ctx.strokeStyle = color
		ctx.lineWidth = 1
		ctx.stroke()
		if (d.r >= 12) {
			ctx.fillStyle = '#fff'
			ctx.fillText(fmtU(Math.round(d.l.usd)), d.x, d.y + 4)
		}
	}

	// Las líneas de precio (tu radar, tus ofertas): discontinuas, con su título a la izquierda; las que se arrastran,
	// más gruesas y con su asa
	const drawn = []
	for (const l of lines) {
		if (l.price < lo || l.price > hi) continue
		const ly = y(l.price)
		const color = css(l.tone === 'bid' ? '--bid' : '--ask')
		ctx.strokeStyle = color
		ctx.lineWidth = l.drag ? 2 : 1
		ctx.setLineDash([6, 4])
		ctx.beginPath()
		ctx.moveTo(pad.l, ly)
		ctx.lineTo(width - pad.r, ly)
		ctx.stroke()
		ctx.setLineDash([])
		let tx = pad.l + 4
		if (l.drag) {
			ctx.fillStyle = color
			ctx.fillRect(pad.l + 2, ly - 12, 28, 24)
			ctx.fillStyle = '#fff'
			ctx.fillText('⇅', pad.l + 16, ly + 4)
			tx = pad.l + 36
		}
		const text = `${l.title ?? ''} ${fmtP(l.price)}${l.note ? ` · ${l.note}` : ''}`.trim()
		ctx.textAlign = 'left'
		const tw = ctx.measureText(text).width + 10
		ctx.fillStyle = color
		ctx.fillRect(tx, ly - 9, tw, 18)
		ctx.fillStyle = '#fff'
		ctx.fillText(text, tx + 5, ly + 4)
		ctx.textAlign = 'center'
		drawn.push({ l, y: ly })
	}

	// El precio de ahora en el eje, encima de todo para que se lea (a la derecha están las ofertas recién salidas)
	ctx.textAlign = 'left'
	ctx.fillStyle = css('--accent')
	ctx.fillRect(width - pad.r + 1, y(ref) - 9, pad.r - 2, 18)
	ctx.fillStyle = '#fff'
	ctx.fillText(fmtP(ref), width - pad.r + 5, y(ref) + 4)
	ctx.textAlign = 'center'

	offerView = { dots: dots.reverse(), lines: drawn, priceAt, top: pad.t, bottom: pad.t + H }
	$('chartNote').textContent = tl('app.offNote')
	$('chartNote').title = $('chartNote').textContent
}

// Lo que hay bajo el puntero: una línea que se arrastra (si está a menos de 14 px) o una burbuja
function offerHit(e) {
	if (!offerView) return null
	const r = $('offers').getBoundingClientRect()
	const px = e.clientX - r.left
	const py = e.clientY - r.top
	const line = offerView.lines.find((d) => d.l.drag && Math.abs(d.y - py) <= 14)
	if (line) return { line }
	const dot = offerView.dots.find((d) => Math.hypot(d.x - px, d.y - py) <= d.r + 3)
	return dot ? { dot } : null
}
function bindOffers() {
	const cv = $('offers')
	const tip = $('tip')
	cv.addEventListener('pointerdown', (e) => {
		const hit = offerHit(e)
		if (!hit?.line) return
		e.preventDefault()
		cv.setPointerCapture(e.pointerId)
		const l = hit.line.l
		offerDrag = { id: l.drag.id, price: l.price, title: l.title, l }
		tip.hidden = true
	})
	cv.addEventListener('pointermove', (e) => {
		if (offerDrag) {
			const r = cv.getBoundingClientRect()
			const py = Math.min(Math.max(e.clientY - r.top, offerView.top), offerView.bottom)
			const p = offerView.priceAt(py)
			if (!(p > 0)) return
			offerDrag.price = p >= 100 ? Math.round(p) : Math.round(p * 100) / 100
			// preview da el título ({ title, note } o un texto) que tendría la línea en ese precio
			const pv = offerDrag.l.drag.preview?.(offerDrag.price)
			offerDrag.title = (typeof pv === 'object' ? pv?.title : pv) ?? offerDrag.l.title
			offerDrag.note = typeof pv === 'object' ? pv?.note : ''
			return drawOffers()
		}
		if (e.pointerType !== 'mouse') return
		const hit = offerHit(e)
		cv.style.cursor = hit?.line ? 'ns-resize' : hit?.dot ? 'pointer' : ''
		if (!hit?.dot) return void (tip.hidden = true)
		tip.innerHTML = tooltip(hit.dot.l, hit.dot.side)
		tip.hidden = false
		tip.style.left = `${Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8)}px`
		tip.style.top = `${Math.min(e.clientY + 14, window.innerHeight - tip.offsetHeight - 8)}px`
	})
	cv.addEventListener('pointerleave', () => !offerDrag && (tip.hidden = true))
	const release = async () => {
		if (!offerDrag) return
		const { l, price } = offerDrag
		offerDrag = null
		offerDragged = true
		try {
			if (price !== l.price) await l.drag.drop(price)
		} finally {
			drawOffers()
		}
	}
	cv.addEventListener('pointerup', release)
	cv.addEventListener('pointercancel', release)
	cv.addEventListener('click', (e) => {
		if (offerDragged) return void (offerDragged = false)
		const hit = offerHit(e)
		if (!hit?.dot) return
		tip.hidden = true
		if (state.book?.anon && typeof toast === 'function') return toast(tl('app.connectToOffers'), true)
		if (typeof showTakeOffer === 'function') showTakeOffer(hit.dot.l.uuid, hit.dot.side)
		else window.open(`https://www.qvapay.com/p2p/${hit.dot.l.uuid}`, '_blank', 'noopener')
	})
}

let historyChart = null
let bidSeries = null
let askSeries = null
// Operaciones por día: una barra sólida por día, como el volumen de un exchange (con Pro, partida en compras y ventas)
let opsSeries = null
let volSeries = null
let usdSeries = null
let usdtSeries = null
// Los datos ya dibujados y el mercado y rango del último encuadre: el libro se refresca cada pocos
// segundos y redibujar o reencuadrar el histórico en cada refresco deshacía el zoom del usuario
let historyDrawn = null
let historyKey = ''
const DAY_MS = 86_400_000
// Hora de Cuba: UTC-4 en verano (del segundo domingo de marzo al primer domingo de noviembre) y UTC-5 en invierno.
// El verano de 2026 sigue hasta el 7 nov 2027 (Cuba no atrasó el reloj) y los navegadores aún dicen UTC-5 para
// America/Havana: se calcula aquí, igual que en el servidor (worker/rates.ts)
function cubaOffset(ms) {
	const sunday = (y, m, nth) => Date.UTC(y, m, 1 + ((7 - new Date(Date.UTC(y, m, 1)).getUTCDay()) % 7) + (nth - 1) * 7, 5)
	const summer = (y) => [sunday(y, 2, 2), y === 2026 ? sunday(2027, 10, 1) : sunday(y, 10, 1)]
	const y = new Date(ms).getUTCFullYear()
	return [summer(y), summer(y - 1)].some(([a, b]) => ms >= a && ms < b) ? -4 * 3_600_000 : -5 * 3_600_000
}
// Un instante pasado a la hora de Cuba, para formatearlo con timeZone: 'UTC'
const inCuba = (ms) => new Date(ms + cubaOffset(ms))
const shortDay =(ms) => inCuba(ms).toLocaleDateString(TPI18N.locale, { day: 'numeric', month: 'short', timeZone: 'UTC' })

const showInformal = () => INFORMAL_MARKETS.has(state.coin) && (state.history?.informal?.length ?? 0) > 0

// Leyenda: operaciones y tasa informal del día bajo el cursor o, si no, del último día
const cubaTime = (ms) => inCuba(ms).toLocaleTimeString(TPI18N.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })
// Cualquier fecha u hora del terminal, en hora de Cuba (opciones de toLocaleString): no con la zona del navegador, que
// puede ser otra o creer que Cuba está en UTC-5. En el idioma elegido y, si lleva la hora, en 24 h (también en inglés)
const cubaFmt = (t, opts) => inCuba(new Date(t).getTime()).toLocaleString(TPI18N.locale, { ...(opts?.hour || opts?.timeStyle ? { hourCycle: 'h23' } : {}), ...opts, timeZone: 'UTC' })
function opsLegend(ms) {
	const el = $('opsLegend')
	const daily = state.history?.daily ?? []
	const vol = state.history?.volume
	const informal = showInformal() ? state.history.informal : []
	const near = (xs) => (ms == null ? null : xs.find((x) => Math.abs(x.t - ms) < DAY_MS / 2))
	// Con el feed: la barra bajo el cursor o, sin cursor, la última que ya terminó
	const bar = vol && (ms == null ? vol.bars.filter((b) => b.t + vol.bucketMs <= nowMs()).at(-1) : vol.bars.find((b) => ms >= b.t && ms < b.t + vol.bucketMs))
	const d = ms == null ? (daily.filter((x) => !x.partial).at(-1) ?? daily.at(-1)) : bar ? null : near(daily)
	const i = ms == null ? informal.at(-1) : near(informal)
	const parts = []
	if (bar) {
		const split = proSplit() && bar.buy != null ? ` · ${tl('app.nBuys', { n: bar.buy })} · ${tl('app.nSells', { n: bar.sell })}` : ''
		// Los USD operados son de Pro, como su línea
		const usd = proSplit() && bar.usd != null ? ` · ${tl('app.usdTraded', { usd: Math.round(bar.usd) })}` : ''
		const span = { n: bar.ops, usd, from: cubaTime(bar.t), to: cubaTime(bar.t + vol.bucketMs) }
		parts.push(`${ms == null ? tl('app.legBar', span) : tl('app.legBarDay', { ...span, day: shortDay(bar.t) })}${split}`)
	}
	if (d && !(bar && ms == null)) {
		const split = d.buy != null && d.sell != null ? ` · ${tl('app.nBuys', { n: d.buy })} · ${tl('app.nSells', { n: d.sell })}` : ''
		parts.push(`${d.partial ? tl('app.legDay24', { n: d.ops }) : tl('app.legDayOn', { n: d.ops, day: shortDay(d.t) })}${split}`)
	}
	if (i && (i.usd || i.usdt)) {
		const rates = { usd: fmtP(i.usd), usdt: fmtP(i.usdt) }
		parts.push(i.final ? tl('app.legInfDay', { ...rates, day: shortDay(i.t) }) : tl('app.legInfToday', rates))
	}
	el.hidden = !parts.length || state.chart !== 'history'
	el.innerHTML = parts.join(' · ')
}
function drawHistory() {
	const el = $('history')
	if (!window.LightweightCharts) return
	if (!historyChart) {
		historyChart = LightweightCharts.createChart(el, {
			autoSize: true,
			layout: { background: { color: 'transparent' }, textColor: css('--muted'), fontFamily: 'JetBrains Mono' },
			grid: { vertLines: { color: css('--line') }, horzLines: { color: css('--line') } },
			rightPriceScale: { borderColor: css('--line') },
			timeScale: { borderColor: css('--line'), timeVisible: true, secondsVisible: false },
			// La franja de las barras amplía la escala hacia abajo: sin etiquetas de precios negativos
			localization: { locale: TPI18N.locale, priceFormatter: (p) => (p < 0 ? '' : fmtP(p)) },
		})
		bidSeries = historyChart.addLineSeries({ color: css('--bid'), lineWidth: 2, title: tl('app.seriesBid') })
		askSeries = historyChart.addLineSeries({ color: css('--ask'), lineWidth: 2, title: tl('app.seriesAsk') })
		// Operaciones por día: barras en una escala propia, en la franja de abajo
		opsSeries = historyChart.addCustomSeries(new DayBars(), { priceScaleId: 'ops', lastValueVisible: false, priceLineVisible: false })
		// Volumen en USD de cada hora (Pro): una línea sobre las barras, en su propia escala dentro de la misma franja
		volSeries = historyChart.addLineSeries({ priceScaleId: 'usdvol', lineWidth: 2, lastValueVisible: false, priceLineVisible: false, crosshairMarkerRadius: 3 })
		// Referencia del mercado informal (elTOQUE): una mediana por día, en líneas discontinuas. No mueven la escala si
		// hay tasa de QvaPay (suele estar lejos y aplastaría las líneas de compra y venta); se ven si caen dentro
		const ownScale = (original) => (bidSeries.data().length || askSeries.data().length ? null : original())
		usdSeries = historyChart.addLineSeries({ lineWidth: 2, lineStyle: 2, priceLineVisible: false, title: tl('app.seriesInformal'), autoscaleInfoProvider: ownScale })
		usdtSeries = historyChart.addLineSeries({ lineWidth: 2, lineStyle: 2, priceLineVisible: false, title: 'USDT', autoscaleInfoProvider: ownScale })
		// Las barras, bajas (el 15 % de abajo), y las tasas en el resto del alto
		historyChart.priceScale('ops').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } })
		historyChart.priceScale('usdvol').applyOptions({ scaleMargins: { top: 0.85, bottom: 0.01 }, visible: false })
		historyChart.priceScale('right').applyOptions({ scaleMargins: { top: 0.08, bottom: 0.19 } })
		historyChart.timeScale().subscribeSizeChange(fitHistory)
		historyChart.subscribeCrosshairMove((p) => {
			const ms = p.time ? p.time * 1000 - cubaOffset(Date.now()) : null
			opsLegend(ms)
			volTags(ms)
		})
		historyChart.timeScale().subscribeVisibleLogicalRangeChange(() => volTags(null))
		historyChart.timeScale().subscribeSizeChange(() => volTags(null))
		themeHistory()
	}
	const informal = (showInformal() && state.history?.informal) || []
	if (state.history !== historyDrawn) {
		historyDrawn = state.history
		// El eje en hora de Cuba, la misma para todo el gráfico (con la de cada punto, un cambio de hora repetiría horas)
		const tz = cubaOffset(Date.now()) / 1000
		const points = state.history?.points ?? []
		const series = (key) => points.filter((p) => p[key] != null).map((p) => ({ time: Math.floor(p.t / 1000) + tz, value: p[key] }))
		bidSeries.setData(series('buy'))
		askSeries.setData(series('sell'))
		opsSeries.setData(opsBars(points, tz))
		const vol = state.history?.volume
		volSeries.setData(volLine() ? vol.bars.filter((b) => b.usd != null).map((b) => ({ time: Math.floor((b.t + vol.bucketMs / 2) / 1000) + tz, value: b.usd })) : [])
		const ref = (key) => informal.filter((d) => d[key] != null).map((d) => ({ time: Math.floor(d.t / 1000) + tz, value: d[key] }))
		usdSeries.setData(ref('usd'))
		usdtSeries.setData(ref('usdt'))
		opsLegend()
	}
	fitHistory()
	drawChartLines()
	requestAnimationFrame(() => volTags(null))
	const first = state.history?.firstPoint
	const src = informal.length ? ` · ${tl('app.histSrc')}` : ''
	const vol = state.history?.volume
	const bars = tl(vol ? (vol.bucketMs === 3600000 ? 'app.barsHour' : 'app.bars6h') : 'app.barsDay')
	$('chartNote').textContent = first
		? tl('app.histNote', {
				bars,
				split: proSplit() ? ` ${tl('app.histSplit')}` : '',
				line: volLine() ? ` · ${tl('app.histLine')}` : '',
				src,
				since: inCuba(first).toLocaleDateString(TPI18N.locale, { timeZone: 'UTC' }),
			})
		: informal.length
			? tl('app.histInformalOnly')
			: tl('app.histNone')
	$('chartNote').title =
		`${tl('app.histTip')} ` +
		(vol ? tl(vol.bucketMs === 3600000 ? 'app.histTipHour' : 'app.histTip6h', { since: shortDay(vol.since) }) : tl('app.histTipDay')) +
		(proSplit() ? ` ${tl('app.histTipSplit')}` : '') +
		(volLine() ? ` ${tl('app.histTipLine')}` : '') +
		(informal.length ? ` ${tl('app.histTipInformal')}` : '')
}

// Líneas de precio en la gráfica de la tasa, cada pieza con su nombre: set(nombre, [{ coin, price, tone: 'ask' | 'bid',
// title, style }]). Las pone «Mis operaciones» (tus ofertas publicadas) y el módulo Pro (el radar). Solo se ven las
// del mercado abierto. style: 1 punteada, 2 discontinua (por defecto). Con drag ({ id, preview(price), drop(price) }) se
// pueden arrastrar en la gráfica «Ofertas»
const chartLines = new Map()
let chartLineHandles = []
const linesHere = (tone) => [...chartLines.values()].flat().filter((l) => l.coin === state.coin && l.price > 0 && (l.tone === 'bid') === (tone === 'bid'))
// La escala se amplía para que se vean aunque estén algo lejos de la tasa; una muy lejos (una oferta de prueba a 10,000)
// no la estira: aplastaría la gráfica, y queda fuera
const LINE_REACH = 0.25
const withLines = (tone) => (original) => {
	const r = original()
	if (!r?.priceRange) return r
	const { minValue: lo, maxValue: hi } = r.priceRange
	const ps = linesHere(tone)
		.map((l) => l.price)
		.filter((p) => p >= lo * (1 - LINE_REACH) && p <= hi * (1 + LINE_REACH))
	if (!ps.length) return r
	return { ...r, priceRange: { minValue: Math.min(lo, ...ps), maxValue: Math.max(hi, ...ps) } }
}
// Solo si cambiaron (o con force, al cambiar el tema): quitarlas y volver a ponerlas en cada repaso del libro hacía
// parpadear las líneas y recalcular la escala de la gráfica
let chartLinesKey = ''
function drawChartLines(force = false) {
	const lines = [...linesHere('ask'), ...linesHere('bid')]
	const key = JSON.stringify([lines, !!historyChart, !!candleChart])
	if (!force && key === chartLinesKey) return
	chartLinesKey = key
	for (const h of chartLineHandles) h.s.removePriceLine(h.line)
	chartLineHandles = []
	const put = (s, l) => chartLineHandles.push({ s, line: s.createPriceLine({ price: l.price, color: css(l.tone === 'bid' ? '--bid' : '--ask'), lineWidth: 1, lineStyle: l.style ?? 2, axisLabelVisible: true, title: l.title ?? '' }) })
	// Volver a ponerlo hace que la escala se recalcule con las líneas de ahora
	if (historyChart) {
		bidSeries.applyOptions({ autoscaleInfoProvider: withLines('bid') })
		askSeries.applyOptions({ autoscaleInfoProvider: withLines('ask') })
		for (const l of lines) put(l.tone === 'bid' ? bidSeries : askSeries, l)
	}
	// En las velas, las de los dos lados sobre la misma serie
	if (candleChart) {
		candleSeries.applyOptions({ autoscaleInfoProvider: (original) => withLines('ask')(() => withLines('bid')(original)) })
		for (const l of lines) put(candleSeries, l)
	}
}
// ── Velas ───────────────────────────────────────────────────────────────
// Verdes si cerró por encima de donde abrió, rojas si por debajo; abajo, los USD operados en cada una. En hora de Cuba,
// como el histórico. Antes del 6 de noviembre de 2026 no hay precio de cada operación: ahí, la mejor venta del libro
// (una foto cada 10 min) y los USD de cada hora
let candleChart = null
let candleSeries = null
let candleVol = null
let candlesDrawn = null
let candlesKey = ''
// La vela bajo el ratón: su nota se mantiene (y se actualiza si es la que crece) mientras llegan operaciones
let candleHover = null
const candleHovered = () => (candleHover ? (state.candles?.list.find((c) => candleTime(c.t) === candleHover) ?? null) : null)
const CANDLES_SHOWN = 90
const hexAlpha = (hex, a) => (/^#[0-9a-f]{6}$/i.test(hex) ? `${hex}${Math.round(a * 255).toString(16).padStart(2, '0')}` : hex)
const candleTime = (t) => Math.floor(t / 1000) + cubaOffset(Date.now()) / 1000
// Un periodo con volumen y sin precio (de antes, sin foto del libro), en blanco
const candleBar = (c) => (c.o == null ? { time: candleTime(c.t) } : { time: candleTime(c.t), open: c.o, high: c.h, low: c.l, close: c.c })
const candleVolBar = (c) => ({ time: candleTime(c.t), value: c.usd, color: c.o == null ? hexAlpha(css('--muted'), 0.25) : hexAlpha(css(c.c >= c.o ? '--bid' : '--ask'), 0.35) })
function drawCandles(fresh) {
	if (!window.LightweightCharts) return
	if (!candleChart) {
		candleChart = LightweightCharts.createChart($('candles'), {
			autoSize: true,
			layout: { background: { color: 'transparent' }, textColor: css('--muted'), fontFamily: 'JetBrains Mono' },
			grid: { vertLines: { color: css('--line') }, horzLines: { color: css('--line') } },
			// Con un ancho mínimo: medido solo, a veces se quedaba corto y las etiquetas salían cortadas
			rightPriceScale: { borderColor: css('--line'), scaleMargins: { top: 0.08, bottom: 0.2 }, minimumWidth: 84 },
			timeScale: { borderColor: css('--line'), timeVisible: true, secondsVisible: false, rightOffset: 3 },
			localization: { locale: TPI18N.locale, priceFormatter: (p) => (p < 0 ? '' : fmtP(p)) },
		})
		// El precio de la vela en curso: línea discontinua y su etiqueta en el eje, del color de la vela
		candleSeries = candleChart.addCandlestickSeries({ borderVisible: false, priceLineVisible: true, lastValueVisible: true, priceLineWidth: 1, priceLineStyle: 2 })
		candleVol = candleChart.addHistogramSeries({ priceScaleId: 'cvol', lastValueVisible: false, priceLineVisible: false, priceFormat: { type: 'volume' } })
		candleChart.priceScale('cvol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 }, visible: false })
		candleChart.subscribeCrosshairMove((p) => {
			candleHover = p.time ?? null
			candleNote(candleHovered())
		})
		themeCandles()
	}
	const c = state.candles
	const list = c?.coin === state.coin && c.tf === state.frame ? c.list : []
	if (fresh && candlesDrawn && c !== candlesDrawn) {
		// Lo nuevo de la vela en curso (y la siguiente, si empezó): sin redibujar ni mover lo que se está mirando
		for (const x of fresh) {
			candleSeries.update(candleBar(x))
			candleVol.update(candleVolBar(x))
		}
	} else if (c !== candlesDrawn) {
		candleSeries.setData(list.map(candleBar))
		candleVol.setData(list.map(candleVolBar))
	}
	candlesDrawn = c
	// Al abrir otro mercado o intervalo, las últimas CANDLES_SHOWN a la derecha (con pocas, se ven a su tamaño)
	const key = `${state.coin}|${state.frame}|${list.length > 0}`
	if (key !== candlesKey && candleChart.timeScale().width()) {
		candleChart.timeScale().setVisibleLogicalRange({ from: list.length - CANDLES_SHOWN, to: list.length + 2 })
		candlesKey = key
	}
	candleNote(candleHovered())
	drawChartLines()
}
// Sin nota: solo, al pasar el ratón, los precios de esa vela
function candleNote(over) {
	const note = $('chartNote')
	if (over) {
		const when = cubaFmt(over.t, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
		const ops = tl('app.nTradesRaw', { n: over.ops, raw: String(over.ops) })
		const ohlc = tl('app.ohlc', { o: fmtP(over.o), h: fmtP(over.h), l: fmtP(over.l), c: fmtP(over.c) })
		const prices = over.o == null ? tl('app.noBookShot') : over.book ? tl('app.bookBestAskOhlc', { ohlc }) : ohlc
		note.textContent = `${when} · ${prices}${over.ops || over.usd ? ` · ${ops} · ${fmtU(over.usd)} QUSD` : ''}`
		return
	}
	note.textContent = ''
	note.title = ''
}
function themeCandles() {
	if (!candleChart) return
	candleChart.applyOptions({
		layout: { textColor: css('--muted') },
		grid: { vertLines: { color: css('--line') }, horzLines: { color: css('--line') } },
		rightPriceScale: { borderColor: css('--line') },
		timeScale: { borderColor: css('--line') },
	})
	const up = css('--bid')
	const down = css('--ask')
	candleSeries.applyOptions({ upColor: up, downColor: down, wickUpColor: up, wickDownColor: down })
	const list = state.candles?.list
	if (list) candleVol.setData(list.map(candleVolBar))
	drawChartLines(true)
}

window.TPChartLines = {
	set(key, lines) {
		if (lines?.length) chartLines.set(key, lines)
		else chartLines.delete(key)
		drawChartLines()
		if (state.chart === 'offers' && !offerDrag) drawOffers()
	},
}

// Las barras de operaciones. Cada barra ocupa los puntos de su periodo (en 7 y 30 días hay muchos) y se dibuja como
// un solo bloque. Con el feed (7 y 30 días), una por hora o cada 6 h; los días de antes del feed, el promedio por hora
// (o por 6 h) de ese día, más tenue. Sin feed o en rangos largos, una por día. Con Pro se parten en compras y ventas
function opsBars(points, tz) {
	const vol = state.history?.volume
	const daily = state.history?.daily ?? []
	const split = (b) => proSplit() && b.buy != null && b.sell != null
	const out = []
	const at = (t, key, b, faint) => out.push({ time: Math.floor(t / 1000) + tz, day: key, total: split(b) ? b.buy + b.sell : b.ops, buy: split(b) ? b.buy : null, partial: faint })
	const fromDay = vol ? cubaDate(vol.since) : null
	const per = vol ? DAY_MS / vol.bucketMs : 1
	const byDay = new Map()
	for (const p of points) byDay.set(cubaDate(p.t), [...(byDay.get(cubaDate(p.t)) ?? []), p.t])
	for (const d of daily) {
		if (fromDay && d.day >= fromDay) continue
		const b = vol ? { ops: d.ops / per, buy: d.buy != null ? d.buy / per : null, sell: d.sell != null ? d.sell / per : null } : d
		for (const t of byDay.get(d.day) ?? [d.t]) at(t, `d:${d.day}`, b, d.partial || !!vol)
	}
	if (vol) {
		const now = Date.now()
		let i = 0
		for (const b of vol.bars) {
			const end = b.t + vol.bucketMs
			while (i < points.length && points[i].t < b.t) i++
			const inside = []
			for (let j = i; j < points.length && points[j].t < end; j++) inside.push(points[j].t)
			for (const t of inside.length ? inside : [b.t + vol.bucketMs / 2]) at(t, `h:${b.t}`, b, end > now)
		}
	}
	// Ordenadas y sin dos barras en el mismo instante (la librería lo exige)
	out.sort((a, b) => a.time - b.time)
	return out.filter((x, k) => !k || x.time !== out[k - 1].time)
}

// Etiquetas en el eje derecho a la altura de cada valor, como las de compra y venta: las operaciones de la barra bajo el
// puntero (con Pro, sus compras y ventas) y sus USD operados (Pro). Sin puntero, las de la última que ya terminó (como
// el texto de encima: la hora en curso aún no está completa)
function volTags(ms) {
	const box = $('volTags')
	const vol = state.history?.volume
	const bar = historyChart && state.chart === 'history' && vol ? (ms == null ? vol.bars.filter((b) => b.t + vol.bucketMs <= nowMs()).at(-1) : vol.bars.find((b) => ms >= b.t && ms < b.t + vol.bucketMs)) : null
	if (!bar) return void (box.innerHTML = '')
	const tags = proSplit() && bar.buy != null
		? [
				{ v: bar.buy, s: opsSeries, text: tl('app.nBuys', { n: bar.buy }), cls: 'bid' },
				{ v: bar.buy + bar.sell, s: opsSeries, text: tl('app.nSells', { n: bar.sell }), cls: 'ask' },
			]
		: [{ v: bar.ops, s: opsSeries, text: tl('app.nOpsShort', { n: bar.ops }), cls: 'ops' }]
	if (volLine() && bar.usd != null) tags.push({ v: bar.usd, s: volSeries, text: `${fmtU(bar.usd)} QUSD`, cls: 'usd' })
	const el = $('history')
	const axis = historyChart.priceScale('right').width()
	const pane = el.clientHeight - historyChart.timeScale().height()
	const placed = tags
		.map((t) => ({ ...t, y: t.s.priceToCoordinate(t.v) }))
		.filter((t) => t.y != null)
		.sort((a, b) => b.y - a.y)
	// Que no se pisen: de abajo arriba, cada una al menos 15 px por encima de la anterior
	for (let i = 0; i < placed.length; i++) placed[i].y = Math.min(placed[i].y, pane - 8, i ? placed[i - 1].y - 15 : Infinity)
	box.style.left = `${el.offsetLeft + el.clientWidth - axis}px`
	box.style.top = `${el.offsetTop}px`
	box.style.width = `${axis}px`
	box.innerHTML = placed.map((t) => `<span class="vtag ${t.cls}" style="top:${t.y}px">${t.text}</span>`).join('')
}

// Fecha de Cuba (AAAA-MM-DD) de un instante: así agrupa el servidor las operaciones por día
const cubaDate = (ms) => inCuba(ms).toLocaleDateString('en-CA', { timeZone: 'UTC' })

// Serie propia del gráfico para las operaciones por día. Con barras de la librería, un día de 7 o 30 días eran
// decenas de rayas finas con huecos; aquí los puntos seguidos del mismo día se pintan como un solo bloque sólido,
// con un hueco entre días. Compras abajo en verde y ventas encima en rojo; sin reparto, una barra de un color
class DayBars {
	renderer() {
		return this
	}
	update(data) {
		this.data = data
	}
	priceValueBuilder(bar) {
		return [0, bar.total]
	}
	isWhitespace(bar) {
		return bar.total == null
	}
	defaultOptions() {
		return { color: css('--accent') }
	}
	draw(target, toY) {
		const { bars, visibleRange, barSpacing } = this.data ?? {}
		if (!visibleRange) return
		target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
			const zero = toY(0)
			for (let i = visibleRange.from; i < visibleRange.to; ) {
				const bar = bars[i].originalData
				let j = i
				while (j + 1 < visibleRange.to && bars[j + 1].originalData.day === bar.day) j++
				// Hueco entre días de 2 a 6 px, sin comerse las barras finas (un año entero en un móvil)
				const span = bars[j].x - bars[i].x + barSpacing
				const gap = Math.min(Math.max(barSpacing * 0.3, 2), 6, span * 0.3)
				const x0 = Math.round((bars[i].x - barSpacing / 2 + gap / 2) * hr)
				const width = Math.max(1, Math.round((bars[j].x + barSpacing / 2 - gap / 2) * hr) - x0)
				const fill = (from, to, color) => {
					const top = toY(to)
					const bottom = from ? toY(from) : zero
					if (top == null || bottom == null) return
					ctx.fillStyle = color
					ctx.fillRect(x0, Math.round(top * vr), width, Math.max(1, Math.round(bottom * vr) - Math.round(top * vr)))
				}
				if (bar.buy != null) {
					const alpha = bar.partial ? '55' : '99'
					fill(0, bar.buy, `${css('--bid')}${alpha}`)
					fill(bar.buy, bar.total, `${css('--ask')}${alpha}`)
				} else fill(0, bar.total, `${css('--accent')}${bar.partial ? '40' : '80'}`)
				i = j + 1
			}
		})
	}
}

// Las barras partidas en compras y ventas son de Pro: el servidor solo manda el reparto con la licencia
const proSplit = () => !!(window.TPPro?.enabled && window.TPPro?.active && (state.history?.volume?.bars?.[0]?.buy != null || state.history?.daily?.some((d) => d.buy != null)))
// La línea del volumen en USD también es de Pro, y solo donde hay datos del feed (7 y 30 días)
// Los USD solo de las barras que los traen (las horas del conteo viejo del feed vienen sin ellos)
const volLine = () => proSplit() && !!state.history.volume?.bars?.some((b) => b.usd != null)

let candlesLicensed = null
// La ventana del modo Pro al tocar una gráfica de Pro sin tenerlo: las velas o las ofertas
function candlesUpsell(name = 'candles') {
	const k = name === 'offers' ? 'offers' : 'candles'
	openModal(`<div class="stack"><h3>${tl(`app.${k}Title`)}</h3><p class="muted">${tl(`app.${k}Text`)}</p><button class="btn primary block" id="candlesPro">${tl('app.candlesBtn')}</button></div>`)
	$('candlesPro').onclick = () => {
		closeModal()
		showPro()
	}
}

// Al cambiar Pro (al conectar, comprar o apagarse), se vuelve a dibujar con o sin el reparto
document.addEventListener('tp:pro', () => {
	// Las velas (solo si cambió tener Pro: se revisa cada poco): se abren si eran las elegidas y ya hay Pro; se cierran
	// si se acabó
	const license = candlesPro() ? window.TPPro.license : null
	if (license !== candlesLicensed) {
		candlesLicensed = license
		state.candles = null
		// Lo mismo con las ofertas, que también son de Pro
		const wanted = store.get('chart')
		if (PRO_CHARTS.has(wanted) && license) showChart(wanted, true)
		else if (PRO_CHARTS.has(state.chart) && !license) showChart('depth', true)
	}
	historyDrawn = null
	// Si cambia si tienes Pro, se piden de nuevo (con o sin el reparto)
	if (!!(window.TPPro?.enabled && window.TPPro?.active && window.TPPro?.license) !== historyPro) return void loadHistory()
	if (historyChart && state.chart === 'history') drawHistory()
})

// Se encuadra al abrir un mercado o un rango (todo el periodo a lo ancho y la escala de precios automática otra vez,
// aunque se hubiera arrastrado); con datos nuevos del mismo, se respeta el zoom.
// Con el gráfico oculto (en el móvil, otra sección a la vista) no tiene ancho: se encuadra al mostrarse
function fitHistory() {
	const key = `${state.coin}:${state.range}`
	if (!state.history || key === historyKey || !historyChart.timeScale().width()) return
	historyChart.priceScale('right').applyOptions({ autoScale: true })
	historyChart.priceScale('ops').applyOptions({ autoScale: true })
	historyChart.timeScale().fitContent()
	historyKey = key
}

// Los colores del gráfico histórico siguen al tema claro u oscuro
function themeHistory() {
	if (!historyChart) return
	historyChart.applyOptions({
		layout: { textColor: css('--muted') },
		grid: { vertLines: { color: css('--line') }, horzLines: { color: css('--line') } },
		rightPriceScale: { borderColor: css('--line') },
		timeScale: { borderColor: css('--line') },
	})
	bidSeries.applyOptions({ color: css('--bid') })
	askSeries.applyOptions({ color: css('--ask') })
	usdSeries.applyOptions({ color: css('--warn') })
	volSeries.applyOptions({ color: css('--text-2') })
	usdtSeries.applyOptions({ color: css('--accent') })
	drawChartLines(true)
}

function drawActive() {
	if (state.chart === 'depth') drawDepth()
	else if (state.chart === 'offers') drawOffers()
	else if (state.chart === 'completed') drawCompleted()
	else if (state.chart === 'candles') {
		if (state.candles?.coin !== state.coin || state.candles?.tf !== state.frame) loadCandles()
		drawCandles()
	} else drawHistory()
}

// quiet: sin guardarla ni avisar (al arrancar o al cambiar Pro). Las velas y las ofertas, solo con Pro: sin él, la
// ventana del modo Pro; y si se estaba en ellas (al arrancar o al acabarse Pro), la profundidad, sin olvidar que se
// querían
const PRO_CHARTS = new Set(['candles', 'offers'])
function showChart(name, quiet = false) {
	if (PRO_CHARTS.has(name) && !candlesPro()) {
		if (!quiet) candlesUpsell(name)
		if (state.chart !== name) return
		name = 'depth'
	}
	state.chart = name
	if (!quiet) store.set('chart', name)
	for (const t of document.querySelectorAll('[data-chart]')) t.classList.toggle('active', t.dataset.chart === name)
	$('chartTools').hidden = name !== 'history' && name !== 'candles'
	$('rangeTabs').hidden = name !== 'history'
	$('donePick').hidden = name !== 'completed'
	$('donePick').open = false
	$('frameTabs').hidden = name !== 'candles'
	$('opsLegend').hidden = true
	if (name !== 'history') $('volTags').innerHTML = ''
	$('depth').hidden = name !== 'depth'
	$('offers').hidden = name !== 'offers'
	$('completed').hidden = name !== 'completed'
	$('history').hidden = name !== 'history'
	$('candles').hidden = name !== 'candles'
	drawActive()
	// Al volver al histórico, la leyenda vuelve a mostrar el último día
	if (name === 'history' && historyChart) opsLegend()
}

// ── Ranking de usuarios ───────────────────────────────────────────────
// Lo calcula el navegador con los libros que ha leído con tu cuenta (data.js, /api/ranking):
// no se guarda ni se comparte. Los puestos de las insignias son de todos los mercados
const RANK_NAMES = { liquidity: tl('app.rkLiquidity'), experience: tl('app.rkExperience'), reputation: tl('app.rkReputation'), best: tl('app.rkBest'), maker: tl('app.rkMaker'), active: tl('app.rkActive') }
// «1.º en liquidez»
const rankPos = (c, r) => tl('app.rankPos', { n: r, crit: RANK_NAMES[c] })

async function loadRanking() {
	try {
		const q = new URLSearchParams()
		if (state.rank.scope === 'coin') q.set('coin', state.coin)
		if (state.rank.side) q.set('side', state.rank.side)
		const r = await TPApi.fetch(`/api/ranking?${q}`)
		if (!r.ok) throw new Error(String(r.status))
		const d = await r.json()
		// Si mientras tanto cambió el mercado, el alcance o el lado, esta ya no vale
		const now = new URLSearchParams()
		if (state.rank.scope === 'coin') now.set('coin', state.coin)
		if (state.rank.side) now.set('side', state.rank.side)
		if (now.toString() !== q.toString()) return
		state.ranking = d
		renderRanking()
	} catch {}
}

// Puestos de un usuario entre los 10 primeros, del mejor al peor
function rankTop(user, max = 10) {
	const pos = state.ranking?.positions?.[user]
	if (!pos) return []
	return Object.entries(pos)
		.filter(([, r]) => r <= max)
		.sort((a, b) => a[1] - b[1])
}
function rankText(user, n = 3) {
	return rankTop(user)
		.slice(0, n)
		.map(([c, r]) => rankPos(c, r))
		.join(' · ')
}
// Medalla discreta en el libro para el top 3 de experiencia o reputación
function rankMedal(user) {
	const top = rankTop(user, 3).filter(([c]) => c === 'experience' || c === 'reputation')
	if (!top.length) return ''
	const title = top.map(([c, r]) => rankPos(c, r)).join(' · ')
	return `<span class="medal" title="Top 3: ${title}" aria-label="Top 3: ${title}"><svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><circle cx="6" cy="7" r="4.2"/><path d="M3.6 1h1.8L6 2.6 6.6 1h1.8L7.2 3.6H4.8z"/></svg></span>`
}

function rankValue(c, u) {
	switch (c) {
		case 'liquidity':
			return [`${fmtU(u.usdAsk + u.usdBid)} QUSD`, `${tl('app.nOffers', { n: u.offers })} · ${tl('app.nMarkets', { n: u.markets.length })}`]
		case 'experience':
			return [tl('app.nTrades', { n: u.ops }), u.rating ? `⭐ ${u.rating.toFixed(2)}` : tl('app.noRatings')]
		case 'reputation':
			return [`⭐ ${u.rating.toFixed(2)}`, `${tl('app.nTrades', { n: u.ops })} · ${tl('app.adjusted', { s: u.score.toFixed(2) })}`]
		case 'best':
			return [tl('app.nSides', { n: u.best }), u.markets.map(nameOfTick).join(', ')]
		case 'maker':
			return [`${fmtU(u.usdBid)} / ${fmtU(u.usdAsk)} QUSD`, tl('app.bidAsk')]
		case 'active':
			return [tl('app.nOffers24h', { n: u.recent }), u.lastUpdate ? tl('app.lastAgo', { ago: ago(nowMs() - u.lastUpdate) }) : '']
	}
	return ['', '']
}
const nameOfTick = (t) => TPI18N.coin(t, state.overview.find((c) => c.tick === t)?.name ?? t)

function renderRanking() {
	for (const b of document.querySelectorAll('[data-crit]')) {
		b.classList.toggle('active', b.dataset.crit === state.rank.crit)
		b.setAttribute('aria-selected', String(b.dataset.crit === state.rank.crit))
	}
	$('rankScope').value = state.rank.scope
	$('rankSide').value = state.rank.side
	const data = state.ranking
	const list = $('rankList')
	if (!data || !data.markets.read) {
		list.innerHTML = data?.connected
			? `<li class="empty">${tl('app.rankReading')}</li>`
			: `<li class="empty">${tl('app.rankConnect')}</li>`
		$('rankNote').textContent = ''
		return
	}
	const rows = data.rankings[state.rank.crit] ?? []
	const me = typeof myUsername === 'function' ? myUsername() : null
	list.innerHTML = rows.length
		? rows
				.map(({ rank, stats: u }) => {
					const [main, sub] = rankValue(state.rank.crit, u)
					// KYC no se muestra: QvaPay lo exige a todos para el P2P
					const badges = [u.gold ? 'GOLD' : '', u.vip ? 'VIP' : ''].filter(Boolean).map((b) => `<span class="chip">${b}</span>`).join('')
					return `<li class="${rank <= 3 ? `top top${rank}` : ''} ${u.user === me ? 'mine' : ''}" data-user="${esc(u.user)}" title="${tl('app.seeProfileOf', { user: esc(u.user) })}">
						<span class="rk">${rank}</span>
						<span class="ru"><b>${u.user === me ? `<em class="you">${tl('app.you')}</em> ` : ''}${esc(u.user)}</b>${badges}</span>
						<span class="rv"><b>${main}</b><small>${esc(sub)}</small></span></li>`
				})
				.join('')
		: `<li class="empty">${tl('app.rankNobody')}</li>`
	const scope = state.rank.scope === 'coin' ? nameOfTick(state.coin) : tl('app.rankRead', { read: String(data.markets.read), total: String(data.markets.total) })
	$('rankNote').textContent = tl('app.rankNote', { scope })
}

// ── Tooltip de cada oferta ────────────────────────────────────────────
function tooltip(l, side, sheet = false) {
	const unit = state.book.coin.unit
	const req = l.requirements
		? Object.entries(l.requirements)
				.map(([k, v]) => ({ min_completed: `${v}+ ops`, min_rating: `⭐${v}+`, min_account_days: tl('app.reqDays', { v: String(v) }), min_trustscore: `trust ${v}+` })[k] ?? `${k} ${v}`)
				.join(', ')
		: null
	return [
		`<div>${tl(side === 'ask' ? 'app.tipAsk' : 'app.tipBid', { price: fmtP(l.price), unit, usd: fmtU(l.usd) })}</div>`,
		l.place ? `<div>📍 ${esc(placeText(l.place))}</div>` : CASH_MARKETS.has(state.coin) ? `<div class="muted">📍 ${tl('app.noPlace')}</div>` : '',
		l.kind === 'flexible' ? `<div>${tl('app.tipRange', { min: fmtU(l.orderMin ?? 0), max: fmtU(l.orderMax ?? l.usd) })}</div>` : `<div>${tl('app.tipFixed')}</div>`,
		`<div>${l.user === '—' ? '' : `@${esc(l.user)} · `}${tl('app.tipOps', { n: String(l.ops) })} · ${l.rating ? `⭐ ${l.rating.toFixed(2)}` : tl('app.noRatings')}</div>`,
		`<div>${[l.kyc ? 'KYC ✓' : tl('app.noKyc'), l.vip ? 'VIP' : '', l.gold ? 'GOLD' : ''].filter(Boolean).join(' · ')}</div>`,
		isPlatform(l.user) ? `<div>🏦 ${tl('app.platTitle')}</div>` : '',
		rankText(l.user) ? `<div>🏆 Ranking: ${rankText(l.user)}</div>` : '',
		l.createdAt != null
			? `<div class="muted">${tl('app.postedAgo', { ago: ago(state.book.serverTime - l.createdAt) })}${l.updatedAt && l.updatedAt - l.createdAt > 60_000 ? ` · ${tl('app.updatedAgoLc', { ago: ago(state.book.serverTime - l.updatedAt) })}` : ''}</div>`
			: '',
		req ? `<div>${tl('app.tipReq', { req: esc(req) })}</div>` : '',
		l.vipOnly ? `<div>${tl('app.tipVipOnly')}</div>` : '',
		(l.reopens ?? 0) >= REOPEN_MARK ? `<div style="color:var(--warn)">${tl('app.tipReopens', { n: String(l.reopens) })}</div>` : '',
		l.bank ? `<div>💳 ${tl('app.tipBank', { bank: esc(bankName(l.bank)) })}</div>` : '',
		l.message ? `<div class="tip-msg">💬 ${esc(l.message)}</div>` : '',
		l.promoted ? `<div>${tl('app.tipPromoted')}</div>` : '',
		l.outlier ? `<div style="color:var(--warn)">${tl('app.tipOutlier')}</div>` : '',
		sheet ? '' : `<div class="muted">${tl('app.tipClick')}</div>`,
	].join('')
}

function showOfferSheet(uuid, side) {
	const l = findLevel(uuid, side)
	if (!l || typeof openModal !== 'function') return typeof toast === 'function' && toast(tl('app.connectToOffers'), true)
	openModal(`<div class="stack offer-sheet"><div class="tip-lines">${tooltip(l, side, true)}</div>
		<button class="btn primary block" id="osConnect">${tl(side === 'ask' ? 'broker.tkConnectBuy' : 'broker.tkConnectSell')}</button></div>`)
	$('osConnect').addEventListener('click', () => showConnect(tl('broker.connectToTake'), () => showTakeOffer(uuid, side)))
}

function findLevel(uuid, side) {
	return state.book?.[side].levels.find((l) => l.uuid === uuid)
}

// ── Menús desplegables ────────────────────────────────────────────────
function toggleMenu(menuId, btnId, onOpen) {
	const open = $(menuId).hidden
	closeMenus()
	if (!open) return
	$(menuId).hidden = false
	$(btnId).setAttribute('aria-expanded', 'true')
	onOpen?.()
}

function closeMenus(e) {
	$('filterMenu').hidden = true
	$('filterBtn').setAttribute('aria-expanded', 'false')
	// El menú de ayuda, salvo que el clic sea dentro de él
	for (const d of document.querySelectorAll('details.help[open]')) if (!d.contains(e?.target)) d.open = false
}

// Cuántos filtros se apartan de los valores por defecto
// «Solo las que puedo tomar» necesita la cuenta conectada
function renderTakeHint() {
	const on = typeof myUsername === 'function' && !!myUsername()
	$('fTake').disabled = !on
	$('fTakeHint').hidden = on
}

function renderFilterCount() {
	const f = state.filters
	const n = [!f.vip, !f.outlier, f.take, f.ops > 0, f.usd > 0, f.ageH > 0, !!f.bank && BANK_MARKETS.has(state.coin), !!f.prov && CASH_MARKETS.has(state.coin)].filter(Boolean).length
	$('filterCount').hidden = !n
	$('filterCount').textContent = String(n)
}

// ── Eventos ───────────────────────────────────────────────────────────
// La lista de mercados se colapsa en escritorio en una franja estrecha (el gráfico y el libro ganan ancho)
function renderMarketsPanel() {
	const closed = state.marketsClosed
	$('layout').classList.toggle('mk-closed', closed)
	const panel = document.querySelector('.area-markets')
	if (closed) panel.dataset.collapsed = ''
	else delete panel.dataset.collapsed
	const label = tl(closed ? 'app.marketsShow' : 'app.marketsHide')
	$('marketsToggle').setAttribute('aria-expanded', String(!closed))
	$('marketsToggle').setAttribute('aria-label', label)
	$('marketsToggle').title = label
	// Las asas de redimensionar se recolocan con el ancho nuevo
	window.dispatchEvent(new Event('resize'))
}

function bind() {
	$('marketsHead').addEventListener('click', (e) => {
		if (!state.marketsClosed && !e.target.closest('#marketsToggle')) return
		state.marketsClosed = !state.marketsClosed
		store.set('marketsClosed', state.marketsClosed)
		renderMarketsPanel()
	})
	const pickMarket = (e) => {
		const fav = e.target.closest('[data-fav]')
		if (fav) return toggleFav(fav.dataset.fav)
		const el = e.target.closest('[data-tick], [data-stk], [data-kind]')
		if (el?.dataset.tick) selectCoin(el.dataset.tick)
		else if (el?.dataset.stk) window.TPStocks?.open(el.dataset.stk)
		else if (el?.dataset.kind) switchMarketKind(el.dataset.kind)
	}
	$('marketList').addEventListener('click', pickMarket)
	$('favEdit').addEventListener('click', () => {
		state.favOnly = !state.favOnly
		store.set('favOnly', state.favOnly)
		renderMarkets()
		$('marketList').scrollTop = 0
	})
	$('marketRail').addEventListener('click', pickMarket)
	$('marketKind').addEventListener('click', pickMarket)
	// El par: en escritorio abre la columna si estaba colapsada y va al buscador; sin columna, abre la hoja
	$('pairBtn').addEventListener('click', () => {
		if (!wideLayout()) return openMarketSheet()
		if (state.marketsClosed) {
			state.marketsClosed = false
			store.set('marketsClosed', false)
			renderMarketsPanel()
		}
		$('marketSearch').focus()
	})
	$('marketsClose').addEventListener('click', closeMarketSheet)
	$('marketsBackdrop').addEventListener('click', closeMarketSheet)
	// Al pasar a escritorio con la hoja abierta, se cierra (la columna ya está a la vista)
	matchMedia('(min-width: 1281px)').addEventListener('change', (e) => e.matches && closeMarketSheet())
	$('marketSearch').addEventListener('input', renderMarkets)
	$('filterBtn').addEventListener('click', (e) => {
		e.stopPropagation()
		toggleMenu('filterMenu', 'filterBtn', renderTakeHint)
	})
	$('filterMenu').addEventListener('click', (e) => e.stopPropagation())
	for (const t of document.querySelectorAll('[data-view]')) t.addEventListener('click', () => showView(t.dataset.view))
	document.addEventListener('click', closeMenus)
	document.addEventListener('keydown', (e) => {
		if (e.key !== 'Escape') return
		closeMenus()
		closeMarketSheet()
	})

	for (const t of document.querySelectorAll('[data-chart]')) t.addEventListener('click', () => showChart(t.dataset.chart))
	for (const b of document.querySelectorAll('[data-crit]'))
		b.addEventListener('click', () => {
			state.rank.crit = b.dataset.crit
			store.set('rankCrit', state.rank.crit)
			renderRanking()
		})
	// Los nombres de la actividad y de la lectura del mercado abren la ficha de ese usuario
	for (const id of ['activity', 'insight'])
		$(id).addEventListener('click', (e) => {
			const who = e.target.closest('[data-peer]')
			if (who && typeof showPeer === 'function') showPeer(who.dataset.peer)
		})
	$('rankList').addEventListener('click', (e) => {
		const li = e.target.closest('li[data-user]')
		if (li && typeof showPeer === 'function') showPeer(li.dataset.user)
	})
	// Actividad: este mercado o todos (esa la manda el servidor mientras esté elegida)
	$('actScope').value = state.actScope
	window.TPApi?.live?.all?.(state.actScope === 'all')
	$('actScope').addEventListener('change', (e) => {
		state.actScope = e.target.value
		store.set('actScope', state.actScope)
		window.TPApi?.live?.all?.(state.actScope === 'all')
		if (state.book) renderActivity(state.book)
	})
	window.addEventListener('tp:actall', () => state.actScope === 'all' && renderActivityAll())
	$('actUser').addEventListener('input', (e) => {
		state.actUser = e.target.value.trim().replace(/^@/, '').toLowerCase()
		if (state.actScope === 'all') renderActivityAll()
		else if (state.book) renderActivity(state.book)
	})
	$('rankScope').addEventListener('change', (e) => {
		state.rank.scope = e.target.value
		store.set('rankScope', state.rank.scope)
		loadRanking()
	})
	$('rankSide').addEventListener('change', (e) => {
		state.rank.side = e.target.value
		store.set('rankSide', state.rank.side)
		loadRanking()
	})
	for (const t of document.querySelectorAll('[data-range]')) {
		t.classList.toggle('active', Number(t.dataset.range) === state.range)
		t.addEventListener('click', () => {
			state.range = Number(t.dataset.range)
			store.set('range', state.range)
			for (const o of document.querySelectorAll('[data-range]')) o.classList.toggle('active', o === t)
			loadHistory()
		})
	}
	// Rango de «Operaciones»: de 1 h a 24 h son del modo Pro
	const paintDone = () => {
		for (const o of document.querySelectorAll('[data-done]')) o.setAttribute('aria-checked', String(Number(o.dataset.done) === state.done))
		// En el botón, el rango elegido sin la estrella
		const cur = document.querySelector(`[data-done="${state.done}"]`)
		$('donePickBtn').textContent = (cur?.textContent ?? '48 h').replace('★', '').trim()
	}
	// Se cierra al tocar fuera
	document.addEventListener('click', (e) => $('donePick').open && !$('donePick').contains(e.target) && ($('donePick').open = false))
	paintDone()
	for (const t of document.querySelectorAll('[data-done]'))
		t.addEventListener('click', () => {
			const h = Number(t.dataset.done)
			if (doneLocked(h)) return ($('donePick').open = false), typeof showPro === 'function' && showPro()
			state.done = h
			store.set('doneH', h)
			$('donePick').open = false
			paintDone()
			drawCompleted()
		})
	for (const t of document.querySelectorAll('[data-frame]')) {
		t.classList.toggle('active', t.dataset.frame === state.frame)
		t.addEventListener('click', () => {
			state.frame = t.dataset.frame
			store.set('frame', state.frame)
			for (const o of document.querySelectorAll('[data-frame]')) o.classList.toggle('active', o === t)
			state.candles = null
			drawCandles()
			loadCandles()
		})
	}
	// Los botones de periodo (Histórico y Velas): en el botón, el elegido; se cierran al elegir o al tocar fuera
	const paintPicks = () => {
		for (const d of document.querySelectorAll('#rangeTabs, #frameTabs')) {
			const cur = d.querySelector('.pick-menu .active')
			d.querySelector('summary').textContent = cur?.textContent.trim() ?? ''
		}
	}
	paintPicks()
	for (const d of document.querySelectorAll('#rangeTabs, #frameTabs'))
		d.querySelector('.pick-menu').addEventListener('click', (e) => {
			if (!e.target.closest('button')) return
			d.open = false
			setTimeout(paintPicks)
		})
	document.addEventListener('click', (e) => {
		for (const d of document.querySelectorAll('.chart-pick[open]')) if (!d.contains(e.target)) d.open = false
	})
	window.addEventListener('tp:lang', paintPicks)
	for (const t of document.querySelectorAll('[data-pane]'))
		t.addEventListener('click', () => {
			for (const o of document.querySelectorAll('[data-pane]')) {
				o.classList.toggle('active', o === t)
				$(o.dataset.pane).hidden = o !== t
			}
		})

	$('anonHint').addEventListener('click', () => typeof showConnect === 'function' && showConnect())

	// Móvil: la cabecera muestra los tres precios; «Más» enseña el resto (y se recuerda)
	const paintTicker = (open) => {
		document.querySelector('.ticker').classList.toggle('open', open)
		$('tickerMore').setAttribute('aria-expanded', String(open))
		$('tickerMore').firstElementChild.textContent = tl(open ? 'html.less' : 'html.more')
	}
	paintTicker(store.get('tickerOpen', false))
	$('tickerMore').addEventListener('click', () => {
		const open = !document.querySelector('.ticker').classList.contains('open')
		store.set('tickerOpen', open)
		paintTicker(open)
	})
	for (const b of document.querySelectorAll('.book-more'))
		b.addEventListener('click', () => {
			$(b.dataset.more).classList.add('all')
			paintBookMore()
		})

	// Menú ⋯ del móvil: la ayuda, el idioma y el tema de la barra de arriba, juntos
	const moreNav = $('moreNav')
	const paintMoreNav = () => {
		$('moreNavMenu').innerHTML = `${document.querySelector('.help-menu').innerHTML}
			<div class="more-row">${TPI18N.langs.map((lg) => `<button type="button" data-lang="${lg}" aria-checked="${lg === TPI18N.lang}">${lg.toUpperCase()}</button>`).join('')}</div>
			<div class="more-row"><button type="button" data-theme-go>${tl('theme.title')}</button></div>`
	}
	moreNav.addEventListener('toggle', () => moreNav.open && paintMoreNav())
	$('moreNavMenu').addEventListener('click', (e) => {
		const lg = e.target.closest('[data-lang]')?.dataset.lang
		if (lg) return lg === TPI18N.lang ? moreNav.removeAttribute('open') : TPI18N.set(lg)
		if (e.target.closest('[data-theme-go]')) {
			$('themeBtn').click()
			moreNav.removeAttribute('open')
		}
	})
	document.addEventListener('click', (e) => moreNav.open && !moreNav.contains(e.target) && moreNav.removeAttribute('open'))
	$('themeBtn').addEventListener('click', showThemes)
	$('modal').addEventListener('click', (e) => {
		const o = e.target.closest('[data-skin-go]')
		if (o) return pickTheme(o.dataset.skinGo)
		if (e.target.closest('#lookReset')) return editLook({ vars: {}, sans: 'system', num: 'mono' }, true)
		if (e.target.closest('#lookPro')) return closeModal(), typeof showPro === 'function' && showPro()
	})
	$('modal').addEventListener('input', (e) => {
		const v = e.target.closest('[data-look-var]')
		if (v) return editLook({ vars: { ...look.vars, [v.dataset.lookVar]: v.value.toLowerCase() } })
	})
	$('modal').addEventListener('change', (e) => {
		if (e.target.id === 'lookSans') return editLook({ sans: e.target.value })
		if (e.target.id === 'lookNum') return editLook({ num: e.target.value })
	})
	// Sin Pro (o al vencerse) se ve claro u oscuro; y con la cuenta, la apariencia que tengas guardada en el servidor
	document.addEventListener('tp:pro', () => {
		paintLook()
		syncLook()
	})



	const f = state.filters
	$('fVip').checked = f.vip
	$('fOutlier').checked = f.outlier
	$('fTake').checked = f.take
	$('fOps').value = String(f.ops)
	$('fUsd').value = String(f.usd)
	$('fAge').value = String(f.ageH)
	$('fBank').value = f.bank ?? ''
	const onFilter = () => {
		state.filters = {
			vip: $('fVip').checked,
			outlier: $('fOutlier').checked,
			take: $('fTake').checked,
			ops: Number($('fOps').value),
			usd: Number($('fUsd').value),
			ageH: Number($('fAge').value),
			bank: $('fBank').value,
			prov: $('fProv').value,
			// Otro municipio solo si sigue siendo de la misma provincia
			muni: $('fProv').value && $('fProv').value === state.filters.prov ? $('fMuni').value : '',
		}
		store.set('filters', state.filters)
		renderFilterCount()
		render()
	}
	for (const id of ['fVip', 'fOutlier', 'fTake', 'fOps', 'fUsd', 'fAge', 'fBank', 'fProv', 'fMuni']) $(id).addEventListener('change', onFilter)
	$('filterReset').addEventListener('click', () => {
		$('fVip').checked = true
		$('fOutlier').checked = true
		$('fTake').checked = false
		$('fOps').value = $('fUsd').value = $('fAge').value = '0'
		$('fBank').value = ''
		$('fProv').value = ''
		$('fMuni').value = ''
		onFilter()
	})
	renderFilterCount()

	$('groupBtn').addEventListener('click', () => {
		state.grouped = !state.grouped
		store.set('grouped', state.grouped)
		render()
	})

	const tip = $('tip')
	for (const id of ['asks', 'bids']) {
		const el = $(id)
		el.addEventListener('mousemove', (e) => {
			const row = e.target.closest('.lvl')
			const g = row?.dataset.group != null && groups[row.dataset.side].get(Number(row.dataset.group))
			const l = row && findLevel(row.dataset.uuid, row.dataset.side)
			if (!l) return (tip.hidden = true)
			tip.innerHTML = g ? groupTip(g, row.dataset.side) : tooltip(l, row.dataset.side)
			tip.hidden = false
			const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8)
			const y = Math.min(e.clientY + 14, window.innerHeight - tip.offsetHeight - 8)
			tip.style.left = `${x}px`
			tip.style.top = `${y}px`
		})
		el.addEventListener('mouseleave', () => (tip.hidden = true))
		// Con el dedo no: ahí solo cuenta el desplazamiento
		el.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch' || e.button !== 0) return
			bookHold.pressed = true
			holdBook()
		})
		el.addEventListener('scroll', () => selfScroll.get(el) !== el.scrollTop && holdBook(), { passive: true })
		el.addEventListener('click', (e) => {
			const row = e.target.closest('.lvl')
			if (!row) return
			tip.hidden = true
			// El nombre abre su ficha; el resto de la fila, la oferta
			// Sin dueño aún («—»: QvaPay todavía no dijo quién la publicó), abre la oferta, que sí lo dice
			const who = e.target.closest('.who em')
			if (who && who.textContent.trim() !== '—' && typeof showPeer === 'function') return showPeer(who.textContent)
			// Sin cuenta (libro público): el mismo aviso que al tocar Publicar
			if (state.book?.anon) return showOfferSheet(row.dataset.uuid, row.dataset.side)
			// broker.js abre la oferta para tomarla; sin él, se abre en QvaPay
			if (typeof showTakeOffer === 'function') showTakeOffer(row.dataset.uuid, row.dataset.side)
			else window.open(`https://www.qvapay.com/p2p/${row.dataset.uuid}`, '_blank', 'noopener')
		})
	}
	for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, () => bookHold.pressed && releaseBook())
	window.addEventListener('pointermove', (e) => bookHold.pressed && !e.buttons && releaseBook(), { passive: true })
	window.addEventListener('resize', () => drawActive())
	bindOffers()
}

bind()
// Paneles redimensionables en escritorio (cuando mercados, gráfico y libro están lado a lado)
window.TPResize?.({
	layout: '#layout',
	key: 'tp.layout',
	minWidth: 1281,
	handles: [
		{ panel: '.area-markets', edge: 'right', v: '--c-markets', min: 200, max: 460 },
		{ panel: '.area-book', edge: 'left', v: '--c-book', min: 300, max: 600 },
		{ panel: '.area-chart', edge: 'bottom', v: '--h-top', min: 280, max: 860 },
	],
})
renderMarketsPanel()
// Los avisos de tus ofertas por Telegram abren aquí con #ops: directo a «Mis operaciones» (en el móvil)
if (location.hash === '#ops') {
	state.view = 'orders'
	history.replaceState(null, '', `${location.pathname}${location.search}`)
}
showView(state.view)
showChart(state.chart, true)
render()
loadOverview()
loadBook()
loadHistory()
// Sondeo solo con la pestaña visible: no gastar consultas sin nadie mirando
function every(ms, fn) {
	setInterval(() => !document.hidden && fn(), ms)
}
every(5000, loadBook)
// Las operaciones por minuto cambian con el tiempo (lo reciente pesa más): se recalculan cada segundo
every(1000, () => state.book && renderPulse(state.book))
// Lo que empuja el servidor (al instante con Pro, cada 10 s sin Pro) se pinta en cuanto llega. Las dos mitades del
// libro llegan seguidas: se espera un momento para pintarlas juntas
let liveDraw = null
window.addEventListener('tp:live', (e) => {
	if (e.detail !== state.coin || document.hidden || liveDraw) return
	liveDraw = setTimeout(() => {
		liveDraw = null
		loadBook()
	}, 120)
})
loadRanking()
every(10_000, loadRanking)
every(15_000, loadOverview)
every(60_000, loadHistory)
every(10_000, pollCandles)
loadInformal()
every(600_000, loadInformal)
loadPlatform()
every(600_000, loadPlatform)
document.addEventListener('visibilitychange', () => {
	if (document.hidden) return
	loadBook()
	loadOverview()
})

// ── Apariencia: claro y oscuro gratis; los tres temas y cambiar colores y letras, con Pro ───
// theme.js la aplica antes de pintar; aquí se edita y se guarda con tu cuenta (servidor: POST /pro/look)
const SKINS = [
	{ id: 'dark', sw: ['#181a20', '#1e2329', '#1fc28b', '#f6465d'] },
	{ id: 'light', sw: ['#f3f5f8', '#ffffff', '#0f9d6e', '#d9304a'] },
	{ id: 'terminal', pro: true, sw: ['#050806', '#0a100c', '#39e27a', '#ff5f56'] },
	{ id: 'midnight', pro: true, sw: ['#0a0f1f', '#151f3b', '#2ed3a0', '#ff5c7a'] },
	{ id: 'habana', pro: true, sw: ['#f5eddf', '#fffaf1', '#23854a', '#c2412d'] },
	{ id: 'ocean', pro: true, sw: ['#071a1f', '#0f2d35', '#3ee0b0', '#ff6b6b'] },
	{ id: 'amoled', pro: true, sw: ['#000000', '#111111', '#22d38f', '#ff4d5e'] },
	{ id: 'sunset', pro: true, sw: ['#1a1020', '#2a1a35', '#4fd1a5', '#ff5d73'] },
	{ id: 'coffee', pro: true, sw: ['#1b1410', '#2b211b', '#5cc98a', '#ef5f4f'] },
]
let look = { vars: {}, sans: 'system', num: 'mono', at: 0, ...TPLook.saved() }
// Con Pro apagado en el panel no se ofrece Pro: todo queda para todos
const lookPro = () => !window.TPPro?.enabled || !!window.TPPro?.active
const skinAllowed = (id) => !SKINS.find((x) => x.id === id)?.pro || lookPro()

function repaintTheme() {
	themeHistory()
	themeCandles()
	window.TPStocks?.theme()
	drawActive()
}
function paintLook() {
	TPLook.apply(look, lookPro())
	repaintTheme()
}

// Cada cambio se ve al momento, se guarda aquí y, un poco después (por si sigues moviendo un color), en tu cuenta
let lookTimer = null
function editLook(patch, redraw = false) {
	look = { ...look, ...patch, at: Date.now() }
	store.set('look', look)
	paintLook()
	clearTimeout(lookTimer)
	lookTimer = setTimeout(pushLook, 1500)
	if (redraw) showThemes()
}
async function pushLook() {
	const pro = window.TPPro
	if (!pro?.print || typeof proFetch !== 'function' || !bk?.acct?.connected) return
	try {
		await proFetch('/pro/look/save', { print: pro.print, look })
	} catch {}
}
// Al conectar: la más reciente gana (la del servidor si la cambiaste en otro dispositivo; si no, se sube la de aquí)
let lookSyncedFor = null
async function syncLook() {
	const pro = window.TPPro
	if (!pro?.print || pro.print === lookSyncedFor || typeof proFetch !== 'function' || !bk?.acct?.connected) return
	lookSyncedFor = pro.print
	try {
		const d = await proFetch('/pro/look', { print: pro.print })
		if (d.look && (d.look.at ?? 0) > (look.at ?? 0)) {
			look = { vars: {}, sans: 'system', num: 'mono', ...d.look }
			store.set('look', look)
			paintLook()
		} else if (look.at && (!d.look || look.at > (d.look.at ?? 0))) pushLook()
	} catch {
		lookSyncedFor = null
	}
}

function pickTheme(id) {
	if (!skinAllowed(id)) {
		closeModal()
		return typeof showPro === 'function' && showPro()
	}
	// Otro tema empieza con sus colores: lo que habías cambiado era sobre el anterior
	editLook({ preset: id, vars: {} }, true)
}

const LOOK_LABELS = { bg: 'lookBg', surface: 'lookSurface', 'surface-2': 'lookSurface2', 'surface-3': 'lookSurface3', line: 'lookLine', text: 'lookText', 'text-2': 'lookText2', muted: 'lookMuted', accent: 'lookAccent', bid: 'lookBid', ask: 'lookAsk', warn: 'lookWarn' }
// El color que se ve ahora de cada parámetro, en #rrggbb para el selector
function hexOf(name) {
	const v = css(`--${name}`)
	if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase()
	const c = document.createElement('canvas').getContext('2d')
	c.fillStyle = v || '#000'
	return /^#[0-9a-f]{6}$/i.test(c.fillStyle) ? c.fillStyle : '#000000'
}

function showThemes() {
	if (typeof openModal !== 'function') return pickTheme(look.preset === 'light' ? 'dark' : 'light')
	const cur = TPLook.BASE[look.preset] ? (skinAllowed(look.preset) ? look.preset : TPLook.BASE[look.preset]) : 'dark'
	const pro = lookPro()
	const fontOpts = (sel) => TPLook.FONTS.map((f) => `<option value="${f}" ${f === sel ? 'selected' : ''}>${tl(`theme.font.${f}`)}</option>`).join('')
	const custom = pro
		? `<div class="look-edit">
			<div class="look-vars">${TPLook.VARS.map(
				(k) => `<label class="look-var"><input type="color" data-look-var="${k}" value="${hexOf(k)}" /><span>${tl(`theme.${LOOK_LABELS[k]}`)}</span></label>`,
			).join('')}</div>
			<div class="look-fonts">
				<label>${tl('theme.sans')}<select id="lookSans">${fontOpts(look.sans ?? 'system')}</select></label>
				<label>${tl('theme.num')}<select id="lookNum">${fontOpts(look.num ?? 'mono')}</select></label>
			</div>
			<div class="look-foot"><button type="button" class="link" id="lookReset">${tl('theme.reset')}</button><span class="hint">${tl(bk?.acct?.connected ? 'theme.savedAccount' : 'theme.savedHere')}</span></div>
		</div>`
		: `<button type="button" class="btn block" id="lookPro">★ ${tl('theme.customPro')}</button>`
	const skinButtons = SKINS.map(
		(x) => `<button type="button" class="skin-opt" role="radio" aria-checked="${x.id === cur}" data-skin-go="${x.id}">
			<span class="sw">${x.sw.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
			<span class="nm">${tl(`theme.${x.id}`)}${x.pro && !skinAllowed(x.id) ? ` <span class="lock">★ Pro</span>` : ''}</span></button>`,
	).join('')
	openModal(`<div class="stack look-modal"><h3>${tl('theme.title')}</h3>
		<div class="look-grid">
			<details class="skin-drop">
				<summary class="skin-opt"><span class="sw">${(SKINS.find((x) => x.id === cur) ?? SKINS[0]).sw.map((c) => `<i style="background:${c}"></i>`).join('')}</span><span class="nm">${tl(`theme.${cur}`)}</span></summary>
				<div class="skin-list">${skinButtons}</div>
			</details>
			<div class="skin-list skin-wide" role="radiogroup">${skinButtons}</div>
			<div class="look-side"><h4 class="look-h">${tl('theme.custom')}</h4>${custom}</div>
		</div>
		</div>`)
}

// Filtro por lugar (efectivo): las provincias de las ofertas del libro, de más a menos ofertas, y los municipios de la
// elegida. La elegida se queda en la lista aunque ahora no haya ofertas de allí
function paintPlaceFilter(b) {
	const cash = CASH_MARKETS.has(state.coin)
	$('fPlaceRow').hidden = !cash
	if (!cash || !b) return
	const count = (key) => {
		const m = new Map()
		for (const l of [...(b.ask?.levels ?? []), ...(b.bid?.levels ?? [])]) {
			const k = key(l)
			if (k) m.set(k, (m.get(k) ?? 0) + 1)
		}
		return m
	}
	const f = state.filters
	const opts = (sel, map, chosen, anyKey) => {
		if (chosen && !map.has(chosen)) map.set(chosen, 0)
		const html = `<option value="">${tl(anyKey)}</option>${[...map].sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0])).map(([k, n]) => `<option value="${esc(k)}"${k === chosen ? ' selected' : ''}>${esc(k)} (${n})</option>`).join('')}`
		if (sel.dataset.html !== html) {
			sel.innerHTML = html
			sel.dataset.html = html
		}
	}
	opts($('fProv'), count((l) => l.place?.prov), f.prov, 'html.anyPlace')
	$('fMuni').hidden = !f.prov
	if (f.prov) opts($('fMuni'), count((l) => (l.place?.prov === f.prov ? l.place.muni : null)), f.muni, 'html.anyMuni')
}
