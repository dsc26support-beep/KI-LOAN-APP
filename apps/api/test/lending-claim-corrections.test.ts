import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import {
  rejectPaymentClaim,
  verifyPaymentClaim,
} from "../src/lending/commands";
import { listClaims, requestClaimCorrection } from "../src/lending/claims";
import {
  owner,
  borrower,
  seedShared,
  seedBorrower,
  fundedLoan,
  count,
  balanced,
  claimAndVerify,
  submitClaim,
  claimVer,
  askFix,
  owner_,
} from "../../../tests/helpers/lending-fixtures";

describe("claim corrections", () => {
  it("request -> borrower sees why -> resubmit -> history kept -> verify; nothing moves in the ledger until verified", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const c1 = await submitClaim(db, "1", loanId, 3_000, "FIX-1");
    const r = await askFix(db, c1, {
      fields: ["amount", "evidence", "amount"],
    });
    expect(r.outcome).toMatchObject({
      status: "CORRECTION_REQUESTED",
      fields: ["amount", "evidence"], // de-duplicated
    });
    expect(await count(db, "SELECT id FROM payments")).toBe(0);
    expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(
      100_000,
    );

    // the borrower sees the reason and the fields to fix, and that the owner is waiting on them
    const mine = await listClaims(
      db,
      { userId: "u1", role: "BORROWER" },
      loanId,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      id: c1,
      status: "CORRECTION_REQUESTED",
      reason: "amount does not match the receipt",
      correctionFields: ["amount", "evidence"],
      awaitingBorrower: true,
      successorClaimId: null,
    });
    expect(JSON.stringify(mine)).not.toMatch(/evidence_id|evidenceId/);

    // a claim awaiting correction cannot be verified
    await expect(
      verifyPaymentClaim(owner(db), {
        claimId: c1,
        expectedVersion: await claimVer(db, c1),
        verifiedAmountCents: 3_000,
        accountId: "fa1",
        receivedDate: "2026-12-17",
        reference: "FIX-1",
        method: "MOBILE_RECEIPT_AND_FUNDS_CHECK",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });

    // the borrower files the corrected claim; the original stays as history
    const c2 = await submitClaim(db, "1", loanId, 30_000, "FIX-1", {
      priorClaimId: c1,
    });
    const after = await listClaims(db, owner_, loanId);
    expect(after.map((x) => [x.id, x.status])).toEqual([
      [c1, "CORRECTION_REQUESTED"],
      [c2, "SUBMITTED"],
    ]);
    expect(after[0]).toMatchObject({
      successorClaimId: c2,
      awaitingBorrower: false,
    });
    expect(after[1]).toMatchObject({ priorClaimId: c1 });
    // the original claim's submitted values were never edited
    expect(after[0]).toMatchObject({ amountCents: 3_000 });

    // a claim can be corrected only once
    await expect(
      submitClaim(db, "1", loanId, 30_000, "FIX-1", { priorClaimId: c1 }),
    ).rejects.toMatchObject({ code: "ALREADY_RESUBMITTED" });

    const v = await verifyPaymentClaim(owner(db), {
      claimId: c2,
      expectedVersion: await claimVer(db, c2),
      verifiedAmountCents: 30_000,
      accountId: "fa1",
      receivedDate: "2026-12-17",
      reference: "FIX-1",
      method: "MOBILE_RECEIPT_AND_FUNDS_CHECK",
    });
    expect(
      (v.outcome as { split: { interestCents: number } }).split.interestCents,
    ).toBe(12_500);
    expect(await count(db, "SELECT id FROM payments")).toBe(1);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("validation: owner only, reason, known fields, right state, fresh version", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const c1 = await submitClaim(db, "1", loanId, 3_000, "V-1");
    await expect(askFix(db, c1, {}, borrower(db, "1"))).rejects.toMatchObject({
      status: 403,
    });
    await expect(askFix(db, c1, { reason: "no" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(askFix(db, c1, { fields: [] })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      askFix(db, c1, { fields: ["amount", "password"] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      askFix(db, c1, { expectedVersion: 999 }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    await expect(
      requestClaimCorrection(owner(db), {
        claimId: "nope",
        expectedVersion: 1,
        reason: "does not exist",
        fields: ["amount"],
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await listClaims(db, owner_, loanId))[0]?.status).toBe("SUBMITTED");
    await askFix(db, c1);
    // already awaiting correction: a second request is refused
    await expect(askFix(db, c1)).rejects.toMatchObject({ code: "BAD_STATE" });
    // rejected claims cannot be asked for correction either
    const c2 = await submitClaim(db, "1", loanId, 1_000, "V-2");
    await rejectPaymentClaim(owner(db), {
      claimId: c2,
      expectedVersion: await claimVer(db, c2),
      reason: "not our account",
    });
    await expect(askFix(db, c2)).rejects.toMatchObject({ code: "BAD_STATE" });
  });

  it("resubmission rules: only after reject/correction request, same borrower and loan, enforced by the database too", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    const c1 = await submitClaim(db, "1", loanId, 3_000, "R-1");
    // still SUBMITTED: nothing to correct yet
    await expect(
      submitClaim(db, "1", loanId, 3_000, "R-1b", { priorClaimId: c1 }),
    ).rejects.toMatchObject({ status: 422 });
    // another borrower cannot touch this loan or build on this claim
    await expect(
      submitClaim(db, "2", loanId, 3_000, "R-1c", { priorClaimId: c1 }),
    ).rejects.toMatchObject({ status: 404 });
    // a rejected claim may also be resubmitted
    await rejectPaymentClaim(owner(db), {
      claimId: c1,
      expectedVersion: await claimVer(db, c1),
      reason: "unreadable receipt",
    });
    const c2 = await submitClaim(db, "1", loanId, 3_000, "R-1", {
      priorClaimId: c1,
    });
    // the database refuses what the application would also refuse
    const sql =
      "INSERT INTO payment_claims(id,borrower_id,loan_id,amount_cents,transfer_date,provider,account_id,original_reference,normalized_reference,evidence_id,prior_claim_id,submitted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const row = (id: string, prior: string) => [
      id,
      "b1",
      loanId,
      100,
      "2026-12-17",
      "MWALLET",
      "fa1",
      "X",
      "X",
      "att1",
      prior,
      "t",
      "t",
      "t",
    ];
    await expect(db.run(sql, row("raw1", c2))).rejects.toThrow(
      /resubmission must follow/, // c2 is SUBMITTED
    );
    await expect(db.run(sql, row("raw2", c1))).rejects.toThrow(/UNIQUE/); // c1 already has a successor
  });

  it("a verified claim is final", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const p = await claimAndVerify(
      db,
      "1",
      loanId,
      30_000,
      "2026-12-17",
      "FIN-1",
    );
    await expect(
      db.run(
        "UPDATE payment_claims SET status = 'REJECTED', rejection_reason = 'x' WHERE id = ?",
        [p.claimId],
      ),
    ).rejects.toThrow(/final/);
  });

  it("listing: borrowers see only their own loan; unknown loans 404; owners see all", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    await submitClaim(db, "1", loanId, 3_000, "L-1");
    await expect(
      listClaims(db, { userId: "u2", role: "BORROWER" }, loanId),
    ).rejects.toMatchObject({ status: 404 });
    await expect(listClaims(db, owner_, "no-loan")).rejects.toMatchObject({
      status: 404,
    });
    expect(await listClaims(db, owner_, loanId)).toHaveLength(1);
    expect(
      await listClaims(db, { userId: "u1", role: "BORROWER" }, loanId),
    ).toHaveLength(1);
  });

  it("is idempotent: replaying the same key requests the correction once", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const c1 = await submitClaim(db, "1", loanId, 3_000, "I-1");
    const ctx = owner(db);
    const args = {
      claimId: c1,
      expectedVersion: await claimVer(db, c1),
      reason: "amount does not match",
      fields: ["amount"],
    };
    const a = await requestClaimCorrection(ctx, args);
    const b = await requestClaimCorrection(ctx, args);
    expect(b.outcome).toEqual(a.outcome);
    expect(await claimVer(db, c1)).toBe(args.expectedVersion + 1);
  });
});

describe("claim corrections on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("request, resubmit, one-correction-only, verify", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "1");
    const c1 = await submitClaim(db, "1", loanId, 3_000, "D1-FIX-1");
    await askFix(db, c1);
    const c2 = await submitClaim(db, "1", loanId, 30_000, "D1-FIX-1", {
      priorClaimId: c1,
    });
    await expect(
      submitClaim(db, "1", loanId, 30_000, "D1-FIX-1", { priorClaimId: c1 }),
    ).rejects.toMatchObject({ code: "ALREADY_RESUBMITTED" });
    await verifyPaymentClaim(owner(db), {
      claimId: c2,
      expectedVersion: await claimVer(db, c2),
      verifiedAmountCents: 30_000,
      accountId: "fa1",
      receivedDate: "2026-12-17",
      reference: "D1-FIX-1",
      method: "MOBILE_RECEIPT_AND_FUNDS_CHECK",
    });
    expect(await listClaims(db, owner_, loanId)).toHaveLength(2);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
