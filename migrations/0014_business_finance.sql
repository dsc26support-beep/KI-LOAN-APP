-- 0014_business_finance.sql: owner capital, owner drawings and business expenses. Forward-only. Seeds ONLY chart accounts
-- (no amounts, no rates, no fees). Accountant review of the chart and of how drawings/expenses are treated is required before use.
-- An entry is recorded by the owner AFTER the money moved; the system never moves money. Every entry posts one balanced journal.

INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES
  ('acc-3000', '3000', 'Owner capital', 'EQUITY', 'CREDIT'),
  ('acc-3100', '3100', 'Owner drawings', 'EQUITY', 'DEBIT'),
  ('acc-5200', '5200', 'Bank and transfer fees', 'EXPENSE', 'DEBIT'),
  ('acc-5210', '5210', 'SMS and communications', 'EXPENSE', 'DEBIT'),
  ('acc-5220', '5220', 'Software and hosting', 'EXPENSE', 'DEBIT'),
  ('acc-5230', '5230', 'Professional fees', 'EXPENSE', 'DEBIT'),
  ('acc-5240', '5240', 'Office and travel', 'EXPENSE', 'DEBIT'),
  ('acc-5290', '5290', 'Other expenses', 'EXPENSE', 'DEBIT');

CREATE TABLE business_entries (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('CAPITAL_IN','DRAWING','EXPENSE')),
  entry_date TEXT NOT NULL CHECK (entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  financial_account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  category_account_id TEXT NOT NULL REFERENCES chart_accounts(id),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  payee TEXT CHECK (payee IS NULL OR length(payee) BETWEEN 1 AND 100),
  normalized_reference TEXT,
  evidence_id TEXT REFERENCES attachments(id),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','REVERSED')),
  reversal_journal_id TEXT REFERENCES journals(id),
  reversed_at TEXT,
  reversed_by TEXT REFERENCES users(id),
  reversal_reason TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((status = 'POSTED' AND reversal_journal_id IS NULL) OR (status = 'REVERSED' AND reversal_journal_id IS NOT NULL AND reversal_reason IS NOT NULL))
);
CREATE INDEX business_entries_date ON business_entries(entry_date);
-- the same receipt/transfer reference cannot be recorded twice on one account while the first is still live
CREATE UNIQUE INDEX business_entries_ref_unique ON business_entries(financial_account_id, kind, normalized_reference)
  WHERE normalized_reference IS NOT NULL AND status = 'POSTED';

-- The money facts are frozen; the only allowed change is POSTED -> REVERSED (with its reversal journal); REVERSED is final.
CREATE TRIGGER business_entries_frozen BEFORE UPDATE OF kind, entry_date, amount_cents, financial_account_id, category_account_id,
  description, payee, normalized_reference, evidence_id, journal_id, created_by, created_at ON business_entries
BEGIN SELECT RAISE(ABORT, 'business entries are immutable; reverse instead'); END;
CREATE TRIGGER business_entries_reversed_final BEFORE UPDATE ON business_entries WHEN OLD.status = 'REVERSED'
BEGIN SELECT RAISE(ABORT, 'reversed business entries are final'); END;
CREATE TRIGGER business_entries_nodelete BEFORE DELETE ON business_entries
BEGIN SELECT RAISE(ABORT, 'business entries are never deleted'); END;
