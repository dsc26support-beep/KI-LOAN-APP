import { compareDates } from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import { Stmt, stmt, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Ctx,
  auditBase,
  normalizeReference,
  notFound,
  outbox,
  requireCleanEvidence,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";
import { ACC, journalStatements } from "./ledger";
import { LoanRow, loadLedgerState, loadLoan } from "./load";
import { scheduleState } from "./schedules";

/*
 * Default, write-off, recovery and debt release.
 *
 * Policy (engineering defaults, UNVERIFIED, accountant/legal sign-off required before real use):
 *  - declaring default changes credit status only; it never moves money and never changes what is owed;
 *  - a write-off removes POSTED principal, interest and fees from the books (unposted accrual is never recognised);
 *  - after write-off the loan is CLOSED / WRITTEN_OFF_NOT_RELEASED and the borrower's open-loan commitment stays open;
 *  - cash received afterwards is a RECOVERY (income), not a payment, and can never exceed the written-off total;
 *  - releasing the debt is final: it frees the borrower's commitment and refuses further recoveries.
 * Nothing here is exposed over HTTP yet; the HTTP layer must require owner MFA step-up for these actions.
 */

const STARTABLE = ["CURRENT", "OVERDUE", "RESTRUCTURED"];

function reasonOf(reason: string | undefined, min: number): string {
  const r = (reason ?? "").trim();
  if (r.length < min)
    throw new AppError(422, "VALIDATION", "A reason is required", {
      reason: `min ${min} characters`,
    });
  return r;
}

function statusEvent(
  c: Ctx,
  loanId: string,
  from: string,
  to: string,
  basis: string,
  reason: string,
): Stmt {
  return stmt(
    "INSERT INTO loan_status_events(id,loan_id,from_status,to_status,basis,reason,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)",
    randomToken(8),
    loanId,
    from,
    to,
    basis,
    reason,
    c.actor.userId,
    c.now,
  );
}

async function ownerLoan(
  c: Ctx,
  loanId: string,
  expectedVersion: number,
): Promise<LoanRow> {
  const loan = await loadLoan(c.db, loanId);
  if (!loan) throw notFound();
  if (loan.row_version !== expectedVersion)
    throw new AppError(
      409,
      "STALE_VERSION",
      "The loan changed; refresh and retry",
    );
  return loan;
}

/** Marks a loan as in default. Basis OVERDUE_INSTALMENT needs a currently overdue instalment; OWNER_DETERMINATION needs a longer reason. */
export async function declareDefault(
  c: Ctx,
  i: {
    loanId: string;
    expectedVersion: number;
    basis: "OVERDUE_INSTALMENT" | "OWNER_DETERMINATION";
    reason: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "loan.declare_default",
    i,
    auditBase(c, "loan.declare_default", "loan", i.loanId, i.reason),
    async () => {
      if (i.basis !== "OVERDUE_INSTALMENT" && i.basis !== "OWNER_DETERMINATION")
        throw new AppError(422, "VALIDATION", "Invalid basis", {
          basis: "invalid",
        });
      const reason = reasonOf(
        i.reason,
        i.basis === "OWNER_DETERMINATION" ? 20 : 10,
      );
      const loan = await ownerLoan(c, i.loanId, i.expectedVersion);
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (!STARTABLE.includes(loan.credit_status))
        throw new AppError(409, "BAD_STATE", "Loan is already in default");
      const st = await loadLedgerState(c.db, loan.id);
      if (st.totalPrincipalCents <= 0)
        throw new AppError(409, "NOTHING_OWING", "No principal is outstanding");
      if (i.basis === "OVERDUE_INSTALMENT") {
        const sch = await scheduleState(c.db, loan.id, tarawaDate(c.now));
        if (!sch || sch.overdueCount === 0)
          throw new AppError(
            422,
            "NOT_OVERDUE",
            "No instalment is overdue; use OWNER_DETERMINATION with a full reason",
          );
      }
      return {
        statements: [
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "credit_status='DEFAULT_DECLARED', updated_at=?",
            [c.now],
          ),
          statusEvent(
            c,
            loan.id,
            loan.credit_status,
            "DEFAULT_DECLARED",
            i.basis,
            reason,
          ),
          outbox("loan.default_declared", loan.id, {}, c.now),
        ],
        outcome: { loanId: loan.id, creditStatus: "DEFAULT_DECLARED" },
      };
    },
  );
}

/** Takes a loan back out of default (before recovery or write-off). It returns to OVERDUE if an instalment is overdue, otherwise CURRENT. */
export async function revokeDefault(
  c: Ctx,
  i: { loanId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "loan.revoke_default",
    i,
    auditBase(c, "loan.revoke_default", "loan", i.loanId, i.reason),
    async () => {
      const reason = reasonOf(i.reason, 10);
      const loan = await ownerLoan(c, i.loanId, i.expectedVersion);
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (loan.credit_status !== "DEFAULT_DECLARED")
        throw new AppError(409, "BAD_STATE", "Loan is not in declared default");
      const sch = await scheduleState(c.db, loan.id, tarawaDate(c.now));
      const to = sch && sch.overdueCount > 0 ? "OVERDUE" : "CURRENT";
      return {
        statements: [
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "credit_status=?, updated_at=?",
            [to, c.now],
          ),
          statusEvent(c, loan.id, "DEFAULT_DECLARED", to, "REVOKED", reason),
          outbox("loan.default_revoked", loan.id, {}, c.now),
        ],
        outcome: { loanId: loan.id, creditStatus: to },
      };
    },
  );
}

/** Marks that collection effort has started (DEFAULT_DECLARED -> RECOVERY). Status only. */
export async function startRecovery(
  c: Ctx,
  i: { loanId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "loan.start_recovery",
    i,
    auditBase(c, "loan.start_recovery", "loan", i.loanId, i.reason),
    async () => {
      const reason = reasonOf(i.reason, 10);
      const loan = await ownerLoan(c, i.loanId, i.expectedVersion);
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (loan.credit_status !== "DEFAULT_DECLARED")
        throw new AppError(409, "BAD_STATE", "Loan is not in declared default");
      return {
        statements: [
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "credit_status='RECOVERY', updated_at=?",
            [c.now],
          ),
          statusEvent(
            c,
            loan.id,
            "DEFAULT_DECLARED",
            "RECOVERY",
            "RECOVERY_STARTED",
            reason,
          ),
          outbox("loan.recovery_started", loan.id, {}, c.now),
        ],
        outcome: { loanId: loan.id, creditStatus: "RECOVERY" },
      };
    },
  );
}

/**
 * Writes off what is outstanding: posted principal (per tranche), posted interest due and fees due. Journals: Dr Bad debt expense /
 * Cr Principal receivable; Dr Interest income / Cr Interest receivable; Dr Fee income / Cr Fee receivable. The loan becomes CLOSED,
 * WRITTEN_OFF, WRITTEN_OFF_NOT_RELEASED; the active schedule is cancelled. Refuses while anything is unresolved (pending tranche,
 * unverified claim, held excess credit) so a write-off never hides a half-finished event.
 */
export async function writeOffLoan(
  c: Ctx,
  i: { loanId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "loan.write_off",
    i,
    auditBase(c, "loan.write_off", "loan", i.loanId, i.reason),
    async () => {
      const reason = reasonOf(i.reason, 10);
      const loan = await ownerLoan(c, i.loanId, i.expectedVersion);
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (!["DEFAULT_DECLARED", "RECOVERY"].includes(loan.credit_status))
        throw new AppError(
          409,
          "DEFAULT_REQUIRED",
          "Declare default before writing a loan off",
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
      if (
        await c.db.first(
          // a report the borrower has already corrected is settled by its replacement
          "SELECT 1 AS x FROM payment_claims c WHERE loan_id = ? AND (status = 'SUBMITTED' OR (status = 'CORRECTION_REQUESTED' AND NOT EXISTS (SELECT 1 FROM payment_claims s WHERE s.prior_claim_id = c.id)))",
          [loan.id],
        )
      )
        throw new AppError(
          409,
          "PENDING_CLAIM",
          "A payment claim is still unresolved",
        );
      const st = await loadLedgerState(c.db, loan.id);
      if (st.excessBalanceCents > 0)
        throw new AppError(
          409,
          "EXCESS_HELD",
          "Excess credit must be refunded first (use refundExcess)",
        );
      const principal = st.totalPrincipalCents;
      const interest = st.interestDueCents;
      const fees = st.feesDueCents;
      if (principal + interest + fees <= 0)
        throw new AppError(
          409,
          "NOTHING_OWING",
          "Nothing is outstanding; use closeLoan",
        );
      const today = tarawaDate(c.now);
      const woId = `WO-${randomToken(8)}`;
      const open = st.tranches.filter((t) => t.outstandingCents > 0);
      const jr = journalStatements({
        sourceType: "WRITE_OFF",
        sourceId: woId,
        eventKind: "WRITE_OFF",
        effectiveDate: today,
        postedAt: c.now,
        description: "Write-off of defaulted loan",
        lines: [
          ...open.flatMap((t) => [
            {
              accountId: ACC.BAD_DEBT_EXPENSE,
              debit: t.outstandingCents,
              loanId: loan.id,
              trancheId: t.id,
            },
            {
              accountId: ACC.PRINCIPAL_RECEIVABLE,
              credit: t.outstandingCents,
              loanId: loan.id,
              trancheId: t.id,
            },
          ]),
          { accountId: ACC.INTEREST_INCOME, debit: interest, loanId: loan.id },
          {
            accountId: ACC.INTEREST_RECEIVABLE,
            credit: interest,
            loanId: loan.id,
          },
          { accountId: ACC.FEE_INCOME, debit: fees, loanId: loan.id },
          { accountId: ACC.FEE_RECEIVABLE, credit: fees, loanId: loan.id },
        ],
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "INSERT INTO writeoffs(id,loan_id,principal_cents,interest_cents,fee_cents,reason,written_off_date,journal_id,written_off_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            woId,
            loan.id,
            principal,
            interest,
            fees,
            reason,
            today,
            jr.id,
            c.actor.userId,
            c.now,
          ),
          ...open.map((t) =>
            stmt(
              "INSERT INTO writeoff_principal(writeoff_id,tranche_id,cents) VALUES (?,?,?)",
              woId,
              t.id,
              t.outstandingCents,
            ),
          ),
          // must follow the writeoffs insert: database triggers require the record before the status can change
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "lifecycle_status='CLOSED', credit_status='WRITTEN_OFF', closure_status='WRITTEN_OFF_NOT_RELEASED', updated_at=?",
            [c.now],
          ),
          stmt(
            "UPDATE repayment_schedules SET status='CANCELLED' WHERE loan_id = ? AND status = 'ACTIVE'",
            loan.id,
          ),
          statusEvent(
            c,
            loan.id,
            loan.credit_status,
            "WRITTEN_OFF",
            "WRITTEN_OFF",
            reason,
          ),
          outbox("loan.written_off", loan.id, { writeoffId: woId }, c.now),
        ],
        outcome: {
          loanId: loan.id,
          writeoffId: woId,
          principalCents: principal,
          interestCents: interest,
          feeCents: fees,
          closureStatus: "WRITTEN_OFF_NOT_RELEASED",
        },
      };
    },
  );
}

/**
 * Records cash received from a borrower AFTER write-off. Posts Dr receiving account / Cr Bad debt recoveries. It is income, not a
 * payment: nothing is allocated to principal and the borrower's balances do not change. The total can never exceed what was written
 * off (checked here and by a trigger). When fully recovered the loan becomes SETTLED and the borrower's commitment is released.
 */
export async function recordRecovery(
  c: Ctx,
  i: {
    loanId: string;
    amountCents: number;
    receivedDate: string;
    accountId: string;
    provider: string;
    reference: string;
    evidenceId: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "loan.record_recovery",
    i,
    auditBase(c, "loan.record_recovery", "loan", i.loanId, undefined, {
      amountCents: i.amountCents,
    }),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.closure_status !== "WRITTEN_OFF_NOT_RELEASED")
        throw new AppError(
          409,
          "BAD_STATE",
          "Recoveries apply only to a written-off loan whose debt is not released",
        );
      if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          amountCents: "invalid",
        });
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(i.receivedDate) ||
        compareDates(i.receivedDate, tarawaDate(c.now)) > 0
      )
        throw new AppError(422, "VALIDATION", "Invalid or future date", {
          receivedDate: "invalid",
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
      const dup = await c.db.first(
        "SELECT 1 AS x FROM payments WHERE provider = ? AND account_id = ? AND normalized_reference = ? UNION ALL SELECT 1 FROM recoveries WHERE provider = ? AND account_id = ? AND normalized_reference = ?",
        [i.provider, i.accountId, ref, i.provider, i.accountId, ref],
      );
      if (dup)
        throw new AppError(
          409,
          "DUPLICATE_TRANSFER",
          "This transfer has already been recorded",
        );
      const wo = (await c.db.first<{ t: number }>(
        "SELECT COALESCE(SUM(principal_cents + interest_cents + fee_cents),0) AS t FROM writeoffs WHERE loan_id = ?",
        [loan.id],
      ))!.t;
      const got = (await c.db.first<{ s: number }>(
        "SELECT COALESCE(SUM(amount_cents),0) AS s FROM recoveries WHERE loan_id = ?",
        [loan.id],
      ))!.s;
      const remaining = wo - got;
      if (i.amountCents > remaining)
        throw new AppError(
          409,
          "EXCEEDS_WRITTEN_OFF",
          "Recovery is more than the written-off balance",
          { remainingCents: String(remaining) },
        );
      const full = i.amountCents === remaining;
      const recId = `REC-${randomToken(8)}`;
      const jr = journalStatements({
        sourceType: "RECOVERY",
        sourceId: recId,
        eventKind: "RECOVERY",
        effectiveDate: i.receivedDate,
        postedAt: c.now,
        description: "Recovery on written-off loan",
        lines: [
          {
            accountId: acct.ledger_account_id,
            debit: i.amountCents,
            loanId: loan.id,
          },
          {
            accountId: ACC.BAD_DEBT_RECOVERIES,
            credit: i.amountCents,
            loanId: loan.id,
          },
        ],
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "INSERT INTO recoveries(id,loan_id,amount_cents,received_date,account_id,provider,normalized_reference,evidence_id,journal_id,recorded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            recId,
            loan.id,
            i.amountCents,
            i.receivedDate,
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
            full ? "closure_status='SETTLED', updated_at=?" : "updated_at=?",
            [c.now],
          ),
          ...(full
            ? [
                stmt(
                  "UPDATE loan_commitments SET released_at=?, release_reason='RECOVERED_IN_FULL' WHERE loan_id=? AND released_at IS NULL",
                  c.now,
                  loan.id,
                ),
              ]
            : []),
          outbox("loan.recovery_recorded", recId, { loanId: loan.id }, c.now),
        ],
        outcome: {
          recoveryId: recId,
          recoveredCents: i.amountCents,
          remainingCents: remaining - i.amountCents,
          closureStatus: full ? "SETTLED" : "WRITTEN_OFF_NOT_RELEASED",
        },
      };
    },
  );
}

/** Forgives the remaining written-off debt. Final: frees the borrower's open-loan commitment and refuses any further recovery. */
export async function releaseDebt(
  c: Ctx,
  i: { loanId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "loan.release_debt",
    i,
    auditBase(c, "loan.release_debt", "loan", i.loanId, i.reason),
    async () => {
      const reason = reasonOf(i.reason, 10);
      const loan = await ownerLoan(c, i.loanId, i.expectedVersion);
      if (loan.closure_status !== "WRITTEN_OFF_NOT_RELEASED")
        throw new AppError(
          409,
          "BAD_STATE",
          "Only a written-off loan whose debt is not released can be released",
        );
      return {
        statements: [
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "closure_status='DEBT_RELEASED', updated_at=?",
            [c.now],
          ),
          stmt(
            "UPDATE loan_commitments SET released_at=?, release_reason='DEBT_RELEASED' WHERE loan_id=? AND released_at IS NULL",
            c.now,
            loan.id,
          ),
          outbox("loan.debt_released", loan.id, { reason }, c.now),
        ],
        outcome: { loanId: loan.id, closureStatus: "DEBT_RELEASED" },
      };
    },
  );
}

/** Owner-only history of credit-status changes, oldest first. */
export async function loanStatusHistory(c: Ctx, loanId: string) {
  requireOwner(c);
  return c.db.all<{
    from_status: string;
    to_status: string;
    basis: string;
    reason: string;
    actor_id: string;
    created_at: string;
  }>(
    "SELECT from_status, to_status, basis, reason, actor_id, created_at FROM loan_status_events WHERE loan_id = ? ORDER BY rowid",
    [loanId],
  );
}
