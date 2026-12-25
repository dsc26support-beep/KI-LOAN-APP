import {
  ReleaseGateError,
  accrueTranche,
  ageOn,
  allocatePayment,
  assertReleaseGate,
  compareDates,
  evaluateReleaseGate,
  incrementToPost,
  type GateEnvironment,
} from "../../../../packages/domain/src";
import { CommandSpec, CommandPlan, executeCommand } from "../command";
import { randomToken, sha256Hex } from "../crypto";
import { Db, Stmt, stmt, versionGuardedUpdate } from "../db";
import { issueChallenge, verifyChallenge } from "../otp";
import { SmsPort } from "../auth";
import { currentProfile } from "../profile";
import { AppError, canonicalJson } from "../util";
import { ACC, journalStatements } from "./ledger";
import {
  loadGateProduct,
  loadLedgerState,
  loadLoan,
  loadProductVersion,
  loadRatePlan,
} from "./load";
import { requireOffered } from "./products";

export interface Actor {
  userId: string;
  role: "OWNER" | "BORROWER";
}

export interface Ctx {
  db: Db;
  actor: Actor;
  /** server environment; the client can never influence this */
  env: { appEnv: unknown; liveLendingEnabled: unknown };
  now: string;
  idempotencyKey: string;
}

/** Business dates are local Pacific/Tarawa (UTC+12, no DST). */
export const tarawaDate = (nowIso: string) =>
  new Date(Date.parse(nowIso) + 12 * 3_600_000).toISOString().slice(0, 10);
export const normalizeReference = (s: string) =>
  s.trim().toUpperCase().replace(/[\s-]/g, "");
const maskRef = (r: string) =>
  r.length <= 4 ? "****" : `${"*".repeat(r.length - 4)}${r.slice(-4)}`;

export const gateEnv = (c: Ctx): GateEnvironment => ({
  appEnv: c.env.appEnv,
  liveLendingEnabled: c.env.liveLendingEnabled,
  today: tarawaDate(c.now),
});

export async function requireGate(
  c: Ctx,
  productVersionId: string,
): Promise<void> {
  try {
    assertReleaseGate(
      gateEnv(c),
      await loadGateProduct(c.db, productVersionId, tarawaDate(c.now)),
    );
  } catch (e) {
    if (e instanceof ReleaseGateError)
      throw new AppError(422, "RELEASE_GATE_CLOSED", e.message);
    throw e;
  }
}

export function requireOwner(c: Ctx): void {
  if (c.actor.role !== "OWNER")
    throw new AppError(403, "FORBIDDEN", "Forbidden");
}

async function borrowerOf(
  c: Ctx,
): Promise<{ id: string; dob: string; verification: string }> {
  const b = await c.db.first<{
    id: string;
    date_of_birth: string;
    verification_status: string;
  }>(
    "SELECT id, date_of_birth, verification_status FROM borrowers WHERE user_id = ?",
    [c.actor.userId],
  );
  if (!b) throw new AppError(403, "FORBIDDEN", "Forbidden");
  return {
    id: b.id,
    dob: b.date_of_birth,
    verification: b.verification_status,
  };
}

/** 404 (not 403) for other people's resources so IDs cannot be probed. */
export const notFound = () => new AppError(404, "NOT_FOUND", "Not found");

export function run<O>(
  c: Ctx,
  operation: string,
  payload: unknown,
  audit: CommandSpec<O>["audit"],
  build: () => Promise<CommandPlan<O>>,
) {
  return executeCommand<O>({
    db: c.db,
    principalId: c.actor.userId,
    operation,
    idempotencyKey: c.idempotencyKey,
    payload,
    now: c.now,
    audit,
    build,
  });
}

export const outbox = (
  topic: string,
  resourceId: string,
  payload: unknown,
  now: string,
): Stmt =>
  stmt(
    "INSERT INTO outbox(id,event_id,topic,resource_id,payload_json,created_at) VALUES (?,?,?,?,?,?)",
    randomToken(8),
    randomToken(12),
    topic,
    resourceId,
    JSON.stringify(payload),
    now,
  );

export const auditBase = (
  c: Ctx,
  action: string,
  resourceType: string,
  resourceId: string,
  reason?: string,
  details?: unknown,
) => ({
  id: randomToken(12),
  action,
  resourceType,
  resourceId,
  createdAt: c.now,
  reason: reason ?? null,
  details,
});

export async function requireCleanEvidence(
  db: Db,
  evidenceId: string,
  uploaderUserId?: string,
): Promise<void> {
  const a = await db.first<{ scan_status: string; uploader_id: string }>(
    "SELECT scan_status, uploader_id FROM attachments WHERE id = ?",
    [evidenceId],
  );
  if (!a || (uploaderUserId && a.uploader_id !== uploaderUserId))
    throw new AppError(422, "EVIDENCE_INVALID", "Evidence not found", {
      evidenceId: "invalid",
    });
  if (a.scan_status !== "CLEAN")
    throw new AppError(
      422,
      "EVIDENCE_NOT_CLEAN",
      "Evidence has not passed the malware scan",
      { evidenceId: "unscanned" },
    );
}

/* ------------------------------------------------------------------ applications */

export async function submitApplication(
  c: Ctx,
  i: { applicationId: string; expectedVersion: number },
) {
  return run(
    c,
    "application.submit",
    i,
    auditBase(c, "application.submit", "application", i.applicationId),
    async () => {
      const app = await c.db.first<{
        borrower_id: string;
        product_version_id: string;
        requested_cents: number;
        status: string;
        row_version: number;
      }>(
        "SELECT borrower_id, product_version_id, requested_cents, status, row_version FROM applications WHERE id = ?",
        [i.applicationId],
      );
      if (!app) throw notFound();
      if (
        c.actor.role === "BORROWER" &&
        app.borrower_id !== (await borrowerOf(c)).id
      )
        throw notFound();
      if (app.status !== "DRAFT")
        throw new AppError(409, "BAD_STATE", "Only a draft can be submitted");
      await requireGate(c, app.product_version_id);
      await requireOffered(c.db, app.product_version_id);
      const pv = (await loadProductVersion(c.db, app.product_version_id))!;
      if (
        app.requested_cents < pv.min_cents ||
        app.requested_cents > pv.max_cents
      )
        throw new AppError(
          422,
          "AMOUNT_OUT_OF_BOUNDS",
          "Requested amount is outside the product limits",
        );
      return {
        statements: versionGuardedUpdate(
          "applications",
          i.applicationId,
          i.expectedVersion,
          "status = 'SUBMITTED', submitted_at = ?, updated_at = ?",
          [c.now, c.now],
        ),
        outcome: { applicationId: i.applicationId, status: "SUBMITTED" },
      };
    },
  );
}

export async function approveApplication(
  c: Ctx,
  i: {
    applicationId: string;
    approvedCents: number;
    expectedVersion: number;
    reason: string;
  },
) {
  requireOwner(c);
  if (!i.reason.trim())
    throw new AppError(422, "VALIDATION", "A decision reason is required", {
      reason: "required",
    });
  return run(
    c,
    "application.approve",
    i,
    auditBase(
      c,
      "application.approve",
      "application",
      i.applicationId,
      i.reason,
      { approvedCents: i.approvedCents },
    ),
    async () => {
      const app = await c.db.first<{
        borrower_id: string;
        product_version_id: string;
        requested_cents: number;
        status: string;
      }>(
        "SELECT borrower_id, product_version_id, requested_cents, status FROM applications WHERE id = ?",
        [i.applicationId],
      );
      if (!app) throw notFound();
      if (!["SUBMITTED", "UNDER_REVIEW"].includes(app.status))
        throw new AppError(
          409,
          "BAD_STATE",
          "Application is not awaiting a decision",
        );
      await requireGate(c, app.product_version_id);
      const pv = (await loadProductVersion(c.db, app.product_version_id))!;
      if (
        !Number.isSafeInteger(i.approvedCents) ||
        i.approvedCents < pv.min_cents ||
        i.approvedCents > pv.max_cents ||
        i.approvedCents > app.requested_cents
      )
        throw new AppError(
          422,
          "AMOUNT_OUT_OF_BOUNDS",
          "Approved amount must be within product limits and not above the request",
          { approvedCents: "invalid" },
        );
      const b = await c.db.first<{
        date_of_birth: string;
        verification_status: string;
      }>(
        "SELECT date_of_birth, verification_status FROM borrowers WHERE id = ?",
        [app.borrower_id],
      );
      if (!b || b.verification_status !== "VERIFIED")
        throw new AppError(
          422,
          "BORROWER_NOT_VERIFIED",
          "Borrower identity is not verified",
        );
      if (ageOn(b.date_of_birth, tarawaDate(c.now)) < 18)
        throw new AppError(422, "UNDERAGE", "Borrower must be at least 18");
      const open = await c.db.first(
        "SELECT 1 AS x FROM loan_commitments WHERE borrower_id = ? AND released_at IS NULL",
        [app.borrower_id],
      );
      if (open)
        throw new AppError(
          409,
          "OPEN_LOAN_EXISTS",
          "Borrower already has an open loan commitment",
        );
      const loanId = `LON-${randomToken(8)}`;
      return {
        statements: [
          ...versionGuardedUpdate(
            "applications",
            i.applicationId,
            i.expectedVersion,
            "status = 'APPROVED', updated_at = ?",
            [c.now],
          ),
          stmt(
            "INSERT INTO loans(id,borrower_id,application_id,approved_cap_cents,created_at,updated_at) VALUES (?,?,?,?,?,?)",
            loanId,
            app.borrower_id,
            i.applicationId,
            i.approvedCents,
            c.now,
            c.now,
          ),
          // the partial unique index makes a concurrent second approval for the same borrower fail atomically
          stmt(
            "INSERT INTO loan_commitments(id,borrower_id,loan_id,opened_at) VALUES (?,?,?,?)",
            randomToken(8),
            app.borrower_id,
            loanId,
            c.now,
          ),
          outbox("application.approved", i.applicationId, { loanId }, c.now),
        ],
        outcome: { loanId, approvedCents: i.approvedCents },
      };
    },
  );
}

/* ------------------------------------------------------------------ agreements */

export async function createAgreement(c: Ctx, i: { loanId: string }) {
  requireOwner(c);
  return run(
    c,
    "agreement.create",
    i,
    auditBase(c, "agreement.create", "loan", i.loanId),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "PENDING_AGREEMENT")
        throw new AppError(
          409,
          "BAD_STATE",
          "Loan is not awaiting an agreement",
        );
      await requireGate(c, loan.product_version_id);
      const pv = (await loadProductVersion(c.db, loan.product_version_id))!;
      const plan = (await loadRatePlan(c.db, pv.id, pv.synthetic === 1))!;
      const prev = await c.db.first<{ id: string; v: number }>(
        "SELECT id, MAX(version) AS v FROM agreements WHERE loan_id = ?",
        [i.loanId],
      );
      const version = (prev?.v ?? 0) + 1;
      // fees are disclosed in the frozen, hashed terms; a fee not listed here can never be charged on this loan
      const fees = await c.db.all<{ fee_type: string; amount_cents: number }>(
        "SELECT fee_type, amount_cents FROM fee_definitions WHERE product_version_id = ? ORDER BY fee_type",
        [pv.id],
      );
      // frozen with the rest: a later change of name does not touch agreements already made
      const lender = await currentProfile(c.db);
      const terms = {
        schemaVersion: 1,
        ...(lender
          ? {
              lender: {
                name: lender.name,
                ...(lender.address ? { address: lender.address } : {}),
                ...(lender.phone ? { phone: lender.phone } : {}),
              },
            }
          : {}),
        loanId: i.loanId,
        version,
        currency: "AUD",
        approvedCapCents: loan.approved_cap_cents,
        productVersionId: pv.id,
        durationUnit: pv.duration_unit,
        graceDays: pv.grace_days,
        ratePlan: { version: plan.version, bands: plan.bands },
        interest:
          "reducing balance, daily pro-rata, per tranche from verified transfer date, no compounding",
        fees: fees.map((f) => ({
          feeType: f.fee_type,
          amountCents: f.amount_cents,
        })),
        allocationOrder: "interest, principal, authorised fees, excess credit",
        firstInstalment:
          "14 days after verified transfer unless another date is agreed in writing",
      };
      const id = `AGR-${randomToken(8)}`;
      const sha = await sha256Hex(canonicalJson(terms));
      return {
        statements: [
          stmt(
            "UPDATE agreements SET status = 'SUPERSEDED' WHERE loan_id = ? AND status = 'PRESENTED'",
            i.loanId,
          ),
          stmt(
            "INSERT INTO agreements(id,loan_id,version,canonical_terms_json,sha256,presented_at) VALUES (?,?,?,?,?,?)",
            id,
            i.loanId,
            version,
            canonicalJson(terms),
            sha,
            c.now,
          ),
        ],
        outcome: { agreementId: id, version, sha256: sha },
      };
    },
  );
}

export async function startAgreementAcceptance(
  c: Ctx,
  sms: SmsPort,
  pepper: string,
  i: { agreementId: string },
): Promise<{ challengeId: string }> {
  const ag = await c.db.first<{
    sha256: string;
    status: string;
    borrower_id: string;
  }>(
    "SELECT a.sha256, a.status, l.borrower_id FROM agreements a JOIN loans l ON l.id = a.loan_id WHERE a.id = ?",
    [i.agreementId],
  );
  const me = await borrowerOf(c);
  if (!ag || ag.borrower_id !== me.id) throw notFound();
  if (ag.status !== "PRESENTED")
    throw new AppError(
      409,
      "BAD_STATE",
      "This agreement version is no longer open for acceptance",
    );
  const phone = (await c.db.first<{ identifier: string }>(
    "SELECT identifier FROM users WHERE id = ?",
    [c.actor.userId],
  ))!.identifier;
  const ch = await issueChallenge(c.db, {
    id: randomToken(12),
    userId: c.actor.userId,
    purpose: "AGREEMENT_ACCEPT",
    agreementHash: ag.sha256,
    pepper,
    now: c.now,
  });
  await sms.sendAuthCode(phone, ch.code);
  return { challengeId: ch.id };
}

export async function acceptAgreementDigital(
  c: Ctx,
  pepper: string,
  i: { agreementId: string; challengeId: string; code: string },
) {
  let otpChecked = false;
  return run(
    c,
    "agreement.accept",
    { agreementId: i.agreementId, challengeId: i.challengeId },
    auditBase(c, "agreement.accept", "agreement", i.agreementId),
    async () => {
      const ag = await c.db.first<{
        sha256: string;
        status: string;
        loan_id: string;
        borrower_id: string;
        product_version_id: string;
        lifecycle_status: string;
      }>(
        "SELECT a.sha256, a.status, a.loan_id, l.borrower_id, ap.product_version_id, l.lifecycle_status FROM agreements a JOIN loans l ON l.id = a.loan_id JOIN applications ap ON ap.id = l.application_id WHERE a.id = ?",
        [i.agreementId],
      );
      const me = await borrowerOf(c);
      if (!ag || ag.borrower_id !== me.id) throw notFound();
      if (ag.status !== "PRESENTED")
        throw new AppError(
          409,
          "BAD_STATE",
          "This agreement version is no longer open for acceptance",
        );
      await requireGate(c, ag.product_version_id);
      // The OTP is consumed once even if the batch below must be retried.
      if (!otpChecked) {
        const r = await verifyChallenge(c.db, {
          id: i.challengeId,
          userId: c.actor.userId,
          purpose: "AGREEMENT_ACCEPT",
          agreementHash: ag.sha256,
          code: i.code,
          pepper,
          now: c.now,
        });
        if (r !== "OK")
          throw new AppError(401, "INVALID_CODE", "Invalid or expired code");
        otpChecked = true;
      }
      return {
        statements: [
          stmt(
            "INSERT INTO agreement_acceptances(id,agreement_id,borrower_id,method,exact_terms_hash,otp_challenge_id,signed_at) VALUES (?,?,?,?,?,?,?)",
            randomToken(8),
            i.agreementId,
            me.id,
            "DIGITAL_OTP",
            ag.sha256,
            i.challengeId,
            c.now,
          ),
          stmt(
            "UPDATE agreements SET status = 'ACCEPTED' WHERE id = ? AND status = 'PRESENTED'",
            i.agreementId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          stmt(
            "UPDATE loans SET lifecycle_status = 'AWAITING_FUNDING', current_agreement_id = ?, updated_at = ?, row_version = row_version + 1 WHERE id = ? AND lifecycle_status = 'PENDING_AGREEMENT'",
            i.agreementId,
            c.now,
            ag.loan_id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          outbox(
            "agreement.accepted",
            i.agreementId,
            { loanId: ag.loan_id },
            c.now,
          ),
        ],
        outcome: { agreementId: i.agreementId, accepted: true },
      };
    },
  );
}

/* ------------------------------------------------------------------ tranches */

export async function createTranche(
  c: Ctx,
  i: { loanId: string; approvedCents: number },
) {
  requireOwner(c);
  return run(
    c,
    "tranche.create",
    i,
    auditBase(c, "tranche.create", "loan", i.loanId, undefined, {
      approvedCents: i.approvedCents,
    }),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (!["AWAITING_FUNDING", "ACTIVE"].includes(loan.lifecycle_status))
        throw new AppError(
          409,
          "NO_ACCEPTED_AGREEMENT",
          "An accepted agreement is required before any transfer",
        );
      await requireGate(c, loan.product_version_id);
      const committed = await c.db.first<{ s: number }>(
        "SELECT COALESCE(SUM(approved_cents),0) AS s FROM tranches WHERE loan_id = ? AND status IN ('PENDING','VERIFIED')",
        [i.loanId],
      );
      if (
        !Number.isSafeInteger(i.approvedCents) ||
        i.approvedCents <= 0 ||
        (committed?.s ?? 0) + i.approvedCents > loan.approved_cap_cents
      )
        throw new AppError(
          422,
          "CAP_EXCEEDED",
          "Tranche would exceed the approved loan amount",
          { approvedCents: "invalid" },
        );
      const id = `TRN-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            "INSERT INTO tranches(id,loan_id,approved_cents,created_at) VALUES (?,?,?,?)",
            id,
            i.loanId,
            i.approvedCents,
            c.now,
          ),
        ],
        outcome: { trancheId: id, status: "PENDING" },
      };
    },
  );
}

export async function verifyTranche(
  c: Ctx,
  i: {
    trancheId: string;
    disbursedCents: number;
    transferDate: string;
    provider: string;
    reference: string;
    sourceAccountId: string;
    evidenceId: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "tranche.verify",
    i,
    auditBase(c, "tranche.verify", "tranche", i.trancheId, undefined, {
      disbursedCents: i.disbursedCents,
      transferDate: i.transferDate,
    }),
    async () => {
      const t = await c.db.first<{
        loan_id: string;
        approved_cents: number;
        status: string;
      }>("SELECT loan_id, approved_cents, status FROM tranches WHERE id = ?", [
        i.trancheId,
      ]);
      if (!t) throw notFound();
      if (t.status !== "PENDING")
        throw new AppError(
          409,
          "BAD_STATE",
          "Only a pending tranche can be verified",
        );
      const loan = (await loadLoan(c.db, t.loan_id))!;
      await requireGate(c, loan.product_version_id); // every new disbursement re-checks the gate
      if (
        loan.closure_status !== "OPEN" ||
        !["AWAITING_FUNDING", "ACTIVE"].includes(loan.lifecycle_status)
      )
        throw new AppError(
          409,
          "BAD_STATE",
          "Loan cannot receive funds in its current state",
        );
      if (
        !Number.isSafeInteger(i.disbursedCents) ||
        i.disbursedCents <= 0 ||
        i.disbursedCents > t.approved_cents
      )
        throw new AppError(
          422,
          "VALIDATION",
          "Disbursed amount must be positive and within the tranche",
          { disbursedCents: "invalid" },
        );
      if (compareDates(i.transferDate, tarawaDate(c.now)) > 0)
        throw new AppError(
          422,
          "VALIDATION",
          "Transfer date cannot be in the future",
          { transferDate: "future" },
        );
      const ref = normalizeReference(i.reference);
      if (!ref || !i.provider.trim())
        throw new AppError(
          422,
          "VALIDATION",
          "Provider and reference are required",
        );
      const acct = await c.db.first<{ ledger_account_id: string }>(
        "SELECT ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
        [i.sourceAccountId],
      );
      if (!acct)
        throw new AppError(422, "VALIDATION", "Unknown source account", {
          sourceAccountId: "invalid",
        });
      await requireCleanEvidence(c.db, i.evidenceId);
      const dob = (await c.db.first<{ date_of_birth: string }>(
        "SELECT date_of_birth FROM borrowers WHERE id = ?",
        [loan.borrower_id],
      ))!.date_of_birth;
      if (ageOn(dob, i.transferDate) < 18)
        throw new AppError(
          422,
          "UNDERAGE",
          "Borrower must be at least 18 on the disbursement date",
        );
      const dup = await c.db.first(
        "SELECT 1 AS x FROM tranches WHERE status = 'VERIFIED' AND provider = ? AND normalized_reference = ?",
        [i.provider, ref],
      );
      if (dup)
        throw new AppError(
          409,
          "DUPLICATE_TRANSFER",
          "This transfer reference is already recorded",
        );
      const verified = await c.db.first<{ s: number }>(
        "SELECT COALESCE(SUM(disbursed_cents),0) AS s FROM tranches WHERE loan_id = ? AND status = 'VERIFIED'",
        [loan.id],
      );
      const total = (verified?.s ?? 0) + i.disbursedCents;
      if (total > loan.approved_cap_cents)
        throw new AppError(
          422,
          "CAP_EXCEEDED",
          "Cumulative disbursement would exceed the approved amount",
        );
      const j = journalStatements({
        sourceType: "TRANCHE",
        sourceId: i.trancheId,
        eventKind: "DISBURSEMENT",
        effectiveDate: i.transferDate,
        postedAt: c.now,
        description: "Verified disbursement",
        lines: [
          {
            accountId: ACC.PRINCIPAL_RECEIVABLE,
            debit: i.disbursedCents,
            loanId: loan.id,
            trancheId: i.trancheId,
          },
          {
            accountId: acct.ledger_account_id,
            credit: i.disbursedCents,
            loanId: loan.id,
            trancheId: i.trancheId,
          },
        ],
      });
      return {
        statements: [
          ...j.statements,
          stmt(
            "UPDATE tranches SET status='VERIFIED', disbursed_cents=?, actual_transfer_date=?, provider=?, normalized_reference=?, source_account_id=?, evidence_id=?, journal_id=?, verified_at=? WHERE id=? AND status='PENDING'",
            i.disbursedCents,
            i.transferDate,
            i.provider,
            ref,
            i.sourceAccountId,
            i.evidenceId,
            j.id,
            c.now,
            i.trancheId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          ...versionGuardedUpdate(
            "loans",
            loan.id,
            loan.row_version,
            "funding_status = ?, lifecycle_status = 'ACTIVE', updated_at = ?",
            [
              total === loan.approved_cap_cents ? "FUNDED" : "PARTIALLY_FUNDED",
              c.now,
            ],
          ),
          outbox("tranche.verified", i.trancheId, { loanId: loan.id }, c.now),
        ],
        outcome: {
          trancheId: i.trancheId,
          journalId: j.id,
          fundingStatus:
            total === loan.approved_cap_cents ? "FUNDED" : "PARTIALLY_FUNDED",
        },
      };
    },
  );
}

/** A failed or never-sent transfer never activates principal and posts nothing. */
export async function failTranche(
  c: Ctx,
  i: { trancheId: string; reason: string },
) {
  requireOwner(c);
  if (!i.reason.trim())
    throw new AppError(422, "VALIDATION", "A reason is required", {
      reason: "required",
    });
  return run(
    c,
    "tranche.fail",
    i,
    auditBase(c, "tranche.fail", "tranche", i.trancheId, i.reason),
    async () => {
      const t = await c.db.first<{ status: string }>(
        "SELECT status FROM tranches WHERE id = ?",
        [i.trancheId],
      );
      if (!t) throw notFound();
      if (t.status !== "PENDING")
        throw new AppError(
          409,
          "BAD_STATE",
          "Only a pending tranche can be marked failed",
        );
      return {
        statements: [
          stmt(
            "UPDATE tranches SET status='FAILED' WHERE id=? AND status='PENDING'",
            i.trancheId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { trancheId: i.trancheId, status: "FAILED" },
      };
    },
  );
}

/* ------------------------------------------------------------------ payment claims */

export async function submitPaymentClaim(
  c: Ctx,
  i: {
    loanId: string;
    amountCents: number;
    transferDate: string;
    provider: string;
    accountId: string;
    reference: string;
    senderName?: string;
    evidenceId: string;
    priorClaimId?: string;
  },
) {
  return run(
    c,
    "claim.submit",
    i,
    auditBase(c, "claim.submit", "loan", i.loanId, undefined, {
      amountCents: i.amountCents,
    }),
    async () => {
      const me = await borrowerOf(c);
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan || loan.borrower_id !== me.id) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "This loan is not active");
      if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
        throw new AppError(422, "VALIDATION", "Amount must be positive", {
          amountCents: "invalid",
        });
      if (compareDates(i.transferDate, tarawaDate(c.now)) > 0)
        throw new AppError(
          422,
          "VALIDATION",
          "Payment date cannot be in the future",
          { transferDate: "future" },
        );
      const ref = normalizeReference(i.reference);
      if (!ref)
        throw new AppError(
          422,
          "VALIDATION",
          "A transaction reference is required",
          { reference: "required" },
        );
      if (!i.evidenceId)
        throw new AppError(
          422,
          "VALIDATION",
          "A receipt or screenshot is required",
          { evidenceId: "required" },
        );
      await requireCleanEvidence(c.db, i.evidenceId, c.actor.userId);
      if (
        !(await c.db.first(
          "SELECT 1 AS x FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
          [i.accountId],
        ))
      )
        throw new AppError(422, "VALIDATION", "Unknown account", {
          accountId: "invalid",
        });
      if (i.priorClaimId) {
        const prior = await c.db.first<{ loan_id: string; status: string }>(
          "SELECT loan_id, status FROM payment_claims WHERE id = ?",
          [i.priorClaimId],
        );
        if (
          !prior ||
          prior.loan_id !== i.loanId ||
          !["REJECTED", "CORRECTION_REQUESTED"].includes(prior.status)
        )
          throw new AppError(
            422,
            "VALIDATION",
            "Only a rejected claim, or one with a correction requested, can be resubmitted",
            { priorClaimId: "invalid" },
          );
        if (
          await c.db.first(
            "SELECT 1 AS x FROM payment_claims WHERE prior_claim_id = ?",
            [i.priorClaimId],
          )
        )
          throw new AppError(
            409,
            "ALREADY_RESUBMITTED",
            "This claim has already been resubmitted",
          );
      }
      const id = `PAY-C-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            "INSERT INTO payment_claims(id,borrower_id,loan_id,amount_cents,transfer_date,provider,account_id,original_reference,normalized_reference,sender_name,evidence_id,prior_claim_id,submitted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id,
            me.id,
            i.loanId,
            i.amountCents,
            i.transferDate,
            i.provider,
            i.accountId,
            i.reference.trim(),
            ref,
            i.senderName ?? null,
            i.evidenceId,
            i.priorClaimId ?? null,
            c.now,
            c.now,
            c.now,
          ),
          outbox("claim.submitted", id, { loanId: i.loanId }, c.now),
        ],
        // pending claims change NOTHING in the ledger or balances
        outcome: { claimId: id, status: "SUBMITTED" },
      };
    },
  );
}

export async function rejectPaymentClaim(
  c: Ctx,
  i: { claimId: string; expectedVersion: number; reason: string },
) {
  requireOwner(c);
  if (!i.reason.trim())
    throw new AppError(422, "VALIDATION", "A rejection reason is required", {
      reason: "required",
    });
  return run(
    c,
    "claim.reject",
    i,
    auditBase(c, "claim.reject", "claim", i.claimId, i.reason),
    async () => {
      // a report sent back for correction can be closed too, or a borrower who never answers would block a write-off for ever
      const cl = await c.db.first<{ status: string; corrected: number }>(
        "SELECT status, EXISTS (SELECT 1 FROM payment_claims s WHERE s.prior_claim_id = c.id) AS corrected FROM payment_claims c WHERE id = ?",
        [i.claimId],
      );
      if (!cl) throw notFound();
      if (
        !["SUBMITTED", "CORRECTION_REQUESTED"].includes(cl.status) ||
        cl.corrected
      )
        throw new AppError(409, "BAD_STATE", "Claim is not awaiting review");
      return {
        statements: [
          ...versionGuardedUpdate(
            "payment_claims",
            i.claimId,
            i.expectedVersion,
            "status='REJECTED', rejection_reason=?, updated_at=?",
            [i.reason, c.now],
          ),
          outbox("claim.rejected", i.claimId, {}, c.now),
        ],
        outcome: { claimId: i.claimId, status: "REJECTED" },
      };
    },
  );
}

/* ------------------------------------------------------------------ payments */

interface PaymentInput {
  loanId: string;
  claimId?: string;
  claimVersion?: number;
  amountCents: number;
  receivedDate: string;
  accountId: string;
  provider: string;
  reference: string;
  evidenceId?: string;
  method:
    | "BANK_STATEMENT"
    | "MOBILE_RECEIPT_AND_FUNDS_CHECK"
    | "OWNER_ENTRY_WITH_EVIDENCE";
}

async function buildPayment(
  c: Ctx,
  i: PaymentInput,
): Promise<CommandPlan<Record<string, unknown>>> {
  const loan = await loadLoan(c.db, i.loanId);
  if (!loan) throw notFound();
  if (loan.lifecycle_status !== "ACTIVE")
    throw new AppError(409, "BAD_STATE", "Loan is not active");
  if (!Number.isSafeInteger(i.amountCents) || i.amountCents <= 0)
    throw new AppError(422, "VALIDATION", "Amount must be positive", {
      amountCents: "invalid",
    });
  const today = tarawaDate(c.now);
  if (compareDates(i.receivedDate, today) > 0)
    throw new AppError(
      422,
      "VALIDATION",
      "Received date cannot be in the future",
      { receivedDate: "future" },
    );
  const acct = await c.db.first<{ ledger_account_id: string }>(
    "SELECT ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
    [i.accountId],
  );
  if (!acct)
    throw new AppError(422, "VALIDATION", "Unknown account", {
      accountId: "invalid",
    });
  const ref = normalizeReference(i.reference);
  if (!ref || !i.provider.trim())
    throw new AppError(
      422,
      "VALIDATION",
      "Provider and reference are required",
    );
  if (i.evidenceId) await requireCleanEvidence(c.db, i.evidenceId);
  else if (i.method === "OWNER_ENTRY_WITH_EVIDENCE")
    throw new AppError(
      422,
      "VALIDATION",
      "Evidence is required for this verification method",
      { evidenceId: "required" },
    );
  if (
    await c.db.first(
      "SELECT 1 AS x FROM payments WHERE status = 'VERIFIED' AND provider = ? AND account_id = ? AND normalized_reference = ?",
      [i.provider, i.accountId, ref],
    )
  )
    throw new AppError(
      409,
      "DUPLICATE_PAYMENT",
      "This transfer has already been credited",
    );

  const st = await loadLedgerState(c.db, loan.id);
  if (
    st.lastAccrualThrough &&
    compareDates(i.receivedDate, st.lastAccrualThrough) < 0
  )
    throw new AppError(
      422,
      "BACKDATED",
      "Effective date is before interest already accrued; use the reviewed correction workflow",
    );
  const effective = i.receivedDate;

  // Interest accrues only while the release gate allows it; otherwise new charges are frozen and flagged for review.
  const pv = (await loadProductVersion(c.db, loan.product_version_id))!;
  const accrualAllowed = evaluateReleaseGate(
    gateEnv(c),
    await loadGateProduct(c.db, pv.id, tarawaDate(c.now)),
  ).allowed;
  const plan = (await loadRatePlan(c.db, pv.id, pv.synthetic === 1))!;
  const accruals: { trancheId: string; cumulative: number; inc: number }[] = [];
  if (accrualAllowed) {
    for (const t of st.tranches) {
      if (compareDates(t.originDate, effective) >= 0) continue;
      const cum = accrueTranche(t, plan, effective).cumulativeCents;
      const inc = incrementToPost(cum, t.accruedPostedCents);
      if (inc > 0) accruals.push({ trancheId: t.id, cumulative: cum, inc });
    }
  }
  const accrued = accruals.reduce((a, x) => a + x.inc, 0);
  const interestDue = st.interestDueCents + accrued;
  const alloc = allocatePayment({
    paymentCents: i.amountCents,
    interestDueCents: interestDue,
    feesDueCents: st.feesDueCents,
    tranches: st.tranches.map((t) => ({
      id: t.id,
      principalCents: t.outstandingCents,
    })),
  });

  const stmts: Stmt[] = [];
  if (accruals.length) {
    const aj = journalStatements({
      sourceType: "PAYMENT_ACCRUAL",
      sourceId: `${loan.id}:${effective}`,
      eventKind: "ACCRUAL",
      effectiveDate: effective,
      postedAt: c.now,
      description: "Interest accrued through payment effective date",
      lines: accruals.flatMap((a) => [
        {
          accountId: ACC.INTEREST_RECEIVABLE,
          debit: a.inc,
          loanId: loan.id,
          trancheId: a.trancheId,
        },
        {
          accountId: ACC.INTEREST_INCOME,
          credit: a.inc,
          loanId: loan.id,
          trancheId: a.trancheId,
        },
      ]),
    });
    stmts.push(...aj.statements);
    for (const a of accruals)
      stmts.push(
        stmt(
          "INSERT INTO accrual_events(id,loan_id,tranche_id,through_date,cumulative_cents,posted_cents,rate_plan_version,journal_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
          randomToken(8),
          loan.id,
          a.trancheId,
          effective,
          a.cumulative,
          a.inc,
          plan.version,
          aj.id,
          c.now,
        ),
      );
  }

  const paymentId = `PAY-${randomToken(8)}`;
  const receiptNo = `RCP-${effective.replace(/-/g, "")}-${randomToken(3).toUpperCase()}`;
  const pj = journalStatements({
    sourceType: "PAYMENT",
    sourceId: paymentId,
    eventKind: "REPAYMENT",
    effectiveDate: effective,
    postedAt: c.now,
    description: "Verified repayment",
    lines: [
      {
        accountId: acct.ledger_account_id,
        debit: i.amountCents,
        loanId: loan.id,
      },
      {
        accountId: ACC.INTEREST_RECEIVABLE,
        credit: alloc.interestCents,
        loanId: loan.id,
      },
      ...Object.entries(alloc.principalByTranche).map(([trancheId, cents]) => ({
        accountId: ACC.PRINCIPAL_RECEIVABLE,
        credit: cents,
        loanId: loan.id,
        trancheId,
      })),
      {
        accountId: ACC.FEE_RECEIVABLE,
        credit: alloc.feeCents,
        loanId: loan.id,
      },
      {
        accountId: ACC.EXCESS_PAYABLE,
        credit: alloc.excessCents,
        loanId: loan.id,
      },
    ],
  });
  const receipt = {
    receiptNo,
    paymentId,
    loanId: loan.id,
    currency: "AUD",
    verifiedEffectiveDate: effective,
    receivedDate: i.receivedDate,
    amountCents: i.amountCents,
    referenceMasked: maskRef(ref),
    provider: i.provider,
    split: {
      interestCents: alloc.interestCents,
      principalCents: alloc.principalCents,
      feeCents: alloc.feeCents,
      excessCents: alloc.excessCents,
    },
    previous: {
      principalCents: st.totalPrincipalCents,
      interestDueCents: interestDue,
      feesDueCents: st.feesDueCents,
    },
    current: {
      principalCents: st.totalPrincipalCents - alloc.principalCents,
      interestDueCents: interestDue - alloc.interestCents,
      feesDueCents: st.feesDueCents - alloc.feeCents,
    },
    accrualFrozen: !accrualAllowed,
    reversalOf: null,
  };
  stmts.push(...pj.statements);
  if (i.claimId) {
    stmts.push(
      stmt(
        "UPDATE payment_claims SET status='VERIFIED', updated_at=?, row_version=row_version+1 WHERE id=? AND row_version=? AND status='SUBMITTED'",
        c.now,
        i.claimId,
        i.claimVersion ?? -1,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
    );
  }
  stmts.push(
    stmt(
      "INSERT INTO payments(id,loan_id,claim_id,actual_received_date,effective_date,posted_at,amount_cents,account_id,provider,normalized_reference,evidence_id,verification_method,journal_id,receipt_no,verified_by,receipt_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      paymentId,
      loan.id,
      i.claimId ?? null,
      i.receivedDate,
      effective,
      c.now,
      i.amountCents,
      i.accountId,
      i.provider,
      ref,
      i.evidenceId ?? null,
      i.method,
      pj.id,
      receiptNo,
      c.actor.userId,
      JSON.stringify(receipt),
    ),
  );
  if (alloc.interestCents)
    stmts.push(
      stmt(
        "INSERT INTO payment_allocations(id,payment_id,component,cents) VALUES (?,?,'INTEREST',?)",
        randomToken(8),
        paymentId,
        alloc.interestCents,
      ),
    );
  for (const [trancheId, cents] of Object.entries(alloc.principalByTranche))
    if (cents > 0)
      stmts.push(
        stmt(
          "INSERT INTO payment_allocations(id,payment_id,component,tranche_id,cents) VALUES (?,?,'PRINCIPAL',?,?)",
          randomToken(8),
          paymentId,
          trancheId,
          cents,
        ),
      );
  if (alloc.feeCents)
    stmts.push(
      stmt(
        "INSERT INTO payment_allocations(id,payment_id,component,cents) VALUES (?,?,'FEE',?)",
        randomToken(8),
        paymentId,
        alloc.feeCents,
      ),
    );
  if (alloc.excessCents)
    stmts.push(
      stmt(
        "INSERT INTO payment_allocations(id,payment_id,component,cents) VALUES (?,?,'EXCESS',?)",
        randomToken(8),
        paymentId,
        alloc.excessCents,
      ),
    );
  // serialises concurrent payments on the same loan: the loser's guard aborts and the command re-reads fresh state
  stmts.push(
    ...versionGuardedUpdate(
      "loans",
      loan.id,
      loan.row_version,
      "updated_at = ?",
      [c.now],
    ),
  );
  stmts.push(
    outbox(
      "payment.verified",
      paymentId,
      { loanId: loan.id, receiptNo },
      c.now,
    ),
  );
  return {
    statements: stmts,
    outcome: {
      paymentId,
      receiptNo,
      split: receipt.split,
      accrualFrozen: !accrualAllowed,
      accruedCents: accrued,
    },
  };
}

export async function verifyPaymentClaim(
  c: Ctx,
  i: {
    claimId: string;
    expectedVersion: number;
    verifiedAmountCents: number;
    accountId: string;
    receivedDate: string;
    reference: string;
    evidenceId?: string;
    method: PaymentInput["method"];
    note?: string;
  },
) {
  requireOwner(c);
  return run(
    c,
    "claim.verify",
    i,
    auditBase(c, "claim.verify", "claim", i.claimId, i.note, {
      verifiedAmountCents: i.verifiedAmountCents,
    }),
    async () => {
      const cl = await c.db.first<{
        loan_id: string;
        amount_cents: number;
        transfer_date: string;
        provider: string;
        account_id: string;
        normalized_reference: string;
        evidence_id: string;
        status: string;
        row_version: number;
      }>(
        "SELECT loan_id, amount_cents, transfer_date, provider, account_id, normalized_reference, evidence_id, status, row_version FROM payment_claims WHERE id = ?",
        [i.claimId],
      );
      if (!cl) throw notFound();
      if (cl.status !== "SUBMITTED")
        throw new AppError(
          409,
          "BAD_STATE",
          "Claim is not awaiting verification",
        );
      if (cl.row_version !== i.expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The claim changed; refresh and retry",
        );
      // The owner confirms ACTUAL cleared funds; what they confirm must agree with what was claimed, otherwise reject and re-enter.
      const mismatches: Record<string, string> = {};
      if (i.verifiedAmountCents !== cl.amount_cents)
        mismatches.verifiedAmountCents = "differs from claim";
      if (i.accountId !== cl.account_id)
        mismatches.accountId = "differs from claim";
      if (normalizeReference(i.reference) !== cl.normalized_reference)
        mismatches.reference = "differs from claim";
      if (i.receivedDate !== cl.transfer_date)
        mismatches.receivedDate = "differs from claim";
      if (Object.keys(mismatches).length)
        throw new AppError(
          422,
          "CLAIM_MISMATCH",
          "Verified details do not match the claim",
          mismatches,
        );
      return buildPayment(c, {
        loanId: cl.loan_id,
        claimId: i.claimId,
        claimVersion: cl.row_version,
        amountCents: i.verifiedAmountCents,
        receivedDate: i.receivedDate,
        accountId: i.accountId,
        provider: cl.provider,
        reference: i.reference,
        evidenceId: i.evidenceId ?? cl.evidence_id,
        method: i.method,
      });
    },
  );
}

export async function recordDirectPayment(
  c: Ctx,
  i: Omit<PaymentInput, "claimId" | "claimVersion">,
) {
  requireOwner(c);
  return run(
    c,
    "payment.record",
    i,
    auditBase(c, "payment.record", "loan", i.loanId, undefined, {
      amountCents: i.amountCents,
    }),
    () => buildPayment(c, i),
  );
}

/** Borrowers see only their own receipts; others get 404. */
export async function getReceipt(
  db: Db,
  actor: Actor,
  paymentId: string,
): Promise<unknown> {
  const r = await db.first<{ receipt_json: string; borrower_id: string }>(
    "SELECT p.receipt_json, l.borrower_id FROM payments p JOIN loans l ON l.id = p.loan_id WHERE p.id = ?",
    [paymentId],
  );
  if (!r) throw notFound();
  if (actor.role === "BORROWER") {
    const b = await db.first<{ id: string }>(
      "SELECT id FROM borrowers WHERE user_id = ?",
      [actor.userId],
    );
    if (!b || b.id !== r.borrower_id) throw notFound();
  }
  return JSON.parse(r.receipt_json);
}
