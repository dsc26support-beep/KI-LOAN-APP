-- 0020_year_end_close.sql: year-end close. Forward-only. Seeds ONLY one chart account (no amounts, rates or fees).
-- Closing a finished calendar year posts ONE balanced journal dated 31 December that zeroes every income and expense account
-- for that year into Retained earnings (3200). Owner capital and drawings are left alone (accountant treatment unconfirmed).
-- A close is final: afterwards the database refuses any other journal dated in that year and any unlock of its months.
-- A year with income/expense all zero is recorded with no journal.

INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES
  ('acc-3200', '3200', 'Retained earnings', 'EQUITY', 'CREDIT');

CREATE TABLE year_end_closes (
  id TEXT PRIMARY KEY,
  fiscal_year TEXT NOT NULL UNIQUE CHECK (fiscal_year GLOB '[0-9][0-9][0-9][0-9]'),
  journal_id TEXT UNIQUE REFERENCES journals(id),
  income_cents INTEGER NOT NULL,
  expense_cents INTEGER NOT NULL,
  net_cents INTEGER NOT NULL,
  closed_at TEXT NOT NULL,
  closed_by TEXT NOT NULL REFERENCES users(id),
  CHECK (net_cents = income_cents - expense_cents),
  CHECK (journal_id IS NOT NULL OR (income_cents = 0 AND expense_cents = 0))
);

CREATE TRIGGER year_end_closes_frozen BEFORE UPDATE ON year_end_closes
BEGIN SELECT RAISE(ABORT, 'a year-end close is final'); END;
CREATE TRIGGER year_end_closes_nodelete BEFORE DELETE ON year_end_closes
BEGIN SELECT RAISE(ABORT, 'year-end closes are never deleted'); END;

-- Only a finished year with every month that has journals locked, and only in order (the previous year first).
CREATE TRIGGER year_end_closes_guard BEFORE INSERT ON year_end_closes
BEGIN
  SELECT RAISE(ABORT, 'year is not finished') WHERE NEW.fiscal_year >= substr(datetime(NEW.closed_at, '+12 hours'), 1, 4);
  SELECT RAISE(ABORT, 'earlier year not closed') WHERE EXISTS (
    SELECT 1 FROM journals j WHERE substr(j.effective_date, 1, 4) < NEW.fiscal_year
      AND j.source_type <> 'YEAR_END_CLOSE'
      AND NOT EXISTS (SELECT 1 FROM year_end_closes y WHERE y.fiscal_year = substr(j.effective_date, 1, 4)));
  SELECT RAISE(ABORT, 'a month of that year is not locked') WHERE EXISTS (
    SELECT 1 FROM journals j WHERE substr(j.effective_date, 1, 4) = NEW.fiscal_year
      AND j.source_type <> 'YEAR_END_CLOSE'
      AND NOT EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(j.effective_date, 1, 7) AND p.unlocked_at IS NULL));
END;

-- The close journal is the only journal allowed to be dated inside a locked month; nothing but it may be dated in a closed year.
DROP TRIGGER journals_period_lock;
CREATE TRIGGER journals_period_lock BEFORE INSERT ON journals
WHEN NEW.source_type <> 'YEAR_END_CLOSE'
 AND EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(NEW.effective_date, 1, 7) AND p.unlocked_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'period is locked'); END;

CREATE TRIGGER journals_year_closed BEFORE INSERT ON journals
WHEN NEW.source_type <> 'YEAR_END_CLOSE'
 AND EXISTS (SELECT 1 FROM year_end_closes y WHERE y.fiscal_year = substr(NEW.effective_date, 1, 4))
BEGIN SELECT RAISE(ABORT, 'year is closed'); END;

CREATE TRIGGER journals_close_shape BEFORE INSERT ON journals
WHEN NEW.source_type = 'YEAR_END_CLOSE' AND NEW.effective_date <> substr(NEW.source_id, 1, 4) || '-12-31'
BEGIN SELECT RAISE(ABORT, 'a close journal is dated 31 December of its year'); END;

CREATE TRIGGER period_locks_year_closed BEFORE UPDATE OF unlocked_at ON period_locks
WHEN NEW.unlocked_at IS NOT NULL AND EXISTS (SELECT 1 FROM year_end_closes y WHERE y.fiscal_year = substr(OLD.month, 1, 4))
BEGIN SELECT RAISE(ABORT, 'year is closed'); END;
