-- La tienda sigue los precios de la tienda de QvaPay: su precio de cada paquete (catálogo público) y cuándo se leyó
ALTER TABLE shop_packages ADD COLUMN ref_usd REAL;
ALTER TABLE shop_packages ADD COLUMN ref_at INTEGER;
