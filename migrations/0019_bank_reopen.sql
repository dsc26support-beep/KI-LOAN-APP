-- 0019_bank_reopen.sql: re-opening a RECONCILED bank statement so a wrong match can be unmatched and fixed. Forward-only; seeds nothing.
-- A reconciled statement stays final EXCEPT through one door: RECONCILED -> OPEN together with a permanent reopen record
-- (who, when, why, and who/when it had been reconciled). Only the LATEST reconciled statement of an account can be re-opened, and
-- never while a locked month overlaps its period. Re-reconciling is the normal reconcile command again.

ALTER TABLE bank_statements ADD COLUMN reopens INTEGER NOT NULL DEFAULT 0;

CREATE TABLE bank_statement_reopens (
  id TEXT PRIMARY KEY,
  statement_id TEXT NOT NULL REFERENCES bank_statements(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
  was_reconciled_at TEXT NOT NULL,
  was_reconciled_by TEXT NOT NULL REFERENCES users(id),
  reopened_at TEXT NOT NULL,
  reopened_by TEXT NOT NULL REFERENCES users(id),
  UNIQUE (statement_id, seq)
);
CREATE TRIGGER bank_statement_reopens_frozen BEFORE UPDATE ON bank_statement_reopens
BEGIN SELECT RAISE(ABORT, 'reopen records are immutable'); END;
CREATE TRIGGER bank_statement_reopens_nodelete BEFORE DELETE ON bank_statement_reopens
BEGIN SELECT RAISE(ABORT, 'reopen records are never deleted'); END;
CREATE TRIGGER bank_statement_reopens_check BEFORE INSERT ON bank_statement_reopens
BEGIN
  SELECT RAISE(ABORT, 'only a reconciled statement can be re-opened')
  WHERE (SELECT status FROM bank_statements WHERE id = NEW.statement_id) IS NOT 'RECONCILED';
  SELECT RAISE(ABORT, 'reopen record does not match the reconciliation')
  WHERE (SELECT reconciled_at FROM bank_statements WHERE id = NEW.statement_id) IS NOT NEW.was_reconciled_at
     OR (SELECT reopens + 1 FROM bank_statements WHERE id = NEW.statement_id) IS NOT NEW.seq;
END;

-- the single door out of RECONCILED: status back to OPEN, one more reopen, and a matching reopen record already written
DROP TRIGGER bank_statements_final;
CREATE TRIGGER bank_statements_final BEFORE UPDATE ON bank_statements
WHEN OLD.status = 'RECONCILED'
 AND NOT (NEW.status = 'OPEN' AND NEW.reopens = OLD.reopens + 1
          AND EXISTS (SELECT 1 FROM bank_statement_reopens r
                       WHERE r.statement_id = OLD.id AND r.seq = NEW.reopens AND r.was_reconciled_at = OLD.reconciled_at))
BEGIN SELECT RAISE(ABORT, 'a reconciled statement is final'); END;

CREATE TRIGGER bank_statements_reopens_moves BEFORE UPDATE OF reopens ON bank_statements
WHEN NEW.reopens <> OLD.reopens AND NOT (OLD.status = 'RECONCILED' AND NEW.status = 'OPEN')
BEGIN SELECT RAISE(ABORT, 'reopens only changes when a statement is re-opened'); END;

CREATE TRIGGER bank_statements_reopen_latest BEFORE UPDATE OF status ON bank_statements
WHEN OLD.status = 'RECONCILED' AND NEW.status = 'OPEN'
 AND EXISTS (SELECT 1 FROM bank_statements s WHERE s.financial_account_id = OLD.financial_account_id
              AND s.period_start > OLD.period_end AND s.status = 'RECONCILED')
BEGIN SELECT RAISE(ABORT, 'a later statement is reconciled'); END;

CREATE TRIGGER bank_statements_reopen_locked BEFORE UPDATE OF status ON bank_statements
WHEN OLD.status = 'RECONCILED' AND NEW.status = 'OPEN'
 AND EXISTS (SELECT 1 FROM period_locks p WHERE p.unlocked_at IS NULL
              AND p.month >= substr(OLD.period_start, 1, 7) AND p.month <= substr(OLD.period_end, 1, 7))
BEGIN SELECT RAISE(ABORT, 'period is locked'); END;
