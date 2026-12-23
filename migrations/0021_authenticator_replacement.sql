-- A new authenticator waiting to be proved by its owner. The one in mfa_credentials keeps working until then.
-- One row per user: starting again replaces it, finishing deletes it. session_id has no foreign key on purpose, so housekeeping
-- can delete old sessions; a request can only be finished from the session that started it.
CREATE TABLE authenticator_replacements (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  secret_encrypted TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
