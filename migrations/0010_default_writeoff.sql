-- 0010_default_writeoff.sql: default declaration, write-off, post-write-off recoveries and debt release. Forward-only.
-- Seeds two non-sensitive chart accounts only. The posting policy (bad-debt expense vs. reversing income) is an ACCOUNTANT DECISION
-- that has not been made; this is the engineering default and is documented as unverified.

INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES
  ('acc-5100', '5100', 'Bad debt expense', 'EXPENSE', 'DEBIT'),
  ('acc-4200', '4200', 'Bad debt recoveries', 'INCOME', 'CREDIT');

-- Append-only history of credit-status changes (who, why, on what basis).
CREATE TABLE loan_status_events (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('OVERDUE_INSTALMENT','OWNER_DETERMINATION','REVOKED','RECOVERY_STARTED','WRITTEN_OFF')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX loan_status_events_loan ON loan_status_events(loan_id, created_at);
CREATE TRIGGER loan_status_events_immutable_u BEFORE UPDATE ON loan_status_events BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;
CREATE TRIGGER loan_status_events_immutable_d BEFORE DELETE ON loan_status_events BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;

-- One write-off per loan. The amounts are exactly what was outstanding (posted interest and fees only; unposted accrual is never
-- recognised). Balances are derived: written-off amounts are subtracted from principal / interest due / fees due.
CREATE TABLE writeoffs (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL UNIQUE REFERENCES loans(id),
  principal_cents INTEGER NOT NULL CHECK (principal_cents >= 0),
  interest_cents INTEGER NOT NULL CHECK (interest_cents >= 0),
  fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 10),
  written_off_date TEXT NOT NULL,
  journal_id TEXT NOT NULL REFERENCES journals(id),
  written_off_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (principal_cents + interest_cents + fee_cents > 0)
);
CREATE TRIGGER writeoffs_immutable_u BEFORE UPDATE ON writeoffs BEGIN SELECT RAISE(ABORT, 'write-offs are immutable'); END;
CREATE TRIGGER writeoffs_immutable_d BEFORE DELETE ON writeoffs BEGIN SELECT RAISE(ABORT, 'write-offs are immutable'); END;

CREATE TABLE writeoff_principal (
  writeoff_id TEXT NOT NULL REFERENCES writeoffs(id),
  tranche_id TEXT NOT NULL REFERENCES tranches(id),
  cents INTEGER NOT NULL CHECK (cents > 0),
  PRIMARY KEY (writeoff_id, tranche_id)
);
CREATE TRIGGER writeoff_principal_immutable_u BEFORE UPDATE ON writeoff_principal BEGIN SELECT RAISE(ABORT, 'write-offs are immutable'); END;
CREATE TRIGGER writeoff_principal_immutable_d BEFORE DELETE ON writeoff_principal BEGIN SELECT RAISE(ABORT, 'write-offs are immutable'); END;

-- Cash received AFTER write-off. It is recovery income, never a payment: it is not allocated to principal and cannot be reversed here.
CREATE TABLE recoveries (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  received_date TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  provider TEXT NOT NULL,
  normalized_reference TEXT NOT NULL CHECK (length(normalized_reference) > 0),
  evidence_id TEXT NOT NULL REFERENCES attachments(id),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  recorded_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (provider, account_id, normalized_reference)
);
CREATE INDEX recoveries_loan ON recoveries(loan_id);
CREATE TRIGGER recoveries_immutable_u BEFORE UPDATE ON recoveries BEGIN SELECT RAISE(ABORT, 'recoveries are immutable'); END;
CREATE TRIGGER recoveries_immutable_d BEFORE DELETE ON recoveries BEGIN SELECT RAISE(ABORT, 'recoveries are immutable'); END;
CREATE TRIGGER recovery_needs_written_off_loan BEFORE INSERT ON recoveries
BEGIN SELECT RAISE(ABORT, 'recovery requires a written-off loan whose debt is not released') WHERE NOT EXISTS
  (SELECT 1 FROM loans WHERE id = NEW.loan_id AND closure_status = 'WRITTEN_OFF_NOT_RELEASED'); END;
-- authoritative guard: total recovered can never exceed what was written off
CREATE TRIGGER recovery_within_written_off BEFORE INSERT ON recoveries
BEGIN SELECT RAISE(ABORT, 'recovery exceeds the written-off amount') WHERE NEW.amount_cents >
  (SELECT COALESCE(SUM(principal_cents + interest_cents + fee_cents),0) FROM writeoffs WHERE loan_id = NEW.loan_id)
  - (SELECT COALESCE(SUM(amount_cents),0) FROM recoveries WHERE loan_id = NEW.loan_id); END;

-- Loan state guards (authoritative, on top of the command checks).
CREATE TRIGGER loan_writeoff_status_final BEFORE UPDATE OF credit_status ON loans
WHEN OLD.credit_status = 'WRITTEN_OFF' AND NEW.credit_status <> 'WRITTEN_OFF'
BEGIN SELECT RAISE(ABORT, 'a written-off loan cannot return to another credit status'); END;
CREATE TRIGGER loan_closure_final BEFORE UPDATE OF closure_status ON loans
WHEN OLD.closure_status IN ('SETTLED','DEBT_RELEASED') AND NEW.closure_status <> OLD.closure_status
BEGIN SELECT RAISE(ABORT, 'settled or released loans are final'); END;
CREATE TRIGGER loan_writeoff_needs_record_c BEFORE UPDATE OF credit_status ON loans
WHEN NEW.credit_status = 'WRITTEN_OFF' AND NOT EXISTS (SELECT 1 FROM writeoffs WHERE loan_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'write-off record required'); END;
CREATE TRIGGER loan_writeoff_needs_record_k BEFORE UPDATE OF closure_status ON loans
WHEN NEW.closure_status IN ('WRITTEN_OFF_NOT_RELEASED','DEBT_RELEASED') AND NOT EXISTS (SELECT 1 FROM writeoffs WHERE loan_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'write-off record required'); END;
