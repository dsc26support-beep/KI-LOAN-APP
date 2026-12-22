-- 0001_core.sql  (Phase 1 subset of docs/master-spec.md §5; forward-only, SQLite/D1 compatible)
-- NO seed data of any kind: production migrations must not seed candidate rates/fees as active.
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('OWNER','BORROWER')),
  identifier TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','LOCKED','DISABLED')),
  auth_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1
);
-- only one active owner initially
CREATE UNIQUE INDEX one_active_owner ON users(role) WHERE role = 'OWNER' AND status = 'ACTIVE';

CREATE TABLE borrowers (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  full_name TEXT NOT NULL,
  date_of_birth TEXT NOT NULL CHECK (date_of_birth GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  phone_normalized TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED','VERIFIED','RESTRICTED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE compliance_reviews (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL, jurisdiction TEXT NOT NULL, reviewer TEXT NOT NULL,
  review_date TEXT NOT NULL, expiry_date TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL CHECK (length(evidence_sha256) = 64),
  decision TEXT NOT NULL CHECK (decision IN ('APPROVED','REJECTED','PENDING')),
  approved_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE TRIGGER compliance_reviews_immutable BEFORE UPDATE ON compliance_reviews
BEGIN SELECT RAISE(ABORT, 'compliance_reviews are immutable'); END;
CREATE TRIGGER compliance_reviews_nodelete BEFORE DELETE ON compliance_reviews
BEGIN SELECT RAISE(ABORT, 'compliance_reviews are immutable'); END;

CREATE TABLE products (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ACTIVE','RETIRED')),
  created_at TEXT NOT NULL
);

CREATE TABLE product_versions (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 1 CHECK (synthetic IN (0,1)),
  currency TEXT NOT NULL DEFAULT 'AUD' CHECK (currency = 'AUD'),
  duration_unit TEXT CHECK (duration_unit IN ('WEEK','FORTNIGHT','MONTH')),
  min_cents INTEGER NOT NULL CHECK (min_cents > 0),
  max_cents INTEGER NOT NULL CHECK (max_cents >= min_cents),
  grace_days INTEGER NOT NULL DEFAULT 3 CHECK (grace_days >= 0),
  compliance_review_id TEXT REFERENCES compliance_reviews(id),
  holiday_calendar_reviewed INTEGER NOT NULL DEFAULT 0 CHECK (holiday_calendar_reviewed IN (0,1)),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0,1)),
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (product_id, version),
  -- fail closed in the database as well as in the Worker: a non-synthetic version can only be active with
  -- a duration unit, a compliance review and a reviewed holiday calendar.
  CHECK (active = 0 OR synthetic = 1 OR (duration_unit IS NOT NULL AND compliance_review_id IS NOT NULL AND holiday_calendar_reviewed = 1))
);

CREATE TABLE rate_bands (
  id TEXT PRIMARY KEY,
  product_version_id TEXT NOT NULL REFERENCES product_versions(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  start_fortnight INTEGER NOT NULL CHECK (start_fortnight >= 1),
  end_fortnight INTEGER CHECK (end_fortnight IS NULL OR end_fortnight >= start_fortnight),
  rate_bps INTEGER NOT NULL CHECK (rate_bps >= 0),
  UNIQUE (product_version_id, ordinal),
  UNIQUE (product_version_id, start_fortnight)
);

CREATE TABLE applications (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL REFERENCES borrowers(id) ON DELETE RESTRICT,
  product_version_id TEXT NOT NULL REFERENCES product_versions(id) ON DELETE RESTRICT,
  requested_cents INTEGER NOT NULL CHECK (requested_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('DRAFT','SUBMITTED','UNDER_REVIEW','INFO_REQUESTED','APPROVED','REJECTED','WITHDRAWN')),
  client_draft_id TEXT, submitted_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (borrower_id, client_draft_id)
);

-- Separate state dimensions; never one ambiguous status.
CREATE TABLE loans (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL REFERENCES borrowers(id) ON DELETE RESTRICT,
  application_id TEXT NOT NULL UNIQUE REFERENCES applications(id) ON DELETE RESTRICT,
  approved_cap_cents INTEGER NOT NULL CHECK (approved_cap_cents > 0),
  lifecycle_status TEXT NOT NULL DEFAULT 'PENDING_AGREEMENT' CHECK (lifecycle_status IN ('PENDING_AGREEMENT','AWAITING_FUNDING','ACTIVE','CLOSED','CANCELLED')),
  funding_status TEXT NOT NULL DEFAULT 'UNFUNDED' CHECK (funding_status IN ('UNFUNDED','PARTIALLY_FUNDED','FUNDED')),
  credit_status TEXT NOT NULL DEFAULT 'CURRENT' CHECK (credit_status IN ('CURRENT','OVERDUE','RESTRUCTURED','DEFAULT_DECLARED','RECOVERY','WRITTEN_OFF')),
  closure_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (closure_status IN ('OPEN','SETTLED','WRITTEN_OFF_NOT_RELEASED','DEBT_RELEASED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1
);

-- One open commitment per borrower (pending disbursement, active, overdue, restructure, default, unresolved write-off).
-- Concurrent approvals: the second INSERT violates this partial unique index.
CREATE TABLE loan_commitments (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL REFERENCES borrowers(id) ON DELETE RESTRICT,
  loan_id TEXT NOT NULL UNIQUE REFERENCES loans(id) ON DELETE RESTRICT,
  opened_at TEXT NOT NULL,
  released_at TEXT, release_reason TEXT,
  CHECK ((released_at IS NULL) = (release_reason IS NULL))
);
CREATE UNIQUE INDEX one_open_commitment_per_borrower ON loan_commitments(borrower_id) WHERE released_at IS NULL;

CREATE TABLE tranches (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id) ON DELETE RESTRICT,
  approved_cents INTEGER NOT NULL CHECK (approved_cents > 0),
  disbursed_cents INTEGER NOT NULL DEFAULT 0 CHECK (disbursed_cents >= 0 AND disbursed_cents <= approved_cents),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','FAILED','REVERSED')),
  actual_transfer_date TEXT,
  provider TEXT, normalized_reference TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  -- pending/failed transfers never activate principal; verification needs date, provider, reference
  CHECK (status <> 'VERIFIED' OR (disbursed_cents > 0 AND actual_transfer_date IS NOT NULL AND provider IS NOT NULL AND normalized_reference IS NOT NULL AND verified_at IS NOT NULL)),
  CHECK (status IN ('VERIFIED','REVERSED') OR disbursed_cents = 0)
);
-- the same verified transfer cannot back two tranches
CREATE UNIQUE INDEX one_verified_transfer_identity ON tranches(provider, normalized_reference) WHERE status = 'VERIFIED';

-- Cumulative verified disbursement may not exceed the approved cap (cap changes need renewed approval, not an UPDATE here).
CREATE TRIGGER tranche_cap_insert BEFORE INSERT ON tranches WHEN NEW.status = 'VERIFIED'
BEGIN
  SELECT RAISE(ABORT, 'cumulative verified disbursement exceeds approved cap')
  WHERE (SELECT COALESCE(SUM(disbursed_cents),0) FROM tranches WHERE loan_id = NEW.loan_id AND status = 'VERIFIED') + NEW.disbursed_cents
        > (SELECT approved_cap_cents FROM loans WHERE id = NEW.loan_id);
END;
CREATE TRIGGER tranche_cap_update BEFORE UPDATE OF status, disbursed_cents ON tranches WHEN NEW.status = 'VERIFIED'
BEGIN
  SELECT RAISE(ABORT, 'cumulative verified disbursement exceeds approved cap')
  WHERE (SELECT COALESCE(SUM(disbursed_cents),0) FROM tranches WHERE loan_id = NEW.loan_id AND status = 'VERIFIED' AND id <> NEW.id) + NEW.disbursed_cents
        > (SELECT approved_cap_cents FROM loans WHERE id = NEW.loan_id);
END;

-- Double-entry ledger -------------------------------------------------------------------------
CREATE TABLE chart_accounts (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('ASSET','LIABILITY','EQUITY','INCOME','EXPENSE')),
  normal_side TEXT NOT NULL CHECK (normal_side IN ('DEBIT','CREDIT')), active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE journals (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL, source_id TEXT NOT NULL, event_kind TEXT NOT NULL,
  effective_date TEXT NOT NULL, posted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED')),
  reversed_journal_id TEXT REFERENCES journals(id),
  description TEXT NOT NULL,
  UNIQUE (source_type, source_id, event_kind)
);

CREATE TABLE journal_lines (
  id TEXT PRIMARY KEY,
  journal_id TEXT NOT NULL REFERENCES journals(id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL REFERENCES chart_accounts(id) ON DELETE RESTRICT,
  loan_id TEXT REFERENCES loans(id), tranche_id TEXT REFERENCES tranches(id),
  debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  CHECK ((debit_cents > 0) <> (credit_cents > 0))   -- exactly one positive side
);
CREATE INDEX journal_lines_journal ON journal_lines(journal_id);

-- Lines can only be added to DRAFT journals; posting requires balance; posted journals are frozen.
CREATE TRIGGER lines_only_on_draft BEFORE INSERT ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal is not a draft') WHERE (SELECT status FROM journals WHERE id = NEW.journal_id) <> 'DRAFT'; END;
CREATE TRIGGER lines_immutable_u BEFORE UPDATE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER lines_immutable_d BEFORE DELETE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER journal_post_balanced BEFORE UPDATE OF status ON journals WHEN NEW.status = 'POSTED'
BEGIN
  SELECT RAISE(ABORT, 'journal must have lines') WHERE (SELECT COUNT(*) FROM journal_lines WHERE journal_id = NEW.id) < 2;
  SELECT RAISE(ABORT, 'journal is unbalanced')
  WHERE (SELECT COALESCE(SUM(debit_cents),0) FROM journal_lines WHERE journal_id = NEW.id)
     <> (SELECT COALESCE(SUM(credit_cents),0) FROM journal_lines WHERE journal_id = NEW.id);
END;
CREATE TRIGGER journal_frozen BEFORE UPDATE ON journals WHEN OLD.status = 'POSTED'
BEGIN SELECT RAISE(ABORT, 'posted journals are immutable; post a reversal'); END;
CREATE TRIGGER journal_nodelete BEFORE DELETE ON journals BEGIN SELECT RAISE(ABORT, 'journals are never deleted'); END;

-- Audit (append-only hash chain) and idempotency -------------------------------------------------
CREATE TABLE audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE, actor_id TEXT, action TEXT NOT NULL,
  resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  reason TEXT, request_id TEXT, details_json TEXT,
  created_at TEXT NOT NULL, prev_hash TEXT NOT NULL, event_hash TEXT NOT NULL
);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;

CREATE TABLE idempotency_keys (
  principal_id TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, outcome_json TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  PRIMARY KEY (principal_id, operation, key)
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL,
  resource_id TEXT NOT NULL, payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','LEASED','DELIVERED','DEAD')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX outbox_ready ON outbox(state, next_attempt_at);
