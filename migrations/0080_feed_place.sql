-- Historial del feed: dónde es la entrega (efectivo) y de qué banco es la tarjeta, como los manda QvaPay en el stream desde
-- dic 2026. NULL en las de antes, en los demás mercados y en las que no lo dicen. Para contar ofertas por provincia o banco
ALTER TABLE feed_log ADD COLUMN prov TEXT;
ALTER TABLE feed_log ADD COLUMN muni TEXT;
ALTER TABLE feed_log ADD COLUMN bank TEXT;
