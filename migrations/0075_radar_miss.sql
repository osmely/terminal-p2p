-- Ofertas que cumplían una regla de «Tomarla sola» de una cuenta y el radar no intentó por ella (le tocó a otra cuenta,
-- sus topes, ya la había tomado, sin token). Con las tomas (events) da la efectividad real del radar. 30 días
CREATE TABLE radar_miss (
	at      INTEGER NOT NULL, -- epoch ms
	account TEXT    NOT NULL,
	offer   TEXT    NOT NULL,
	coin    TEXT    NOT NULL,
	usd     REAL    NOT NULL,
	price   REAL    NOT NULL,
	reason  TEXT    NOT NULL  -- el motivo, como se le dice a la cuenta
);
CREATE INDEX radar_miss_at ON radar_miss (at);
