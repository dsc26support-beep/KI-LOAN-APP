import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { loadLedgerState } from "../src/lending/load";
import { getReceipt, recordDirectPayment } from "../src/lending/commands";
import { defineFee, waiveFees } from "../src/lending/fees";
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
  fundedLoan,
  count,
  balanced,
  pay,
  loanVersion,
  FEE_CENTS,
  feeLoan,
  charge,
  feesDue,
} from "../../../tests/helpers/lending-fixtures";

describe("fee definitions", () => {
  it("owner-only, validated, unique per product version, immutable, and none are seeded", async () => {
    const db = memoryDb();
    await seedShared(db);
    expect(await count(db, "SELECT id FROM fee_definitions")).toBe(0);
    const base = {
      productVersionId: "pv1",
      feeType: "LATE_PAYMENT",
      amountCents: FEE_CENTS,
    };
    await expect(defineFee(borrower(db, "1"), base)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      defineFee(owner(db), { ...base, feeType: "WHATEVER" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      defineFee(owner(db), { ...base, amountCents: 0 }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      defineFee(owner(db), { ...base, productVersionId: "nope" }),
    ).rejects.toMatchObject({ status: 404 });
    await defineFee(owner(db), base);
    await expect(defineFee(owner(db), base)).rejects.toMatchObject({
      code: "FEE_EXISTS",
    });
    await expect(
      db.run("UPDATE fee_definitions SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM fee_definitions")).rejects.toThrow(
      /immutable/,
    );
  });

  it("fees are disclosed in the frozen, hashed agreement terms", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { agreementId } = await feeLoan(db);
    const row = (await db.first<{ t: string }>(
      "SELECT canonical_terms_json t FROM agreements WHERE id = ?",
      [agreementId],
    ))!;
    expect(JSON.parse(row.t).fees).toEqual([
      { feeType: "LATE_PAYMENT", amountCents: FEE_CENTS },
    ]);
  });
});

describe("charging fees", () => {
  it("charges the DISCLOSED amount, posts Dr receivable / Cr income, adds to payoff, and cannot double-charge a period", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    const r = await charge(db, loanId);
    expect(r.outcome).toMatchObject({ amountCents: FEE_CENTS });
    expect(await feesDue(db, loanId)).toBe(FEE_CENTS);
    expect(
      (await db.first<{ n: number }>(
        "SELECT COALESCE(SUM(debit_cents - credit_cents),0) n FROM journal_lines WHERE account_id = 'acc-1120'",
      ))!.n,
    ).toBe(FEE_CENTS);
    expect(
      (await db.first<{ n: number }>(
        "SELECT COALESCE(SUM(credit_cents - debit_cents),0) n FROM journal_lines WHERE account_id = 'acc-4100'",
      ))!.n,
    ).toBe(FEE_CENTS);
    await balanced(db);
    const q = await quoteSettlement(owner(db), { loanId });
    expect(q.feesDueCents).toBe(FEE_CENTS);
    expect(q.totalPayoffCents).toBe(100_000 + 12_500 + FEE_CENTS);
    // same period again: refused; a different period is a new, separate charge
    await expect(charge(db, loanId)).rejects.toMatchObject({
      code: "DUPLICATE_FEE",
    });
    await charge(db, loanId, "2026-12-31");
    expect(await feesDue(db, loanId)).toBe(2 * FEE_CENTS);
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(2);
    await expect(
      db.run("UPDATE fee_charges SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM fee_charges")).rejects.toThrow(
      /immutable/,
    );
  });

  it("refuses: non-owner, bad input, gate closed, fee not in the accepted agreement, inactive loan", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await expect(
      charge(db, loanId, "p1", {}, borrower(db, "1")),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      charge(db, loanId, "p1", { feeType: "NOPE" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(charge(db, loanId, "  ")).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      charge(db, loanId, "p1", { reason: "x" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      charge(db, loanId, "p1", {}, owner(db, PROD)),
    ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
    await expect(charge(db, "no-loan", "p1")).rejects.toMatchObject({
      status: 404,
    });
    // no fee can be added to terms somebody has already applied under, in the command or in the database
    await expect(
      defineFee(owner(db), {
        productVersionId: "pv1",
        feeType: "ADMIN",
        amountCents: 500,
      }),
    ).rejects.toMatchObject({ code: "PRODUCT_IN_USE" });
    await expect(
      db.run(
        "INSERT INTO fee_definitions(id,product_version_id,fee_type,amount_cents,created_by,created_at) VALUES ('f','pv1','ADMIN',500,'owner','t')",
      ),
    ).rejects.toThrow(/in use/);
    await expect(
      charge(db, loanId, "p1", { feeType: "ADMIN" }),
    ).rejects.toMatchObject({ code: "FEE_NOT_IN_AGREEMENT" });
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(0);

    // a loan whose product defines no fee can never be charged one
    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    await expect(charge(db2, l2)).rejects.toMatchObject({
      code: "FEE_NOT_IN_AGREEMENT",
    });

    // a settled loan takes no more fees
    const db3 = memoryDb();
    await seedShared(db3);
    const { loanId: l3 } = await fundedLoan(db3, "1");
    await pay(db3, l3, 112_500, "S-1");
    await closeLoan(owner(db3), {
      loanId: l3,
      expectedVersion: await loanVersion(db3, l3),
    });
    await expect(charge(db3, l3)).rejects.toMatchObject({ code: "BAD_STATE" });
  });

  it("the database refuses a fee without an accepted agreement of the same loan", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    const j = "j-fake";
    await expect(
      db.run(
        "INSERT INTO fee_charges(id,loan_id,fee_type,period_key,amount_cents,agreement_id,charged_date,reason,journal_id,charged_by,created_at) VALUES ('c1',?,'LATE_PAYMENT','p',100,'no-agreement','2026-12-17','because',?,'owner','t')",
        [loanId, j],
      ),
    ).rejects.toThrow(/accepted agreement/);
  });

  it("is idempotent: replaying the same key records one charge", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    const ctx = owner(db);
    const a = await charge(db, loanId, "p1", {}, ctx);
    const b = await charge(db, loanId, "p1", {}, ctx);
    expect(b.outcome).toEqual(a.outcome);
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(1);
  });
});

describe("paying fees (interest -> principal -> fees -> excess)", () => {
  it("fees are paid only after interest and principal; exact payoff clears everything and allows close", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await charge(db, loanId);
    // 112,500 covers interest + principal only; the fee stays owing and blocks closure
    const p1 = await pay(db, loanId, 112_500, "F-1");
    expect(await feesDue(db, loanId)).toBe(FEE_CENTS);
    await expect(
      closeLoan(owner(db), {
        loanId,
        expectedVersion: await loanVersion(db, loanId),
      }),
    ).rejects.toMatchObject({ code: "BALANCE_OUTSTANDING" });
    // a small payment now goes entirely to the fee (principal is already zero)
    const p2 = await pay(db, loanId, 400, "F-2");
    expect(await feesDue(db, loanId)).toBe(600);
    const rcp = (await getReceipt(
      db,
      { userId: "owner", role: "OWNER" },
      p2,
    )) as {
      split: Record<string, number>;
      previous: { feesDueCents: number };
      current: { feesDueCents: number };
    };
    expect(rcp.split).toMatchObject({
      feeCents: 400,
      principalCents: 0,
      interestCents: 0,
    });
    expect([rcp.previous.feesDueCents, rcp.current.feesDueCents]).toEqual([
      1_000, 600,
    ]);
    // overpaying the last 600 puts the surplus in excess credit, not fees
    await pay(db, loanId, 700, "F-3");
    const st = await loadLedgerState(db, loanId);
    expect([st.feesDueCents, st.excessBalanceCents]).toEqual([0, 100]);
    expect(p1).toBeTruthy();
    expect(
      await count(
        db,
        "SELECT p.id FROM payments p WHERE p.amount_cents <> (SELECT SUM(cents) FROM payment_allocations WHERE payment_id = p.id)",
      ),
    ).toBe(0);
    await balanced(db);
  });

  it("reversing a payment that paid fees puts the fee back", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await charge(db, loanId);
    await pay(db, loanId, 112_500, "R-1");
    const p2 = await pay(db, loanId, FEE_CENTS, "R-2");
    expect(await feesDue(db, loanId)).toBe(0);
    await reversePayment(owner(db), {
      paymentId: p2,
      reason: "bounced on clearing",
    });
    expect(await feesDue(db, loanId)).toBe(FEE_CENTS);
    await balanced(db);
    expect(
      (await db.first<{ n: number }>(
        "SELECT COALESCE(SUM(debit_cents - credit_cents),0) n FROM journal_lines WHERE account_id = 'acc-1120'",
      ))!.n,
    ).toBe(FEE_CENTS);
  });

  it("existing fees are still collected while the release gate is closed (only NEW charges are blocked)", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await charge(db, loanId);
    await pay(db, loanId, 112_500, "G-1");
    // gate closed: no new interest, but the already-charged fee is still allocated
    const r = await recordDirectPayment(owner(db, PROD), {
      loanId,
      amountCents: FEE_CENTS,
      receivedDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "G-2",
      method: "BANK_STATEMENT",
    });
    expect((r.outcome as { split: { feeCents: number } }).split.feeCents).toBe(
      FEE_CENTS,
    );
  });
});

describe("waiving fees", () => {
  it("partial waiver posts Dr income / Cr receivable, works with the gate closed, and cannot exceed unpaid fees", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await charge(db, loanId);
    await expect(
      waiveFees(borrower(db, "1"), {
        loanId,
        amountCents: 100,
        reason: "kind gesture",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      waiveFees(owner(db), { loanId, amountCents: 100, reason: "x" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      waiveFees(owner(db), { loanId, amountCents: 0, reason: "kind gesture" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      waiveFees(owner(db), {
        loanId,
        amountCents: FEE_CENTS + 1,
        reason: "kind gesture",
      }),
    ).rejects.toMatchObject({ code: "EXCEEDS_FEES_DUE" });
    const w = await waiveFees(owner(db, PROD), {
      loanId,
      amountCents: 400,
      reason: "borrower hardship",
    });
    expect(w.outcome).toMatchObject({ waivedCents: 400, feesDueCents: 600 });
    expect(await feesDue(db, loanId)).toBe(600);
    expect(
      (await db.first<{ n: number }>(
        "SELECT COALESCE(SUM(debit_cents - credit_cents),0) n FROM journal_lines WHERE account_id = 'acc-4100'",
      ))!.n,
    ).toBe(-FEE_CENTS + 400);
    await waiveFees(owner(db), {
      loanId,
      amountCents: 600,
      reason: "borrower hardship",
    });
    expect(await feesDue(db, loanId)).toBe(0);
    await expect(
      waiveFees(owner(db), { loanId, amountCents: 1, reason: "nothing owing" }),
    ).rejects.toMatchObject({ code: "EXCEEDS_FEES_DUE" });
    // the waived fee no longer blocks settlement
    expect(
      (await quoteSettlement(owner(db), { loanId })).totalPayoffCents,
    ).toBe(112_500);
    await pay(db, loanId, 112_500, "W-1");
    await closeLoan(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
    });
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("the database refuses over-waivers and edits", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await charge(db, loanId);
    const sql =
      "INSERT INTO fee_waivers(id,loan_id,amount_cents,reason,journal_id,waived_by,created_at) VALUES (?,?,?,?,?,?,?)";
    await expect(
      db.run(sql, [
        "w1",
        loanId,
        FEE_CENTS + 1,
        "too much!",
        "j",
        "owner",
        "t",
      ]),
    ).rejects.toThrow(/exceeds unpaid fees/);
    await waiveFees(owner(db), {
      loanId,
      amountCents: 100,
      reason: "kind gesture",
    });
    await expect(
      db.run("UPDATE fee_waivers SET amount_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM fee_waivers")).rejects.toThrow(
      /immutable/,
    );
  });
});

describe("fees on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("define, charge, duplicate refused, partial waive, pay everything, close", async () => {
    const db = ctx.db;
    const { loanId } = await feeLoan(db);
    await charge(db, loanId, "d1-p1");
    await expect(charge(db, loanId, "d1-p1")).rejects.toMatchObject({
      code: "DUPLICATE_FEE",
    });
    await waiveFees(owner(db), {
      loanId,
      amountCents: 300,
      reason: "partial goodwill",
    });
    const q = await quoteSettlement(owner(db), { loanId });
    expect(q.feesDueCents).toBe(700);
    await pay(db, loanId, q.totalPayoffCents, "D1-FEE-1");
    expect(await feesDue(db, loanId)).toBe(0);
    await closeLoan(owner(db), {
      loanId,
      expectedVersion: await loanVersion(db, loanId),
    });
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
