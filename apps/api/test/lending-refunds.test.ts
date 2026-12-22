import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import {
  closeLoan,
  quoteSettlement,
  refundExcess,
  reversePayment,
} from "../src/lending/settlement";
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
} from "../../../tests/helpers/lending-fixtures";

describe("excess-credit refund", () => {
  it("partial then full refund: balances, journals, close unblocked only when nothing is held", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "OVER-1"); // payoff 112,500 -> 7,500 excess
    expect((await loadLedgerState(db, loanId)).excessBalanceCents).toBe(7_500);
    expect(
      (await quoteSettlement(owner(db), { loanId, date: "2026-12-17" }))
        .excessCreditCents,
    ).toBe(7_500);

    const r1 = await refund(db, loanId, 5_000, "RF-1");
    expect(r1.outcome).toMatchObject({
      refundedCents: 5_000,
      remainingExcessCents: 2_500,
    });
    const st = await loadLedgerState(db, loanId);
    expect([st.excessRefundedCents, st.excessBalanceCents]).toEqual([
      5_000, 2_500,
    ]);
    // Dr excess payable / Cr paying account; the liability account nets to the remaining credit held
    expect(
      (await db.first<{ n: number }>(
        "SELECT COALESCE(SUM(credit_cents - debit_cents),0) n FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE l.account_id = 'acc-2100' AND j.status = 'POSTED'",
      ))!.n,
    ).toBe(2_500);
    await balanced(db);

    const ver = () => loanVersion(db, loanId);
    await expect(
      closeLoan(owner(db), { loanId, expectedVersion: await ver() }),
    ).rejects.toMatchObject({ code: "EXCESS_UNREFUNDED" });
    await refund(db, loanId, 2_500, "RF-2");
    expect((await loadLedgerState(db, loanId)).excessBalanceCents).toBe(0);
    await closeLoan(owner(db), { loanId, expectedVersion: await ver() });
    expect(
      (await db.first<{ c: string }>(
        "SELECT closure_status c FROM loans WHERE id = ?",
        [loanId],
      ))!.c,
    ).toBe("SETTLED");
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("validation: owner only, positive, within credit held, clean evidence, unique transfer, no future date", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "OVER-1");
    await expect(
      refund(db, loanId, 100, "X-1", {}, borrower(db, "1")),
    ).rejects.toMatchObject({ status: 403 });
    await expect(refund(db, loanId, 0, "X-2")).rejects.toMatchObject({
      status: 422,
    });
    await expect(refund(db, loanId, 7_501, "X-3")).rejects.toMatchObject({
      code: "EXCEEDS_EXCESS_CREDIT",
    });
    await expect(
      refund(db, loanId, 100, "X-4", {
        evidenceId: await seedAttachment(db, "owner", "PENDING"),
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });
    await expect(
      refund(db, loanId, 100, "X-5", { transferDate: "2026-12-18" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      refund(db, loanId, 100, "X-6", { accountId: "nope" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(refund(db, "no-such-loan", 100, "X-7")).rejects.toMatchObject({
      status: 404,
    });
    // nothing above wrote anything
    expect(await count(db, "SELECT id FROM excess_refunds")).toBe(0);
    await refund(db, loanId, 100, "dup-1");
    await expect(refund(db, loanId, 100, " DUP 1 ")).rejects.toMatchObject({
      code: "DUPLICATE_REFUND",
    });
    expect(await count(db, "SELECT id FROM excess_refunds")).toBe(1);
  });

  it("a loan with no excess has nothing to refund", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 30_000, "NOEX-1");
    await expect(refund(db, loanId, 1, "NOEX-R")).rejects.toMatchObject({
      code: "EXCEEDS_EXCESS_CREDIT",
    });
  });

  it("database refuses over-refunds and edits even if the app check were bypassed", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "OVER-1");
    const ev = await seedAttachment(db, "owner");
    const sql =
      "INSERT INTO excess_refunds(id,loan_id,amount_cents,refunded_date,account_id,provider,normalized_reference,evidence_id,journal_id,refunded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)";
    await expect(
      db.run(sql, [
        "r1",
        loanId,
        7_501,
        "2026-12-17",
        "fa1",
        "P",
        "R",
        ev,
        "j",
        "owner",
        "t",
      ]),
    ).rejects.toThrow(/exceeds excess credit/);
    await refund(db, loanId, 100, "OK-1");
    await expect(
      db.run("UPDATE excess_refunds SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM excess_refunds")).rejects.toThrow(
      /immutable/,
    );
  });

  it("a payment whose excess was refunded cannot be reversed; an unrefunded one can", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const p = await pay(db, loanId, 120_000, "OVER-1");
    await refund(db, loanId, 1_000, "RF-1");
    await expect(
      reversePayment(owner(db), { paymentId: p, reason: "bounced cheque" }),
    ).rejects.toMatchObject({ code: "EXCESS_ALREADY_REFUNDED" });
    // the database enforces the same rule if the application check is skipped
    await expect(
      db.run("UPDATE payments SET status = 'REVERSED' WHERE id = ?", [p]),
    ).rejects.toThrow(/already refunded/);
    expect((await loadLedgerState(db, loanId)).excessBalanceCents).toBe(6_500);

    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    const p2 = await pay(db2, l2, 120_000, "OVER-2");
    await reversePayment(owner(db2), {
      paymentId: p2,
      reason: "bounced cheque",
    });
    expect((await loadLedgerState(db2, l2)).excessBalanceCents).toBe(0);
    await balanced(db2);
  });

  it("is idempotent: replaying the same key records one refund", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "OVER-1");
    const ctx = owner(db);
    const evidenceId = await seedAttachment(db, "owner");
    const args = {
      loanId,
      amountCents: 1_000,
      transferDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "IDEM-RF",
      evidenceId,
    };
    const a = await refundExcess(ctx, args);
    const b = await refundExcess(ctx, args);
    expect(b.outcome).toEqual(a.outcome);
    expect(await count(db, "SELECT id FROM excess_refunds")).toBe(1);
  });
});

describe("excess refund on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("overpay, refund in two parts, close; over-refund is refused by the trigger path", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "D1-OVER-1");
    await refund(db, loanId, 7_000, "D1-RF-1");
    await expect(refund(db, loanId, 501, "D1-RF-X")).rejects.toMatchObject({
      code: "EXCEEDS_EXCESS_CREDIT",
    });
    await refund(db, loanId, 500, "D1-RF-2");
    await closeLoan(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
    });
    expect((await loadLedgerState(db, loanId)).excessBalanceCents).toBe(0);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
