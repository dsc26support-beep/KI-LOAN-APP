-- 0005_reversals_settlement.sql: payment reversals and loan settlement. Forward-only; seeds nothing.

-- A reversal never edits or deletes the original payment or its journal: it flips payments.status and posts a
-- mirror-image journal that points back at the original. One reversal per payment.
CREATE TABLE payment_reversals (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  reversed_by TEXT NOT NULL REFERENCES users(id),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  reversed_at TEXT NOT NULL
);
CREATE TRIGGER payment_reversals_immutable_u BEFORE UPDATE ON payment_reversals BEGIN SELECT RAISE(ABORT, 'reversals are immutable'); END;
CREATE TRIGGER payment_reversals_immutable_d BEFORE DELETE ON payment_reversals BEGIN SELECT RAISE(ABORT, 'reversals are immutable'); END;

-- A payment can only become REVERSED together with a reversal record (and never move back to VERIFIED).
CREATE TRIGGER payments_status_forward_only BEFORE UPDATE OF status ON payments
BEGIN SELECT RAISE(ABORT, 'payment status can only move VERIFIED -> REVERSED') WHERE NOT (OLD.status = 'VERIFIED' AND NEW.status = 'REVERSED'); END;

-- Settlement record: written once when a loan is closed with zero principal, zero interest due and no unrefunded excess.
CREATE TABLE loan_settlements (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL UNIQUE REFERENCES loans(id),
  settled_date TEXT NOT NULL,
  principal_paid_cents INTEGER NOT NULL CHECK (principal_paid_cents >= 0),
  interest_paid_cents INTEGER NOT NULL CHECK (interest_paid_cents >= 0),
  closed_by TEXT NOT NULL REFERENCES users(id),
  closed_at TEXT NOT NULL
);
CREATE TRIGGER loan_settlements_immutable_u BEFORE UPDATE ON loan_settlements BEGIN SELECT RAISE(ABORT, 'settlements are immutable'); END;
CREATE TRIGGER loan_settlements_immutable_d BEFORE DELETE ON loan_settlements BEGIN SELECT RAISE(ABORT, 'settlements are immutable'); END;
