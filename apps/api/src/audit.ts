import { sha256Hex } from "./crypto";
import { Db, Stmt, stmt } from "./db";
import { canonicalJson, redact } from "./util";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditInput {
  id: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  reason?: string | null;
  requestId?: string | null;
  details?: unknown;
  createdAt: string;
}

export async function computeEventHash(
  prevHash: string,
  e: AuditInput,
  detailsJson: string | null,
): Promise<string> {
  return sha256Hex(
    `${prevHash}|${canonicalJson({ id: e.id, actor: e.actorId, action: e.action, rt: e.resourceType, rid: e.resourceId, reason: e.reason ?? null, req: e.requestId ?? null, details: detailsJson, at: e.createdAt })}`,
  );
}

export async function chainHead(db: Db): Promise<string> {
  const r = await db.first<{ event_hash: string }>(
    "SELECT event_hash FROM audit_events ORDER BY seq DESC LIMIT 1",
  );
  return r?.event_hash ?? GENESIS_HASH;
}

/** Builds the append statement for a known chain head. Details are redacted before hashing and storage. */
export async function auditStatement(
  prevHash: string,
  e: AuditInput,
): Promise<Stmt> {
  const detailsJson =
    e.details === undefined ? null : canonicalJson(redact(e.details));
  const hash = await computeEventHash(prevHash, e, detailsJson);
  return stmt(
    "INSERT INTO audit_events(id,actor_id,action,resource_type,resource_id,reason,request_id,details_json,created_at,prev_hash,event_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    e.id,
    e.actorId,
    e.action,
    e.resourceType,
    e.resourceId,
    e.reason ?? null,
    e.requestId ?? null,
    detailsJson,
    e.createdAt,
    prevHash,
    hash,
  );
}

/**
 * Append a standalone audit event (auth events, denied attempts). Retries if a concurrent writer took the chain head
 * (the unique prev_hash index rejects the loser). Commands that change state use executeCommand instead, which makes
 * the audit event part of the same atomic batch.
 */
export async function recordAudit(db: Db, e: AuditInput): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const head = await chainHead(db);
    try {
      await db.batch([await auditStatement(head, e)]);
      return;
    } catch (err) {
      if (
        !/UNIQUE|constraint failed/i.test(
          String((err as Error)?.message ?? err),
        ) ||
        i === 7
      )
        throw err;
    }
  }
}

export interface AuditRow {
  id: string;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  reason: string | null;
  request_id: string | null;
  details_json: string | null;
  created_at: string;
  prev_hash: string;
  event_hash: string;
}

/** Recomputes the whole chain. Tamper-EVIDENT only: an infrastructure admin who rewrites every row can still forge it. */
export async function verifyAuditChain(
  db: Db,
): Promise<
  { ok: true; count: number } | { ok: false; atSeq: number; reason: string }
> {
  const rows = await db.all<AuditRow & { seq: number }>(
    "SELECT * FROM audit_events ORDER BY seq ASC",
  );
  let prev = GENESIS_HASH;
  for (const r of rows) {
    if (r.prev_hash !== prev)
      return { ok: false, atSeq: r.seq, reason: "prev_hash mismatch" };
    const expect = await computeEventHash(
      prev,
      {
        id: r.id,
        actorId: r.actor_id,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        reason: r.reason,
        requestId: r.request_id,
        createdAt: r.created_at,
      },
      r.details_json,
    );
    if (expect !== r.event_hash)
      return { ok: false, atSeq: r.seq, reason: "event_hash mismatch" };
    prev = r.event_hash;
  }
  return { ok: true, count: rows.length };
}
