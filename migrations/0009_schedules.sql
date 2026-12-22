-- 0009_schedules.sql: holiday calendar, versioned repayment schedules and dated instalments. Forward-only; seeds NOTHING
-- (no holidays, no schedules). Holidays are entered by the owner; the calendar must be reviewed before any real use.

CREATE TABLE holidays (
  date TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
-- Schedules snapshot their dates when created, so calendar edits never move an existing borrower's due dates.
CREATE TRIGGER holidays_immutable_u BEFORE UPDATE ON holidays BEGIN SELECT RAISE(ABORT, 'holidays are immutable'); END;
CREATE TRIGGER holidays_immutable_d BEFORE DELETE ON holidays BEGIN SELECT RAISE(ABORT, 'holidays are immutable'); END;

CREATE TABLE repayment_schedules (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('EQUAL_PRINCIPAL','CUSTOM')),
  principal_cents INTEGER NOT NULL CHECK (principal_cents > 0),   -- principal outstanding when the schedule was made
  disbursed_cents INTEGER NOT NULL CHECK (disbursed_cents > 0),   -- total verified disbursed then (detects later tranches)
  grace_days INTEGER NOT NULL CHECK (grace_days >= 0),
  -- only principal repaid by payments AFTER this point counts toward this schedule's instalments
  baseline_payment_rowid INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUPERSEDED','CANCELLED')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (loan_id, version)
);
CREATE UNIQUE INDEX one_active_schedule_per_loan ON repayment_schedules(loan_id) WHERE status = 'ACTIVE';
-- everything is frozen except ACTIVE -> SUPERSEDED/CANCELLED
CREATE TRIGGER schedules_terms_frozen BEFORE UPDATE OF loan_id, version, kind, principal_cents, disbursed_cents, grace_days, baseline_payment_rowid, created_by, created_at ON repayment_schedules
BEGIN SELECT RAISE(ABORT, 'schedule terms are immutable; create a new version'); END;
CREATE TRIGGER schedules_status_forward BEFORE UPDATE OF status ON repayment_schedules WHEN OLD.status <> 'ACTIVE'
BEGIN SELECT RAISE(ABORT, 'only an ACTIVE schedule can be superseded or cancelled'); END;
CREATE TRIGGER schedules_nodelete BEFORE DELETE ON repayment_schedules BEGIN SELECT RAISE(ABORT, 'schedules are never deleted'); END;

CREATE TABLE instalments (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES repayment_schedules(id),
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  nominal_date TEXT NOT NULL,
  due_date TEXT NOT NULL,               -- business-day adjusted
  grace_end TEXT NOT NULL,
  principal_cents INTEGER NOT NULL CHECK (principal_cents > 0),
  -- adjusted dates of consecutive instalments coincided; the owner must be told, never silently merged
  collides_with_previous INTEGER NOT NULL DEFAULT 0 CHECK (collides_with_previous IN (0,1)),
  UNIQUE (schedule_id, sequence),
  CHECK (grace_end >= due_date)
);
CREATE TRIGGER instalments_immutable_u BEFORE UPDATE ON instalments BEGIN SELECT RAISE(ABORT, 'instalments are immutable; create a new schedule version'); END;
CREATE TRIGGER instalments_immutable_d BEFORE DELETE ON instalments BEGIN SELECT RAISE(ABORT, 'instalments are immutable'); END;
-- instalments can only be added to an ACTIVE schedule (i.e. while it is being created)
CREATE TRIGGER instalments_only_on_active BEFORE INSERT ON instalments
BEGIN SELECT RAISE(ABORT, 'schedule is not active') WHERE (SELECT status FROM repayment_schedules WHERE id = NEW.schedule_id) <> 'ACTIVE'; END;
