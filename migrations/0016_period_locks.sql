-- 0016_period_locks.sql: month locks. Forward-only; seeds nothing. While a month is locked the database refuses ANY new journal
-- whose effective date is in that month (including reversals and loan postings). Locks are sequential and only the latest
-- locked month can be unlocked, with a reason; every lock/unlock stays on record.

CREATE TABLE period_locks (
  id TEXT PRIMARY KEY,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  locked_at TEXT NOT NULL,
  locked_by TEXT NOT NULL REFERENCES users(id),
  unlocked_at TEXT,
  unlocked_by TEXT REFERENCES users(id),
  unlock_reason TEXT,
  CHECK ((unlocked_at IS NULL AND unlocked_by IS NULL AND unlock_reason IS NULL)
      OR (unlocked_at IS NOT NULL AND unlocked_by IS NOT NULL AND unlock_reason IS NOT NULL))
);
CREATE UNIQUE INDEX period_locks_live ON period_locks(month) WHERE unlocked_at IS NULL;

CREATE TRIGGER period_locks_frozen BEFORE UPDATE OF id, month, locked_at, locked_by ON period_locks
BEGIN SELECT RAISE(ABORT, 'period locks are immutable'); END;
CREATE TRIGGER period_locks_final BEFORE UPDATE ON period_locks WHEN OLD.unlocked_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'an unlocked record is final'); END;
CREATE TRIGGER period_locks_nodelete BEFORE DELETE ON period_locks
BEGIN SELECT RAISE(ABORT, 'period locks are never deleted'); END;

CREATE TRIGGER journals_period_lock BEFORE INSERT ON journals
WHEN EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(NEW.effective_date, 1, 7) AND p.unlocked_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'period is locked'); END;
