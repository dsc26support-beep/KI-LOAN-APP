import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import {
  getReceipt,
  recordDirectPayment,
  rejectPaymentClaim,
  submitPaymentClaim,
  verifyPaymentClaim,
} from "../src/lending/commands";
import {
  PROD,
  owner,
  borrower,
  seedShared,
  seedBorrower,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
} from "../../../tests/helpers/lending-fixtures";

describe("T10/T11 claims and payments", () => {
  it("a pending claim changes no balance and no ledger; rejected claims need a reason, keep history, and a corrected claim may reuse the same reference", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const before = {
      j: await count(db, "SELECT id FROM journals"),
      p: (await loadLedgerState(db, loanId)).totalPrincipalCents,
    };
    const ev1 = await seedAttachment(db, "u1");
    const { outcome: c1 } = await submitPaymentClaim(borrower(db, "1"), {
      loanId,
      amountCents: 20_000,
      transferDate: "2026-12-16",
      provider: "MWALLET",
      accountId: "fa1",
      reference: "TX 900-1",
      evidenceId: ev1,
    });
    expect(await count(db, "SELECT id FROM journals")).toBe(before.j);
    expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(
      before.p,
    );
    await expect(
      rejectPaymentClaim(owner(db), {
        claimId: c1.claimId,
        expectedVersion: 1,
        reason: "  ",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await rejectPaymentClaim(owner(db), {
      claimId: c1.claimId,
      expectedVersion: 1,
      reason: "amount unreadable",
    });
    expect(await count(db, "SELECT id FROM payments")).toBe(0);
    const ev2 = await seedAttachment(db, "u1");
    const { outcome: c2 } = await submitPaymentClaim(borrower(db, "1"), {
      loanId,
      amountCents: 20_000,
      transferDate: "2026-12-16",
      provider: "MWALLET",
      accountId: "fa1",
      reference: "TX900-1",
      evidenceId: ev2,
      priorClaimId: c1.claimId,
    });
    expect(await count(db, "SELECT id FROM payment_claims")).toBe(2); // history preserved
    const v = await verifyPaymentClaim(owner(db), {
      claimId: c2.claimId,
      expectedVersion: 1,
      verifiedAmountCents: 20_000,
      accountId: "fa1",
      receivedDate: "2026-12-16",
      reference: "tx900-1",
      method: "BANK_STATEMENT",
    });
    const sp = (
      v.outcome as {
        split: {
          interestCents: number;
          principalCents: number;
          excessCents: number;
        };
      }
    ).split;
    expect(sp.interestCents + sp.principalCents + sp.excessCents).toBe(20_000);
    // a second claim for the same cleared transfer can never be credited again
    const ev3 = await seedAttachment(db, "u1");
    const { outcome: c3 } = await submitPaymentClaim(borrower(db, "1"), {
      loanId,
      amountCents: 20_000,
      transferDate: "2026-12-16",
      provider: "MWALLET",
      accountId: "fa1",
      reference: "TX900-1",
      evidenceId: ev3,
    });
    await expect(
      verifyPaymentClaim(owner(db), {
        claimId: c3.claimId,
        expectedVersion: 1,
        verifiedAmountCents: 20_000,
        accountId: "fa1",
        receivedDate: "2026-12-16",
        reference: "TX900-1",
        method: "BANK_STATEMENT",
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_PAYMENT" });
    await balanced(db);
  });
  it("claims require evidence + reference, clean scan, own upload, own loan, no future date", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    const base = {
      loanId,
      amountCents: 1_000,
      transferDate: "2026-12-16",
      provider: "MWALLET",
      accountId: "fa1",
      reference: "R1",
    };
    const own = await seedAttachment(db, "u1");
    await expect(
      submitPaymentClaim(borrower(db, "1"), {
        ...base,
        reference: " ",
        evidenceId: own,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      submitPaymentClaim(borrower(db, "1"), { ...base, evidenceId: "" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      submitPaymentClaim(borrower(db, "1"), {
        ...base,
        evidenceId: await seedAttachment(db, "u1", "PENDING"),
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });
    await expect(
      submitPaymentClaim(borrower(db, "1"), {
        ...base,
        evidenceId: await seedAttachment(db, "owner"),
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_INVALID" }); // someone else's upload
    await expect(
      submitPaymentClaim(borrower(db, "1"), {
        ...base,
        transferDate: "2026-12-18",
        evidenceId: own,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      submitPaymentClaim(borrower(db, "2"), {
        ...base,
        evidenceId: await seedAttachment(db, "u2"),
      }),
    ).rejects.toMatchObject({ status: 404 }); // other borrower's loan
    await expect(
      submitPaymentClaim(borrower(db, "1"), {
        ...base,
        amountCents: 0,
        evidenceId: own,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });
  it("verification must match the claim; stale version => 409; borrowers cannot verify", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const ev = await seedAttachment(db, "u1");
    const { outcome: c } = await submitPaymentClaim(borrower(db, "1"), {
      loanId,
      amountCents: 5_000,
      transferDate: "2026-12-16",
      provider: "MWALLET",
      accountId: "fa1",
      reference: "ZZ1",
      evidenceId: ev,
    });
    const base = {
      claimId: c.claimId,
      expectedVersion: 1,
      verifiedAmountCents: 5_000,
      accountId: "fa1",
      receivedDate: "2026-12-16",
      reference: "ZZ1",
      method: "BANK_STATEMENT" as const,
    };
    await expect(
      verifyPaymentClaim(owner(db), { ...base, verifiedAmountCents: 5_001 }),
    ).rejects.toMatchObject({ code: "CLAIM_MISMATCH" });
    await expect(
      verifyPaymentClaim(owner(db), { ...base, reference: "OTHER" }),
    ).rejects.toMatchObject({ code: "CLAIM_MISMATCH" });
    await expect(
      verifyPaymentClaim(owner(db), { ...base, expectedVersion: 7 }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    await expect(
      verifyPaymentClaim(borrower(db, "1"), base),
    ).rejects.toMatchObject({ status: 403 });
    expect(await count(db, "SELECT id FROM payments")).toBe(0);
  });
  it("T12: same idempotency key + body returns the same receipt with no second journal; different body conflicts", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const c = owner(db);
    const input = {
      loanId,
      amountCents: 10_000,
      receivedDate: "2026-12-16",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "DIR-1",
      evidenceId: await seedAttachment(db, "owner"),
      method: "OWNER_ENTRY_WITH_EVIDENCE" as const,
    };
    const a = await recordDirectPayment(c, input);
    const jn = await count(db, "SELECT id FROM journals");
    const ob = await count(db, "SELECT id FROM outbox");
    const b = await recordDirectPayment(c, input);
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    expect(b.outcome).toEqual(a.outcome);
    expect([
      await count(db, "SELECT id FROM journals"),
      await count(db, "SELECT id FROM outbox"),
    ]).toEqual([jn, ob]);
    await expect(
      recordDirectPayment(c, { ...input, amountCents: 10_001 }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
  it("concurrent payments on one loan: both succeed sequentially or one retries; totals stay exact and balanced", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const mk = async (ref: string) =>
      recordDirectPayment(owner(db), {
        loanId,
        amountCents: 5_000,
        receivedDate: "2026-12-16",
        accountId: "fa1",
        provider: "MWALLET",
        reference: ref,
        evidenceId: await seedAttachment(db, "owner"),
        method: "OWNER_ENTRY_WITH_EVIDENCE",
      });
    const r = await Promise.allSettled([mk("P-1"), mk("P-2"), mk("P-3")]);
    const ok = r.filter((x) => x.status === "fulfilled").length;
    expect(ok).toBeGreaterThanOrEqual(1);
    const st = await loadLedgerState(db, loanId);
    const paid = (await db.first<{ s: number }>(
      "SELECT COALESCE(SUM(amount_cents),0) s FROM payments",
    ))!.s;
    expect(paid).toBe(5_000 * ok);
    // every cent of every payment is allocated exactly once, and principal reconciles to disbursements
    const allocated = (await db.first<{ s: number }>(
      "SELECT COALESCE(SUM(cents),0) s FROM payment_allocations",
    ))!.s;
    expect(allocated).toBe(paid);
    const principalPaid = (await db.first<{ s: number }>(
      "SELECT COALESCE(SUM(cents),0) s FROM payment_allocations WHERE component = 'PRINCIPAL'",
    ))!.s;
    expect(st.totalPrincipalCents).toBe(100_000 - principalPaid);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("excess payment becomes a borrower credit liability, never income", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1", 20_000, "2026-12-03");
    const r = await recordDirectPayment(owner(db), {
      loanId,
      amountCents: 40_000,
      receivedDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "BIG-1",
      evidenceId: await seedAttachment(db, "owner"),
      method: "OWNER_ENTRY_WITH_EVIDENCE",
    });
    // 14 days at 1250bps on 20,000 = 2,500 interest; 20,000 principal; 17,500 excess
    expect(r.outcome.split).toEqual({
      interestCents: 2_500,
      principalCents: 20_000,
      feeCents: 0,
      excessCents: 17_500,
    });
    const ex = (await db.first<{ c: number }>(
      "SELECT COALESCE(SUM(credit_cents),0) c FROM journal_lines WHERE account_id = 'acc-2100'",
    ))!.c;
    expect(ex).toBe(17_500);
    const income = (await db.first<{ c: number }>(
      "SELECT COALESCE(SUM(credit_cents),0) c FROM journal_lines WHERE account_id = 'acc-4000'",
    ))!.c;
    expect(income).toBe(2_500);
    await balanced(db);
  });
  it("backdating before already-accrued interest, future dates, and unclean evidence are refused", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const pay = async (date: string, ref: string, ev?: string) =>
      recordDirectPayment(owner(db), {
        loanId,
        amountCents: 1_000,
        receivedDate: date,
        accountId: "fa1",
        provider: "MWALLET",
        reference: ref,
        evidenceId: ev ?? (await seedAttachment(db, "owner")),
        method: "OWNER_ENTRY_WITH_EVIDENCE",
      });
    await pay("2026-12-16", "OK-1");
    await expect(pay("2026-12-10", "BD-1")).rejects.toMatchObject({
      code: "BACKDATED",
    });
    await expect(pay("2026-12-18", "FT-1")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      pay("2026-12-16", "UC-1", await seedAttachment(db, "owner", "INFECTED")),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });
  });
  it("T30: when the gate is closed, payments are still recorded (servicing) but NO new interest accrues; flagged", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const r = await recordDirectPayment(owner(db, PROD), {
      loanId,
      amountCents: 30_000,
      receivedDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "SVC-1",
      evidenceId: await seedAttachment(db, "owner"),
      method: "OWNER_ENTRY_WITH_EVIDENCE",
    });
    expect(r.outcome.accrualFrozen).toBe(true);
    expect(r.outcome.split).toEqual({
      interestCents: 0,
      principalCents: 30_000,
      feeCents: 0,
      excessCents: 0,
    });
    expect(await count(db, "SELECT id FROM accrual_events")).toBe(0);
    await balanced(db);
  });
  it("borrowers cannot fetch another borrower's receipt (404)", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    const r = await recordDirectPayment(owner(db), {
      loanId,
      amountCents: 1_000,
      receivedDate: "2026-12-16",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "RC-1",
      evidenceId: await seedAttachment(db, "owner"),
      method: "OWNER_ENTRY_WITH_EVIDENCE",
    });
    await expect(
      getReceipt(
        db,
        { userId: "u2", role: "BORROWER" },
        (r.outcome as { paymentId: string }).paymentId,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      getReceipt(
        db,
        { userId: "u1", role: "BORROWER" },
        (r.outcome as { paymentId: string }).paymentId,
      ),
    ).resolves.toBeDefined();
  });
  it("payments, allocations and accruals are immutable at the database level", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await recordDirectPayment(owner(db), {
      loanId,
      amountCents: 20_000,
      receivedDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "IM-1",
      evidenceId: await seedAttachment(db, "owner"),
      method: "OWNER_ENTRY_WITH_EVIDENCE",
    });
    await expect(
      db.run("UPDATE payments SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM payments")).rejects.toThrow(
      /never deleted/,
    );
    await expect(
      db.run("UPDATE payment_allocations SET cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM accrual_events")).rejects.toThrow(
      /immutable/,
    );
  });
});
