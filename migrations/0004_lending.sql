-- 0004_lending.sql: Phase 3 lending slice. Forward-only. Seeds ONLY the non-sensitive chart of accounts (no rates, fees,
-- products, users or accounts). Accountant review of the chart/posting policy is required before use.

INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES
  ('acc-1000', '1000', 'Bank and mobile accounts', 'ASSET', 'DEBIT'),
  ('acc-1100', '1100', 'Loan principal receivable', 'ASSET', 'DEBIT'),
  ('acc-1110', '1110', 'Loan interest receivable', 'ASSET', 'DEBIT'),
  ('acc-2100', '2100', 'Borrower excess payable', 'LIABILITY', 'CREDIT'),
  ('acc-4000', '4000', 'Interest income', 'INCOME', 'CREDIT');

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','application/pdf')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  -- fail closed: only CLEAN evidence can back a claim, tranche or payment
  scan_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (scan_status IN ('PENDING','CLEAN','INFECTED','FAILED')),
  uploader_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE financial_accounts (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('BANK','MOBILE')),
  masked_identifier TEXT,
  ledger_account_id TEXT NOT NULL REFERENCES chart_accounts(id),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),
  created_at TEXT NOT NULL
);

ALTER TABLE loans ADD COLUMN current_agreement_id TEXT;
ALTER TABLE tranches ADD COLUMN source_account_id TEXT REFERENCES financial_accounts(id);
ALTER TABLE tranches ADD COLUMN evidence_id TEXT REFERENCES attachments(id);
ALTER TABLE tranches ADD COLUMN journal_id TEXT REFERENCES journals(id);

CREATE TABLE agreements (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  canonical_terms_json TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  status TEXT NOT NULL DEFAULT 'PRESENTED' CHECK (status IN ('PRESENTED','ACCEPTED','SUPERSEDED')),
  presented_at TEXT NOT NULL,
  UNIQUE (loan_id, version)
);
-- terms and hash can never change; only status may move PRESENTED -> ACCEPTED/SUPERSEDED
CREATE TRIGGER agreements_terms_frozen BEFORE UPDATE OF canonical_terms_json, sha256, loan_id, version ON agreements
BEGIN SELECT RAISE(ABORT, 'agreement terms are immutable'); END;
CREATE TRIGGER agreements_accepted_frozen BEFORE UPDATE OF status ON agreements WHEN OLD.status = 'ACCEPTED' AND NEW.status = 'PRESENTED'
BEGIN SELECT RAISE(ABORT, 'accepted agreements cannot be reopened'); END;
CREATE TRIGGER agreements_nodelete BEFORE DELETE ON agreements BEGIN SELECT RAISE(ABORT, 'agreements are never deleted'); END;

CREATE TABLE agreement_acceptances (
  id TEXT PRIMARY KEY,
  agreement_id TEXT NOT NULL UNIQUE REFERENCES agreements(id) ON DELETE RESTRICT,
  borrower_id TEXT NOT NULL REFERENCES borrowers(id),
  method TEXT NOT NULL CHECK (method IN ('DIGITAL_OTP','PAPER')),
  exact_terms_hash TEXT NOT NULL CHECK (length(exact_terms_hash) = 64),
  otp_challenge_id TEXT REFERENCES auth_challenges(id),
  signed_attachment_id TEXT REFERENCES attachments(id),
  signed_at TEXT NOT NULL,
  CHECK ((method = 'DIGITAL_OTP' AND otp_challenge_id IS NOT NULL) OR (method = 'PAPER' AND signed_attachment_id IS NOT NULL))
);
CREATE TRIGGER acceptances_immutable_u BEFORE UPDATE ON agreement_acceptances BEGIN SELECT RAISE(ABORT, 'acceptances are immutable'); END;
CREATE TRIGGER acceptances_immutable_d BEFORE DELETE ON agreement_acceptances BEGIN SELECT RAISE(ABORT, 'acceptances are immutable'); END;
-- the acceptance hash must equal the agreement's own hash (no accepting a different version's text)
CREATE TRIGGER acceptance_hash_matches BEFORE INSERT ON agreement_acceptances
BEGIN SELECT RAISE(ABORT, 'acceptance hash does not match agreement') WHERE NEW.exact_terms_hash <> (SELECT sha256 FROM agreements WHERE id = NEW.agreement_id); END;

CREATE TABLE payment_claims (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL REFERENCES borrowers(id),
  loan_id TEXT NOT NULL REFERENCES loans(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  transfer_date TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  original_reference TEXT NOT NULL CHECK (length(original_reference) > 0),
  normalized_reference TEXT NOT NULL CHECK (length(normalized_reference) > 0),
  sender_name TEXT,
  evidence_id TEXT NOT NULL REFERENCES attachments(id),   -- claims cannot exist without evidence
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','CORRECTION_REQUESTED','REJECTED','VERIFIED')),
  prior_claim_id TEXT REFERENCES payment_claims(id),
  rejection_reason TEXT,
  submitted_at TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1,
  CHECK (status NOT IN ('REJECTED','CORRECTION_REQUESTED') OR length(COALESCE(rejection_reason,'')) > 0)
);
CREATE INDEX payment_claims_loan ON payment_claims(loan_id, status);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  claim_id TEXT UNIQUE REFERENCES payment_claims(id),
  actual_received_date TEXT NOT NULL,
  effective_date TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  account_id TEXT NOT NULL REFERENCES financial_accounts(id),
  provider TEXT NOT NULL,
  normalized_reference TEXT NOT NULL CHECK (length(normalized_reference) > 0),
  evidence_id TEXT REFERENCES attachments(id),
  verification_method TEXT NOT NULL CHECK (verification_method IN ('BANK_STATEMENT','MOBILE_RECEIPT_AND_FUNDS_CHECK','OWNER_ENTRY_WITH_EVIDENCE')),
  status TEXT NOT NULL DEFAULT 'VERIFIED' CHECK (status IN ('VERIFIED','REVERSED')),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  receipt_no TEXT NOT NULL UNIQUE,
  verified_by TEXT NOT NULL REFERENCES users(id),
  receipt_json TEXT NOT NULL
);
-- the same cleared transfer can be credited once. Corrections reuse the reference on a NEW claim, which is fine
-- because only VERIFIED payments are constrained.
CREATE UNIQUE INDEX one_verified_credit_per_transfer ON payments(provider, account_id, normalized_reference) WHERE status = 'VERIFIED';
CREATE INDEX payments_loan ON payments(loan_id, effective_date);

CREATE TABLE payment_allocations (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  component TEXT NOT NULL CHECK (component IN ('INTEREST','PRINCIPAL','FEE','EXCESS')),
  tranche_id TEXT REFERENCES tranches(id),
  cents INTEGER NOT NULL CHECK (cents > 0),
  CHECK (component <> 'PRINCIPAL' OR tranche_id IS NOT NULL)
);
CREATE INDEX payment_allocations_payment ON payment_allocations(payment_id);
CREATE INDEX payment_allocations_tranche ON payment_allocations(tranche_id, component);
CREATE TRIGGER payments_frozen BEFORE UPDATE OF amount_cents, effective_date, loan_id, journal_id ON payments
BEGIN SELECT RAISE(ABORT, 'payments are immutable; post a reversal'); END;
CREATE TRIGGER payments_nodelete BEFORE DELETE ON payments BEGIN SELECT RAISE(ABORT, 'payments are never deleted'); END;
CREATE TRIGGER allocations_immutable_u BEFORE UPDATE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'allocations are immutable'); END;
CREATE TRIGGER allocations_immutable_d BEFORE DELETE ON payment_allocations BEGIN SELECT RAISE(ABORT, 'allocations are immutable'); END;

-- cumulative interest is posted in increments; UNIQUE(tranche, through_date) blocks double accrual for a date
CREATE TABLE accrual_events (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  tranche_id TEXT NOT NULL REFERENCES tranches(id),
  through_date TEXT NOT NULL,
  cumulative_cents INTEGER NOT NULL CHECK (cumulative_cents > 0),
  posted_cents INTEGER NOT NULL CHECK (posted_cents > 0),
  rate_plan_version TEXT NOT NULL,
  journal_id TEXT NOT NULL REFERENCES journals(id),
  created_at TEXT NOT NULL,
  UNIQUE (tranche_id, through_date)
);
CREATE TRIGGER accruals_immutable_u BEFORE UPDATE ON accrual_events BEGIN SELECT RAISE(ABORT, 'accrual events are immutable'); END;
CREATE TRIGGER accruals_immutable_d BEFORE DELETE ON accrual_events BEGIN SELECT RAISE(ABORT, 'accrual events are immutable'); END;
