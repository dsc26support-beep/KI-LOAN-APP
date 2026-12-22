-- 0012_password_resets.sql: borrower password reset by SMS code. Forward-only. Seeds nothing.
-- Holds no personal data: only a keyed hash of the code and, for real requests, the user id.
-- `decoy` rows (unknown number, non-borrower, inactive account) look identical to real ones from outside, send no SMS and
-- can never verify, so the endpoint does not reveal which numbers have accounts.
CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  code_hash TEXT NOT NULL,
  decoy INTEGER NOT NULL DEFAULT 0 CHECK (decoy IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (decoy = 1 OR user_id IS NOT NULL)
);
CREATE INDEX password_resets_expiry ON password_resets(expires_at);
CREATE INDEX password_resets_user ON password_resets(user_id);
-- once consumed (used, or superseded by a later successful reset) a request is final
CREATE TRIGGER password_resets_consumed_final BEFORE UPDATE ON password_resets
WHEN OLD.consumed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'consumed password resets are final'); END;
