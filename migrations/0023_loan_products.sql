-- The lender's own loan products. A product's terms (amounts, rates, days of grace, fees) belong to a version, and a version never
-- changes: a change makes the next version, and applications and loans stay on the one they were made with.
-- products.status now means: DRAFT = being prepared, ACTIVE = offered to borrowers, RETIRED = no longer offered. Only the newest
-- version of an ACTIVE product can be applied for, and the release gate must be open as well. No rates or fees are seeded.
ALTER TABLE products ADD COLUMN row_version INTEGER NOT NULL DEFAULT 1;

-- until now every product was on offer; keep it that way for the ones that exist (the release gate still decides)
UPDATE products SET status = 'ACTIVE' WHERE status = 'DRAFT';

CREATE TRIGGER products_nodelete BEFORE DELETE ON products BEGIN SELECT RAISE(ABORT, 'products are never deleted; stop offering them'); END;
CREATE TRIGGER product_versions_frozen BEFORE UPDATE OF id, product_id, version, synthetic, currency, duration_unit, min_cents, max_cents, grace_days, effective_date, created_at ON product_versions
BEGIN SELECT RAISE(ABORT, 'product terms are immutable; make a new version'); END;
CREATE TRIGGER product_versions_nodelete BEFORE DELETE ON product_versions BEGIN SELECT RAISE(ABORT, 'product versions are never deleted'); END;
CREATE TRIGGER rate_bands_immutable_u BEFORE UPDATE ON rate_bands BEGIN SELECT RAISE(ABORT, 'rates are immutable; make a new product version'); END;
CREATE TRIGGER rate_bands_immutable_d BEFORE DELETE ON rate_bands BEGIN SELECT RAISE(ABORT, 'rates are immutable'); END;

-- what somebody applied under cannot be added to afterwards
CREATE TRIGGER rate_bands_before_use BEFORE INSERT ON rate_bands WHEN EXISTS (SELECT 1 FROM applications WHERE product_version_id = NEW.product_version_id)
BEGIN SELECT RAISE(ABORT, 'this product version is in use; make a new version'); END;
CREATE TRIGGER fee_definitions_before_use BEFORE INSERT ON fee_definitions WHEN EXISTS (SELECT 1 FROM applications WHERE product_version_id = NEW.product_version_id)
BEGIN SELECT RAISE(ABORT, 'this product version is in use; make a new version'); END;
CREATE INDEX applications_product_version ON applications(product_version_id);
