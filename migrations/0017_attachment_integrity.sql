-- 0017_attachment_integrity.sql: uploaded files (receipts, evidence). Forward-only; seeds nothing.
-- The file's identity (object key, hash, type, size, uploader) is frozen. The scan verdict can only move
-- PENDING/FAILED -> CLEAN/INFECTED/FAILED; CLEAN and INFECTED are final. Rows are never deleted.

CREATE TRIGGER attachments_frozen BEFORE UPDATE OF id, object_key, sha256, mime, size_bytes, uploader_id, created_at ON attachments
BEGIN SELECT RAISE(ABORT, 'attachments are immutable'); END;
CREATE TRIGGER attachments_scan_final BEFORE UPDATE ON attachments WHEN OLD.scan_status IN ('CLEAN','INFECTED')
BEGIN SELECT RAISE(ABORT, 'the scan verdict is final'); END;
CREATE TRIGGER attachments_scan_forward BEFORE UPDATE OF scan_status ON attachments WHEN NEW.scan_status = 'PENDING' AND OLD.scan_status <> 'PENDING'
BEGIN SELECT RAISE(ABORT, 'a scanned attachment cannot go back to pending'); END;
CREATE TRIGGER attachments_nodelete BEFORE DELETE ON attachments
BEGIN SELECT RAISE(ABORT, 'attachments are never deleted'); END;
