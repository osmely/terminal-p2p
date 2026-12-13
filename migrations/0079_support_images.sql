-- Soporte: las imágenes de cada mensaje (ids en JSON; la imagen va en el KV PRO como support/img/<id>)
ALTER TABLE support_messages ADD COLUMN images TEXT;
