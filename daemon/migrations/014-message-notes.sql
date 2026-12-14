-- The message note kind: text sent to a ticket with message_ticket, from its own board or another. Documented in docs/DATA.md.
-- SQLite cannot alter a CHECK, so notes is rebuilt. No table references notes, so the rows and ids carry over as they are.
CREATE TABLE notes_new (
  id         INTEGER PRIMARY KEY,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('planner', 'worker', 'tester', 'operator')),
  kind       TEXT NOT NULL CHECK (kind IN ('plan', 'decision', 'failure', 'summary', 'question', 'answer', 'message')),
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO notes_new (id, ticket_id, role, kind, body, created_at) SELECT id, ticket_id, role, kind, body, created_at FROM notes;
DROP TABLE notes;
ALTER TABLE notes_new RENAME TO notes;
CREATE INDEX notes_ticket ON notes(ticket_id);
