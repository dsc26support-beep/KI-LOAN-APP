-- 0018_financial_accounts.sql: owner management of bank and mobile-money accounts. Forward-only; seeds nothing.
-- Each account the owner adds gets its OWN ledger account (asset, debit-normal) so its statements reconcile on their own.
-- Defence in depth: the database refuses what the command layer already refuses.

ALTER TABLE financial_accounts ADD COLUMN closed_at TEXT;
ALTER TABLE financial_accounts ADD COLUMN closed_by TEXT REFERENCES users(id);
ALTER TABLE financial_accounts ADD COLUMN close_reason TEXT;

-- one live account per label (case-insensitive) so the owner cannot confuse two accounts
CREATE UNIQUE INDEX financial_accounts_label_live ON financial_accounts(lower(label)) WHERE status = 'ACTIVE';

-- the ledger account must be an asset with a debit normal side
CREATE TRIGGER financial_accounts_ledger_kind BEFORE INSERT ON financial_accounts
WHEN NOT EXISTS (SELECT 1 FROM chart_accounts a WHERE a.id = NEW.ledger_account_id AND a.type = 'ASSET' AND a.normal_side = 'DEBIT')
BEGIN SELECT RAISE(ABORT, 'a financial account needs an asset ledger account'); END;

-- never store a full account or card number: at most four digits in a row
CREATE TRIGGER financial_accounts_mask_insert BEFORE INSERT ON financial_accounts
WHEN NEW.masked_identifier IS NOT NULL AND NEW.masked_identifier GLOB '*[0-9][0-9][0-9][0-9][0-9]*'
BEGIN SELECT RAISE(ABORT, 'masked identifier may show at most four digits in a row'); END;
CREATE TRIGGER financial_accounts_mask_update BEFORE UPDATE OF masked_identifier ON financial_accounts
WHEN NEW.masked_identifier IS NOT NULL AND NEW.masked_identifier GLOB '*[0-9][0-9][0-9][0-9][0-9]*'
BEGIN SELECT RAISE(ABORT, 'masked identifier may show at most four digits in a row'); END;

CREATE TRIGGER financial_accounts_frozen BEFORE UPDATE OF id, account_type, ledger_account_id, created_at ON financial_accounts
BEGIN SELECT RAISE(ABORT, 'financial account identity is immutable'); END;
CREATE TRIGGER financial_accounts_closed_final BEFORE UPDATE ON financial_accounts WHEN OLD.status = 'CLOSED'
BEGIN SELECT RAISE(ABORT, 'a closed financial account is final'); END;
CREATE TRIGGER financial_accounts_nodelete BEFORE DELETE ON financial_accounts
BEGIN SELECT RAISE(ABORT, 'financial accounts are never deleted'); END;

-- closing needs an audit trail and an empty, fully reconciled account
CREATE TRIGGER financial_accounts_close_record BEFORE UPDATE OF status ON financial_accounts
WHEN NEW.status = 'CLOSED' AND (NEW.closed_at IS NULL OR NEW.closed_by IS NULL OR NEW.close_reason IS NULL)
BEGIN SELECT RAISE(ABORT, 'closing needs a time, a user and a reason'); END;
CREATE TRIGGER financial_accounts_close_statements BEFORE UPDATE OF status ON financial_accounts
WHEN NEW.status = 'CLOSED' AND EXISTS (SELECT 1 FROM bank_statements s WHERE s.financial_account_id = OLD.id AND s.status = 'OPEN')
BEGIN SELECT RAISE(ABORT, 'account has an unreconciled statement'); END;
CREATE TRIGGER financial_accounts_close_balance BEFORE UPDATE OF status ON financial_accounts
WHEN NEW.status = 'CLOSED'
 AND NOT EXISTS (SELECT 1 FROM financial_accounts o WHERE o.ledger_account_id = OLD.ledger_account_id AND o.id <> OLD.id AND o.status = 'ACTIVE')
 AND (SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM journal_lines l JOIN journals j ON j.id = l.journal_id
        WHERE l.account_id = OLD.ledger_account_id AND j.status = 'POSTED') <> 0
BEGIN SELECT RAISE(ABORT, 'account balance is not zero'); END;
