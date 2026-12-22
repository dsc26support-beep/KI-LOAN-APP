-- 0013_phone_changes.sql: borrower phone-number change (proof of ownership of the NEW number by SMS code). Forward-only. Seeds nothing.
-- new_phone is personal data held only while a request is pending: it is blanked the moment the request is consumed or superseded,
-- and expired rows are pruned by the daily maintenance job. It is never written to the audit log.
-- `decoy` rows (new number already belongs to an account) look identical from outside, send no SMS and can never verify.
CREATE TABLE phone_changes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  new_phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  decoy INTEGER NOT NULL DEFAULT 0 CHECK (decoy IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX phone_changes_expiry ON phone_changes(expires_at);
CREATE INDEX phone_changes_user ON phone_changes(user_id);
-- once consumed (used or superseded) a request is final
CREATE TRIGGER phone_changes_consumed_final BEFORE UPDATE ON phone_changes
WHEN OLD.consumed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'consumed phone changes are final'); END;
