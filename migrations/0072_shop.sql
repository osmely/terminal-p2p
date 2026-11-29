-- Tienda de recargas de saldo ETECSA: el cliente paga con una factura de QvaPay y un proveedor aprobado manda el saldo.
-- Cada proveedor tiene en su cuenta ofertas privadas de compra de QUSD (da saldo, pide QUSD) con los paquetes que puede
-- cumplir; la cuenta de la tienda toma una cuando entra un pedido y libera cuando el saldo llegó
CREATE TABLE shop_config (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE shop_packages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	saldo INTEGER NOT NULL,
	price_usd REAL NOT NULL,
	pay_qusd REAL NOT NULL,
	active INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL
);
CREATE TABLE shop_suppliers (
	username TEXT PRIMARY KEY,
	uuid TEXT,
	line TEXT,
	status TEXT NOT NULL,
	note TEXT,
	done INTEGER NOT NULL DEFAULT 0,
	declined INTEGER NOT NULL DEFAULT 0,
	missed INTEGER NOT NULL DEFAULT 0,
	complaints INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE shop_supply (
	offer TEXT PRIMARY KEY,
	username TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	saldo INTEGER NOT NULL,
	qusd REAL NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX shop_supply_open ON shop_supply (status, package_id);
CREATE TABLE shop_orders (
	id TEXT PRIMARY KEY,
	view_key TEXT NOT NULL,
	package_id INTEGER NOT NULL,
	saldo INTEGER NOT NULL,
	price_usd REAL NOT NULL,
	pay_qusd REAL NOT NULL,
	phone TEXT NOT NULL,
	invoice TEXT,
	invoice_url TEXT,
	payer TEXT,
	status TEXT NOT NULL,
	supplier TEXT,
	offer TEXT,
	ord TEXT,
	tried TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	paid_at INTEGER,
	assigned_at INTEGER,
	supplier_paid_at INTEGER,
	released_at INTEGER,
	confirmed_at INTEGER,
	updated_at INTEGER NOT NULL,
	note TEXT
);
CREATE INDEX shop_orders_status ON shop_orders (status, updated_at);
CREATE TABLE shop_events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX shop_events_order ON shop_events (order_id, at);
-- Paquetes de partida (se cambian en el panel): al proveedor, a unos 265 de saldo por QUSD (lo que paga @skymind)
INSERT INTO shop_packages (saldo, price_usd, pay_qusd, active, updated_at) VALUES (500, 2.79, 1.89, 1, 0), (1000, 4.99, 3.77, 1, 0), (2000, 8.99, 7.55, 1, 0), (3000, 12.99, 11.32, 1, 0), (5000, 20.99, 18.87, 1, 0);
