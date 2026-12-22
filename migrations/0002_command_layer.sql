-- 0002_command_layer.sql: guards, audit chain uniqueness, auth tables. Forward-only. No seed data.

-- A command batch appends `INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0` after a
-- version-guarded UPDATE; the NOT NULL violation aborts and rolls back the whole batch.
CREATE TABLE command_guards (ok INTEGER NOT NULL);

-- Each audit event may be the successor of a given predecessor only once: concurrent commands that read the same
-- chain head cannot both commit, so the hash chain cannot fork. The loser retries.
CREATE UNIQUE INDEX audit_prev_hash_unique ON audit_events(prev_hash);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  mfa_verified_at TEXT,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, absolute_expires_at TEXT NOT NULL,
  revoked_at TEXT, device_label TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  purpose TEXT NOT NULL CHECK (purpose IN ('LOGIN','AGREEMENT_ACCEPT','REGISTER','RECOVERY','PHONE_CHANGE')),
  code_hash TEXT NOT NULL,
  agreement_hash TEXT,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (purpose <> 'AGREEMENT_ACCEPT' OR agreement_hash IS NOT NULL)
);

CREATE TABLE mfa_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  secret_encrypted TEXT NOT NULL,
  last_accepted_step INTEGER NOT NULL DEFAULT 0,
  enabled_at TEXT
);

CREATE TABLE recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  code_hash TEXT NOT NULL UNIQUE,
  consumed_at TEXT
);
