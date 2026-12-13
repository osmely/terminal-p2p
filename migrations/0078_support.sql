-- Soporte: tickets privados entre un usuario (su cuenta de QvaPay, la que confirmó QvaPay) y el equipo
-- status: open (espera al equipo), answered (el equipo respondió, espera al usuario), closed
CREATE TABLE support_tickets (
	id           INTEGER PRIMARY KEY AUTOINCREMENT,
	account      TEXT NOT NULL,          -- usuario de QvaPay en minúsculas
	subject      TEXT NOT NULL,
	status       TEXT NOT NULL DEFAULT 'open',
	created_at   INTEGER NOT NULL,
	updated_at   INTEGER NOT NULL,
	user_seen_at INTEGER NOT NULL DEFAULT 0,
	team_seen_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX support_tickets_account ON support_tickets (account, updated_at);
CREATE INDEX support_tickets_status ON support_tickets (status, updated_at);
CREATE TABLE support_messages (
	id        INTEGER PRIMARY KEY AUTOINCREMENT,
	ticket    INTEGER NOT NULL,
	from_team INTEGER NOT NULL DEFAULT 0,
	body      TEXT NOT NULL,
	at        INTEGER NOT NULL
);
CREATE INDEX support_messages_ticket ON support_messages (ticket, at);
