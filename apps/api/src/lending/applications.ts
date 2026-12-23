import { evaluateReleaseGate } from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import { Db, stmt, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Actor,
  Ctx,
  auditBase,
  gateEnv,
  notFound,
  outbox,
  requireGate,
  requireOwner,
  run,
} from "./commands";
import { loadGateProduct, loadLedgerState, loadProductVersion } from "./load";

const MAX_OPEN_DRAFTS = 3;
const OPEN_STATUSES = ["DRAFT", "SUBMITTED", "UNDER_REVIEW", "INFO_REQUESTED"];

async function borrowerIdOf(db: Db, userId: string): Promise<string> {
  const b = await db.first<{ id: string }>(
    "SELECT id FROM borrowers WHERE user_id = ?",
    [userId],
  );
  if (!b) throw new AppError(403, "FORBIDDEN", "Forbidden");
  return b.id;
}

/* ------------------------------------------------------------------ commands */

/**
 * Creates a DRAFT application for the signed-in borrower. The release gate must be open for the chosen product version (a closed gate
 * means nothing can be applied for), the amount must be within the product limits, and a borrower can hold at most three open drafts.
 * `clientDraftId` lets an offline client retry safely: the same id with the same content returns the original application.
 */
export async function createDraftApplication(
  c: Ctx,
  i: {
    productVersionId: string;
    requestedCents: number;
    clientDraftId?: string;
  },
) {
  if (c.actor.role !== "BORROWER")
    throw new AppError(403, "FORBIDDEN", "Forbidden");
  return run(
    c,
    "application.create_draft",
    i,
    auditBase(c, "application.create_draft", "application", "new", undefined, {
      requestedCents: i.requestedCents,
    }),
    async () => {
      if (!Number.isSafeInteger(i.requestedCents) || i.requestedCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          requestedCents: "invalid",
        });
      if (
        i.clientDraftId !== undefined &&
        (typeof i.clientDraftId !== "string" ||
          i.clientDraftId.length === 0 ||
          i.clientDraftId.length > 64)
      )
        throw new AppError(422, "VALIDATION", "Invalid draft id", {
          clientDraftId: "invalid",
        });
      const borrowerId = await borrowerIdOf(c.db, c.actor.userId);
      const pv = await loadProductVersion(c.db, i.productVersionId);
      if (!pv)
        throw new AppError(422, "VALIDATION", "Unknown product version", {
          productVersionId: "invalid",
        });
      await requireGate(c, pv.id);
      if (i.requestedCents < pv.min_cents || i.requestedCents > pv.max_cents)
        throw new AppError(
          422,
          "AMOUNT_OUT_OF_BOUNDS",
          "Requested amount is outside the product limits",
        );
      if (i.clientDraftId) {
        const prior = await c.db.first<{
          id: string;
          product_version_id: string;
          requested_cents: number;
          status: string;
        }>(
          "SELECT id, product_version_id, requested_cents, status FROM applications WHERE borrower_id = ? AND client_draft_id = ?",
          [borrowerId, i.clientDraftId],
        );
        if (prior) {
          if (
            prior.product_version_id !== pv.id ||
            prior.requested_cents !== i.requestedCents
          )
            throw new AppError(
              409,
              "DRAFT_ID_CONFLICT",
              "That draft id was already used with different content",
            );
          return {
            statements: [],
            outcome: { applicationId: prior.id, status: prior.status },
          };
        }
      }
      const open = (
        await c.db.first<{ n: number }>(
          "SELECT COUNT(*) AS n FROM applications WHERE borrower_id = ? AND status = 'DRAFT'",
          [borrowerId],
        )
      )?.n;
      if ((open ?? 0) >= MAX_OPEN_DRAFTS)
        throw new AppError(
          409,
          "TOO_MANY_DRAFTS",
          "Submit or withdraw an existing draft first",
        );
      const id = `APP-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            "INSERT INTO applications(id,borrower_id,product_version_id,requested_cents,status,client_draft_id,created_at,updated_at) VALUES (?,?,?,?,'DRAFT',?,?,?)",
            id,
            borrowerId,
            pv.id,
            i.requestedCents,
            i.clientDraftId ?? null,
            c.now,
            c.now,
          ),
        ],
        outcome: { applicationId: id, status: "DRAFT" },
      };
    },
  );
}

/** The borrower withdraws their own application while it is still open. An approved application cannot be withdrawn. */
export async function withdrawApplication(
  c: Ctx,
  i: { applicationId: string; expectedVersion: number },
) {
  if (c.actor.role !== "BORROWER")
    throw new AppError(403, "FORBIDDEN", "Forbidden");
  return run(
    c,
    "application.withdraw",
    i,
    auditBase(c, "application.withdraw", "application", i.applicationId),
    async () => {
      const app = await c.db.first<{ borrower_id: string; status: string }>(
        "SELECT borrower_id, status FROM applications WHERE id = ?",
        [i.applicationId],
      );
      if (!app) throw notFound();
      if (app.borrower_id !== (await borrowerIdOf(c.db, c.actor.userId)))
        throw notFound();
      if (!OPEN_STATUSES.includes(app.status))
        throw new AppError(
          409,
          "BAD_STATE",
          "This application can no longer be withdrawn",
        );
      return {
        statements: versionGuardedUpdate(
          "applications",
          i.applicationId,
          i.expectedVersion,
          "status = 'WITHDRAWN', updated_at = ?",
          [c.now],
        ),
        outcome: { applicationId: i.applicationId, status: "WITHDRAWN" },
      };
    },
  );
}

/**
 * The owner declines an application that is waiting for a decision. Final for that application; the borrower may apply again.
 * Works while the release gate is closed, because it creates no obligation. The reason is kept in the audit record only: the
 * borrower sees that it was not accepted, not why.
 */
export async function declineApplication(
  c: Ctx,
  i: { applicationId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "application.decline",
    i,
    auditBase(
      c,
      "application.decline",
      "application",
      i.applicationId,
      i.reason,
    ),
    async () => {
      if (i.reason.trim().length < 10)
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "at least 10 characters",
        });
      const app = await c.db.first<{ status: string }>(
        "SELECT status FROM applications WHERE id = ?",
        [i.applicationId],
      );
      if (!app) throw notFound();
      if (!["SUBMITTED", "UNDER_REVIEW"].includes(app.status))
        throw new AppError(
          409,
          "BAD_STATE",
          "Application is not awaiting a decision",
        );
      return {
        statements: [
          ...versionGuardedUpdate(
            "applications",
            i.applicationId,
            i.expectedVersion,
            "status = 'REJECTED', updated_at = ?",
            [c.now],
          ),
          outbox("application.declined", i.applicationId, {}, c.now),
        ],
        outcome: { applicationId: i.applicationId, status: "REJECTED" },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads */

export interface Page<T> {
  items: T[];
  /** pass back as ?cursor= for the next page; null when there are no more */
  nextCursor: number | null;
}

function pageParams(q: URLSearchParams): {
  limit: number;
  cursor: number | null;
} {
  const l = q.get("limit");
  const cu = q.get("cursor");
  const limit = l === null ? 20 : Number(l);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new AppError(422, "VALIDATION", "Invalid limit", {
      limit: "invalid",
    });
  const cursor = cu === null ? null : Number(cu);
  if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 1))
    throw new AppError(422, "VALIDATION", "Invalid cursor", {
      cursor: "invalid",
    });
  return { limit, cursor };
}

function paged<T extends { rid: number }>(
  rows: T[],
  limit: number,
): Page<Omit<T, "rid">> {
  const more = rows.length > limit;
  const slice = rows.slice(0, limit);
  const next = more ? slice[slice.length - 1]!.rid : null;
  return {
    items: slice.map(({ rid: _rid, ...rest }) => {
      void _rid;
      return rest;
    }),
    nextCursor: next,
  };
}

/** Product versions the caller can apply for. Borrowers see only versions whose release gate is open (none in production by default). */
export async function listProductVersions(c: Ctx) {
  const rows = await c.db.all<{
    id: string;
    code: string;
    name: string;
    duration_unit: string | null;
    min_cents: number;
    max_cents: number;
    synthetic: number;
  }>(
    "SELECT v.id, p.code, p.name, v.duration_unit, v.min_cents, v.max_cents, v.synthetic FROM product_versions v JOIN products p ON p.id = v.product_id ORDER BY v.rowid",
  );
  const out = [];
  for (const r of rows) {
    const available = evaluateReleaseGate(
      gateEnv(c),
      await loadGateProduct(c.db, r.id),
    ).allowed;
    if (c.actor.role === "BORROWER" && !available) continue;
    out.push({
      id: r.id,
      code: r.code,
      name: r.name,
      durationUnit: r.duration_unit,
      minCents: r.min_cents,
      maxCents: r.max_cents,
      available,
      ...(c.actor.role === "OWNER" ? { synthetic: r.synthetic === 1 } : {}),
    });
  }
  return out;
}

interface AppRow {
  id: string;
  status: string;
  product_version_id: string;
  requested_cents: number;
  row_version: number;
  submitted_at: string | null;
  created_at: string;
  borrower_public_id: string;
  borrower_name: string;
  loan_id: string | null;
  rid: number;
}
const APP_SELECT =
  "SELECT a.id, a.status, a.product_version_id, a.requested_cents, a.row_version, a.submitted_at, a.created_at, b.public_id AS borrower_public_id, b.full_name AS borrower_name, l.id AS loan_id, a.rowid AS rid FROM applications a JOIN borrowers b ON b.id = a.borrower_id LEFT JOIN loans l ON l.application_id = a.id";

const appView = (r: AppRow, owner: boolean) => ({
  id: r.id,
  status: r.status,
  productVersionId: r.product_version_id,
  requestedCents: r.requested_cents,
  version: r.row_version,
  submittedAt: r.submitted_at,
  createdAt: r.created_at,
  loanId: r.loan_id,
  ...(owner
    ? { borrowerPublicId: r.borrower_public_id, borrowerName: r.borrower_name }
    : {}),
});

export async function listApplications(
  db: Db,
  actor: Actor,
  q: URLSearchParams,
) {
  const { limit, cursor } = pageParams(q);
  const status = q.get("status");
  const where: string[] = [];
  const p: (string | number)[] = [];
  if (actor.role === "BORROWER") {
    where.push("b.user_id = ?");
    p.push(actor.userId);
  }
  if (status) {
    where.push("a.status = ?");
    p.push(status);
  }
  if (cursor !== null) {
    where.push("a.rowid < ?");
    p.push(cursor);
  }
  const rows = await db.all<AppRow>(
    `${APP_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY a.rowid DESC LIMIT ?`,
    [...p, limit + 1],
  );
  const pg = paged(rows, limit);
  return {
    items: rows.slice(0, limit).map((r) => appView(r, actor.role === "OWNER")),
    nextCursor: pg.nextCursor,
  };
}

export async function getApplication(db: Db, actor: Actor, id: string) {
  const r = await db.first<AppRow & { user_id: string }>(
    `${APP_SELECT.replace("SELECT a.id,", "SELECT b.user_id AS user_id, a.id,")} WHERE a.id = ?`,
    [id],
  );
  if (!r || (actor.role === "BORROWER" && r.user_id !== actor.userId))
    throw notFound();
  return appView(r, actor.role === "OWNER");
}

interface LoanListRow {
  id: string;
  application_id: string;
  approved_cap_cents: number;
  lifecycle_status: string;
  funding_status: string;
  credit_status: string;
  closure_status: string;
  row_version: number;
  borrower_public_id: string;
  borrower_name: string;
  user_id: string;
  rid: number;
}
const LOAN_SELECT =
  "SELECT l.id, l.application_id, l.approved_cap_cents, l.lifecycle_status, l.funding_status, l.credit_status, l.closure_status, l.row_version, b.public_id AS borrower_public_id, b.full_name AS borrower_name, b.user_id AS user_id, l.rowid AS rid FROM loans l JOIN borrowers b ON b.id = l.borrower_id";

const loanView = (r: LoanListRow, owner: boolean) => ({
  id: r.id,
  applicationId: r.application_id,
  approvedCapCents: r.approved_cap_cents,
  lifecycleStatus: r.lifecycle_status,
  fundingStatus: r.funding_status,
  creditStatus: r.credit_status,
  closureStatus: r.closure_status,
  version: r.row_version,
  ...(owner
    ? { borrowerPublicId: r.borrower_public_id, borrowerName: r.borrower_name }
    : {}),
});

export async function listLoans(db: Db, actor: Actor, q: URLSearchParams) {
  const { limit, cursor } = pageParams(q);
  const where: string[] = [];
  const p: (string | number)[] = [];
  if (actor.role === "BORROWER") {
    where.push("b.user_id = ?");
    p.push(actor.userId);
  }
  for (const [param, col] of [
    ["lifecycle", "l.lifecycle_status"],
    ["credit", "l.credit_status"],
    ["closure", "l.closure_status"],
  ] as const) {
    const v = q.get(param);
    if (v) {
      where.push(`${col} = ?`);
      p.push(v);
    }
  }
  if (cursor !== null) {
    where.push("l.rowid < ?");
    p.push(cursor);
  }
  const rows = await db.all<LoanListRow>(
    `${LOAN_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY l.rowid DESC LIMIT ?`,
    [...p, limit + 1],
  );
  return {
    items: rows.slice(0, limit).map((r) => loanView(r, actor.role === "OWNER")),
    nextCursor: rows.length > limit ? rows[limit - 1]!.rid : null,
  };
}

/** One loan with its derived balances, agreement and open items. Another borrower's loan is a 404. */
export async function getLoan(db: Db, actor: Actor, id: string) {
  const r = await db.first<LoanListRow>(`${LOAN_SELECT} WHERE l.id = ?`, [id]);
  if (!r || (actor.role === "BORROWER" && r.user_id !== actor.userId))
    throw notFound();
  const st = await loadLedgerState(db, id);
  const ag = await db.first<{ id: string; version: number; status: string }>(
    "SELECT id, version, status FROM agreements WHERE loan_id = ? ORDER BY version DESC LIMIT 1",
    [id],
  );
  const pending = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM tranches WHERE loan_id = ? AND status = 'PENDING'",
    [id],
  );
  const wo = await db.first<{ p: number; i: number; f: number }>(
    "SELECT COALESCE(SUM(principal_cents),0) AS p, COALESCE(SUM(interest_cents),0) AS i, COALESCE(SUM(fee_cents),0) AS f FROM writeoffs WHERE loan_id = ?",
    [id],
  );
  const owner = actor.role === "OWNER";
  const recoveries = owner
    ? await db.all<{ id: string; amount_cents: number; received_date: string }>(
        "SELECT id, amount_cents, received_date FROM recoveries WHERE loan_id = ? ORDER BY rowid DESC",
        [id],
      )
    : [];
  const recoveredCents = recoveries.reduce((s, x) => s + x.amount_cents, 0);
  return {
    ...loanView(r, owner),
    balances: {
      principalCents: st.totalPrincipalCents,
      interestDueCents: st.interestDueCents,
      feesDueCents: st.feesDueCents,
      excessCreditCents: st.excessBalanceCents,
      interestPostedThrough: st.lastAccrualThrough,
    },
    disbursedCents: st.tranches.reduce((a, t) => a + t.disbursedCents, 0),
    pendingTranches: pending?.n ?? 0,
    agreement: ag
      ? { id: ag.id, version: ag.version, status: ag.status }
      : null,
    writtenOff:
      owner && (wo?.p ?? 0) + (wo?.i ?? 0) + (wo?.f ?? 0) > 0
        ? {
            principalCents: wo!.p,
            interestCents: wo!.i,
            feeCents: wo!.f,
            recoveredCents,
            remainingCents: wo!.p + wo!.i + wo!.f - recoveredCents,
            recoveries: recoveries.map((x) => ({
              id: x.id,
              amountCents: x.amount_cents,
              receivedDate: x.received_date,
            })),
          }
        : undefined,
  };
}

/** The frozen agreement terms the borrower accepts (or accepted). Owners see any; borrowers only their own. */
export async function getAgreement(db: Db, actor: Actor, id: string) {
  const r = await db.first<{
    id: string;
    loan_id: string;
    version: number;
    status: string;
    sha256: string;
    canonical_terms_json: string;
    presented_at: string;
    user_id: string;
  }>(
    "SELECT a.id, a.loan_id, a.version, a.status, a.sha256, a.canonical_terms_json, a.presented_at, b.user_id AS user_id FROM agreements a JOIN loans l ON l.id = a.loan_id JOIN borrowers b ON b.id = l.borrower_id WHERE a.id = ?",
    [id],
  );
  if (!r || (actor.role === "BORROWER" && r.user_id !== actor.userId))
    throw notFound();
  const acc =
    r.status === "ACCEPTED"
      ? await db.first<{ signed_at: string }>(
          "SELECT signed_at FROM agreement_acceptances WHERE agreement_id = ? ORDER BY rowid DESC LIMIT 1",
          [id],
        )
      : null;
  return {
    id: r.id,
    loanId: r.loan_id,
    version: r.version,
    status: r.status,
    sha256: r.sha256,
    presentedAt: r.presented_at,
    acceptedAt: acc?.signed_at ?? null,
    terms: JSON.parse(r.canonical_terms_json),
  };
}
