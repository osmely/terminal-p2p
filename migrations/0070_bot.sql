-- El robot de USDT (BSC): su configuración (la cambia el panel), lo que hizo o habría hecho (en simulación), los
-- envíos de USDT de su billetera (para no pagar dos veces la misma orden) y los pagos recibidos ya usados
CREATE TABLE bot_config (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE bot_ops (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	offer TEXT NOT NULL,
	ord TEXT,
	side TEXT NOT NULL,
	mode TEXT NOT NULL,
	price REAL NOT NULL,
	usd REAL NOT NULL,
	usdt REAL NOT NULL,
	peer TEXT,
	addr TEXT,
	tx TEXT,
	status TEXT NOT NULL,
	note TEXT,
	at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX bot_ops_at ON bot_ops (at);
CREATE INDEX bot_ops_status ON bot_ops (status);
CREATE TABLE bot_sends (key TEXT PRIMARY KEY, to_addr TEXT NOT NULL, usdt REAL NOT NULL, at INTEGER NOT NULL, tx TEXT, status TEXT NOT NULL);
CREATE TABLE bot_seen_tx (tx TEXT PRIMARY KEY, op INTEGER NOT NULL, at INTEGER NOT NULL);
