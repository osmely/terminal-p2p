-- Las ofertas propias del robot (una de compra y una de venta de QUSD): cuál es, a qué precio y si está pausada
CREATE TABLE bot_offers (side TEXT PRIMARY KEY, offer TEXT NOT NULL, price REAL NOT NULL, usd REAL NOT NULL, receive REAL NOT NULL, paused INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
