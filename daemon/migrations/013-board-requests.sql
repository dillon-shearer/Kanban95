CREATE TABLE board_requests (
  id          INTEGER PRIMARY KEY,
  path        TEXT NOT NULL,
  colour      TEXT NOT NULL,
  repo_name   TEXT,
  repo_public INTEGER NOT NULL DEFAULT 0 CHECK (repo_public IN (0, 1)),
  reason      TEXT NOT NULL DEFAULT '',
  grant_id    INTEGER REFERENCES grants(id) ON DELETE SET NULL,
  role        TEXT NOT NULL,
  ticket_id   INTEGER,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'refused', 'failed')),
  result      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_at  TEXT
);
CREATE INDEX board_requests_status ON board_requests (status);
