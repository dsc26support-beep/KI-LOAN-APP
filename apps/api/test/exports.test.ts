import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  ORIGIN,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
  type Sess,
} from "../../../tests/helpers/lending-fixtures";
import { importBankStatement } from "../src/accounting/bank";
import { recordBusinessEntry } from "../src/accounting/business";
import {
  MAX_EXPORT_ROWS,
  csvCell,
  dollars,
  exportBankStatement,
  exportBusinessEntries,
  exportIncomeStatement,
  exportLedger,
  exportTrialBalance,
  toCsv,
} from "../src/accounting/exports";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const BOM = "\uFEFF";
const lines = (csv: string) => csv.replace(BOM, "").trimEnd().split("\r\n");

const seed = async (db: Db) => {
  await recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: 100_000,
    entryDate: "2026-12-01",
    accountId: "fa1",
    description: "Opening capital",
  });
  await recordBusinessEntry(owner(db), {
    kind: "EXPENSE",
    amountCents: 2_550,
    entryDate: "2026-12-10",
    accountId: "fa1",
    categoryCode: "5210",
    description: '=HYPERLINK("http://x","click"), more',
    payee: "+Evil Co",
  });
};
const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  await seed(db);
  return db;
};

describe("cell and file building", () => {
  it("writes money with integer maths", () => {
    expect(dollars(0)).toBe("0.00");
    expect(dollars(5)).toBe("0.05");
    expect(dollars(-150)).toBe("-1.50");
    expect(dollars(123_456_789)).toBe("1234567.89");
    expect(dollars(Number.MAX_SAFE_INTEGER)).toBe("90071992547409.91");
    expect(() => dollars(1.5)).toThrow();
  });
  it("neutralises formulas, quotes specials and leaves numbers alone", () => {
    expect(csvCell("-25.50")).toBe("-25.50"); // our own negative amounts stay readable as numbers
    expect(csvCell("-1+1")).toBe("'-1+1");
    expect(csvCell("-1,5")).toBe(`"'-1,5"`);
    for (const s of ["=1+1", "+1", "-1+1", "@SUM(A1)", "\tx", "\rx"])
      expect(csvCell(s).replace(/^"/, "")).toMatch(/^'/);
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell(-150)).toBe("-150"); // a number we wrote: not a formula
    expect(csvCell(null)).toBe("");
    expect(csvCell(true)).toBe("true");
    expect(() => csvCell(Number.NaN)).toThrow();
  });
  it("adds a BOM, uses CRLF and refuses ragged rows", () => {
    const csv = toCsv(["a", "b"], [["1", "2"]]);
    expect(csv).toBe(`${BOM}a,b\r\n1,2\r\n`);
    expect(() => toCsv(["a"], [["1", "2"]])).toThrow();
  });
});

describe("report exports", () => {
  it("trial balance: totals row, exact cents and a balanced flag", async () => {
    const db = await fresh();
    const x = await exportTrialBalance(db, "2026-12-17");
    const l = lines(x.csv);
    expect(l[0]).toBe(
      "code,name,type,normal_side,debit_cents,debit_aud,credit_cents,credit_aud,balance_cents,balance_aud",
    );
    expect(l).toContain(
      "1000,Bank and mobile accounts,ASSET,DEBIT,100000,1000.00,2550,25.50,97450,974.50",
    );
    expect(l[l.length - 1]).toMatch(
      /^TOTAL,,,,102550,1025.50,102550,1025.50,,balanced$/,
    );
    expect(x.filename).toBe("trial-balance-2026-12-17.csv");
  });

  it("income statement and business entries carry typed text safely", async () => {
    const db = await fresh();
    const is = await exportIncomeStatement(db, "2026-12-01", "2026-12-17");
    expect(lines(is.csv)).toContain("NET,,,-2550,-25.50");
    const be = await exportBusinessEntries(db, "2026-12-01", "2026-12-17");
    const row = lines(be.csv).find((r) => r.includes("EXPENSE"))!;
    // the formula is defanged AND quoted (it contains a comma and quotes); the payee starting with + is defanged
    expect(row).toContain(`"'=HYPERLINK(""http://x"",""click""), more"`);
    expect(row).toContain(",'+Evil Co,");
    expect(row).not.toMatch(/(^|,)=HYPERLINK/);
    expect(be.rows).toBe(2);
    expect(
      (await exportBusinessEntries(db, "2026-12-11", "2026-12-17")).rows,
    ).toBe(0);
  });

  it("ledger: opening row, running balance and a bad account", async () => {
    const db = await fresh();
    const x = await exportLedger(db, "1000", "2026-12-05", "2026-12-17");
    const l = lines(x.csv);
    expect(l[1]).toMatch(
      /^2026-12-05,,OPENING,Opening balance,,,,,,100000,1000.00$/,
    );
    expect(l[2]).toMatch(/,0,0.00,2550,25.50,97450,974.50$/);
    expect(x.rows).toBe(1);
    await expect(
      exportLedger(db, "9999", "2026-12-01", "2026-12-17"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      exportLedger(db, "1000", "2026-12-17", "2026-12-01"),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("bank statement: match state per line", async () => {
    const db = await fresh();
    const s = await importBankStatement(owner(db), {
      accountId: "fa1",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-10",
      openingCents: 0,
      closingCents: 97_450,
      lines: [
        { date: "2026-12-01", description: "Deposit", amountCents: 100_000 },
        {
          date: "2026-12-10",
          description: "=cmd|' /C calc'!A0",
          amountCents: -2_550,
        },
      ],
    });
    const x = await exportBankStatement(db, s.outcome.statementId);
    const l = lines(x.csv);
    expect(l).toHaveLength(3);
    expect(l[2]).toContain("'=cmd|' /C calc'!A0");
    expect(l[1]).toMatch(/,unmatched,,$/);
    expect(MAX_EXPORT_ROWS).toBe(20_000);
  });
});

const get = (
  app: (r: Request) => Promise<Response>,
  s: Sess | null,
  path: string,
  method = "GET",
) =>
  app(
    new Request(`https://api.example.test/api/v1${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        ...(s ? { cookie: s.cookie, "x-csrf-token": s.csrf } : {}),
      },
    }),
  );

describe("routes", () => {
  it("owner + step-up only; safe download headers; audited by count; bad input refused", async () => {
    const db = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const r = await get(app, o, "/exports/trial-balance?asOf=2026-12-17");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(r.headers.get("content-disposition")).toBe(
      'attachment; filename="trial-balance-2026-12-17.csv"',
    );
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    // Response.text() strips a BOM, so look at the raw bytes
    expect(
      Array.from(new Uint8Array(await r.arrayBuffer()).slice(0, 3)),
    ).toEqual([0xef, 0xbb, 0xbf]);

    for (const p of [
      "/exports/income-statement?from=2026-12-01",
      "/exports/ledger?account=1000&from=2026-12-01",
      "/exports/business-entries?from=2026-12-01&to=2026-12-17",
      "/exports/trial-balance",
    ])
      expect((await get(app, o, p)).status).toBe(200);
    for (const p of [
      "/exports/income-statement", // from missing
      "/exports/ledger?from=2026-12-01", // account missing
      "/exports/ledger?account=abc&from=2026-12-01",
      "/exports/trial-balance?asOf=2026-02-30",
      "/exports/business-entries?from=2026-12-17&to=2026-12-01",
    ])
      expect((await get(app, o, p)).status).toBe(422);
    expect((await get(app, o, "/exports/nothing")).status).toBe(404);
    expect(
      (await get(app, o, "/exports/bank-statement?statementId=BST-none"))
        .status,
    ).toBe(404);
    expect(
      (await get(app, o, "/exports/trial-balance", "POST")).status,
    ).not.toBe(200);

    // audit holds the export name and a row count only
    const a = await db.all<{ resource_id: string; details_json: string }>(
      "SELECT resource_id, details_json FROM audit_events WHERE action = 'export.generated' ORDER BY rowid",
    );
    expect(a.length).toBeGreaterThanOrEqual(5);
    expect(
      a.every((x) => {
        const d = JSON.parse(x.details_json) as Record<string, unknown>;
        return (
          Object.keys(d).sort().join(",") === "format,rows" &&
          d.format === "csv" &&
          Number.isInteger(d.rows)
        );
      }),
    ).toBe(true);
    expect((await verifyAuditChain(db)).ok).toBe(true);

    // no step-up, borrower, anonymous
    expect(
      (
        await get(
          app,
          await sessionFor(db, "owner", false),
          "/exports/trial-balance",
        )
      ).status,
    ).toBe(403);
    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    expect((await get(app, b, "/exports/trial-balance")).status).toBe(403);
    expect((await get(app, null, "/exports/trial-balance")).status).toBe(401);
  });

  it("rate-limits exports", async () => {
    const db = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    let last = 0;
    for (let i = 0; i < 21; i++)
      last = (await get(app, o, "/exports/trial-balance")).status;
    expect(last).toBe(429);
  });
});

describe("exports on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
    await seed(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("produce the same files on D1", async () => {
    const t = await exportTrialBalance(ctx.db, "2026-12-17");
    expect(lines(t.csv)[lines(t.csv).length - 1]).toMatch(/balanced$/);
    const l = await exportLedger(ctx.db, "1000", "2026-12-01", "2026-12-17");
    expect(l.rows).toBe(2);
    expect(
      (await exportBusinessEntries(ctx.db, "2026-12-01", "2026-12-17")).rows,
    ).toBe(2);
  }, 120_000);
});
