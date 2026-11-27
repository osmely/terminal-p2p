-- Avisos del radar por correo (Cloudflare Email Sending) a quien pone su correo en «Mi cuenta» → Avisos. Una fila por
-- cuenta: el correo verificado, el que está verificando (con el hash del código que se le mandó) y cuántos van hoy
CREATE TABLE pro_mail (
	license     TEXT PRIMARY KEY,        -- qp:usuario
	email       TEXT,                    -- verificado (NULL mientras no verifica ninguno)
	verified_at INTEGER,
	pending     TEXT,                    -- el correo al que se le mandó el código y aún no se verificó
	hash        TEXT,                    -- SHA-256 del código pendiente
	tries       INTEGER NOT NULL DEFAULT 0, -- intentos fallidos con ese código
	sent_at     INTEGER,                 -- cuándo se mandó el último código
	day         TEXT,                    -- el día (hora de Cuba) de «sent»
	sent        INTEGER NOT NULL DEFAULT 0 -- correos de ese día (códigos y avisos), con tope
);
