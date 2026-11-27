-- Avisos por ntfy (nuestro mini servidor avisos.terminalp2p.com): el tema de cada cuenta (largo y al azar) y cuántos van hoy
CREATE TABLE pro_ntfy (
	license    TEXT PRIMARY KEY,         -- qp:usuario
	topic      TEXT NOT NULL UNIQUE,     -- tp + 22 caracteres al azar
	created_at INTEGER NOT NULL,
	tested_at  INTEGER,                  -- la última prueba que pidió
	day        TEXT,                     -- el día (hora de Cuba) de «sent»
	sent       INTEGER NOT NULL DEFAULT 0
);
-- Lo de sus ofertas, también por ntfy
ALTER TABLE pro_offer_alerts ADD COLUMN ntfy INTEGER NOT NULL DEFAULT 0;
