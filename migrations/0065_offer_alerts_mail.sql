-- Avisos de tus ofertas también por correo: por qué canal los quiere cada cuenta (la fila existe si hay alguno encendido)
ALTER TABLE pro_offer_alerts ADD COLUMN tg INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pro_offer_alerts ADD COLUMN mail INTEGER NOT NULL DEFAULT 0;
