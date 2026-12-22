import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  balanced,
  call,
  lifecycleScenario,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import { recordBusinessEntry } from "../src/accounting/business";
import {
  type StatementLineInput,
  autoMatchStatement,
  bankPosition,
  bookStatementLine,
  getBankStatement,
  importBankStatement,
  lineCandidates,
  listBankStatements,
  matchLine,
  parseCents,
  parseStatementCsv,
  reconcileStatement,
  unmatchLine,
} from "../src/accounting/bank";
import { trialBalance } from "../src/accounting/reports";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const capital = (db: Db, cents = 200_000) =>
  recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: cents,
    entryDate: "2026-12-01",
    accountId: "fa1",
    description: "Opening capital",
  });
const expense = (db: Db, cents: number, entryDate: string) =>
  recordBusinessEntry(owner(db), {
    kind: "EXPENSE",
    amountCents: cents,
    entryDate,
    accountId: "fa1",
    categoryCode: "5210",
    description: "SMS credits",
  });

const importStmt = (
  db: Db,
  over: Partial<Parameters<typeof importBankStatement>[1]> = {},
) =>
  importBankStatement(owner(db), {
    accountId: "fa1",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-17",
    openingCents: 0,
    closingCents: 130_850,
    lines: LIFECYCLE_LINES,
    ...over,
  });

const LIFECYCLE_LINES: StatementLineInput[] = [
  { date: "2026-12-01", description: "Deposit", amountCents: 200_000 },
  { date: "2026-12-03", description: "Transfer out", amountCents: -100_000 },
  { date: "2026-12-17", description: "Cash in A", amountCents: 30_000 },
  { date: "2026-12-17", description: "Cash in B", amountCents: 1_000 },
  { date: "2026-12-16", description: "Monthly fee", amountCents: -150 },
];

const bal = (tb: Awaited<ReturnType<typeof trialBalance>>, code: string) =>
  tb.accounts.find((a) => a.code === code)!.balanceCents;

/** the ledger of a loans scenario plus owner capital: bank account balance 130,850 before the bank fee is booked */
const lifecycleDb = async () => {
  const db = memoryDb();
  await seedShared(db);
  await lifecycleScenario(db, "1");
  await capital(db);
  return db;
};

/** capital 100,000 and three small expenses, two of them identical (ambiguous for auto-match) */
const ambiguousDb = async () => {
  const db = memoryDb();
  await seedShared(db);
  await capital(db, 100_000);
  await expense(db, 2_500, "2026-12-10");
  await expense(db, 2_500, "2026-12-10");
  await expense(db, 1_000, "2026-12-12");
  return db;
};
const stmtA = (db: Db) =>
  importStmt(db, {
    periodStart: "2026-12-01",
    periodEnd: "2026-12-10",
    openingCents: 0,
    closingCents: 95_000,
    lines: [
      { date: "2026-12-01", description: "Deposit", amountCents: 100_000 },
      { date: "2026-12-10", description: "SMS one", amountCents: -2_500 },
      { date: "2026-12-10", description: "SMS two", amountCents: -2_500 },
    ],
  });
const stmtB = (db: Db) =>
  importStmt(db, {
    periodStart: "2026-12-11",
    periodEnd: "2026-12-17",
    openingCents: 95_000,
    closingCents: 94_000,
    lines: [
      { date: "2026-12-12", description: "SMS three", amountCents: -1_000 },
    ],
  });

describe("CSV and money parsing", () => {
  it("parses plain decimals strictly", () => {
    expect(parseCents("12")).toBe(1200);
    expect(parseCents("-1.5")).toBe(-150);
    expect(parseCents("+0.05")).toBe(5);
    for (const v of ["1,000.00", "$5", "1.234", "", "1e3", " ", "--1", "0x10"])
      expect(parseCents(v)).toBeNull();
  });
  it("reads quoted fields and rejects malformed files", () => {
    const rows = parseStatementCsv(
      'date,description,amount,reference\r\n2026-12-01,"Deposit, cash ""A""",10.00,DEP-1\n2026-12-02,Fee,-1.50,\n',
    );
    expect(rows).toEqual([
      {
        date: "2026-12-01",
        description: 'Deposit, cash "A"',
        amountCents: 1000,
        reference: "DEP-1",
      },
      { date: "2026-12-02", description: "Fee", amountCents: -150 },
    ]);
    for (const bad of [
      "when,what,how much\n2026-12-01,x,1",
      "date,description,amount\n2026-12-01,x",
      "date,description,amount\n2026-12-01,x,1,000.00",
      'date,description,amount\n2026-12-01,"unterminated,1',
      "date,description,amount\n2026-12-01,x,ten",
    ])
      expect(() => parseStatementCsv(bad)).toThrow();
  });
});

describe("importing a statement", () => {
  it("stores a statement that adds up and refuses duplicates, overlaps, gaps and bad data", async () => {
    const db = await lifecycleDb();
    await expect(
      importStmt(db, { closingCents: 130_000 }),
    ).rejects.toMatchObject({
      code: "STATEMENT_DOES_NOT_ADD_UP",
    });
    const ok = await importStmt(db);
    expect(ok.outcome.lineCount).toBe(5);
    const s = await getBankStatement(db, ok.outcome.statementId);
    expect(s.status).toBe("OPEN");
    expect(s.summary).toMatchObject({ lineCount: 5, matched: 0, unmatched: 5 });
    expect(s.lines.map((l) => l.lineNo)).toEqual([1, 2, 3, 4, 5]);

    await expect(importStmt(db)).rejects.toMatchObject({
      code: "DUPLICATE_STATEMENT",
    });
    await expect(
      importStmt(db, {
        periodStart: "2026-12-10",
        openingCents: 0,
        closingCents: 100,
        lines: [{ date: "2026-12-12", description: "x", amountCents: 100 }],
      }),
    ).rejects.toMatchObject({ code: "PERIOD_OVERLAP" });

    // an earlier statement must close on the next one's opening balance
    const earlier = {
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      openingCents: 0,
    };
    await expect(
      importStmt(db, {
        ...earlier,
        closingCents: 5,
        lines: [{ date: "2026-11-05", description: "x", amountCents: 5 }],
      }),
    ).rejects.toMatchObject({ code: "STATEMENT_GAP" });
    await importStmt(db, {
      ...earlier,
      closingCents: 0,
      lines: [
        { date: "2026-11-05", description: "in", amountCents: 5 },
        { date: "2026-11-06", description: "out", amountCents: -5 },
      ],
    });
    expect(
      (await listBankStatements(db, new URLSearchParams())).statements,
    ).toHaveLength(2);

    const base = {
      periodStart: "2026-12-18",
      periodEnd: "2026-12-18",
      openingCents: 130_850,
      closingCents: 130_851,
    };
    const line = { date: "2026-12-18", description: "x", amountCents: 1 };
    const bad: Partial<Parameters<typeof importBankStatement>[1]>[] = [
      { ...base, lines: [line] }, // period in the future
      { lines: [] },
      { lines: undefined },
      { csv: "date,description,amount\n", lines: LIFECYCLE_LINES }, // both sources
      { accountId: "nope" },
      { periodEnd: "2026-13-01" },
      { periodStart: "2026-12-17", periodEnd: "2026-12-01" },
      { lines: [{ ...LIFECYCLE_LINES[0]!, date: "2026-11-30" }] }, // outside period
      { lines: [{ ...LIFECYCLE_LINES[0]!, amountCents: 0 }] },
      { lines: [{ ...LIFECYCLE_LINES[0]!, amountCents: 1.5 }] },
      { lines: [{ ...LIFECYCLE_LINES[0]!, description: "a\u0000b" }] },
      { lines: [{ ...LIFECYCLE_LINES[0]!, description: "" }] },
      { openingCents: 0.5 },
    ];
    for (const over of bad)
      await expect(importStmt(db, over)).rejects.toMatchObject({
        code: expect.stringMatching(/VALIDATION|STATEMENT/),
      });
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("refuses to import when two active accounts share one ledger account", async () => {
    const db = await lifecycleDb();
    await db.run(
      "INSERT INTO financial_accounts(id,label,account_type,ledger_account_id,created_at) VALUES ('fa2','Second wallet','MOBILE','acc-1000','t')",
    );
    await expect(importStmt(db)).rejects.toMatchObject({
      code: "SHARED_LEDGER_ACCOUNT",
    });
  });
});

describe("matching and reconciling", () => {
  it("auto-matches unambiguous lines, books the bank fee, proves the position and reconciles", async () => {
    const db = await lifecycleDb();
    const { statementId } = (await importStmt(db)).outcome;
    const auto = await autoMatchStatement(owner(db), { statementId });
    expect(auto.outcome).toEqual({ matched: 4, unmatched: 1 });
    await expect(
      reconcileStatement(owner(db), { statementId }),
    ).rejects.toMatchObject({
      code: "UNMATCHED_LINES",
    });

    const before = await bankPosition(db, statementId);
    expect(before.bookBalanceCents).toBe(131_000); // the fee is not in the books yet
    expect(before.unmatchedBankNetCents).toBe(-150);
    expect(before.unexplainedCents).toBe(0);

    const fee = (await getBankStatement(db, statementId)).lines.find(
      (l) => l.description === "Monthly fee",
    )!;
    // a fee is money out: it cannot be booked as capital; categories are required for expenses
    await expect(
      bookStatementLine(owner(db), { lineId: fee.id, kind: "CAPITAL_IN" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      bookStatementLine(owner(db), { lineId: fee.id, kind: "EXPENSE" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    const booked = await bookStatementLine(owner(db), {
      lineId: fee.id,
      kind: "EXPENSE",
      categoryCode: "5200",
    });
    expect(booked.outcome.matchId).toMatch(/^BMT-/);
    await expect(
      bookStatementLine(owner(db), {
        lineId: fee.id,
        kind: "EXPENSE",
        categoryCode: "5200",
      }),
    ).rejects.toMatchObject({ code: "ALREADY_MATCHED" });

    const tb = await trialBalance(db, "2026-12-17");
    expect(bal(tb, "1000")).toBe(130_850);
    expect(bal(tb, "5200")).toBe(150);
    const after = await bankPosition(db, statementId);
    expect(after).toMatchObject({
      bookBalanceCents: 130_850,
      statementClosingCents: 130_850,
      outstandingLedgerNetCents: 0,
      unmatchedBankNetCents: 0,
      unexplainedCents: 0,
    });

    const done = await reconcileStatement(owner(db), { statementId });
    expect(done.outcome.status).toBe("RECONCILED");
    const s = await getBankStatement(db, statementId);
    expect(s.status).toBe("RECONCILED");
    expect(s.lines.map((l) => l.match?.method).sort()).toEqual([
      "AUTO",
      "AUTO",
      "AUTO",
      "AUTO",
      "BOOKED",
    ]);

    // final: nothing moves any more
    const m = s.lines[0]!.match!;
    await expect(
      unmatchLine(owner(db), {
        matchId: m.id,
        reason: "changed my mind later",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      autoMatchStatement(owner(db), { statementId }),
    ).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await expect(
      reconcileStatement(owner(db), { statementId }),
    ).rejects.toMatchObject({
      code: "BAD_STATE",
    });
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("leaves ambiguous lines for manual matching and keeps a record of every unmatch", async () => {
    const db = await ambiguousDb();
    const a = (await stmtA(db)).outcome.statementId;
    const auto = await autoMatchStatement(owner(db), { statementId: a });
    expect(auto.outcome).toEqual({ matched: 1, unmatched: 2 }); // only the deposit is unambiguous
    const s = await getBankStatement(db, a);
    const [one, two] = s.lines.filter((l) => l.amountCents === -2_500);

    const cands = (await lineCandidates(db, one!.id)).candidates;
    expect(cands).toHaveLength(2);
    expect(cands.every((x) => x.amountCents === -2_500)).toBe(true);

    // wrong amount, unknown ledger line
    const deposit = s.lines.find((l) => l.amountCents === 100_000)!.match!;
    await expect(
      matchLine(owner(db), {
        lineId: one!.id,
        journalLineId: deposit.journalLineId!,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      matchLine(owner(db), { lineId: one!.id, journalLineId: "nope" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    const m1 = await matchLine(owner(db), {
      lineId: one!.id,
      journalLineId: cands[0]!.journalLineId,
    });
    await expect(
      matchLine(owner(db), {
        lineId: one!.id,
        journalLineId: cands[1]!.journalLineId,
      }),
    ).rejects.toMatchObject({ code: "ALREADY_MATCHED" }); // the line
    await expect(
      matchLine(owner(db), {
        lineId: two!.id,
        journalLineId: cands[0]!.journalLineId,
      }),
    ).rejects.toMatchObject({ code: "ALREADY_MATCHED" }); // the ledger line
    expect((await lineCandidates(db, two!.id)).candidates).toHaveLength(1);

    // unmatch needs a real reason, is recorded, and frees both sides
    await expect(
      unmatchLine(owner(db), { matchId: m1.outcome.matchId, reason: "short" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await unmatchLine(owner(db), {
      matchId: m1.outcome.matchId,
      reason: "matched to the wrong payment",
    });
    await expect(
      unmatchLine(owner(db), {
        matchId: m1.outcome.matchId,
        reason: "matched to the wrong payment",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    const row = await db.first<{
      unmatched_at: string;
      unmatch_reason: string;
    }>("SELECT unmatched_at, unmatch_reason FROM bank_matches WHERE id = ?", [
      m1.outcome.matchId,
    ]);
    expect(row!.unmatch_reason).toBe("matched to the wrong payment");
    expect((await lineCandidates(db, one!.id)).candidates).toHaveLength(2);

    await matchLine(owner(db), {
      lineId: one!.id,
      journalLineId: cands[1]!.journalLineId,
    });
    await matchLine(owner(db), {
      lineId: two!.id,
      journalLineId: cands[0]!.journalLineId,
    });
    expect((await getBankStatement(db, a)).summary.unmatched).toBe(0);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("books money in only as capital and money out only as a drawing or expense", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { statementId } = (
      await importStmt(db, {
        periodEnd: "2026-12-10",
        closingCents: 4_300,
        lines: [
          {
            date: "2026-12-02",
            description: "Owner deposit",
            amountCents: 5_000,
            reference: "dep 1",
          },
          {
            date: "2026-12-03",
            description: "Cash withdrawal",
            amountCents: -700,
          },
        ],
      })
    ).outcome;
    const [inflow, outflow] = (await getBankStatement(db, statementId)).lines;
    await expect(
      bookStatementLine(owner(db), {
        lineId: inflow!.id,
        kind: "EXPENSE",
        categoryCode: "5290",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      bookStatementLine(owner(db), { lineId: inflow!.id, kind: "DRAWING" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      bookStatementLine(owner(db), { lineId: outflow!.id, kind: "CAPITAL_IN" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await bookStatementLine(owner(db), {
      lineId: inflow!.id,
      kind: "CAPITAL_IN",
    });
    await bookStatementLine(owner(db), {
      lineId: outflow!.id,
      kind: "DRAWING",
    });
    const tb = await trialBalance(db, "2026-12-17");
    expect(bal(tb, "1000")).toBe(4_300);
    expect(bal(tb, "3000")).toBe(5_000);
    expect(bal(tb, "3100")).toBe(700);
    // the bank reference became the entry reference, so the same deposit cannot be booked twice elsewhere
    const dup = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM business_entries WHERE normalized_reference = 'DEP1'",
    );
    expect(Number(dup!.n)).toBe(1);
    await reconcileStatement(owner(db), { statementId });
    await balanced(db);
  });

  it("reconciles statements in order only", async () => {
    const db = await ambiguousDb();
    const a = (await stmtA(db)).outcome.statementId;
    const b = (await stmtB(db)).outcome.statementId;
    await autoMatchStatement(owner(db), { statementId: b });
    await expect(
      reconcileStatement(owner(db), { statementId: b }),
    ).rejects.toMatchObject({
      code: "PRIOR_NOT_RECONCILED",
    });
    await autoMatchStatement(owner(db), { statementId: a });
    const lines = (await getBankStatement(db, a)).lines.filter((l) => !l.match);
    for (const l of lines) {
      const c = (await lineCandidates(db, l.id)).candidates;
      await matchLine(owner(db), {
        lineId: l.id,
        journalLineId: c[0]!.journalLineId,
      });
    }
    await reconcileStatement(owner(db), { statementId: a });
    await reconcileStatement(owner(db), { statementId: b });
    expect(
      (await listBankStatements(db, new URLSearchParams())).statements.map(
        (s) => s.status,
      ),
    ).toEqual(["RECONCILED", "RECONCILED"]);
    expect((await bankPosition(db, b)).unexplainedCents).toBe(0);
  });

  it("flags ledger items that are not on the statement as outstanding", async () => {
    const db = await ambiguousDb(); // an expense on 12-12 exists but the statement ends 12-10
    const a = (await stmtA(db)).outcome.statementId;
    await autoMatchStatement(owner(db), { statementId: a }); // matches the deposit only
    await expense(db, 900, "2026-12-09"); // booked, not on the bank statement yet
    const pos = await bankPosition(db, a);
    expect(pos.outstandingLedgerItems.some((x) => x.amountCents === -900)).toBe(
      true,
    );
    expect(pos.outstandingLedgerNetCents).toBe(-5_900); // 2 x 2,500 + 900 not yet matched
    expect(pos.unexplainedCents).toBe(0);
  });
});

describe("database enforcement (migration 0015)", () => {
  it("refuses edits, deletes, bad matches and double matches no matter what the code does", async () => {
    const db = await ambiguousDb();
    const a = (await stmtA(db)).outcome.statementId;
    await autoMatchStatement(owner(db), { statementId: a });
    const s = await getBankStatement(db, a);
    const deposit = s.lines.find((l) => l.amountCents === 100_000)!;
    const sms = s.lines.find((l) => l.amountCents === -2_500)!;
    const ledger = await db.all<{ id: string; amt: number }>(
      "SELECT jl.id, jl.debit_cents - jl.credit_cents AS amt FROM journal_lines jl WHERE jl.account_id = 'acc-1000' ORDER BY jl.id",
    );
    const other = ledger.find((g) => Number(g.amt) === -1_000)!;
    const ins = (lineId: string, jl: string) =>
      db.run(
        "INSERT INTO bank_matches(id,statement_line_id,journal_line_id,method,matched_by,matched_at) VALUES (?,?,?,?,?,?)",
        [`BMT-x${Math.random()}`, lineId, jl, "MANUAL", "owner", "t"],
      );
    await expect(ins(sms.id, other.id)).rejects.toBeDefined(); // amount differs
    await expect(
      ins(sms.id, deposit.match!.journalLineId!),
    ).rejects.toBeDefined(); // amount differs
    await expect(
      ins(deposit.id, deposit.match!.journalLineId!),
    ).rejects.toBeDefined(); // line already matched
    const capLine = await db.first<{ id: string }>(
      "SELECT id FROM journal_lines WHERE account_id = 'acc-3000'",
    );
    await expect(ins(deposit.id, capLine!.id)).rejects.toBeDefined(); // not on the bank account / amount

    for (const sql of [
      "UPDATE bank_statement_lines SET amount_cents = 1",
      "DELETE FROM bank_statement_lines",
      "UPDATE bank_statements SET closing_cents = 1",
      "DELETE FROM bank_statements",
      "UPDATE bank_matches SET journal_line_id = 'x'",
      "UPDATE bank_matches SET method = 'MANUAL'",
      "DELETE FROM bank_matches",
      "UPDATE bank_statements SET status = 'RECONCILED', reconciled_at = 't', reconciled_by = 'owner'", // lines unmatched
    ])
      await expect(db.run(sql)).rejects.toBeDefined();

    // a reconciled statement and its matches are final even for direct SQL
    const m = await matchAllAndReconcile(db, a);
    await expect(
      db.run(
        "UPDATE bank_matches SET unmatched_at = 't', unmatched_by = 'owner', unmatch_reason = 'x' WHERE id = ?",
        [m],
      ),
    ).rejects.toBeDefined();
    await expect(
      db.run(
        "UPDATE bank_statements SET status = 'OPEN', reconciled_at = NULL, reconciled_by = NULL WHERE id = ?",
        [a],
      ),
    ).rejects.toBeDefined();
    await expect(
      db.run(
        "INSERT INTO bank_statement_lines(id,statement_id,line_no,txn_date,amount_cents,description) VALUES ('BSL-late',?,9,'2026-12-05',5,'late')",
        [a],
      ),
    ).rejects.toBeDefined();
  });

  it("refuses overlapping statements even if the application check is bypassed", async () => {
    const db = await lifecycleDb();
    await importStmt(db);
    await expect(
      db.run(
        "INSERT INTO bank_statements(id,financial_account_id,period_start,period_end,opening_cents,closing_cents,line_count,fingerprint,imported_by,created_at) VALUES ('BST-x','fa1','2026-12-05','2026-12-06',0,0,1,?, 'owner','t')",
        ["a".repeat(64)],
      ),
    ).rejects.toBeDefined();
  });
});

async function matchAllAndReconcile(db: Db, statementId: string) {
  const s = await getBankStatement(db, statementId);
  for (const l of s.lines.filter((x) => !x.match)) {
    const c = (await lineCandidates(db, l.id)).candidates;
    await matchLine(owner(db), {
      lineId: l.id,
      journalLineId: c[0]!.journalLineId,
    });
  }
  await reconcileStatement(owner(db), { statementId });
  return (await getBankStatement(db, statementId)).lines[0]!.match!.id;
}

describe("routes", () => {
  it("owner-only with step-up, CSRF and idempotency; the whole flow works over HTTP from a CSV", async () => {
    const db = memoryDb();
    await seedShared(db);
    await capital(db, 100_000);
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const csv =
      'date,description,amount,reference\n2026-12-01,"Deposit, cash",1000.00,DEP-1\n2026-12-05,Bank fee,-1.50,\n';
    const body = {
      accountId: "fa1",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-10",
      openingCents: 0,
      closingCents: 99_850,
      csv,
    };
    const imp = await call(app, o, "POST", "/bank/statements", body);
    expect(imp.status).toBe(200);
    const id = imp.data.statementId as string;
    expect(
      (await call(app, o, "GET", "/bank/statements")).data.statements,
    ).toHaveLength(1);
    const got = await call(app, o, "GET", `/bank/statements/${id}`);
    expect(got.data.lines).toHaveLength(2);
    const auto = await call(
      app,
      o,
      "POST",
      `/bank/statements/${id}/auto-match`,
      {},
    );
    expect(auto.data).toEqual({ matched: 1, unmatched: 1 });
    const fee = (got.data.lines as { id: string; amountCents: number }[]).find(
      (l) => l.amountCents === -150,
    )!;
    expect(
      (await call(app, o, "GET", `/bank/lines/${fee.id}/candidates`)).data
        .candidates,
    ).toEqual([]);
    expect(
      (
        await call(app, o, "POST", `/bank/lines/${fee.id}/book`, {
          kind: "EXPENSE",
          categoryCode: "5200",
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(app, o, "GET", `/bank/statements/${id}/position`)).data
        .unexplainedCents,
    ).toBe(0);
    const rec = await call(
      app,
      o,
      "POST",
      `/bank/statements/${id}/reconcile`,
      {},
    );
    expect(rec.data.status).toBe("RECONCILED");
    const matchId = (
      (await call(app, o, "GET", `/bank/statements/${id}`)).data.lines as {
        match: { id: string };
      }[]
    )[0]!.match.id;
    expect(
      (
        await call(app, o, "POST", `/bank/matches/${matchId}/unmatch`, {
          reason: "should not be allowed",
        })
      ).status,
    ).toBe(409);

    // header / session rules
    const fresh = {
      ...body,
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      closingCents: 0,
      csv: "date,description,amount\n2026-11-02,x,1.00\n2026-11-03,y,-1.00\n",
    };
    expect(
      (await call(app, o, "POST", "/bank/statements", fresh, { key: null }))
        .status,
    ).toBe(400);
    expect(
      (await call(app, o, "POST", "/bank/statements", fresh, { csrf: false }))
        .status,
    ).toBe(403);
    const stale = await sessionFor(db, "owner", false);
    expect(
      (await call(app, stale, "POST", "/bank/statements", fresh)).status,
    ).toBe(403);
    expect(
      (
        await call(app, o, "POST", "/bank/statements", fresh, {
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect((await call(app, o, "POST", "/bank/statements", fresh)).status).toBe(
      200,
    );

    // validation and lookups
    for (const x of [
      { ...fresh, lines: [] }, // both sources
      { ...fresh, csv: "wrong,header\n" },
      { ...fresh, openingCents: "0" },
      { ...fresh, closingCents: 5 },
    ])
      expect([409, 422]).toContain(
        (await call(app, o, "POST", "/bank/statements", x)).status,
      );
    expect(
      (await call(app, o, "GET", "/bank/statements/BST-none")).status,
    ).toBe(404);
    expect(
      (await call(app, o, "GET", "/bank/lines/BSL-none/candidates")).status,
    ).toBe(404);
    expect(
      (await call(app, o, "GET", "/bank/statements?limit=abc")).status,
    ).toBe(422);

    // borrowers and anonymous callers
    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    for (const [m, p] of [
      ["GET", "/bank/statements"],
      ["GET", `/bank/statements/${id}`],
      ["GET", `/bank/statements/${id}/position`],
      ["GET", `/bank/lines/${fee.id}/candidates`],
      ["POST", "/bank/statements"],
      ["POST", `/bank/statements/${id}/auto-match`],
      ["POST", `/bank/statements/${id}/reconcile`],
      ["POST", `/bank/lines/${fee.id}/match`],
      ["POST", `/bank/lines/${fee.id}/book`],
      ["POST", `/bank/matches/${matchId}/unmatch`],
    ] as const) {
      expect((await call(app, b, m, p, {})).status).toBe(403);
      expect((await call(app, null, m, p, {})).status).toBe(401);
    }
    await balanced(db);
  });
});

describe("bank reconciliation on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("import, auto-match, booking, trigger refusals and reconcile behave the same on D1", async () => {
    const db = ctx.db;
    await capital(db, 100_000);
    const st = await importStmt(db, {
      periodEnd: "2026-12-10",
      closingCents: 99_850,
      lines: [
        { date: "2026-12-01", description: "Deposit", amountCents: 100_000 },
        { date: "2026-12-05", description: "Bank fee", amountCents: -150 },
      ],
    });
    const id = st.outcome.statementId;
    await expect(
      importStmt(db, {
        periodEnd: "2026-12-10",
        closingCents: 99_850,
        lines: [
          { date: "2026-12-01", description: "Deposit", amountCents: 100_000 },
          { date: "2026-12-05", description: "Bank fee", amountCents: -150 },
        ],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_STATEMENT" });
    expect(
      (await autoMatchStatement(owner(db), { statementId: id })).outcome
        .matched,
    ).toBe(1);
    const fee = (await getBankStatement(db, id)).lines.find(
      (l) => l.amountCents === -150,
    )!;
    await bookStatementLine(owner(db), {
      lineId: fee.id,
      kind: "EXPENSE",
      categoryCode: "5200",
    });
    await expect(
      db.run("UPDATE bank_statement_lines SET amount_cents = 1"),
    ).rejects.toBeDefined();
    await expect(db.run("DELETE FROM bank_matches")).rejects.toBeDefined();
    await reconcileStatement(owner(db), { statementId: id });
    expect((await bankPosition(db, id)).unexplainedCents).toBe(0);
    const tb = await trialBalance(db, "2026-12-17");
    expect(tb.balanced).toBe(true);
    expect(bal(tb, "1000")).toBe(99_850);
  }, 120_000);
});
