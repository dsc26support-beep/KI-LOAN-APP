import { randomToken, sha256Hex } from "./crypto";
import type { Db } from "./db";
import { stmt } from "./db";
import {
  Ctx,
  auditBase,
  notFound,
  requireOwner,
  run,
} from "./lending/commands";
import { AppError } from "./util";

/*
 * Uploaded files: owner business receipts (/receipts) and borrower payment evidence (/evidence, own files only, status only,
 * no borrower download, not for RESTRICTED borrowers, at most MAX_FILES_PER_BORROWER files).
 *   - bytes are checked by CONTENT, not by the filename or the client's word: PNG, JPEG, WebP or PDF magic numbers must agree
 *     with the declared Content-Type; at most 5 MB; a PDF containing active content (JavaScript, Launch, OpenAction, embedded
 *     files...) is refused. This is a structural filter, NOT a malware scan.
 *   - files go to a PRIVATE object store (R2 in production) under a random key; the database keeps the SHA-256 and the verdict
 *   - fail closed: a file is PENDING until an injected ScannerPort says CLEAN. With no scanner configured nothing becomes CLEAN,
 *     and everything that needs evidence (requireCleanEvidence) keeps refusing it. scanner.ts is a generic HTTPS adapter for
 *     a service the owner chooses; no real scanning service has been connected or tested.
 *   - an INFECTED upload is rejected and never stored; an INFECTED rescan removes the object. Rows are never deleted.
 *   - downloads are owner-only, CLEAN-only, `attachment` + nosniff + no-store, so the browser never renders them in our origin
 */

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MIN_UPLOAD_BYTES = 16;
export const MAX_FILES_PER_BORROWER = 200; // engineering default, not owner-confirmed

export type Mime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "application/pdf";
export type ScanVerdict = "CLEAN" | "INFECTED" | "FAILED";

export interface ObjectStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}
export interface ScannerPort {
  scan(bytes: Uint8Array, mime: Mime): Promise<ScanVerdict>;
}
export interface FileDeps {
  store: ObjectStore;
  scanner: ScannerPort | null;
}

/** The slice of the Cloudflare R2 binding this module uses (so it can be faked in tests). */
export interface R2BucketLike {
  put(
    key: string,
    value: Uint8Array,
    opts?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}
export const r2ObjectStore = (b: R2BucketLike): ObjectStore => ({
  async put(key, bytes, contentType) {
    await b.put(key, bytes, { httpMetadata: { contentType } });
  },
  async get(key) {
    const o = await b.get(key);
    return o ? new Uint8Array(await o.arrayBuffer()) : null;
  },
  async delete(key) {
    await b.delete(key);
  },
});
export function memoryObjectStore(): ObjectStore & {
  objects: Map<string, Uint8Array>;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes.slice());
    },
    async get(key) {
      return objects.get(key)?.slice() ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) =>
  sig.every((v, i) => b[at + i] === v);

export function sniffMime(b: Uint8Array): Mime | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith(b, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)
  )
    return "image/webp";
  if (startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  return null;
}

const ACTIVE_PDF =
  /\/(JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|RichMedia|XFA|SubmitForm|ImportData)\b/;

const reject = (message: string, code = "UPLOAD_REJECTED") =>
  new AppError(422, code, message, { file: "invalid" });

/** Throws unless the bytes are an acceptable file of the declared type. Returns the verified type. */
export function inspectUpload(bytes: Uint8Array, declared: string): Mime {
  if (bytes.length < MIN_UPLOAD_BYTES)
    throw reject("File is empty or too small");
  if (bytes.length > MAX_UPLOAD_BYTES)
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "File is larger than 5 MB");
  const real = sniffMime(bytes);
  if (!real)
    throw reject(
      "Only PNG, JPEG, WebP or PDF files are accepted",
      "UNSUPPORTED_FILE",
    );
  if (declared.split(";")[0]!.trim().toLowerCase() !== real)
    throw reject(
      "The file does not match its declared type",
      "UNSUPPORTED_FILE",
    );
  if (
    real === "application/pdf" &&
    ACTIVE_PDF.test(new TextDecoder("latin1").decode(bytes))
  )
    throw reject("PDF files with active content are not accepted");
  return real;
}

const EXT: Record<Mime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

async function verdictOf(
  scanner: ScannerPort | null,
  bytes: Uint8Array,
  mime: Mime,
): Promise<ScanVerdict | "PENDING"> {
  if (!scanner) return "PENDING";
  try {
    const v = await scanner.scan(bytes, mime);
    return v === "CLEAN" || v === "INFECTED" ? v : "FAILED";
  } catch {
    return "FAILED"; // a scanner outage never counts as clean
  }
}

export async function uploadAttachment(
  c: Ctx,
  files: FileDeps,
  i: { bytes: Uint8Array; declaredMime: string },
  opts: { borrower?: boolean } = {},
) {
  if (opts.borrower && c.actor.role !== "BORROWER")
    throw new AppError(403, "FORBIDDEN", "Forbidden");
  const mime = inspectUpload(i.bytes, i.declaredMime);
  const sha = await sha256Hex(i.bytes);
  const id = `ATT-${randomToken(8)}`;
  const key = `${opts.borrower ? "evidence" : "receipts"}/${randomToken(16)}`;
  return run(
    c,
    "attachment.upload",
    { sha256: sha, mime, size: i.bytes.length },
    auditBase(c, "attachment.uploaded", "attachment", id, undefined, {
      mime,
      sizeBytes: i.bytes.length,
    }),
    async () => {
      if (opts.borrower) {
        // a borrower must have a profile that is not restricted, and may only keep a bounded number of files
        const b = await c.db.first<{ s: string }>(
          "SELECT verification_status AS s FROM borrowers WHERE user_id = ?",
          [c.actor.userId],
        );
        if (!b || b.s === "RESTRICTED")
          throw new AppError(403, "FORBIDDEN", "Forbidden");
        const mine = await c.db.first<{ n: number }>(
          "SELECT COUNT(*) AS n FROM attachments WHERE uploader_id = ?",
          [c.actor.userId],
        );
        if (Number(mine!.n) >= MAX_FILES_PER_BORROWER)
          throw new AppError(
            409,
            "QUOTA_EXCEEDED",
            "You have reached the limit for uploaded files; contact the lender",
          );
      }
      const verdict = await verdictOf(files.scanner, i.bytes, mime);
      if (verdict === "INFECTED")
        throw reject("The file failed the security scan");
      await files.store.put(key, i.bytes, mime);
      const dup = await c.db.first<{ id: string }>(
        "SELECT id FROM attachments WHERE sha256 = ? AND uploader_id = ? ORDER BY created_at LIMIT 1",
        [sha, c.actor.userId],
      );
      return {
        statements: [
          stmt(
            "INSERT INTO attachments(id,object_key,sha256,mime,size_bytes,scan_status,uploader_id,created_at) VALUES (?,?,?,?,?,?,?,?)",
            id,
            key,
            sha,
            mime,
            i.bytes.length,
            verdict,
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: {
          attachmentId: id,
          mime,
          sizeBytes: i.bytes.length,
          scanStatus: verdict,
          duplicateOf: dup?.id ?? null,
        },
      };
    },
  );
}

/** Runs the scanner over a stored PENDING/FAILED file. INFECTED removes the object. */
export async function scanAttachment(
  c: Ctx,
  files: FileDeps,
  i: { attachmentId: string },
) {
  requireOwner(c);
  return run(
    c,
    "attachment.scan",
    i,
    auditBase(c, "attachment.scanned", "attachment", i.attachmentId),
    async () => {
      const a = await c.db.first<{
        object_key: string;
        mime: Mime;
        scan_status: string;
      }>("SELECT object_key, mime, scan_status FROM attachments WHERE id = ?", [
        i.attachmentId,
      ]);
      if (!a) throw notFound();
      if (!["PENDING", "FAILED"].includes(a.scan_status))
        throw new AppError(
          409,
          "BAD_STATE",
          "That file has already been scanned",
        );
      if (!files.scanner)
        throw new AppError(
          503,
          "SCANNER_UNAVAILABLE",
          "No malware scanner is configured",
        );
      const bytes = await files.store.get(a.object_key);
      if (!bytes)
        throw new AppError(409, "BAD_STATE", "The stored file is missing");
      const verdict = await verdictOf(files.scanner, bytes, a.mime);
      if (verdict === "PENDING")
        throw new AppError(503, "SCANNER_UNAVAILABLE", "No scanner");
      if (verdict === "INFECTED") await files.store.delete(a.object_key);
      return {
        statements: [
          stmt(
            "UPDATE attachments SET scan_status = ? WHERE id = ? AND scan_status IN ('PENDING','FAILED')",
            verdict,
            i.attachmentId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { attachmentId: i.attachmentId, scanStatus: verdict },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

interface Row {
  id: string;
  mime: Mime;
  size_bytes: number;
  sha256: string;
  scan_status: string;
  object_key: string;
  created_at: string;
}
const load = async (db: Db, id: string) => {
  const r = await db.first<Row>(
    "SELECT id, mime, size_bytes, sha256, scan_status, object_key, created_at FROM attachments WHERE id = ?",
    [id],
  );
  if (!r) throw notFound();
  return r;
};

export async function getAttachment(db: Db, id: string) {
  const r = await load(db, id);
  const used = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM business_entries WHERE evidence_id = ?",
    [id],
  );
  return {
    id: r.id,
    mime: r.mime,
    sizeBytes: Number(r.size_bytes),
    sha256: r.sha256,
    scanStatus: r.scan_status,
    createdAt: r.created_at,
    usedByBusinessEntries: Number(used!.n),
  };
}

/**
 * A borrower sees only the files THEY uploaded (anyone else's id, or an unknown id, is the same 404) and only status facts:
 * there is no borrower download, so a borrower route never serves file bytes.
 */
export async function getOwnAttachment(db: Db, userId: string, id: string) {
  const r = await db.first<Row>(
    "SELECT id, mime, size_bytes, sha256, scan_status, object_key, created_at FROM attachments WHERE id = ? AND uploader_id = ?",
    [id, userId],
  );
  if (!r) throw notFound();
  const used = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM payment_claims WHERE evidence_id = ?",
    [id],
  );
  return {
    id: r.id,
    mime: r.mime,
    sizeBytes: Number(r.size_bytes),
    scanStatus: r.scan_status,
    createdAt: r.created_at,
    usedByPaymentClaims: Number(used!.n),
  };
}

/** Reads and checks a raw upload body: Content-Length is required and capped before a byte is read. */
export async function readUploadBody(req: Request): Promise<Uint8Array> {
  const len = Number(req.headers.get("content-length") ?? "");
  if (!Number.isInteger(len) || len <= 0)
    throw new AppError(411, "LENGTH_REQUIRED", "Content-Length is required");
  if (len > MAX_UPLOAD_BYTES)
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "File is larger than 5 MB");
  return new Uint8Array(await req.arrayBuffer());
}

export async function readAttachmentFile(db: Db, files: FileDeps, id: string) {
  const r = await load(db, id);
  if (r.scan_status !== "CLEAN")
    throw new AppError(
      409,
      "NOT_CLEAN",
      "That file has not passed the security scan",
    );
  const bytes = await files.store.get(r.object_key);
  if (!bytes) throw notFound();
  return { bytes, mime: r.mime, filename: `receipt-${r.id}.${EXT[r.mime]}` };
}
