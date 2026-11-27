-- Avisos fuera del terminal por día (hora de Cuba), canal y tipo: cuántos salieron y cuántos fallaron (el admin → Avisos)
CREATE TABLE pro_notify_stats (
	day     TEXT NOT NULL,             -- AAAA-MM-DD en Cuba
	channel TEXT NOT NULL,             -- tg | sms | mail
	kind    TEXT NOT NULL,             -- code (código de verificación) | verified | radar | found | offers | token
	ok      INTEGER NOT NULL DEFAULT 0,
	fail    INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, channel, kind)
);
