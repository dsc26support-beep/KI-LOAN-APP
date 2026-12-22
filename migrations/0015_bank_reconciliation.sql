-- 0015_bank_reconciliation.sql: owner-imported bank statements matched to ledger lines. Forward-only; seeds nothing.
-- There is NO bank connection: the owner pastes/uploads statement text. Statement lines are immutable facts; a match links one
-- statement line to ONE journal line on the financial account's ledger account (same signed amount). Matches are never deleted;
-- an unmatch is recorded with a reason. A RECONCILED statement and its matches are final.

CREATE TABLE bank_statements (
  id TEXT PRIMARY KEY,
  financial_account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  period_start TEXT NOT NULL CHECK (period_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_end TEXT NOT NULL CHECK (period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  opening_cents INTEGER NOT NULL,
  closing_cents INTEGER NOT NULL,
  line_count INTEGER NOT NULL CHECK (line_count BETWEEN 1 AND 2000),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RECONCILED')),
  imported_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  reconciled_at TEXT,
  reconciled_by TEXT REFERENCES users(id),
  CHECK (period_start <= period_end),
  CHECK ((status = 'OPEN' AND reconciled_at IS NULL AND reconciled_by IS NULL) OR (status = 'RECONCILED' AND reconciled_at IS NOT NULL AND reconciled_by IS NOT NULL)),
  UNIQUE (financial_account_id, fingerprint)
);
CREATE INDEX bank_statements_account ON bank_statements(financial_account_id, period_start);

CREATE TABLE bank_statement_lines (
  id TEXT PRIMARY KEY,
  statement_id TEXT NOT NULL REFERENCES bank_statements(id),
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  txn_date TEXT NOT NULL CHECK (txn_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),  -- signed: positive = money in
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  normalized_reference TEXT,
  UNIQUE (statement_id, line_no)
);

CREATE TABLE bank_matches (
  id TEXT PRIMARY KEY,
  statement_line_id TEXT NOT NULL REFERENCES bank_statement_lines(id),
  journal_line_id TEXT NOT NULL REFERENCES journal_lines(id),
  method TEXT NOT NULL CHECK (method IN ('AUTO','MANUAL','BOOKED')),
  matched_by TEXT NOT NULL REFERENCES users(id),
  matched_at TEXT NOT NULL,
  unmatched_at TEXT,
  unmatched_by TEXT REFERENCES users(id),
  unmatch_reason TEXT,
  CHECK ((unmatched_at IS NULL AND unmatched_by IS NULL AND unmatch_reason IS NULL)
      OR (unmatched_at IS NOT NULL AND unmatched_by IS NOT NULL AND unmatch_reason IS NOT NULL))
);
-- one live match per statement line and per ledger line
CREATE UNIQUE INDEX bank_matches_line_live ON bank_matches(statement_line_id) WHERE unmatched_at IS NULL;
CREATE UNIQUE INDEX bank_matches_journal_live ON bank_matches(journal_line_id) WHERE unmatched_at IS NULL;

-- ---- statements: identity frozen; OPEN -> RECONCILED only, and only when every line has a live match; RECONCILED is final
CREATE TRIGGER bank_statements_frozen BEFORE UPDATE OF id, financial_account_id, period_start, period_end, opening_cents,
  closing_cents, line_count, fingerprint, imported_by, created_at ON bank_statements
BEGIN SELECT RAISE(ABORT, 'bank statements are immutable'); END;
CREATE TRIGGER bank_statements_final BEFORE UPDATE ON bank_statements WHEN OLD.status = 'RECONCILED'
BEGIN SELECT RAISE(ABORT, 'a reconciled statement is final'); END;
CREATE TRIGGER bank_statements_reconcile_gate BEFORE UPDATE OF status ON bank_statements WHEN NEW.status = 'RECONCILED'
BEGIN
  SELECT RAISE(ABORT, 'every statement line must be matched')
  WHERE EXISTS (SELECT 1 FROM bank_statement_lines l WHERE l.statement_id = NEW.id
                AND NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = l.id AND m.unmatched_at IS NULL));
END;
CREATE TRIGGER bank_statements_no_overlap BEFORE INSERT ON bank_statements
BEGIN
  SELECT RAISE(ABORT, 'statement period overlaps an existing statement')
  WHERE EXISTS (SELECT 1 FROM bank_statements s WHERE s.financial_account_id = NEW.financial_account_id
                AND s.period_start <= NEW.period_end AND s.period_end >= NEW.period_start);
END;
CREATE TRIGGER bank_statements_nodelete BEFORE DELETE ON bank_statements
BEGIN SELECT RAISE(ABORT, 'bank statements are never deleted'); END;

-- ---- statement lines: written once with their statement
CREATE TRIGGER bank_statement_lines_open BEFORE INSERT ON bank_statement_lines
BEGIN
  SELECT RAISE(ABORT, 'statement is not open')
  WHERE (SELECT status FROM bank_statements WHERE id = NEW.statement_id) IS NOT 'OPEN';
END;
CREATE TRIGGER bank_statement_lines_frozen BEFORE UPDATE ON bank_statement_lines
BEGIN SELECT RAISE(ABORT, 'bank statement lines are immutable'); END;
CREATE TRIGGER bank_statement_lines_nodelete BEFORE DELETE ON bank_statement_lines
BEGIN SELECT RAISE(ABORT, 'bank statement lines are never deleted'); END;

-- ---- matches: the database itself refuses a match that does not agree with the ledger
CREATE TRIGGER bank_matches_check BEFORE INSERT ON bank_matches
BEGIN
  SELECT RAISE(ABORT, 'statement is not open')
  WHERE (SELECT s.status FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id WHERE l.id = NEW.statement_line_id) IS NOT 'OPEN';
  SELECT RAISE(ABORT, 'amount does not agree with the ledger line')
  WHERE (SELECT l.amount_cents FROM bank_statement_lines l WHERE l.id = NEW.statement_line_id)
     IS NOT (SELECT jl.debit_cents - jl.credit_cents FROM journal_lines jl WHERE jl.id = NEW.journal_line_id);
  SELECT RAISE(ABORT, 'ledger line is not on this account')
  WHERE (SELECT jl.account_id FROM journal_lines jl WHERE jl.id = NEW.journal_line_id)
     IS NOT (SELECT f.ledger_account_id FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
             JOIN financial_accounts f ON f.id = s.financial_account_id WHERE l.id = NEW.statement_line_id);
  SELECT RAISE(ABORT, 'journal is not posted')
  WHERE (SELECT j.status FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id WHERE jl.id = NEW.journal_line_id) IS NOT 'POSTED';
END;
CREATE TRIGGER bank_matches_frozen BEFORE UPDATE OF id, statement_line_id, journal_line_id, method, matched_by, matched_at ON bank_matches
BEGIN SELECT RAISE(ABORT, 'bank matches are immutable; unmatch instead'); END;
CREATE TRIGGER bank_matches_unmatched_final BEFORE UPDATE ON bank_matches WHEN OLD.unmatched_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'an unmatched record is final'); END;
CREATE TRIGGER bank_matches_statement_open BEFORE UPDATE ON bank_matches
BEGIN
  SELECT RAISE(ABORT, 'statement is not open')
  WHERE (SELECT s.status FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id WHERE l.id = OLD.statement_line_id) IS NOT 'OPEN';
END;
CREATE TRIGGER bank_matches_nodelete BEFORE DELETE ON bank_matches
BEGIN SELECT RAISE(ABORT, 'bank matches are never deleted'); END;
