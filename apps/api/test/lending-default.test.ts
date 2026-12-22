import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import { rejectPaymentClaim } from "../src/lending/commands";
import { assessLateFees } from "../src/lending/schedules";
import {
  closeLoan,
  quoteSettlement,
  reversePayment,
} from "../src/lending/settlement";
import {
  declareDefault,
  loanStatusHistory,
  releaseDebt,
  revokeDefault,
  startRecovery,
  writeOffLoan,
} from "../src/lending/default";
import {
  owner,
  borrower,
  seedShared,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
  pay,
  loanVersion,
  refund,
  charge,
  submitClaim,
  claimVer,
  at,
  sched3,
  OD,
  WRITTEN_OFF_TOTAL,
  decl,
  writeOff,
  recover,
  acctBal,
  loanRow,
  defaultable,
} from "../../../tests/helpers/lending-fixtures";

describe("declaring default", () => {
  it("OWNER_DETERMINATION: full reason, status only (balances untouched), history recorded, replay-safe", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    const before = await loadLedgerState(db, loanId);
    await expect(
      decl(db, loanId, { reason: "too short reason" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      declareDefault(borrower(db, "1"), {
        loanId,
        expectedVersion: 1,
        basis: "OWNER_DETERMINATION",
        reason: "borrower uncontactable for ninety days",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      decl(db, loanId, { expectedVersion: 999 }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    const ctx = owner(db);
    const v0 = await loanVersion(db, loanId);
    const r = await decl(db, loanId, {}, ctx);
    expect(r.outcome).toMatchObject({ creditStatus: "DEFAULT_DECLARED" });
    expect((await loanRow(db, loanId))!.c).toBe("DEFAULT_DECLARED");
    expect(await loadLedgerState(db, loanId)).toEqual(before);
    // same key replays the first outcome; a fresh key on a defaulted loan is refused
    const again = await declareDefault(ctx, {
      loanId,
      expectedVersion: v0,
      basis: "OWNER_DETERMINATION",
      reason: "borrower uncontactable for ninety days",
    });
    expect(again.outcome).toEqual(r.outcome);
    await expect(decl(db, loanId)).rejects.toMatchObject({ code: "BAD_STATE" });
    const hist = await loanStatusHistory(owner(db), loanId);
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({
      from_status: "CURRENT",
      to_status: "DEFAULT_DECLARED",
      basis: "OWNER_DETERMINATION",
    });
    await expect(
      loanStatusHistory(borrower(db, "1"), loanId),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("OVERDUE_INSTALMENT needs a genuinely overdue instalment; revoke returns to OVERDUE or CURRENT", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await expect(
      decl(db, loanId, {
        basis: "OVERDUE_INSTALMENT",
        reason: "missed instalment",
      }),
    ).rejects.toMatchObject({ code: "NOT_OVERDUE" }); // no schedule at all
    await sched3(db, loanId);
    await expect(
      decl(db, loanId, {
        basis: "OVERDUE_INSTALMENT",
        reason: "missed instalment",
      }),
    ).rejects.toMatchObject({ code: "NOT_OVERDUE" }); // instalment 1 is only DUE today
    const late = at(db, OD);
    await decl(
      db,
      loanId,
      { basis: "OVERDUE_INSTALMENT", reason: "missed instalment" },
      late,
    );
    await expect(
      revokeDefault(at(db, OD), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "x",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    const rev = await revokeDefault(at(db, OD), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
      reason: "borrower agreed a plan",
    });
    expect(rev.outcome).toMatchObject({ creditStatus: "OVERDUE" }); // instalments are still overdue on 2027-01-05
    await expect(
      revokeDefault(at(db, OD), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "borrower agreed a plan",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" }); // no longer defaulted
    // declare again, then revoke on a date when nothing is overdue -> CURRENT
    await decl(db, loanId);
    const back = await revokeDefault(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
      reason: "borrower paid arrears",
    });
    expect(back.outcome).toMatchObject({ creditStatus: "CURRENT" });
    const hist = await loanStatusHistory(owner(db), loanId);
    expect(hist.map((h) => h.to_status)).toEqual([
      "DEFAULT_DECLARED",
      "OVERDUE",
      "DEFAULT_DECLARED",
      "CURRENT",
    ]);
    await balanced(db);
  });

  it("refuses: nothing owing, inactive loan; recovery stage only from declared default; no new fees once defaulted", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId: paidOff } = await fundedLoan(db, "1");
    await pay(db, paidOff, 112_500, "PAID-OFF");
    await expect(decl(db, paidOff)).rejects.toMatchObject({
      code: "NOTHING_OWING",
    });
    await closeLoan(owner(db), {
      loanId: paidOff,
      expectedVersion: await loanVersion(db, paidOff),
    });
    await expect(decl(db, paidOff)).rejects.toMatchObject({
      code: "BAD_STATE",
    });

    const db2 = memoryDb();
    await seedShared(db2);
    const loanId = await defaultable(db2);
    await expect(
      startRecovery(owner(db2), {
        loanId,
        expectedVersion: await loanVersion(db2, loanId),
        reason: "collection started",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await sched3(db2, loanId);
    await decl(db2, loanId);
    await startRecovery(owner(db2), {
      loanId,
      expectedVersion: await loanVersion(db2, loanId),
      reason: "collection started",
    });
    expect((await loanRow(db2, loanId))!.c).toBe("RECOVERY");
    await expect(charge(db2, loanId, "P-2")).rejects.toMatchObject({
      code: "IN_DEFAULT",
    });
    await expect(assessLateFees(at(db2, OD), { loanId })).rejects.toMatchObject(
      { code: "IN_DEFAULT" },
    );
    // payments are still accepted from a defaulted borrower
    await pay(db2, loanId, 1_000, "PART-IN-DEFAULT");
    await balanced(db2);
  });
});

describe("writing a loan off", () => {
  it("writes off posted principal, interest and fees: balances zero, journals balance, schedule cancelled, commitment stays open", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await sched3(db, loanId);
    const pre = await loadLedgerState(db, loanId);
    expect([
      pre.totalPrincipalCents,
      pre.interestDueCents,
      pre.feesDueCents,
    ]).toEqual([100_000, 7_500, 1_000]);
    await expect(writeOff(db, loanId)).rejects.toMatchObject({
      code: "DEFAULT_REQUIRED",
    });
    await decl(db, loanId);
    await expect(
      writeOffLoan(borrower(db, "1"), {
        loanId,
        expectedVersion: 1,
        reason: "uncollectable",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      writeOff(db, loanId, owner(db), "short"),
    ).rejects.toMatchObject({
      code: "VALIDATION",
    });
    const ctx = owner(db);
    const w0 = await loanVersion(db, loanId);
    const r = await writeOff(db, loanId, ctx);
    expect(r.outcome).toMatchObject({
      principalCents: 100_000,
      interestCents: 7_500,
      feeCents: 1_000,
      closureStatus: "WRITTEN_OFF_NOT_RELEASED",
    });
    expect(await loanRow(db, loanId)).toEqual({
      l: "CLOSED",
      c: "WRITTEN_OFF",
      k: "WRITTEN_OFF_NOT_RELEASED",
    });
    const post = await loadLedgerState(db, loanId);
    expect([
      post.totalPrincipalCents,
      post.interestDueCents,
      post.feesDueCents,
    ]).toEqual([0, 0, 0]);
    expect(await acctBal(db, "acc-1100")).toBe(0);
    expect(await acctBal(db, "acc-1110")).toBe(0);
    expect(await acctBal(db, "acc-1120")).toBe(0);
    expect(await acctBal(db, "acc-5100")).toBe(100_000);
    expect(
      (await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM repayment_schedules WHERE loan_id = ? AND status = 'ACTIVE'",
        [loanId],
      ))!.n,
    ).toBe(0);
    // the borrower's open-loan commitment is NOT released by a write-off
    expect(
      (await db.first<{ r: string | null }>(
        "SELECT released_at r FROM loan_commitments WHERE loan_id = ?",
        [loanId],
      ))!.r,
    ).toBeNull();
    const hist = await loanStatusHistory(owner(db), loanId);
    expect(hist.at(-1)).toMatchObject({
      to_status: "WRITTEN_OFF",
      basis: "WRITTEN_OFF",
    });
    // idempotent replay returns the first outcome and posts nothing more
    const journals = await count(
      db,
      "SELECT id FROM journals WHERE source_type = 'WRITE_OFF'",
    );
    const same = await writeOffLoan(ctx, {
      loanId,
      expectedVersion: w0,
      reason: "uncollectable after recovery attempts",
    });
    expect(same.outcome).toEqual(r.outcome);
    expect(
      await count(
        db,
        "SELECT id FROM journals WHERE source_type = 'WRITE_OFF'",
      ),
    ).toBe(journals);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("a written-off loan cannot be paid, fee-charged, quoted, closed, refunded or re-written-off", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await decl(db, loanId);
    await writeOff(db, loanId);
    await expect(pay(db, loanId, 1_000, "AFTER-WO")).rejects.toMatchObject({
      status: 409,
    });
    await expect(charge(db, loanId, "P-9")).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(quoteSettlement(owner(db), { loanId })).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(writeOff(db, loanId)).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(decl(db, loanId)).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      reversePayment(owner(db), {
        paymentId: (await db.first<{ id: string }>(
          "SELECT id FROM payments LIMIT 1",
        ))!.id,
        reason: "undo it",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
  });

  it("refuses to hide unresolved events: pending tranche, open claim, held excess credit, nothing owing", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await decl(db, loanId);

    await submitClaim(db, "1", loanId, 1_000, "CLAIM-OPEN");
    await expect(writeOff(db, loanId)).rejects.toMatchObject({
      code: "PENDING_CLAIM",
    });
    const claim = (await db.first<{ id: string }>(
      "SELECT id FROM payment_claims WHERE loan_id = ?",
      [loanId],
    ))!.id;
    await rejectPaymentClaim(owner(db), {
      claimId: claim,
      expectedVersion: await claimVer(db, claim),
      reason: "no such transfer",
    });

    await db.run(
      "INSERT INTO tranches(id,loan_id,approved_cents,created_at) VALUES ('T-PEND',?,?,'t')",
      [loanId, 1_000],
    );
    await expect(writeOff(db, loanId)).rejects.toMatchObject({
      code: "PENDING_TRANCHE",
    });
    await db.run("DELETE FROM tranches WHERE id = 'T-PEND'");

    // held excess credit: simulate an overpaid, then re-flagged loan by forcing the status (no command can reach this state)
    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    await pay(db2, l2, 120_000, "EX-1");
    await db2.run(
      "UPDATE loans SET credit_status = 'DEFAULT_DECLARED' WHERE id = ?",
      [l2],
    );
    await expect(writeOff(db2, l2)).rejects.toMatchObject({
      code: "EXCESS_HELD",
    });
    await refund(db2, l2, 7_500, "EX-RF");
    await expect(writeOff(db2, l2)).rejects.toMatchObject({
      code: "NOTHING_OWING",
    });
  });

  it("DB triggers: a loan cannot be marked written off without a record, and the status can never be walked back", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await expect(
      db.run("UPDATE loans SET credit_status = 'WRITTEN_OFF' WHERE id = ?", [
        loanId,
      ]),
    ).rejects.toThrow(/write-off record required/);
    await expect(
      db.run("UPDATE loans SET closure_status = 'DEBT_RELEASED' WHERE id = ?", [
        loanId,
      ]),
    ).rejects.toThrow(/write-off record required/);
    await decl(db, loanId);
    await writeOff(db, loanId);
    await expect(
      db.run("UPDATE loans SET credit_status = 'CURRENT' WHERE id = ?", [
        loanId,
      ]),
    ).rejects.toThrow(/cannot return/);
    await expect(db.run("UPDATE writeoffs SET fee_cents = 0")).rejects.toThrow(
      /immutable/,
    );
    await expect(db.run("DELETE FROM writeoff_principal")).rejects.toThrow(
      /immutable/,
    );
    await expect(db.run("DELETE FROM loan_status_events")).rejects.toThrow(
      /immutable/,
    );
  });
});

describe("recoveries and debt release", () => {
  it("partial recoveries are income (not payments); capped at the written-off total; full recovery settles and frees the commitment", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await expect(recover(db, loanId, 1_000, "R-0")).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await decl(db, loanId);
    await writeOff(db, loanId);

    const r1 = await recover(db, loanId, 40_000, "R-1");
    expect(r1.outcome).toMatchObject({
      recoveredCents: 40_000,
      remainingCents: WRITTEN_OFF_TOTAL - 40_000,
      closureStatus: "WRITTEN_OFF_NOT_RELEASED",
    });
    expect(await acctBal(db, "acc-4200")).toBe(-40_000); // credit balance
    // not a payment: balances and the payment table are unchanged, and nothing is allocated
    expect(await count(db, "SELECT id FROM payments")).toBe(1);
    expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(0);

    await expect(recover(db, loanId, 70_000, "R-2")).rejects.toMatchObject({
      code: "EXCEEDS_WRITTEN_OFF",
      fieldErrors: { remainingCents: String(WRITTEN_OFF_TOTAL - 40_000) },
    });
    await expect(recover(db, loanId, 0, "R-3")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      recover(db, loanId, 100, "R-4", { receivedDate: "2099-01-01" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      recover(db, loanId, 100, "R-5", { accountId: "nope" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      recover(db, loanId, 100, "R-6", {
        evidenceId: await seedAttachment(db, "owner", "INFECTED"),
      }),
    ).rejects.toThrow();
    await expect(recover(db, loanId, 100, "R-1")).rejects.toMatchObject({
      code: "DUPLICATE_TRANSFER",
    });
    await expect(recover(db, loanId, 100, "DW-1")).rejects.toMatchObject({
      code: "DUPLICATE_TRANSFER",
    }); // an earlier PAYMENT reference
    await expect(
      recover(db, loanId, 100, "R-7", {}, borrower(db, "1")),
    ).rejects.toMatchObject({ status: 403 });

    const last = await recover(
      db,
      loanId,
      WRITTEN_OFF_TOTAL - 40_000,
      "R-FULL",
    );
    expect(last.outcome).toMatchObject({
      remainingCents: 0,
      closureStatus: "SETTLED",
    });
    expect((await loanRow(db, loanId))!.k).toBe("SETTLED");
    expect(
      (await db.first<{ r: string }>(
        "SELECT release_reason r FROM loan_commitments WHERE loan_id = ?",
        [loanId],
      ))!.r,
    ).toBe("RECOVERED_IN_FULL");
    await expect(recover(db, loanId, 100, "R-AFTER")).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(
      releaseDebt(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "forgiven in full",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("DB triggers cap recoveries and require a written-off loan even when the command layer is bypassed", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    const evidence = await seedAttachment(db, "owner");
    const jr = (await db.first<{ id: string }>(
      "SELECT id FROM journals LIMIT 1",
    ))!.id;
    const raw = (amount: number, ref: string) =>
      db.run(
        "INSERT INTO recoveries(id,loan_id,amount_cents,received_date,account_id,provider,normalized_reference,evidence_id,journal_id,recorded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [
          `RAW-${ref}`,
          loanId,
          amount,
          "2026-12-17",
          "fa1",
          "MWALLET",
          ref,
          evidence,
          jr,
          "owner",
          "t",
        ],
      );
    await expect(raw(100, "RAW-A")).rejects.toThrow(/written-off/);
    await decl(db, loanId);
    await writeOff(db, loanId);
    await expect(raw(WRITTEN_OFF_TOTAL + 1, "RAW-B")).rejects.toThrow(
      /exceeds the written-off amount/,
    );
    await recover(db, loanId, 100, "RAW-OK");
    await expect(
      db.run("UPDATE recoveries SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
  });

  it("release debt: final, frees the commitment, stops further recoveries, cannot be undone", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await expect(
      releaseDebt(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "forgiven by owner",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await decl(db, loanId);
    await writeOff(db, loanId);
    await recover(db, loanId, 10_000, "REL-1");
    await expect(
      releaseDebt(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "short",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      releaseDebt(borrower(db, "1"), {
        loanId,
        expectedVersion: 1,
        reason: "forgiven by owner",
      }),
    ).rejects.toMatchObject({ status: 403 });
    const r = await releaseDebt(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
      reason: "forgiven by owner after hardship review",
    });
    expect(r.outcome).toMatchObject({ closureStatus: "DEBT_RELEASED" });
    expect(
      (await db.first<{ r: string }>(
        "SELECT release_reason r FROM loan_commitments WHERE loan_id = ?",
        [loanId],
      ))!.r,
    ).toBe("DEBT_RELEASED");
    await expect(recover(db, loanId, 100, "REL-2")).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(
      releaseDebt(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
        reason: "forgiven again",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      db.run(
        "UPDATE loans SET closure_status = 'WRITTEN_OFF_NOT_RELEASED' WHERE id = ?",
        [loanId],
      ),
    ).rejects.toThrow(/final/);
    // recoveries already received stay on the books
    expect(await acctBal(db, "acc-4200")).toBe(-10_000);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});

describe("default and write-off on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("declare, recovery stage, write-off, partial recovery, release", async () => {
    const db = ctx.db;
    const loanId = await defaultable(db);
    await sched3(db, loanId);
    await decl(db, loanId);
    await startRecovery(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
      reason: "collection started",
    });
    const r = await writeOff(db, loanId);
    expect(r.outcome).toMatchObject({
      principalCents: 100_000,
      interestCents: 7_500,
      feeCents: 1_000,
    });
    expect(await loanRow(db, loanId)).toEqual({
      l: "CLOSED",
      c: "WRITTEN_OFF",
      k: "WRITTEN_OFF_NOT_RELEASED",
    });
    await recover(db, loanId, 20_000, "D1-REC-1");
    await expect(
      recover(db, loanId, 999_999, "D1-REC-2"),
    ).rejects.toMatchObject({ code: "EXCEEDS_WRITTEN_OFF" });
    await expect(
      db.run("UPDATE loans SET credit_status = 'CURRENT' WHERE id = ?", [
        loanId,
      ]),
    ).rejects.toThrow();
    await releaseDebt(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
      reason: "forgiven by owner after review",
    });
    expect((await loanRow(db, loanId))!.k).toBe("DEBT_RELEASED");
    expect(await acctBal(db, "acc-1100")).toBe(0);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
