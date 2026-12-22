-- 0007_fees.sql: fee definitions, charges and waivers. Forward-only.
-- Seeds ONLY two non-sensitive chart accounts. It seeds NO fee amounts: fee definitions are created per product version
-- by an authorised owner action, and a fee can be charged only while the release gate is open and only if the fee appears in the
-- borrower's ACCEPTED agreement terms. Any amount used in tests is an unverified synthetic fixture.

INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES
  ('acc-1120', '1120', 'Loan fees receivable', 'ASSET', 'DEBIT'),
  ('acc-4100', '4100', 'Fee income', 'INCOME', 'CREDIT');

CREATE TABLE fee_definitions (
  id TEXT PRIMARY KEY,
  product_version_id TEXT NOT NULL REFERENCES product_versions(id),
  fee_type TEXT NOT NULL CHECK (fee_type IN ('LATE_PAYMENT','ADMIN')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (product_version_id, fee_type)
);
CREATE TRIGGER fee_definitions_immutable_u BEFORE UPDATE ON fee_definitions BEGIN SELECT RAISE(ABORT, 'fee definitions are immutable; publish a new product version'); END;
CREATE TRIGGER fee_definitions_immutable_d BEFORE DELETE ON fee_definitions BEGIN SELECT RAISE(ABORT, 'fee definitions are immutable'); END;

-- One charge per (loan, fee type, period): the owner supplies the period key (e.g. the missed due date), so a retry or a second
-- click can never double-charge.
CREATE TABLE fee_charges (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  fee_type TEXT NOT NULL CHECK (fee_type IN ('LATE_PAYMENT','ADMIN')),
  period_key TEXT NOT NULL CHECK (length(trim(period_key)) > 0),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  agreement_id TEXT NOT NULL REFERENCES agreements(id),
  charged_date TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  charged_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (loan_id, fee_type, period_key)
);
CREATE INDEX fee_charges_loan ON fee_charges(loan_id);
CREATE TRIGGER fee_charges_immutable_u BEFORE UPDATE ON fee_charges BEGIN SELECT RAISE(ABORT, 'fee charges are immutable; waive instead'); END;
CREATE TRIGGER fee_charges_immutable_d BEFORE DELETE ON fee_charges BEGIN SELECT RAISE(ABORT, 'fee charges are immutable'); END;
-- a fee can only be charged against an ACCEPTED agreement of the same loan
CREATE TRIGGER fee_charge_needs_accepted_agreement BEFORE INSERT ON fee_charges
BEGIN SELECT RAISE(ABORT, 'fee requires an accepted agreement for this loan') WHERE NOT EXISTS
  (SELECT 1 FROM agreements WHERE id = NEW.agreement_id AND loan_id = NEW.loan_id AND status = 'ACCEPTED'); END;

CREATE TABLE fee_waivers (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  waived_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX fee_waivers_loan ON fee_waivers(loan_id);
CREATE TRIGGER fee_waivers_immutable_u BEFORE UPDATE ON fee_waivers BEGIN SELECT RAISE(ABORT, 'fee waivers are immutable'); END;
CREATE TRIGGER fee_waivers_immutable_d BEFORE DELETE ON fee_waivers BEGIN SELECT RAISE(ABORT, 'fee waivers are immutable'); END;
-- authoritative guard: waivers can never exceed unpaid fees (charged - waived - paid), even under concurrent commands
CREATE TRIGGER fee_waiver_within_due BEFORE INSERT ON fee_waivers
BEGIN SELECT RAISE(ABORT, 'waiver exceeds unpaid fees') WHERE NEW.amount_cents >
  (SELECT COALESCE(SUM(amount_cents),0) FROM fee_charges WHERE loan_id = NEW.loan_id)
  - (SELECT COALESCE(SUM(amount_cents),0) FROM fee_waivers WHERE loan_id = NEW.loan_id)
  - (SELECT COALESCE(SUM(pa.cents),0) FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = NEW.loan_id AND p.status = 'VERIFIED' AND pa.component = 'FEE'); END;
-- Note: reversing a payment that paid fees only RAISES fees due (charged - waived - paid), so no extra guard is needed.
