-- Recording a legal check of a product's terms, and confirming the public holidays of a year. Both only ADD records: nothing here turns
-- real lending on (that switch is outside the app), and no check or confirmation is seeded.
-- A check belongs to one exact version of a product's terms. The newest check of a version is the one that counts; older ones stay.
ALTER TABLE compliance_reviews ADD COLUMN product_version_id TEXT REFERENCES product_versions(id);
ALTER TABLE compliance_reviews ADD COLUMN reviewer_role TEXT;
ALTER TABLE compliance_reviews ADD COLUMN evidence_name TEXT;
ALTER TABLE compliance_reviews ADD COLUMN terms_sha256 TEXT;
ALTER TABLE compliance_reviews ADD COLUMN notes TEXT;
CREATE INDEX compliance_reviews_version ON compliance_reviews(product_version_id);

-- a version can only point at a check of itself
CREATE TRIGGER product_versions_own_review BEFORE UPDATE OF compliance_review_id ON product_versions
WHEN NOT EXISTS (SELECT 1 FROM compliance_reviews WHERE id = NEW.compliance_review_id AND product_version_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'the review is not of these terms'); END;

-- what was checked cannot be added to afterwards
CREATE TRIGGER rate_bands_before_review BEFORE INSERT ON rate_bands WHEN EXISTS (SELECT 1 FROM compliance_reviews WHERE product_version_id = NEW.product_version_id)
BEGIN SELECT RAISE(ABORT, 'these terms have been legally checked; make a new version'); END;
CREATE TRIGGER fee_definitions_before_review BEFORE INSERT ON fee_definitions WHEN EXISTS (SELECT 1 FROM compliance_reviews WHERE product_version_id = NEW.product_version_id)
BEGIN SELECT RAISE(ABORT, 'these terms have been legally checked; make a new version'); END;

-- Holidays are only ever added, so the number of them in a year says whether the list is still the one that was confirmed.
-- This replaces product_versions.holiday_calendar_reviewed, which the release gate no longer reads.
CREATE TABLE holiday_confirmations (
  id TEXT PRIMARY KEY,
  year TEXT NOT NULL CHECK (year GLOB '[0-9][0-9][0-9][0-9]'),
  holiday_count INTEGER NOT NULL CHECK (holiday_count > 0),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  confirmed_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX holiday_confirmations_year ON holiday_confirmations(year, holiday_count);
CREATE TRIGGER holiday_confirmations_immutable_u BEFORE UPDATE ON holiday_confirmations BEGIN SELECT RAISE(ABORT, 'holiday confirmations are immutable'); END;
CREATE TRIGGER holiday_confirmations_immutable_d BEFORE DELETE ON holiday_confirmations BEGIN SELECT RAISE(ABORT, 'holiday confirmations are immutable'); END;
