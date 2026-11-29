-- La tienda se cumple como la de QvaPay (oferta propia en el P2P): lo que paga sale de la configuración, y los precios de
-- partida quedan por debajo de los de la tienda de QvaPay (5,000 a 25 USD)
UPDATE shop_packages SET price_usd = CASE saldo WHEN 500 THEN 2.29 WHEN 1000 THEN 4.49 WHEN 2000 THEN 8.99 WHEN 3000 THEN 12.99 WHEN 5000 THEN 21.99 ELSE price_usd END;
