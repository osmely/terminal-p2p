-- Hasta cuándo OTP Cuba no deja pedir otro código (nos lo dice al negarse): el botón cuenta ese tiempo
ALTER TABLE pro_sms ADD COLUMN wait_until INTEGER;
