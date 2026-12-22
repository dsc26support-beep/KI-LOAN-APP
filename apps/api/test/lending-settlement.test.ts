import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import {
  closeLoan,
  quoteSettlement,
  reversePayment,
} from "../src/lending/settlement";
import {
  PROD,
  owner,
  borrower,
  seedShared,
  seedBorrower,
  fundedLoan,
  count,
  balanced,
  pay,
  loanVersion,
} from "../../../tests/helpers/lending-fixtures";

describe("settlement quote", () => {
  it("quotes principal + pending interest; borrower sees only own loan; frozen while gate closed", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const q = await quoteSettlement(owner(db), { loanId });
    expect(q).toMatchObject({
      principalCents: 100_000,
      interestDueCents: 12_500,
      pendingAccrualCents: 12_500,
      totalPayoffCents: 112_500,
      accrualFrozen: false,
    });
    // quoting writes nothing
    expect(await count(db, "SELECT id FROM accrual_events")).toBe(0);
    expect(
      (await quoteSettlement(borrower(db, "1"), { loanId })).totalPayoffCents,
    ).toBe(112_500);
    await seedBorrower(db, "2");
    await expect(
      quoteSettlement(borrower(db, "2"), { loanId }),
    ).rejects.toMatchObject({ status: 404 });
    const frozen = await quoteSettlement(owner(db, PROD), { loanId });
    expect(frozen.accrualFrozen).toBe(true);
    expect(frozen.pendingAccrualCents).toBe(0);
    await expect(
      quoteSettlement(owner(db), { loanId, date: "not-a-date" }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("paying exactly the quote leaves zero owing", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const q = await quoteSettlement(owner(db), { loanId });
    await pay(db, loanId, q.totalPayoffCents, "SET-1");
    const after = await quoteSettlement(owner(db), { loanId });
    expect(after.principalCents).toBe(0);
    expect(after.interestDueCents).toBe(0);
    await balanced(db);
  });
});

describe("closeLoan", () => {
  it("refuses while owing; closes after exact settlement; releases the commitment; is final", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "BALANCE_OUTSTANDING" });
    await pay(db, loanId, 112_500, "SET-1");
    await expect(
      closeLoan(owner(db), { loanId, expectedVersion: 999 }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    await expect(
      closeLoan(borrower(db, "1"), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await closeLoan(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
    });
    expect(
      await db.first(
        "SELECT lifecycle_status, closure_status FROM loans WHERE id = ?",
        [loanId],
      ),
    ).toEqual({ lifecycle_status: "CLOSED", closure_status: "SETTLED" });
    expect(
      await count(
        db,
        "SELECT 1 FROM loan_commitments WHERE loan_id = ? AND released_at IS NOT NULL AND release_reason = 'SETTLED'",
        [loanId],
      ),
    ).toBe(1);
    expect(
      await db.first(
        "SELECT principal_paid_cents p, interest_paid_cents i FROM loan_settlements WHERE loan_id = ?",
        [loanId],
      ),
    ).toEqual({ p: 100_000, i: 12_500 });
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      db.run("UPDATE loan_settlements SET settled_date = 'x'"),
    ).rejects.toThrow(/immutable/);
    // closed loans take no further payments
    await expect(pay(db, loanId, 100, "LATE-1")).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("refuses to close with unrefunded excess credit", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await pay(db, loanId, 120_000, "OVER-1"); // 7,500 more than the payoff
    expect((await loadLedgerState(db, loanId)).excessPaidCents).toBe(7_500);
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "EXCESS_UNREFUNDED" });
  });

  it("refuses to close while a disbursement is pending", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1", 100_000);
    await pay(db, loanId, 112_500, "SET-1");
    // the cap guard stops createTranche here, so seed the PENDING row directly
    await db.run(
      "INSERT INTO tranches(id,loan_id,approved_cents,created_at) VALUES ('tp',?,1000,'t')",
      [loanId],
    );
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "PENDING_TRANCHE" });
  });
});

describe("payment reversal", () => {
  it("restores balances, posts a mirror journal, frees the reference, and never edits history", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const p1 = await pay(db, loanId, 30_000, "REV-1");
    expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(
      82_500,
    );
    await expect(
      reversePayment(borrower(db, "1"), { paymentId: p1, reason: "mistake" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      reversePayment(owner(db), { paymentId: p1, reason: " x " }),
    ).rejects.toMatchObject({ status: 422 });
    const r = await reversePayment(owner(db), {
      paymentId: p1,
      reason: "bank bounced the transfer",
    });
    expect(r.outcome).toMatchObject({ status: "REVERSED" });
    const st = await loadLedgerState(db, loanId);
    expect(st.totalPrincipalCents).toBe(100_000);
    expect(st.interestDueCents).toBe(12_500); // the accrual stays posted; only the payment is undone
    expect(
      (await db.first<{ status: string }>(
        "SELECT status FROM payments WHERE id = ?",
        [p1],
      ))!.status,
    ).toBe("REVERSED");
    // the original journal is untouched; the reversal mirrors it and points back at it
    expect(
      await count(
        db,
        "SELECT 1 FROM journals r JOIN payments p ON p.id = ? WHERE r.reversed_journal_id = p.journal_id AND r.event_kind = 'REVERSAL'",
        [p1],
      ),
    ).toBe(1);
    const net = await db.first<{ n: number }>(
      "SELECT COALESCE(SUM(debit_cents - credit_cents),0) n FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE j.source_id = ? AND j.source_type IN ('PAYMENT','PAYMENT_REVERSAL')",
      [p1],
    );
    expect(net!.n).toBe(0);
    await balanced(db);
    // a second reversal is refused, and the status can never go back
    await expect(
      reversePayment(owner(db), { paymentId: p1, reason: "again please" }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      db.run("UPDATE payments SET status = 'VERIFIED' WHERE id = ?", [p1]),
    ).rejects.toThrow(/VERIFIED -> REVERSED/);
    // the bounced reference can be credited again when it really clears
    await pay(db, loanId, 30_000, "REV-1");
    expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(
      82_500,
    );
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("only the latest payment can be reversed; later ones must go first", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const p1 = await pay(db, loanId, 30_000, "A-1");
    const p2 = await pay(db, loanId, 5_000, "A-2");
    await expect(
      reversePayment(owner(db), { paymentId: p1, reason: "wrong account" }),
    ).rejects.toMatchObject({ code: "REVERSE_LATER_FIRST" });
    await reversePayment(owner(db), { paymentId: p2, reason: "wrong account" });
    await reversePayment(owner(db), { paymentId: p1, reason: "wrong account" });
    const st = await loadLedgerState(db, loanId);
    expect(st.totalPrincipalCents).toBe(100_000);
    expect(st.interestDueCents).toBe(12_500);
    await balanced(db);
  });

  it("is atomic and idempotent: replaying the same key does not reverse twice", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const p1 = await pay(db, loanId, 30_000, "IDEM-1");
    const ctx = owner(db);
    const a = await reversePayment(ctx, {
      paymentId: p1,
      reason: "duplicate entry",
    });
    const b = await reversePayment(ctx, {
      paymentId: p1,
      reason: "duplicate entry",
    });
    expect(b.outcome).toEqual(a.outcome);
    expect(await count(db, "SELECT id FROM payment_reversals")).toBe(1);
  });
});

describe("reversal + settlement on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("pay, reverse, re-pay exactly the quote, close", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "1");
    const p1 = await pay(db, loanId, 30_000, "D1-REV-1");
    await reversePayment(owner(db), { paymentId: p1, reason: "bounced on D1" });
    const q = await quoteSettlement(owner(db), { loanId });
    expect(q.totalPayoffCents).toBe(112_500);
    await pay(db, loanId, q.totalPayoffCents, "D1-SET-1");
    await closeLoan(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
    });
    expect(
      (await db.first<{ c: string }>(
        "SELECT closure_status c FROM loans WHERE id = ?",
        [loanId],
      ))!.c,
    ).toBe("SETTLED");
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
