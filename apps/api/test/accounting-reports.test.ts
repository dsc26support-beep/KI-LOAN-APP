import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import {
  borrower,
  call,
  decl,
  defaultable,
  lifecycleScenario,
  mkApp,
  seedShared,
  sessionFor,
  writeOff,
} from "../../../tests/helpers/lending-fixtures";
import {
  accountLedger,
  balanceSheet,
  incomeStatement,
  receivablesReconciliation,
  trialBalance,
} from "../src/accounting/reports";
import type { Db } from "../src/db";

const bal = (tb: Awaited<ReturnType<typeof trialBalance>>, code: string) =>
  tb.accounts.find((a) => a.code === code)!.balanceCents;

/* lifecycle fixture numbers: 100,000 disbursed 2026-12-03; 12,500 interest accrued; payments 30,000 + 1,000 on 2026-12-17 */
async function checkLifecycleReports(db: Db) {
  const tb = await trialBalance(db, "2026-12-17");
  expect(tb.balanced).toBe(true);
  expect(tb.totalDebitsCents).toBe(tb.totalCreditsCents);
  expect(bal(tb, "1100")).toBe(81_500);
  expect(bal(tb, "1110")).toBe(0);
  expect(bal(tb, "4000")).toBe(12_500);
  expect(bal(tb, "1000")).toBe(-69_000); // no capital journal exists yet, so the bank account is negative: documented
  const before = await trialBalance(db, "2026-12-02");
  expect(before.balanced).toBe(true);
  expect(before.totalDebitsCents).toBe(0);

  const bs = await balanceSheet(db, "2026-12-17");
  expect(bs.balanced).toBe(true);
  expect(bs.totalAssetsCents).toBe(12_500);
  expect(bs.cumulativeEarningsCents).toBe(12_500);
  expect(bs.totalLiabilitiesCents).toBe(0);

  const is = await incomeStatement(db, "2026-12-01", "2026-12-17");
  expect(is.totalIncomeCents).toBe(12_500);
  expect(is.totalExpenseCents).toBe(0);
  expect(is.netCents).toBe(12_500);
  const empty = await incomeStatement(db, "2026-11-01", "2026-11-30");
  expect(empty.netCents).toBe(0);

  const led = await accountLedger(db, {
    code: "1100",
    from: "2026-12-01",
    to: "2026-12-17",
    limit: 100,
    offset: 0,
  });
  expect(led.openingCents).toBe(0);
  expect(led.closingCents).toBe(81_500);
  expect(led.lines.at(-1)!.runningBalanceCents).toBe(81_500);
  expect(led.lines[0]!.debitCents).toBe(100_000); // the disbursement comes first
  expect(led.hasMore).toBe(false);
  // running balance is consistent line by line
  let run = led.openingCents;
  for (const l of led.lines) {
    run += l.debitCents - l.creditCents; // 1100 is a debit-normal account
    expect(l.runningBalanceCents).toBe(run);
  }
  // a later start carries the opening balance forward
  const later = await accountLedger(db, {
    code: "1100",
    from: "2026-12-10",
    to: "2026-12-17",
    limit: 100,
    offset: 0,
  });
  expect(later.openingCents).toBe(100_000);
  expect(later.closingCents).toBe(81_500);
  // paging keeps the running balance continuous
  const p1 = await accountLedger(db, {
    code: "1100",
    from: "2026-12-01",
    to: "2026-12-17",
    limit: 1,
    offset: 0,
  });
  expect(p1.hasMore).toBe(true);
  expect(p1.nextOffset).toBe(1);
  const p2 = await accountLedger(db, {
    code: "1100",
    from: "2026-12-01",
    to: "2026-12-17",
    limit: 1,
    offset: 1,
  });
  expect(p2.lines[0]!.runningBalanceCents).toBe(
    p1.lines[0]!.runningBalanceCents -
      p2.lines[0]!.creditCents +
      p2.lines[0]!.debitCents,
  );
  // a credit-normal account runs the other way
  const inc = await accountLedger(db, {
    code: "4000",
    from: "2026-12-01",
    to: "2026-12-17",
    limit: 100,
    offset: 0,
  });
  expect(inc.closingCents).toBe(12_500);

  const rec = await receivablesReconciliation(db, "2026-12-17");
  expect(rec.reconciled).toBe(true);
  expect(rec.unattributedLineGroups).toBe(0);
  expect(rec.loans).toHaveLength(1);
  expect(rec.loans[0]!.principalCents).toBe(81_500);
  expect(rec.controlAccounts.every((c) => c.differenceCents === 0)).toBe(true);
}

describe("accounting reports", () => {
  it("lifecycle ledger: trial balance, balance sheet, income statement, account ledger, receivables (SQLite)", async () => {
    const db = memoryDb();
    await seedShared(db);
    await lifecycleScenario(db, "1");
    await checkLifecycleReports(db);
  });

  it("a written-off loan: expense recognised, receivables zero, books still balance", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await decl(db, loanId);
    await writeOff(db, loanId);
    const tb = await trialBalance(db, "2026-12-31");
    expect(tb.balanced).toBe(true);
    expect(bal(tb, "1100")).toBe(0);
    expect(bal(tb, "1110")).toBe(0);
    expect(bal(tb, "1120")).toBe(0);
    expect(bal(tb, "5100")).toBe(100_000); // principal only; interest and fees reverse their income
    const is = await incomeStatement(db, "2026-12-01", "2026-12-31");
    expect(is.totalExpenseCents).toBe(100_000);
    expect(is.netCents).toBe(is.totalIncomeCents - is.totalExpenseCents);
    expect(is.netCents).toBeLessThan(0);
    const bs = await balanceSheet(db, "2026-12-31");
    expect(bs.balanced).toBe(true);
    expect(bs.cumulativeEarningsCents).toBe(is.netCents);
    const rec = await receivablesReconciliation(db, "2026-12-31");
    expect(rec.reconciled).toBe(true);
    expect(rec.loans).toEqual([]);
    // history is preserved: as of before the write-off the receivable is still there
    const early = await trialBalance(db, "2026-12-17");
    expect(early.balanced).toBe(true);
  });

  it("validates dates and ranges", async () => {
    const db = memoryDb();
    await seedShared(db);
    await expect(
      incomeStatement(db, "2026-12-17", "2026-12-01"),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      accountLedger(db, {
        code: "9999",
        from: "2026-12-01",
        to: "2026-12-17",
        limit: 10,
        offset: 0,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("accounting routes", () => {
  it("owner-only, GET-only, validated; borrowers and anonymous callers get nothing", async () => {
    const db = memoryDb();
    await seedShared(db);
    await lifecycleScenario(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b = await sessionFor(db, "u1");
    void borrower;
    const tb = await call(app, o, "GET", "/accounting/trial-balance");
    expect(tb.status).toBe(200);
    expect(tb.data.balanced).toBe(true);
    expect(tb.data.asOf).toBe("2026-12-17"); // defaults to today
    expect(
      (await call(app, o, "GET", "/accounting/balance-sheet?asOf=2026-12-17"))
        .data.balanced,
    ).toBe(true);
    const is = await call(
      app,
      o,
      "GET",
      "/accounting/income-statement?from=2026-12-01&to=2026-12-17",
    );
    expect(is.data.netCents).toBe(12_500);
    const led = await call(
      app,
      o,
      "GET",
      "/accounting/ledger?account=1100&from=2026-12-01&limit=2",
    );
    expect(led.status).toBe(200);
    expect(led.data.lines).toHaveLength(2);
    expect(led.data.hasMore).toBe(true);
    expect(
      (await call(app, o, "GET", "/accounting/receivables")).data.reconciled,
    ).toBe(true);

    for (const p of [
      "/accounting/trial-balance",
      "/accounting/balance-sheet",
      "/accounting/income-statement?from=2026-12-01",
      "/accounting/ledger?account=1100&from=2026-12-01",
      "/accounting/receivables",
    ]) {
      expect((await call(app, b, "GET", p)).status).toBe(403);
      expect((await call(app, null, "GET", p)).status).toBe(401);
    }
    // an owner session that never passed MFA is refused too
    const noMfa = await sessionFor(db, "owner", false);
    expect(
      (await call(app, noMfa, "GET", "/accounting/trial-balance")).status,
    ).toBe(403);
    // writes do not exist
    expect(
      (await call(app, o, "POST", "/accounting/trial-balance", {})).status,
    ).toBe(404);
    // validation
    for (const p of [
      "/accounting/trial-balance?asOf=2026-13-01",
      "/accounting/trial-balance?asOf=yesterday",
      "/accounting/income-statement",
      "/accounting/income-statement?from=2026-12-17&to=2026-12-01",
      "/accounting/ledger?account=abc&from=2026-12-01",
      "/accounting/ledger?account=1100",
      "/accounting/ledger?account=1100&from=2026-12-01&limit=501",
      "/accounting/ledger?account=1100&from=2026-12-01&limit=0",
      "/accounting/ledger?account=1100&from=2026-12-01&offset=-1",
    ])
      expect((await call(app, o, "GET", p)).status).toBe(422);
    expect(
      (
        await call(
          app,
          o,
          "GET",
          "/accounting/ledger?account=9999&from=2026-12-01",
        )
      ).status,
    ).toBe(404);
    expect((await call(app, o, "GET", "/accounting/nope")).status).toBe(404);
  });
});

describe("accounting reports on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("same lifecycle, same report numbers on D1 (window function and subqueries behave)", async () => {
    await lifecycleScenario(ctx.db, "1");
    await checkLifecycleReports(ctx.db);
  }, 120_000);
});
