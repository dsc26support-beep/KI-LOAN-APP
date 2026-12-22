-- 0008_claim_corrections.sql: claim-correction workflow. Forward-only; seeds nothing.
-- A correction never edits the original claim's submitted values: the borrower files a NEW claim that points at the old one,
-- so the full history is preserved.

-- which parts of the claim the owner asked the borrower to fix (JSON array of names, validated by the application)
ALTER TABLE payment_claims ADD COLUMN correction_fields TEXT;

-- A claim can be corrected/resubmitted at most once (no forked histories), even under concurrent submissions.
CREATE UNIQUE INDEX one_successor_per_claim ON payment_claims(prior_claim_id) WHERE prior_claim_id IS NOT NULL;

-- Authoritative rule: a resubmission must follow a REJECTED or CORRECTION_REQUESTED claim of the SAME loan and borrower.
CREATE TRIGGER claim_resubmission_valid BEFORE INSERT ON payment_claims WHEN NEW.prior_claim_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'resubmission must follow a rejected or correction-requested claim of the same loan and borrower') WHERE NOT EXISTS
  (SELECT 1 FROM payment_claims p WHERE p.id = NEW.prior_claim_id AND p.loan_id = NEW.loan_id AND p.borrower_id = NEW.borrower_id AND p.status IN ('REJECTED','CORRECTION_REQUESTED')); END;

-- A verified claim is final: its status and prior link can never change again.
CREATE TRIGGER verified_claim_final BEFORE UPDATE ON payment_claims WHEN OLD.status = 'VERIFIED'
BEGIN SELECT RAISE(ABORT, 'a verified claim is final'); END;
