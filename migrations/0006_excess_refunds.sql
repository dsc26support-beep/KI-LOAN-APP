-- 0006_excess_refunds.sql: refunds of borrower excess credit (overpayments). Forward-only; seeds nothing.
-- The system never moves money: a refund row records a transfer the owner has made and evidenced.

CREATE TABLE excess_refunds (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  refunded_date TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  provider TEXT NOT NULL,
  normalized_reference TEXT NOT NULL CHECK (length(normalized_reference) > 0),
  evidence_id TEXT NOT NULL REFERENCES attachments(id),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  refunded_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX excess_refunds_loan ON excess_refunds(loan_id);
-- the same outgoing transfer can be recorded once
CREATE UNIQUE INDEX one_refund_per_transfer ON excess_refunds(provider, account_id, normalized_reference);
CREATE TRIGGER excess_refunds_immutable_u BEFORE UPDATE ON excess_refunds BEGIN SELECT RAISE(ABORT, 'refunds are immutable'); END;
CREATE TRIGGER excess_refunds_immutable_d BEFORE DELETE ON excess_refunds BEGIN SELECT RAISE(ABORT, 'refunds are immutable'); END;

-- Authoritative balance guard: refunds can never exceed the excess credit held (verified excess allocations less earlier refunds),
-- even under concurrent commands.
CREATE TRIGGER excess_refund_within_balance BEFORE INSERT ON excess_refunds
BEGIN SELECT RAISE(ABORT, 'refund exceeds excess credit held') WHERE NEW.amount_cents >
  (SELECT COALESCE(SUM(pa.cents),0) FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = NEW.loan_id AND p.status = 'VERIFIED' AND pa.component = 'EXCESS')
  - (SELECT COALESCE(SUM(amount_cents),0) FROM excess_refunds WHERE loan_id = NEW.loan_id); END;

-- A payment whose excess has already been refunded cannot then be reversed (would drive the held balance negative).
CREATE TRIGGER payment_reversal_keeps_excess_nonnegative BEFORE UPDATE OF status ON payments WHEN NEW.status = 'REVERSED'
BEGIN SELECT RAISE(ABORT, 'excess from this payment was already refunded') WHERE
  (SELECT COALESCE(SUM(pa.cents),0) FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = OLD.loan_id AND p.status = 'VERIFIED' AND pa.component = 'EXCESS')
  - (SELECT COALESCE(SUM(cents),0) FROM payment_allocations WHERE payment_id = OLD.id AND component = 'EXCESS')
  < (SELECT COALESCE(SUM(amount_cents),0) FROM excess_refunds WHERE loan_id = OLD.loan_id); END;
