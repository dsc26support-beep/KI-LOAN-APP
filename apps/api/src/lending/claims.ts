import { Db, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Actor,
  Ctx,
  auditBase,
  notFound,
  outbox,
  requireOwner,
  run,
} from "./commands";

/** What the owner may ask a borrower to fix. Anything else is rejected so the field names stay a closed set. */
export const CORRECTABLE_FIELDS = [
  "amount",
  "transferDate",
  "provider",
  "account",
  "reference",
  "evidence",
  "senderName",
] as const;

/**
 * Owner asks the borrower to correct a pending claim instead of rejecting it outright. The claim moves SUBMITTED ->
 * CORRECTION_REQUESTED with a reason (shown to the borrower) and the list of fields to fix. Nothing in the ledger changes.
 * The borrower then files a NEW claim with `priorClaimId` set to this one (see submitPaymentClaim); the original is kept as history.
 */
export async function requestClaimCorrection(
  c: Ctx,
  i: {
    claimId: string;
    expectedVersion: number;
    reason: string;
    fields: string[];
  },
) {
  requireOwner(c);
  return run(
    c,
    "claim.request_correction",
    i,
    auditBase(c, "claim.request_correction", "claim", i.claimId, i.reason, {
      fields: i.fields,
    }),
    async () => {
      const reason = (i.reason ?? "").trim();
      if (reason.length < 5)
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const fields = [...new Set(i.fields ?? [])];
      if (
        !fields.length ||
        fields.some(
          (f) => !(CORRECTABLE_FIELDS as readonly string[]).includes(f),
        )
      )
        throw new AppError(
          422,
          "VALIDATION",
          "Name at least one field to correct, from the allowed list",
          { fields: "invalid" },
        );
      const cl = await c.db.first<{ status: string; row_version: number }>(
        "SELECT status, row_version FROM payment_claims WHERE id = ?",
        [i.claimId],
      );
      if (!cl) throw notFound();
      if (cl.status !== "SUBMITTED")
        throw new AppError(409, "BAD_STATE", "Claim is not awaiting review");
      if (cl.row_version !== i.expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The claim changed; refresh and retry",
        );
      return {
        statements: [
          ...versionGuardedUpdate(
            "payment_claims",
            i.claimId,
            i.expectedVersion,
            "status='CORRECTION_REQUESTED', rejection_reason=?, correction_fields=?, updated_at=?",
            [reason, JSON.stringify(fields), c.now],
          ),
          outbox("claim.correction_requested", i.claimId, { fields }, c.now),
        ],
        outcome: {
          claimId: i.claimId,
          status: "CORRECTION_REQUESTED",
          fields,
        },
      };
    },
  );
}

export interface ClaimView {
  id: string;
  status: string;
  amountCents: number;
  transferDate: string;
  provider: string;
  accountId: string;
  reference: string;
  /** set for REJECTED and CORRECTION_REQUESTED claims */
  reason: string | null;
  correctionFields: string[] | null;
  priorClaimId: string | null;
  /** the claim that replaced this one, if any */
  successorClaimId: string | null;
  /** true when the owner is still waiting on the borrower: CORRECTION_REQUESTED with no successor */
  awaitingBorrower: boolean;
  submittedAt: string;
}

/**
 * Claims on a loan, oldest first. Owners see every claim; a borrower sees only the claims on their own loan, and a loan that is
 * not theirs returns 404 (no probing). Evidence ids are never exposed here.
 */
export async function listClaims(
  db: Db,
  actor: Actor,
  loanId: string,
): Promise<ClaimView[]> {
  const loan = await db.first<{ borrower_id: string }>(
    "SELECT borrower_id FROM loans WHERE id = ?",
    [loanId],
  );
  if (!loan) throw notFound();
  if (actor.role === "BORROWER") {
    const mine = await db.first(
      "SELECT 1 AS x FROM borrowers WHERE id = ? AND user_id = ?",
      [loan.borrower_id, actor.userId],
    );
    if (!mine) throw notFound();
  } else if (actor.role !== "OWNER") {
    throw new AppError(403, "FORBIDDEN", "Forbidden");
  }
  const rows = await db.all<{
    id: string;
    status: string;
    amount_cents: number;
    transfer_date: string;
    provider: string;
    account_id: string;
    original_reference: string;
    rejection_reason: string | null;
    correction_fields: string | null;
    prior_claim_id: string | null;
    successor: string | null;
    submitted_at: string;
  }>(
    "SELECT c.id, c.status, c.amount_cents, c.transfer_date, c.provider, c.account_id, c.original_reference, c.rejection_reason, c.correction_fields, c.prior_claim_id, (SELECT s.id FROM payment_claims s WHERE s.prior_claim_id = c.id) AS successor, c.submitted_at FROM payment_claims c WHERE c.loan_id = ? ORDER BY c.submitted_at, c.rowid",
    [loanId],
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    amountCents: r.amount_cents,
    transferDate: r.transfer_date,
    provider: r.provider,
    accountId: r.account_id,
    reference: r.original_reference,
    reason: r.rejection_reason,
    correctionFields: r.correction_fields
      ? (JSON.parse(r.correction_fields) as string[])
      : null,
    priorClaimId: r.prior_claim_id,
    successorClaimId: r.successor,
    awaitingBorrower: r.status === "CORRECTION_REQUESTED" && !r.successor,
    submittedAt: r.submitted_at,
  }));
}
