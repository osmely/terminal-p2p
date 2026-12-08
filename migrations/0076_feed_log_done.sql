-- Las operaciones del feed que cuentan como hechas (fijas completadas y tomas de las de rango), por mercado y hora:
-- para «Operaciones» con otros rangos que las 48 h de QvaPay (worker/completed.ts). Solo esas filas, no todo el feed
CREATE INDEX feed_log_done ON feed_log (coin, t) WHERE event = 'completed' OR change = 'taken';
