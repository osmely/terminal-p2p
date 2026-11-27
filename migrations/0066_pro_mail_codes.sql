-- Códigos de verificación por correo mandados hoy (con su propio tope, aparte de los avisos)
ALTER TABLE pro_mail ADD COLUMN codes INTEGER NOT NULL DEFAULT 0;
