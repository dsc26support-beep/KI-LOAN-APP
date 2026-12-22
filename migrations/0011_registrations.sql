-- 0011_registrations.sql: pending borrower registrations (phone-ownership proof by SMS code). Forward-only. Seeds nothing.
-- A pending row holds the applicant's chosen password HASH, name and date of birth only until the code is verified; on success (or
-- via pruning) those fields are blanked, so abandoned sign-ups do not keep personal data.
-- `decoy` rows exist for phone numbers that already have an account: the start response looks identical, no SMS is sent, and
-- verification can never succeed, so the endpoint does not reveal which numbers are registered.
CREATE TABLE registrations (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  date_of_birth TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  decoy INTEGER NOT NULL DEFAULT 0 CHECK (decoy IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX registrations_expiry ON registrations(expires_at);
CREATE INDEX registrations_phone ON registrations(phone);
-- once consumed a registration is final; it can never be revived or verified again
CREATE TRIGGER registrations_consumed_final BEFORE UPDATE ON registrations
WHEN OLD.consumed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'consumed registrations are final'); END;
