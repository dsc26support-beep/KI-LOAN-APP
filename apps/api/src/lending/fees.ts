import { randomToken } from "../crypto";
import { Stmt, stmt, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Ctx,
  auditBase,
  notFound,
  outbox,
  requireGate,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";
import { ACC, journalStatements } from "./ledger";
import { loadLedgerState, loadLoan, loadProductVersion } from "./load";

export const FEE_TYPES = ["LATE_PAYMENT", "ADMIN"] as const;
export type FeeType = (typeof FEE_TYPES)[number];
const isFeeType = (s: unknown): s is FeeType =>
  (FEE_TYPES as readonly unknown[]).includes(s);

const reasonOk = (r: unknown) => typeof r === "string" && r.trim().length >= 5;

/**
 * Defines a fee for a product version. No amounts are ever seeded: the owner creates them, and they are immutable (a change
 * means a new product version). Defining a fee does NOT make it chargeable: the loan's agreement must disclose it, and the
 * release gate must be open at the time of charging.
 */
export async function defineFee(
  c: Ctx,
  i: { productVersionId: string; feeType: string; amountCents: number },
) {
  requireOwner(c);
  return run(
    c,
    "fee.define",
    i,
    auditBase(
      c,
      "fee.define",
      "product_version",
      i.productVersionId,
      undefined,
      {
        feeType: i.feeType,
        amountCents: i.amountCents,
      },
    ),
    async () => {
      if (!isFeeType(i.feeType))
        throw new AppError(422, "VALIDATION", "Unknown fee type", {
          feeType: "invalid",
        });
      if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          amountCents: "invalid",
        });
      if (!(await loadProductVersion(c.db, i.productVersionId)))
        throw notFound();
      if (
        await c.db.first(
          "SELECT 1 AS x FROM fee_definitions WHERE product_version_id = ? AND fee_type = ?",
          [i.productVersionId, i.feeType],
        )
      )
        throw new AppError(
          409,
          "FEE_EXISTS",
          "This fee is already defined; fee definitions are immutable, so publish a new product version to change it",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM applications WHERE product_version_id = ? LIMIT 1",
          [i.productVersionId],
        )
      )
        throw new AppError(
          409,
          "PRODUCT_IN_USE",
          "Somebody has already applied under these terms; change the loan product instead",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM compliance_reviews WHERE product_version_id = ? LIMIT 1",
          [i.productVersionId],
        )
      )
        throw new AppError(
          409,
          "TERMS_CHECKED",
          "These terms have been legally checked; change the loan product instead",
        );
      const id = `FEE-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            "INSERT INTO fee_definitions(id,product_version_id,fee_type,amount_cents,created_by,created_at) VALUES (?,?,?,?,?,?)",
            id,
            i.productVersionId,
            i.feeType,
            i.amountCents,
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: { feeDefinitionId: id },
      };
    },
  );
}

/**
 * Statements for ONE fee charge (journal + record), WITHOUT the loan version guard or outbox event: the caller adds those once,
 * so several charges can share one atomic command. The amount comes from the fee disclosed in the loan's latest ACCEPTED agreement.
 * Callers must already have checked the loan is ACTIVE and the release gate is open.
 */
export async function planFeeCharge(
  c: Ctx,
  loanId: string,
  feeType: FeeType,
  periodKey: string,
  reason: string,
): Promise<{ chargeId: string; amountCents: number; statements: Stmt[] }> {
  const ag = await c.db.first<{ id: string; canonical_terms_json: string }>(
    "SELECT id, canonical_terms_json FROM agreements WHERE loan_id = ? AND status = 'ACCEPTED' ORDER BY version DESC LIMIT 1",
    [loanId],
  );
  if (!ag)
    throw new AppError(409, "BAD_STATE", "No accepted agreement on this loan");
  const terms = JSON.parse(ag.canonical_terms_json) as {
    fees?: { feeType: string; amountCents: number }[];
  };
  const disclosed = (terms.fees ?? []).find((f) => f.feeType === feeType);
  if (!disclosed)
    throw new AppError(
      422,
      "FEE_NOT_IN_AGREEMENT",
      "This fee was not disclosed in the borrower's accepted agreement",
    );
  if (
    await c.db.first(
      "SELECT 1 AS x FROM fee_charges WHERE loan_id = ? AND fee_type = ? AND period_key = ?",
      [loanId, feeType, periodKey],
    )
  )
    throw new AppError(
      409,
      "DUPLICATE_FEE",
      "This fee has already been charged for that period",
    );
  const chargeId = `CHG-${randomToken(8)}`;
  const today = tarawaDate(c.now);
  const jr = journalStatements({
    sourceType: "FEE_CHARGE",
    sourceId: chargeId,
    eventKind: "FEE",
    effectiveDate: today,
    postedAt: c.now,
    description: `Fee charged: ${feeType}`,
    lines: [
      {
        accountId: ACC.FEE_RECEIVABLE,
        debit: disclosed.amountCents,
        loanId,
      },
      { accountId: ACC.FEE_INCOME, credit: disclosed.amountCents, loanId },
    ],
  });
  return {
    chargeId,
    amountCents: disclosed.amountCents,
    statements: [
      ...jr.statements,
      stmt(
        "INSERT INTO fee_charges(id,loan_id,fee_type,period_key,amount_cents,agreement_id,charged_date,reason,journal_id,charged_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        chargeId,
        loanId,
        feeType,
        periodKey,
        disclosed.amountCents,
        ag.id,
        today,
        reason,
        jr.id,
        c.actor.userId,
        c.now,
      ),
    ],
  };
}

/**
 * Charges one fee on a loan. The amount is NEVER taken from the caller: it comes from the fee the borrower's ACCEPTED agreement
 * disclosed. Needs an open release gate, an ACTIVE loan and a reason. One charge per (loan, fee type, period key), so a retry or
 * double click cannot charge twice. Posts Dr Fees receivable / Cr Fee income.
 */
export async function chargeFee(
  c: Ctx,
  i: { loanId: string; feeType: string; periodKey: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "fee.charge",
    i,
    auditBase(c, "fee.charge", "loan", i.loanId, i.reason, {
      feeType: i.feeType,
      periodKey: i.periodKey,
    }),
    async () => {
      if (!isFeeType(i.feeType))
        throw new AppError(422, "VALIDATION", "Unknown fee type", {
          feeType: "invalid",
        });
      if (!i.periodKey || !i.periodKey.trim())
        throw new AppError(422, "VALIDATION", "A period key is required", {
          periodKey: "required",
        });
      if (!reasonOk(i.reason))
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (["DEFAULT_DECLARED", "RECOVERY"].includes(loan.credit_status))
        throw new AppError(
          409,
          "IN_DEFAULT",
          "No new fees after default is declared",
        );
      await requireGate(c, loan.product_version_id);
      const plan = await planFeeCharge(
        c,
        loan.id,
        i.feeType,
        i.periodKey.trim(),
        i.reason.trim(),
      );
      const chargeId = plan.chargeId;
      const disclosed = { amountCents: plan.amountCents };
      return {
        statements: [
          ...plan.statements,
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "updated_at = ?",
            [c.now],
          ),
          outbox("fee.charged", chargeId, { loanId: loan.id }, c.now),
        ],
        outcome: {
          chargeId,
          feeType: i.feeType,
          amountCents: disclosed.amountCents,
        },
      };
    },
  );
}

/**
 * Waives part or all of the UNPAID fees on a loan (never more than is owing). Works while the gate is closed, because it only
 * reduces what the borrower owes. Posts Dr Fee income / Cr Fees receivable.
 */
export async function waiveFees(
  c: Ctx,
  i: { loanId: string; amountCents: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "fee.waive",
    i,
    auditBase(c, "fee.waive", "loan", i.loanId, i.reason, {
      amountCents: i.amountCents,
    }),
    async () => {
      if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          amountCents: "invalid",
        });
      if (!reasonOk(i.reason))
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      const st = await loadLedgerState(c.db, loan.id);
      if (i.amountCents > st.feesDueCents)
        throw new AppError(
          409,
          "EXCEEDS_FEES_DUE",
          "Waiver is more than the unpaid fees",
          { feesDueCents: String(st.feesDueCents) },
        );
      const waiverId = `WVR-${randomToken(8)}`;
      const jr = journalStatements({
        sourceType: "FEE_WAIVER",
        sourceId: waiverId,
        eventKind: "WAIVER",
        effectiveDate: tarawaDate(c.now),
        postedAt: c.now,
        description: "Fee waived",
        lines: [
          { accountId: ACC.FEE_INCOME, debit: i.amountCents, loanId: loan.id },
          {
            accountId: ACC.FEE_RECEIVABLE,
            credit: i.amountCents,
            loanId: loan.id,
          },
        ],
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "INSERT INTO fee_waivers(id,loan_id,amount_cents,reason,journal_id,waived_by,created_at) VALUES (?,?,?,?,?,?,?)",
            waiverId,
            loan.id,
            i.amountCents,
            i.reason.trim(),
            jr.id,
            c.actor.userId,
            c.now,
          ),
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "updated_at = ?",
            [c.now],
          ),
          outbox("fee.waived", waiverId, { loanId: loan.id }, c.now),
        ],
        outcome: {
          waiverId,
          waivedCents: i.amountCents,
          feesDueCents: st.feesDueCents - i.amountCents,
        },
      };
    },
  );
}
