import { AuditInput, auditStatement, chainHead } from "./audit";
import { sha256Hex } from "./crypto";
import { Db, Stmt, stmt } from "./db";
import { AppError, canonicalJson } from "./util";

export interface CommandPlan<O> {
  /** domain statements (state change, journal, outbox...) - committed atomically with audit + idempotency record */
  statements: Stmt[];
  /** JSON-serialisable result returned to the caller and replayed on identical retries */
  outcome: O;
}

export interface CommandSpec<O> {
  db: Db;
  principalId: string;
  operation: string;
  idempotencyKey: string;
  payload: unknown;
  audit: Omit<AuditInput, "actorId">;
  now: string;
  ttlHours?: number;
  /** Must be side-effect free: it is re-run when a concurrent command wins the audit chain head. */
  build: () => Promise<CommandPlan<O>>;
}

export interface CommandResult<O> {
  outcome: O;
  replayed: boolean;
}

const isUnique = (e: unknown) =>
  /UNIQUE|constraint failed/i.test(String((e as Error)?.message ?? e));

async function lookup(
  db: Db,
  c: { principalId: string; operation: string; idempotencyKey: string },
  hash: string,
): Promise<CommandResult<unknown> | null> {
  const row = await db.first<{
    payload_hash: string;
    outcome_json: string | null;
  }>(
    "SELECT payload_hash, outcome_json FROM idempotency_keys WHERE principal_id = ? AND operation = ? AND key = ?",
    [c.principalId, c.operation, c.idempotencyKey],
  );
  if (!row) return null;
  if (row.payload_hash !== hash)
    throw new AppError(
      409,
      "IDEMPOTENCY_CONFLICT",
      "Idempotency-Key was already used with a different request",
    );
  return { outcome: JSON.parse(row.outcome_json ?? "null"), replayed: true };
}

/**
 * Runs one command exactly once. In ONE atomic batch: domain statements + audit event (hash chained) + idempotency
 * record. Same key+payload returns the original outcome; same key + different payload => 409. Domain statements should
 * carry their own DB-level guards (version guard, unique source keys); a guard failure rolls back everything.
 */
export async function executeCommand<O>(
  spec: CommandSpec<O>,
): Promise<CommandResult<O>> {
  if (!spec.idempotencyKey || spec.idempotencyKey.length > 128)
    throw new AppError(
      400,
      "BAD_IDEMPOTENCY_KEY",
      "Idempotency-Key header is required (max 128 chars)",
    );
  const hash = await sha256Hex(canonicalJson(spec.payload));
  const key = {
    principalId: spec.principalId,
    operation: spec.operation,
    idempotencyKey: spec.idempotencyKey,
  };

  for (let attempt = 0; attempt < 6; attempt++) {
    const prior = await lookup(spec.db, key, hash);
    if (prior) return prior as CommandResult<O>;

    const plan = await spec.build();
    const head = await chainHead(spec.db);
    const expires = new Date(
      Date.parse(spec.now) + (spec.ttlHours ?? 24) * 3_600_000,
    ).toISOString();
    const batch: Stmt[] = [
      ...plan.statements,
      await auditStatement(head, { ...spec.audit, actorId: spec.principalId }),
      stmt(
        "INSERT INTO idempotency_keys(principal_id,operation,key,payload_hash,outcome_json,created_at,expires_at) VALUES (?,?,?,?,?,?,?)",
        spec.principalId,
        spec.operation,
        spec.idempotencyKey,
        hash,
        JSON.stringify(plan.outcome),
        spec.now,
        expires,
      ),
    ];
    try {
      await spec.db.batch(batch);
      return { outcome: plan.outcome, replayed: false };
    } catch (e) {
      if (String((e as Error)?.message ?? e).includes("period is locked"))
        throw new AppError(
          409,
          "PERIOD_LOCKED",
          "That date falls in a month that has been locked",
        );
      if (String((e as Error)?.message ?? e).includes("year is closed"))
        throw new AppError(
          409,
          "YEAR_CLOSED",
          "That date falls in a year that has been closed",
        );
      if (!isUnique(e)) throw e;
      // Either a concurrent identical request or another command took the audit chain head. Re-check, then retry.
      const again = await lookup(spec.db, key, hash);
      if (again) return again as CommandResult<O>;
      if (attempt === 5)
        throw new AppError(
          409,
          "CONFLICT",
          "Could not complete the command because of a conflicting change; refresh and retry",
        );
    }
  }
  throw new AppError(409, "CONFLICT", "conflicting change");
}
