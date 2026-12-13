-- Tienda: cobro en USDT con TronDealer (la pasarela de QvaPay). Cada pedido en USDT tiene una dirección de un solo uso
-- (TRON o BSC); el pago cuenta al confirmarse en la red y TronDealer barre el dinero a la cuenta de QvaPay de la tienda
ALTER TABLE shop_orders ADD COLUMN pay_method TEXT NOT NULL DEFAULT 'qvapay';
ALTER TABLE shop_orders ADD COLUMN pay_network TEXT;
ALTER TABLE shop_orders ADD COLUMN pay_address TEXT;
-- Lo que tiene que llegar (precio + la comisión de TronDealer) y lo que llegó confirmado
ALTER TABLE shop_orders ADD COLUMN pay_usdt REAL;
ALTER TABLE shop_orders ADD COLUMN got_usdt REAL NOT NULL DEFAULT 0;
-- Cuándo se vio un pago aún sin confirmar (la página dice «confirmando»)
ALTER TABLE shop_orders ADD COLUMN seen_at INTEGER;
-- A dónde devolverle el dinero si no se puede enviar (usuario de QvaPay o dirección), opcional
ALTER TABLE shop_orders ADD COLUMN refund_to TEXT;
CREATE INDEX shop_orders_address ON shop_orders (pay_address);
-- Cada pago en USDT, una sola vez (un aviso repetido no cuenta dos veces)
CREATE TABLE shop_payments (
	tx TEXT NOT NULL,
	address TEXT NOT NULL,
	order_id TEXT NOT NULL,
	network TEXT NOT NULL,
	asset TEXT,
	amount REAL NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (tx, address)
);
