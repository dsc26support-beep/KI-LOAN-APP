import { Db, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import { Actor, Ctx, auditBase, notFound, requireOwner, run } from "./commands";

/*
 * Reads the owner and borrower screens need, plus the owner's identity decision on a borrower. Everything a borrower can call is
 * scoped to their own records, and somebody else's record is a 404 (never a 403), like the rest of the lending API.
 */

/* ------------------------------------------------------------------ borrower */

/** The signed-in borrower's own profile. The phone number is masked: it is only a reminder of which number is registered. */
export async function getOwnProfile(c: Ctx) {
  const b = await c.db.first<{
    public_id: string;
    full_name: string;
    phone_normalized: string;
    verification_status: string;
  }>(
    "SELECT public_id, full_name, phone_normalized, verification_status FROM borrowers WHERE user_id = ?",
    [c.actor.userId],
  );
  if (!b) throw notFound();
  return {
    publicId: b.public_id,
    fullName: b.full_name,
    phoneMasked: `•••• ${b.phone_normalized.slice(-3)}`,
    verificationStatus: b.verification_status,
  };
}

/** Accounts a borrower can say they paid into: id, label and type only. No balances, ledger codes or account identifiers. */
export async function listPaymentAccounts(db: Db) {
  const rows = await db.all<{
    id: string;
    label: string;
    account_type: string;
  }>(
    "SELECT id, label, account_type FROM financial_accounts WHERE status = 'ACTIVE' ORDER BY created_at, id",
  );
  return {
    accounts: rows.map((r) => ({
      id: r.id,
      label: r.label,
      accountType: r.account_type,
    })),
  };
}

/* ------------------------------------------------------------------ one loan's money movements */

const mask = (r: string | null) =>
  r === null
    ? null
    : r.length <= 4
      ? "****"
      : `${"*".repeat(Math.min(r.length - 4, 8))}${r.slice(-4)}`;

/**
 * Transfers out and verified (or reversed) payments in, newest first. Borrowers see only their own loan, with references masked and
 * without evidence ids; the owner sees full references. Pending claims are a separate list (listClaims): they are not payments yet.
 */
export async function loanActivity(db: Db, actor: Actor, loanId: string) {
  const loan = await db.first<{ user_id: string }>(
    "SELECT b.user_id FROM loans l JOIN borrowers b ON b.id = l.borrower_id WHERE l.id = ?",
    [loanId],
  );
  if (!loan || (actor.role === "BORROWER" && loan.user_id !== actor.userId))
    throw notFound();
  const owner = actor.role === "OWNER";
  const tranches = await db.all<{
    id: string;
    approved_cents: number;
    disbursed_cents: number;
    status: string;
    actual_transfer_date: string | null;
    provider: string | null;
    normalized_reference: string | null;
    created_at: string;
  }>(
    "SELECT id, approved_cents, disbursed_cents, status, actual_transfer_date, provider, normalized_reference, created_at FROM tranches WHERE loan_id = ? ORDER BY rowid DESC LIMIT 200",
    [loanId],
  );
  const payments = await db.all<{
    id: string;
    receipt_no: string;
    amount_cents: number;
    actual_received_date: string;
    provider: string;
    normalized_reference: string;
    status: string;
    interest: number;
    principal: number;
    fee: number;
    excess: number;
  }>(
    `SELECT p.id, p.receipt_no, p.amount_cents, p.actual_received_date, p.provider, p.normalized_reference, p.status,
            COALESCE(SUM(CASE WHEN a.component = 'INTEREST' THEN a.cents END),0) AS interest,
            COALESCE(SUM(CASE WHEN a.component = 'PRINCIPAL' THEN a.cents END),0) AS principal,
            COALESCE(SUM(CASE WHEN a.component = 'FEE' THEN a.cents END),0) AS fee,
            COALESCE(SUM(CASE WHEN a.component = 'EXCESS' THEN a.cents END),0) AS excess
       FROM payments p LEFT JOIN payment_allocations a ON a.payment_id = p.id
      WHERE p.loan_id = ? GROUP BY p.id ORDER BY p.rowid DESC LIMIT 200`,
    [loanId],
  );
  return {
    tranches: tranches.map((t) => ({
      id: t.id,
      approvedCents: t.approved_cents,
      disbursedCents: t.disbursed_cents,
      status: t.status,
      transferDate: t.actual_transfer_date,
      provider: t.provider,
      reference: owner ? t.normalized_reference : mask(t.normalized_reference),
      createdAt: t.created_at,
    })),
    payments: payments.map((p) => ({
      id: p.id,
      receiptNo: p.receipt_no,
      amountCents: p.amount_cents,
      receivedDate: p.actual_received_date,
      provider: p.provider,
      reference: owner ? p.normalized_reference : mask(p.normalized_reference),
      status: p.status,
      split: {
        interestCents: Number(p.interest),
        principalCents: Number(p.principal),
        feeCents: Number(p.fee),
        excessCents: Number(p.excess),
      },
    })),
  };
}

/* ------------------------------------------------------------------ owner */

const CLAIM_STATUSES = [
  "SUBMITTED",
  "CORRECTION_REQUESTED",
  "REJECTED",
  "VERIFIED",
];

/** The owner's review queue, oldest first (default: claims still waiting for a decision). At most 100 rows. */
export async function listClaimQueue(db: Db, q: URLSearchParams) {
  const status = q.get("status") ?? "SUBMITTED";
  if (!CLAIM_STATUSES.includes(status))
    throw new AppError(422, "VALIDATION", "Invalid status", {
      status: "invalid",
    });
  const rows = await db.all<{
    id: string;
    loan_id: string;
    status: string;
    row_version: number;
    amount_cents: number;
    transfer_date: string;
    provider: string;
    account_id: string;
    account_label: string;
    original_reference: string;
    sender_name: string | null;
    evidence_id: string;
    submitted_at: string;
    borrower_name: string;
    borrower_public_id: string;
    same_reference: number;
  }>(
    `SELECT c.id, c.loan_id, c.status, c.row_version, c.amount_cents, c.transfer_date, c.provider, c.account_id, f.label AS account_label,
            c.original_reference, c.sender_name, c.evidence_id, c.submitted_at, b.full_name AS borrower_name, b.public_id AS borrower_public_id,
            EXISTS (SELECT 1 FROM payments p WHERE p.status = 'VERIFIED' AND p.normalized_reference = c.normalized_reference AND COALESCE(p.claim_id,'') <> c.id) AS same_reference
       FROM payment_claims c JOIN borrowers b ON b.id = c.borrower_id JOIN financial_accounts f ON f.id = c.account_id
      WHERE c.status = ?
        -- once the borrower has sent a corrected report, the old one is no longer waiting for anybody
        AND NOT (c.status = 'CORRECTION_REQUESTED' AND EXISTS (SELECT 1 FROM payment_claims s WHERE s.prior_claim_id = c.id))
      ORDER BY c.submitted_at, c.rowid LIMIT 101`,
    [status],
  );
  return {
    claims: rows.slice(0, 100).map((r) => ({
      id: r.id,
      loanId: r.loan_id,
      status: r.status,
      version: r.row_version,
      amountCents: r.amount_cents,
      transferDate: r.transfer_date,
      provider: r.provider,
      accountId: r.account_id,
      accountLabel: r.account_label,
      reference: r.original_reference,
      senderName: r.sender_name,
      evidenceId: r.evidence_id,
      submittedAt: r.submitted_at,
      borrowerName: r.borrower_name,
      borrowerPublicId: r.borrower_public_id,
      /** a verified payment already uses this reference: possible duplicate */
      possibleDuplicate: Number(r.same_reference) === 1,
    })),
    hasMore: rows.length > 100,
  };
}

/** Borrowers for the owner, newest first, with an optional name / public-id search and status filter. At most 100 rows. */
export async function listBorrowers(db: Db, q: URLSearchParams) {
  const where: string[] = [];
  const p: string[] = [];
  const status = q.get("status");
  if (status !== null) {
    if (!["UNVERIFIED", "VERIFIED", "RESTRICTED"].includes(status))
      throw new AppError(422, "VALIDATION", "Invalid status", {
        status: "invalid",
      });
    where.push("b.verification_status = ?");
    p.push(status);
  }
  const search = (q.get("search") ?? "").trim();
  if (search.length > 80)
    throw new AppError(422, "VALIDATION", "Search is too long", {
      search: "invalid",
    });
  if (search) {
    // instr: no wildcard characters to escape
    where.push(
      "(instr(lower(b.full_name), lower(?)) > 0 OR instr(lower(b.public_id), lower(?)) > 0)",
    );
    p.push(search, search);
  }
  const rows = await db.all<{
    id: string;
    public_id: string;
    full_name: string;
    date_of_birth: string;
    phone_normalized: string;
    verification_status: string;
    row_version: number;
    created_at: string;
    same_person: number;
  }>(
    `SELECT b.id, b.public_id, b.full_name, b.date_of_birth, b.phone_normalized, b.verification_status, b.row_version, b.created_at,
            (SELECT COUNT(*) FROM borrowers o WHERE o.id <> b.id AND o.date_of_birth = b.date_of_birth AND lower(o.full_name) = lower(b.full_name)) AS same_person
       FROM borrowers b${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY b.rowid DESC LIMIT 101`,
    p,
  );
  return {
    borrowers: rows.slice(0, 100).map((r) => ({
      id: r.id,
      publicId: r.public_id,
      fullName: r.full_name,
      dateOfBirth: r.date_of_birth,
      phone: r.phone_normalized,
      verificationStatus: r.verification_status,
      version: r.row_version,
      createdAt: r.created_at,
      /** same name and date of birth as another profile */
      possibleDuplicate: Number(r.same_person) > 0,
    })),
    hasMore: rows.length > 100,
  };
}

/**
 * The owner's identity decision: VERIFIED (may be approved for a loan), RESTRICTED (no approvals or uploads) or back to UNVERIFIED.
 * Always needs a reason, is version-guarded and audited. It never touches existing loans or balances.
 */
export async function setBorrowerVerification(
  c: Ctx,
  i: {
    borrowerId: string;
    status: string;
    expectedVersion: number;
    reason: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "borrower.set_verification",
    i,
    auditBase(
      c,
      "borrower.set_verification",
      "borrower",
      i.borrowerId,
      i.reason,
      { status: i.status },
    ),
    async () => {
      if (!["VERIFIED", "UNVERIFIED", "RESTRICTED"].includes(i.status))
        throw new AppError(422, "VALIDATION", "Invalid status", {
          status: "invalid",
        });
      if (i.reason.trim().length < 5)
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const b = await c.db.first<{
        verification_status: string;
        row_version: number;
      }>(
        "SELECT verification_status, row_version FROM borrowers WHERE id = ?",
        [i.borrowerId],
      );
      if (!b) throw notFound();
      if (b.row_version !== i.expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The borrower changed; refresh and retry",
        );
      if (b.verification_status === i.status)
        throw new AppError(409, "BAD_STATE", "That is already the status");
      return {
        statements: versionGuardedUpdate(
          "borrowers",
          i.borrowerId,
          i.expectedVersion,
          "verification_status = ?, updated_at = ?",
          [i.status, c.now],
        ),
        outcome: {
          borrowerId: i.borrowerId,
          verificationStatus: i.status,
        },
      };
    },
  );
}
