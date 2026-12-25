import {
  accrueTranche,
  compareDates,
  evaluateReleaseGate,
  incrementToPost,
} from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import { stmt, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Ctx,
  auditBase,
  gateEnv,
  normalizeReference,
  notFound,
  outbox,
  requireCleanEvidence,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";
import { ACC, journalStatements } from "./ledger";
import {
  LedgerState,
  LoanRow,
  loadGateProduct,
  loadLedgerState,
  loadLoan,
  loadProductVersion,
  loadRatePlan,
} from "./load";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Interest that WOULD be posted if a payment landed on `date`. Nothing is written. Frozen while the release gate is closed. */
async function pendingInterest(
  c: Ctx,
  loan: LoanRow,
  st: LedgerState,
  date: string,
): Promise<{ cents: number; frozen: boolean }> {
  const pv = (await loadProductVersion(c.db, loan.product_version_id))!;
  const allowed = evaluateReleaseGate(
    gateEnv(c),
    await loadGateProduct(c.db, pv.id, tarawaDate(c.now)),
  ).allowed;
  if (!allowed) return { cents: 0, frozen: true };
  const plan = (await loadRatePlan(c.db, pv.id, pv.synthetic === 1))!;
  let cents = 0;
  for (const t of st.tranches) {
    if (compareDates(t.originDate, date) >= 0) continue;
    cents += incrementToPost(
      accrueTranche(t, plan, date).cumulativeCents,
      t.accruedPostedCents,
    );
  }
  return { cents, frozen: false };
}

/* ------------------------------------------------------------------ reversal */

/**
 * Reverses a verified payment: the payment is flagged REVERSED (balances are derived from VERIFIED allocations, so
 * principal and interest-due are restored automatically) and a mirror-image journal is posted. Nothing is edited or deleted.
 * Only the most recent verified payment on a loan can be reversed; reverse later ones first, so allocation history stays coherent.
 */
export async function reversePayment(
  c: Ctx,
  i: { paymentId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "payment.reverse",
    i,
    auditBase(c, "payment.reverse", "payment", i.paymentId, i.reason),
    async () => {
      const reason = (i.reason ?? "").trim();
      if (reason.length < 5)
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const p = await c.db.first<{
        id: string;
        loan_id: string;
        status: string;
        journal_id: string;
      }>("SELECT id, loan_id, status, journal_id FROM payments WHERE id = ?", [
        i.paymentId,
      ]);
      if (!p) throw notFound();
      if (p.status !== "VERIFIED")
        throw new AppError(409, "BAD_STATE", "Payment is already reversed");
      const loan = await loadLoan(c.db, p.loan_id);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(
          409,
          "BAD_STATE",
          "Loan is not active; reopening a settled loan is not supported",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM payments WHERE loan_id = ? AND status = 'VERIFIED' AND rowid > (SELECT rowid FROM payments WHERE id = ?)",
          [p.loan_id, p.id],
        )
      )
        throw new AppError(
          409,
          "REVERSE_LATER_FIRST",
          "A later payment exists on this loan; reverse that one first",
        );
      // Instalment progress is counted only from payments made after the schedule's baseline, so reversing an OLDER payment would
      // silently change what the schedule says is owed. Cancel the schedule first, reverse, then create a new one.
      const sch = await c.db.first<{ baseline: number }>(
        "SELECT baseline_payment_rowid AS baseline FROM repayment_schedules WHERE loan_id = ? AND status = 'ACTIVE'",
        [p.loan_id],
      );
      if (sch) {
        const pr = (await c.db.first<{ r: number }>(
          "SELECT rowid AS r FROM payments WHERE id = ?",
          [p.id],
        ))!.r;
        if (pr <= sch.baseline)
          throw new AppError(
            409,
            "SCHEDULE_BASELINE",
            "This payment predates the active repayment schedule; cancel the schedule before reversing it",
          );
      }
      const heldExcess = (await loadLedgerState(c.db, loan.id))
        .excessBalanceCents;
      const thisExcess =
        (
          await c.db.first<{ s: number }>(
            "SELECT COALESCE(SUM(cents),0) AS s FROM payment_allocations WHERE payment_id = ? AND component = 'EXCESS'",
            [p.id],
          )
        )?.s ?? 0;
      if (thisExcess > heldExcess)
        throw new AppError(
          409,
          "EXCESS_ALREADY_REFUNDED",
          "Excess credit from this payment has already been refunded",
        );
      const lines = await c.db.all<{
        account_id: string;
        loan_id: string | null;
        tranche_id: string | null;
        debit_cents: number;
        credit_cents: number;
      }>(
        "SELECT account_id, loan_id, tranche_id, debit_cents, credit_cents FROM journal_lines WHERE journal_id = ?",
        [p.journal_id],
      );
      const rj = journalStatements({
        sourceType: "PAYMENT_REVERSAL",
        sourceId: p.id,
        eventKind: "REVERSAL",
        effectiveDate: tarawaDate(c.now),
        postedAt: c.now,
        description: "Reversal of verified payment",
        reversedJournalId: p.journal_id,
        lines: lines.map((l) => ({
          accountId: l.account_id,
          loanId: l.loan_id ?? undefined,
          trancheId: l.tranche_id ?? undefined,
          // mirror image: debits become credits and vice versa
          debit: l.credit_cents,
          credit: l.debit_cents,
        })),
      });
      return {
        statements: [
          ...rj.statements,
          stmt(
            "UPDATE payments SET status='REVERSED' WHERE id=? AND status='VERIFIED'",
            p.id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          stmt(
            "INSERT INTO payment_reversals(id,payment_id,reason,reversed_by,journal_id,reversed_at) VALUES (?,?,?,?,?,?)",
            randomToken(8),
            p.id,
            reason,
            c.actor.userId,
            rj.id,
            c.now,
          ),
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "updated_at = ?",
            [c.now],
          ),
          outbox("payment.reversed", p.id, { loanId: loan.id }, c.now),
        ],
        outcome: { paymentId: p.id, status: "REVERSED", journalId: rj.id },
      };
    },
  );
}

/* ------------------------------------------------------------------ settlement */

export interface SettlementQuote {
  loanId: string;
  asOf: string;
  principalCents: number;
  interestDueCents: number;
  feesDueCents: number;
  /** of interestDueCents, the part not yet posted (it would be accrued by a payment on asOf) */
  pendingAccrualCents: number;
  totalPayoffCents: number;
  excessCreditCents: number;
  /** true when the release gate is closed: new interest is not being charged, so this quote is NOT a live payoff figure */
  accrualFrozen: boolean;
}

/**
 * Read-only payoff quote for a payment landing on `date` (default today). A payment of exactly totalPayoffCents on that
 * date leaves zero principal and zero interest due. Owners see any loan; a borrower sees only their own (others get 404).
 */
export async function quoteSettlement(
  c: Ctx,
  i: { loanId: string; date?: string },
): Promise<SettlementQuote> {
  const loan = await loadLoan(c.db, i.loanId);
  if (!loan) throw notFound();
  if (c.actor.role === "BORROWER") {
    const mine = await c.db.first(
      "SELECT 1 AS x FROM borrowers WHERE id = ? AND user_id = ?",
      [loan.borrower_id, c.actor.userId],
    );
    if (!mine) throw notFound();
  }
  const date = i.date ?? tarawaDate(c.now);
  if (!ISO_DATE.test(date))
    throw new AppError(422, "VALIDATION", "Invalid date", { date: "invalid" });
  if (loan.lifecycle_status !== "ACTIVE")
    throw new AppError(409, "BAD_STATE", "Loan is not active");
  const st = await loadLedgerState(c.db, loan.id);
  if (st.lastAccrualThrough && compareDates(date, st.lastAccrualThrough) < 0)
    throw new AppError(
      422,
      "BACKDATED",
      "Quote date is before interest already accrued",
    );
  const pend = await pendingInterest(c, loan, st, date);
  const interestDue = st.interestDueCents + pend.cents;
  return {
    loanId: loan.id,
    asOf: date,
    principalCents: st.totalPrincipalCents,
    interestDueCents: interestDue,
    pendingAccrualCents: pend.cents,
    feesDueCents: st.feesDueCents,
    totalPayoffCents: st.totalPrincipalCents + interestDue + st.feesDueCents,
    excessCreditCents: st.excessBalanceCents,
    accrualFrozen: pend.frozen,
  };
}

/**
 * Closes a loan as SETTLED. Requires: active, at least one verified tranche, none pending, zero principal, zero interest
 * due (including interest that would accrue today) and no unrefunded excess credit (refunds are not implemented yet).
 * Releases the borrower's open-loan commitment and writes an immutable settlement record.
 */
export async function closeLoan(
  c: Ctx,
  i: { loanId: string; expectedVersion: number },
) {
  requireOwner(c);
  return run(
    c,
    "loan.close",
    i,
    auditBase(c, "loan.close", "loan", i.loanId),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (loan.row_version !== i.expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The loan changed; refresh and retry",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM tranches WHERE loan_id = ? AND status = 'PENDING'",
          [loan.id],
        )
      )
        throw new AppError(
          409,
          "PENDING_TRANCHE",
          "A disbursement is still pending verification",
        );
      const st = await loadLedgerState(c.db, loan.id);
      if (!st.tranches.length)
        throw new AppError(409, "NOTHING_DISBURSED", "Nothing was disbursed");
      const today = tarawaDate(c.now);
      const pend = await pendingInterest(c, loan, st, today);
      if (
        st.totalPrincipalCents !== 0 ||
        st.interestDueCents !== 0 ||
        st.feesDueCents !== 0 ||
        pend.cents !== 0
      )
        throw new AppError(
          409,
          "BALANCE_OUTSTANDING",
          "Principal or interest is still owing",
          {
            principalCents: String(st.totalPrincipalCents),
            interestDueCents: String(st.interestDueCents + pend.cents),
            feesDueCents: String(st.feesDueCents),
          },
        );
      if (st.excessBalanceCents > 0)
        throw new AppError(
          409,
          "EXCESS_UNREFUNDED",
          "Excess credit must be refunded before closing (use refundExcess)",
        );
      const disbursed = st.tranches.reduce((a, t) => a + t.disbursedCents, 0);
      return {
        statements: [
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "lifecycle_status='CLOSED', closure_status='SETTLED', updated_at=?",
            [c.now],
          ),
          stmt(
            "UPDATE loan_commitments SET released_at=?, release_reason='SETTLED' WHERE loan_id=? AND released_at IS NULL",
            c.now,
            loan.id,
          ),
          stmt(
            "INSERT INTO loan_settlements(id,loan_id,settled_date,principal_paid_cents,interest_paid_cents,closed_by,closed_at) VALUES (?,?,?,?,?,?,?)",
            randomToken(8),
            loan.id,
            today,
            disbursed,
            st.interestPaidCents,
            c.actor.userId,
            c.now,
          ),
          outbox("loan.settled", loan.id, {}, c.now),
        ],
        outcome: { loanId: loan.id, status: "CLOSED", settledDate: today },
      };
    },
  );
}

/* ------------------------------------------------------------------ excess-credit refund */

/**
 * Records a refund of borrower excess credit (an overpayment held as a liability). The system never moves money: the owner
 * confirms a transfer they have made, with CLEAN evidence and a unique provider/account/reference. The amount cannot
 * exceed the credit held (checked here and again by a database trigger). Posts Dr Excess payable / Cr paying account.
 */
export async function refundExcess(
  c: Ctx,
  i: {
    loanId: string;
    amountCents: number;
    transferDate: string;
    accountId: string;
    provider: string;
    reference: string;
    evidenceId: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "excess.refund",
    i,
    auditBase(c, "excess.refund", "loan", i.loanId, undefined, {
      amountCents: i.amountCents,
    }),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          amountCents: "invalid",
        });
      if (
        !ISO_DATE.test(i.transferDate) ||
        compareDates(i.transferDate, tarawaDate(c.now)) > 0
      )
        throw new AppError(422, "VALIDATION", "Invalid or future date", {
          transferDate: "invalid",
        });
      const ref = normalizeReference(i.reference ?? "");
      if (!ref || !(i.provider ?? "").trim())
        throw new AppError(
          422,
          "VALIDATION",
          "Provider and reference are required",
        );
      const acct = await c.db.first<{ ledger_account_id: string }>(
        "SELECT ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
        [i.accountId],
      );
      if (!acct)
        throw new AppError(422, "VALIDATION", "Unknown account", {
          accountId: "invalid",
        });
      await requireCleanEvidence(c.db, i.evidenceId);
      if (
        await c.db.first(
          "SELECT 1 AS x FROM excess_refunds WHERE provider = ? AND account_id = ? AND normalized_reference = ?",
          [i.provider, i.accountId, ref],
        )
      )
        throw new AppError(
          409,
          "DUPLICATE_REFUND",
          "This transfer has already been recorded",
        );
      const st = await loadLedgerState(c.db, loan.id);
      if (i.amountCents > st.excessBalanceCents)
        throw new AppError(
          409,
          "EXCEEDS_EXCESS_CREDIT",
          "Refund is more than the excess credit held",
          { heldCents: String(st.excessBalanceCents) },
        );
      const refundId = `RFD-${randomToken(8)}`;
      const jr = journalStatements({
        sourceType: "EXCESS_REFUND",
        sourceId: refundId,
        eventKind: "REFUND",
        effectiveDate: i.transferDate,
        postedAt: c.now,
        description: "Refund of borrower excess credit",
        lines: [
          {
            accountId: ACC.EXCESS_PAYABLE,
            debit: i.amountCents,
            loanId: loan.id,
          },
          {
            accountId: acct.ledger_account_id,
            credit: i.amountCents,
            loanId: loan.id,
          },
        ],
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "INSERT INTO excess_refunds(id,loan_id,amount_cents,refunded_date,account_id,provider,normalized_reference,evidence_id,journal_id,refunded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            refundId,
            loan.id,
            i.amountCents,
            i.transferDate,
            i.accountId,
            i.provider,
            ref,
            i.evidenceId,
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
          outbox("excess.refunded", refundId, { loanId: loan.id }, c.now),
        ],
        outcome: {
          refundId,
          refundedCents: i.amountCents,
          remainingExcessCents: st.excessBalanceCents - i.amountCents,
        },
      };
    },
  );
}
