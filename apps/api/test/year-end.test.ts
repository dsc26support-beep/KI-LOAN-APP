import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  at,
  balanced,
  call,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import { recordBusinessEntry } from "../src/accounting/business";
import { lockPeriod, unlockPeriod } from "../src/accounting/periods";
import {
  balanceSheet,
  incomeStatement,
  trialBalance,
} from "../src/accounting/reports";
import { closeYear, getYearEnd, listYearEnds } from "../src/accounting/yearend";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";
import { journalStatements } from "../src/lending/ledger";

const Y27 = "2027-01-10T01:00:00.000Z"; // 2027-01-10 in Pacific/Tarawa
const Y28 = "2028-01-10T01:00:00.000Z";

const cap = (db: Db, entryDate: string, cents = 100_000, now?: string) =>
  recordBusinessEntry(now ? at(db, now) : owner(db), {
    kind: "CAPITAL_IN",
    amountCents: cents,
    entryDate,
    accountId: "fa1",
    description: "Capital",
  });
const expense = (
  db: Db,
  entryDate: string,
  categoryCode: string,
  cents: number,
  now?: string,
) =>
  recordBusinessEntry(now ? at(db, now) : owner(db), {
    kind: "EXPENSE",
    amountCents: cents,
    entryDate,
    categoryCode,
    accountId: "fa1",
    description: "Cost",
  });
let n = 0;
/** Synthetic income: debit the bank, credit an income account. */
const income = (db: Db, date: string, account: string, cents: number) =>
  db.batch(
    journalStatements({
      sourceType: "TEST_INCOME",
      sourceId: `inc-${++n}`,
      eventKind: "T",
      effectiveDate: date,
      postedAt: "2026-12-17T01:00:00.000Z",
      description: "Synthetic income",
      lines: [
        { accountId: "acc-1000", debit: cents },
        { accountId: account, credit: cents },
      ],
    }).statements,
  );
const lock = (db: Db, month: string, now = Y27) =>
  lockPeriod(at(db, now), { month });
const close = (db: Db, year: string, now = Y27) =>
  closeYear(at(db, now), { year });
const row = async (db: Db, code: string, asOf: string) =>
  (await trialBalance(db, asOf)).accounts.find((a) => a.code === code)!;

const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};

/** 2026: capital 100,000; income 30,000 + 5,000; expenses 2,000 + 7,000 => net 26,000. Months 01, 03, 06, 09 have journals. */
async function year2026(db: Db) {
  await cap(db, "2026-01-10");
  await income(db, "2026-03-05", "acc-4000", 30_000);
  await income(db, "2026-06-05", "acc-4100", 5_000);
  await expense(db, "2026-03-20", "5200", 2_000);
  await expense(db, "2026-09-15", "5220", 7_000);
}
const lock2026 = async (db: Db) => {
  for (const m of ["01", "03", "06", "09"]) await lock(db, `2026-${m}`);
};

describe("closing a year", () => {
  it("moves income and expense into retained earnings and keeps every report consistent", async () => {
    const db = await fresh();
    await year2026(db);

    const before = await getYearEnd(db, "2026", Y27);
    expect(before).toMatchObject({
      closed: false,
      incomeCents: 35_000,
      expenseCents: 9_000,
      netCents: 26_000,
    });
    expect(before.checks).toMatchObject({
      yearFinished: true,
      monthsNotLocked: ["2026-01", "2026-03", "2026-06", "2026-09"],
      canClose: false,
    });
    // 3 income/expense accounts with income + 2 expense accounts + the retained earnings line
    expect(before.lines.map((l) => l.code)).toEqual([
      "4000",
      "4100",
      "5200",
      "5220",
      "3200",
    ]);

    await expect(close(db, "2026")).rejects.toMatchObject({
      code: "MONTH_NOT_LOCKED",
    });
    await lock2026(db);
    expect((await getYearEnd(db, "2026", Y27)).checks.canClose).toBe(true);

    const r = await close(db, "2026");
    expect(r.outcome).toMatchObject({
      year: "2026",
      incomeCents: 35_000,
      expenseCents: 9_000,
      netCents: 26_000,
    });

    // every income and expense account is zero at year end; retained earnings holds the profit
    const tb = await trialBalance(db, "2026-12-31");
    expect(tb.balanced).toBe(true);
    for (const a of tb.accounts.filter(
      (x) => x.type === "INCOME" || x.type === "EXPENSE",
    ))
      expect(a.balanceCents).toBe(0);
    expect((await row(db, "3200", "2026-12-31")).balanceCents).toBe(26_000);
    // before the close date nothing has moved
    expect((await row(db, "3200", "2026-12-30")).balanceCents).toBe(0);
    expect((await row(db, "4000", "2026-12-30")).balanceCents).toBe(30_000);

    // the income statement still shows the year's real activity
    const is = await incomeStatement(db, "2026-01-01", "2026-12-31");
    expect(is).toMatchObject({
      totalIncomeCents: 35_000,
      totalExpenseCents: 9_000,
      netCents: 26_000,
    });
    const bs = await balanceSheet(db, "2026-12-31");
    expect(bs.balanced).toBe(true);
    expect(bs.cumulativeEarningsCents).toBe(0);
    expect(bs.totalEquityCents).toBe(100_000 + 26_000);
    await balanced(db);

    // the record and the list
    const after = await getYearEnd(db, "2026", Y27);
    expect(after).toMatchObject({
      closed: true,
      netCents: 26_000,
      journalId: r.outcome.journalId,
    });
    expect(after.checks.canClose).toBe(false);
    expect(await listYearEnds(db)).toEqual({
      years: [
        {
          year: "2026",
          closed: true,
          closedAt: Y27,
          netCents: 26_000,
        },
      ],
    });
    const j = await db.first<{ effective_date: string; status: string }>(
      "SELECT effective_date, status FROM journals WHERE id = ?",
      [r.outcome.journalId],
    );
    expect(j).toMatchObject({ effective_date: "2026-12-31", status: "POSTED" });
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("a loss debits retained earnings", async () => {
    const db = await fresh();
    await income(db, "2026-02-01", "acc-4000", 1_000);
    await expense(db, "2026-02-10", "5290", 3_000);
    await lock(db, "2026-02");
    const r = await close(db, "2026");
    expect(r.outcome.netCents).toBe(-2_000);
    const re = await row(db, "3200", "2026-12-31");
    expect(re).toMatchObject({ debitCents: 2_000, balanceCents: -2_000 });
    expect((await trialBalance(db, "2026-12-31")).balanced).toBe(true);
    expect((await balanceSheet(db, "2026-12-31")).balanced).toBe(true);
  });

  it("a year with no income or expense closes without a journal, and a balanced-out account is not listed", async () => {
    const db = await fresh();
    await cap(db, "2026-02-01");
    await income(db, "2026-02-02", "acc-4000", 500);
    await income(db, "2026-02-03", "acc-4000", 0 + 1); // keep the account active...
    await db.batch(
      journalStatements({
        sourceType: "TEST_INCOME",
        sourceId: "undo",
        eventKind: "T",
        effectiveDate: "2026-02-04",
        postedAt: "t",
        description: "undo",
        lines: [
          { accountId: "acc-4000", debit: 501 },
          { accountId: "acc-1000", credit: 501 },
        ],
      }).statements,
    );
    await lock(db, "2026-02");
    const p = await getYearEnd(db, "2026", Y27);
    expect(p.lines).toEqual([]);
    const r = await close(db, "2026");
    expect(r.outcome).toMatchObject({ journalId: null, netCents: 0 });
    expect((await getYearEnd(db, "2026", Y27)).closed).toBe(true);
  });

  it("refuses an unfinished year, a repeat, a skipped year and an unbalanced-looking input", async () => {
    const db = await fresh();
    await year2026(db);
    await lock2026(db);
    await cap(db, "2027-05-01", 1_000, Y28);
    await expect(close(db, "2026", NOW_2026)).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(close(db, "20x6")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(close(db, "2027", Y28)).rejects.toMatchObject({
      code: "EARLIER_YEAR_OPEN",
    });
    await close(db, "2026");
    await expect(close(db, "2026")).rejects.toMatchObject({
      code: "ALREADY_CLOSED",
    });
    await expect(close(db, "2027", Y28)).rejects.toMatchObject({
      code: "MONTH_NOT_LOCKED",
    });
    await lock(db, "2027-05", Y28);
    await close(db, "2027", Y28); // now allowed, and it has no income or expense
    expect((await listYearEnds(db)).years.map((y) => y.year)).toEqual([
      "2027",
      "2026",
    ]);
  });
});

const NOW_2026 = "2026-12-17T01:00:00.000Z";

describe("after a close", () => {
  it("nothing else can be dated in the year and its months stay locked", async () => {
    const db = await fresh();
    await year2026(db);
    await lock2026(db);
    await close(db, "2026");

    // command layer
    // a locked month inside a closed year trips two triggers; SQLite does not say which fires first, so accept either
    await expect(cap(db, "2026-09-20", 1_000, Y27)).rejects.toSatisfy((e) =>
      ["PERIOD_LOCKED", "YEAR_CLOSED"].includes((e as { code: string }).code),
    );
    await expect(cap(db, "2026-12-20", 1_000, Y27)).rejects.toMatchObject({
      code: "YEAR_CLOSED",
    }); // December has no lock of its own
    await expect(
      unlockPeriod(at(db, Y27), {
        month: "2026-09",
        reason: "need to change an entry",
      }),
    ).rejects.toMatchObject({ code: "YEAR_CLOSED" });
    // the new year is untouched
    await cap(db, "2027-01-05", 1_000, Y27);

    // the database itself refuses, whatever the code does
    const sql = (s: string) => expect(db.run(s)).rejects.toBeDefined();
    await sql(
      "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('J-x','X','x','X','2026-12-31','t','d')",
    );
    await sql(
      "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('J-y','YEAR_END_CLOSE','2026','OTHER','2026-12-30','t','d')",
    );
    await sql(
      "UPDATE period_locks SET unlocked_at = 't', unlocked_by = 'owner', unlock_reason = 'x' WHERE month = '2026-09'",
    );
    await sql("UPDATE year_end_closes SET net_cents = 0");
    await sql("DELETE FROM year_end_closes");
    await sql(
      "INSERT INTO year_end_closes(id,fiscal_year,journal_id,income_cents,expense_cents,net_cents,closed_at,closed_by) VALUES ('Y','2027',NULL,0,0,0,'2027-01-10T01:00:00.000Z','owner')",
    ); // 2027 is not finished
    await sql(
      "INSERT INTO year_end_closes(id,fiscal_year,journal_id,income_cents,expense_cents,net_cents,closed_at,closed_by) VALUES ('Z','2025',NULL,5,0,5,'2027-01-10T01:00:00.000Z','owner')",
    ); // amounts without a journal
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});

describe("routes", () => {
  it("owner only, step-up, CSRF and idempotency; borrowers and anonymous callers get nothing", async () => {
    const db = await fresh();
    // the route app's clock is 2026-12-17, so the finished year is 2025
    await cap(db, "2025-02-10");
    await income(db, "2025-02-12", "acc-4000", 4_000);
    await lockPeriod(owner(db), { month: "2025-02" });
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");

    const list = await call(app, o, "GET", "/year-end");
    expect(list.data.years).toEqual([
      { year: "2025", closed: false, closedAt: null, netCents: null },
    ]);
    const prev = await call(app, o, "GET", "/year-end/2025");
    expect(prev.data).toMatchObject({
      closed: false,
      netCents: 4_000,
      checks: { canClose: true },
    });
    expect((await call(app, o, "GET", "/year-end/abc")).status).toBe(422);

    const P = "/year-end/2025/close";
    expect((await call(app, o, "POST", P, {}, { key: null })).status).toBe(400);
    expect((await call(app, o, "POST", P, {}, { csrf: false })).status).toBe(
      403,
    );
    const stale = await sessionFor(db, "owner", false);
    expect((await call(app, stale, "POST", P, {})).status).toBe(403);
    expect(
      (await call(app, o, "POST", "/year-end/2026/close", {})).status,
    ).toBe(422); // not finished
    const ok = await call(app, o, "POST", P, {});
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ year: "2025", netCents: 4_000 });
    expect((await call(app, o, "POST", P, {})).status).toBe(409);
    expect((await call(app, o, "GET", "/year-end/2025")).data.closed).toBe(
      true,
    );

    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    for (const [m, p] of [
      ["GET", "/year-end"],
      ["GET", "/year-end/2025"],
      ["POST", "/year-end/2025/close"],
    ] as const) {
      expect((await call(app, b, m, p, {})).status).toBe(403);
      expect((await call(app, null, m, p, {})).status).toBe(401);
    }
  });
});

describe("year-end close on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("the triggers and the YEAR_CLOSED mapping behave the same on D1", async () => {
    const db = ctx.db;
    await year2026(db);
    await lock2026(db);
    const r = await close(db, "2026");
    expect(r.outcome.netCents).toBe(26_000);
    await expect(cap(db, "2026-12-20", 1_000, Y27)).rejects.toMatchObject({
      code: "YEAR_CLOSED",
    });
    expect((await trialBalance(db, "2026-12-31")).balanced).toBe(true);
  }, 120_000);
});
