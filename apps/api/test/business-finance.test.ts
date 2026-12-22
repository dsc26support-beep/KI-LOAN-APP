import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  balanced,
  borrower,
  call,
  lifecycleScenario,
  mkApp,
  owner,
  seedAttachment,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import {
  getBusinessEntry,
  listBusinessEntries,
  recordBusinessEntry,
  reverseBusinessEntry,
} from "../src/accounting/business";
import {
  balanceSheet,
  incomeStatement,
  receivablesReconciliation,
  trialBalance,
} from "../src/accounting/reports";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const bal = (tb: Awaited<ReturnType<typeof trialBalance>>, code: string) =>
  tb.accounts.find((a) => a.code === code)!.balanceCents;

const capital = (db: Db, cents = 500_000, over: object = {}) =>
  recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: cents,
    entryDate: "2026-12-01",
    accountId: "fa1",
    description: "Opening capital",
    ...over,
  });
const expense = (db: Db, cents = 2_500, over: object = {}) =>
  recordBusinessEntry(owner(db), {
    kind: "EXPENSE",
    amountCents: cents,
    entryDate: "2026-12-10",
    accountId: "fa1",
    categoryCode: "5210",
    description: "SMS credits",
    payee: "Example SMS Co",
    ...over,
  });
const drawing = (db: Db, cents = 100_000, over: object = {}) =>
  recordBusinessEntry(owner(db), {
    kind: "DRAWING",
    amountCents: cents,
    entryDate: "2026-12-12",
    accountId: "fa1",
    description: "Owner drawing",
    ...over,
  });

const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};

describe("recording", () => {
  it("capital, expense and drawing post balanced journals and flow into every report", async () => {
    const db = await fresh();
    const att = await seedAttachment(db, "owner");
    const cap = await capital(db);
    await expense(db, 2_500, { evidenceId: att });
    await drawing(db);
    expect(cap.outcome.amountCents).toBe(500_000);
    await balanced(db);

    const tb = await trialBalance(db, "2026-12-17");
    expect(tb.balanced).toBe(true);
    expect(bal(tb, "1000")).toBe(397_500); // 500,000 - 2,500 - 100,000
    expect(bal(tb, "3000")).toBe(500_000);
    expect(bal(tb, "3100")).toBe(100_000);
    expect(bal(tb, "5210")).toBe(2_500);

    const is = await incomeStatement(db, "2026-12-01", "2026-12-17");
    expect(is.totalExpenseCents).toBe(2_500);
    expect(is.netCents).toBe(-2_500);
    // drawings are not an expense
    expect(is.expenses.map((e) => e.code)).not.toContain("3100");

    const bs = await balanceSheet(db, "2026-12-17");
    expect(bs.balanced).toBe(true);
    expect(bs.totalAssetsCents).toBe(397_500);
    expect(bs.totalEquityCents).toBe(400_000); // capital less the debit-side drawings account
    expect(bs.cumulativeEarningsCents).toBe(-2_500);

    // as of before the expense and drawing, only the capital exists
    const early = await balanceSheet(db, "2026-12-05");
    expect(early.totalAssetsCents).toBe(500_000);
    expect(early.balanced).toBe(true);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("capital fixes the negative bank balance of a loans-only ledger and leaves the receivable check untouched", async () => {
    const db = await fresh();
    await lifecycleScenario(db, "1");
    expect(bal(await trialBalance(db, "2026-12-17"), "1000")).toBe(-69_000);
    await capital(db, 200_000);
    const tb = await trialBalance(db, "2026-12-17");
    expect(bal(tb, "1000")).toBe(131_000);
    expect(tb.balanced).toBe(true);
    expect((await receivablesReconciliation(db, "2026-12-17")).reconciled).toBe(
      true,
    );
    expect((await balanceSheet(db, "2026-12-17")).balanced).toBe(true);
  });

  it("validates every input and writes nothing on failure", async () => {
    const db = await fresh();
    const pending = await seedAttachment(db, "owner", "PENDING");
    const cases: [string, () => Promise<unknown>][] = [
      ["bad kind", () => capital(db, 100, { kind: "GIFT" })],
      ["zero", () => capital(db, 0)],
      ["negative", () => capital(db, -5)],
      ["fractional", () => capital(db, 10.5)],
      ["too big", () => capital(db, 1_000_000_001)],
      ["future date", () => capital(db, 100, { entryDate: "2026-12-18" })],
      ["impossible date", () => capital(db, 100, { entryDate: "2026-02-31" })],
      ["bad date text", () => capital(db, 100, { entryDate: "yesterday" })],
      ["blank description", () => capital(db, 100, { description: "   " })],
      ["control char", () => capital(db, 100, { description: "a\nb" })],
      [
        "long description",
        () => capital(db, 100, { description: "x".repeat(201) }),
      ],
      ["unknown account", () => capital(db, 100, { accountId: "nope" })],
      ["category on capital", () => capital(db, 100, { categoryCode: "5210" })],
      [
        "expense without category",
        () => expense(db, 100, { categoryCode: undefined }),
      ],
      [
        "expense unknown category",
        () => expense(db, 100, { categoryCode: "4000" }),
      ],
      ["expense into equity", () => expense(db, 100, { categoryCode: "3000" })],
      [
        "unknown receipt",
        () => expense(db, 100, { evidenceId: "att-missing" }),
      ],
      ["unscanned receipt", () => expense(db, 100, { evidenceId: pending })],
    ];
    for (const [label, p] of cases)
      await expect(p(), label).rejects.toMatchObject({ status: 422 });
    expect(
      (await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM business_entries",
      ))!.n,
    ).toBe(0);
    expect(
      (await db.first<{ n: number }>("SELECT COUNT(*) n FROM journals"))!.n,
    ).toBe(0);
  });

  it("only the owner can record or reverse", async () => {
    const db = await fresh();
    const e = await capital(db);
    await expect(
      recordBusinessEntry(borrower(db, "1"), {
        kind: "CAPITAL_IN",
        amountCents: 100,
        entryDate: "2026-12-01",
        accountId: "fa1",
        description: "x",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      reverseBusinessEntry(borrower(db, "1"), {
        entryId: e.outcome.entryId,
        reason: "not allowed to do this",
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("the same receipt reference cannot be recorded twice; a reversed one can be re-entered", async () => {
    const db = await fresh();
    const a = await expense(db, 1_000, { reference: "inv 0042" });
    await expect(
      expense(db, 1_000, { reference: "INV-0042" }),
    ).rejects.toMatchObject({ code: "DUPLICATE_ENTRY", status: 409 });
    // the same reference on a different kind is a different fact
    await capital(db, 100, { reference: "INV-0042" });
    await reverseBusinessEntry(owner(db), {
      entryId: a.outcome.entryId,
      reason: "entered against the wrong account",
    });
    await expense(db, 1_000, { reference: "INV-0042" });
    await balanced(db);
  });

  it("idempotency: same key and payload replays the same entry; a different payload is refused", async () => {
    const db = await fresh();
    const ctx = owner(db);
    const body = {
      kind: "CAPITAL_IN" as const,
      amountCents: 5_000,
      entryDate: "2026-12-01",
      accountId: "fa1",
      description: "Top-up",
    };
    const a = await recordBusinessEntry(ctx, body);
    const b = await recordBusinessEntry(ctx, body);
    expect(b.replayed).toBe(true);
    expect(b.outcome.entryId).toBe(a.outcome.entryId);
    await expect(
      recordBusinessEntry(ctx, { ...body, amountCents: 5_001 }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      (await db.first<{ n: number }>(
        "SELECT COUNT(*) n FROM business_entries",
      ))!.n,
    ).toBe(1);
  });

  it("audit rows carry the kind and amount only, never the description, payee or reference", async () => {
    const db = await fresh();
    await expense(db, 700, {
      reference: "SECRET-REF-9",
      description: "private note",
    });
    const audit = JSON.stringify(
      await db.all("SELECT * FROM audit_events WHERE action LIKE 'business.%'"),
    );
    expect(audit).toContain("business.entry_recorded");
    for (const s of ["private note", "Example SMS Co", "SECRET-REF-9"])
      expect(audit).not.toContain(s);
  });
});

describe("reversal and immutability", () => {
  it("reverses with a mirror journal dated today; earlier dates keep the original; the entry is final", async () => {
    const db = await fresh();
    const e = await expense(db, 2_500);
    const r = await reverseBusinessEntry(owner(db), {
      entryId: e.outcome.entryId,
      reason: "duplicate of an earlier payment",
    });
    expect(r.outcome.reversalJournalId).toMatch(/^JRN-/);
    const row = await getBusinessEntry(db, e.outcome.entryId);
    expect(row.status).toBe("REVERSED");
    expect(row.reversalReason).toBe("duplicate of an earlier payment");
    expect(bal(await trialBalance(db, "2026-12-17"), "5210")).toBe(0);
    expect(bal(await trialBalance(db, "2026-12-11"), "5210")).toBe(2_500); // history is not rewritten
    await balanced(db);
    const mirrored = await db.first<{ r: string }>(
      "SELECT reversed_journal_id r FROM journals WHERE id = ?",
      [r.outcome.reversalJournalId],
    );
    expect(mirrored!.r).toBe(row.journalId);
    await expect(
      reverseBusinessEntry(owner(db), {
        entryId: e.outcome.entryId,
        reason: "second attempt at reversing",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      reverseBusinessEntry(owner(db), {
        entryId: "BEN-none",
        reason: "no such entry exists",
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      reverseBusinessEntry(owner(db), {
        entryId: e.outcome.entryId,
        reason: "short",
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("the database refuses edits, deletes and un-reversing", async () => {
    const db = await fresh();
    const e = await expense(db, 2_500);
    const id = e.outcome.entryId;
    await expect(
      db.run("UPDATE business_entries SET amount_cents = 1 WHERE id = ?", [id]),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.run("UPDATE business_entries SET description = 'x' WHERE id = ?", [
        id,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.run("DELETE FROM business_entries WHERE id = ?", [id]),
    ).rejects.toThrow(/never deleted/);
    await reverseBusinessEntry(owner(db), {
      entryId: id,
      reason: "recorded in error by the owner",
    });
    await expect(
      db.run("UPDATE business_entries SET status = 'POSTED' WHERE id = ?", [
        id,
      ]),
    ).rejects.toThrow(/final/);
  });
});

describe("listing", () => {
  it("filters, pages and never exposes receipts or references", async () => {
    const db = await fresh();
    const att = await seedAttachment(db, "owner");
    await capital(db);
    await expense(db, 100, { evidenceId: att, reference: "R-1" });
    await expense(db, 200, { entryDate: "2026-12-11", reference: "R-2" });
    const all = await listBusinessEntries(db, new URLSearchParams());
    expect(all.entries).toHaveLength(3);
    expect(all.entries[0]!.entryDate >= all.entries[2]!.entryDate).toBe(true);
    expect(JSON.stringify(all)).not.toMatch(/R-1|R-2|att\d|object_key/);
    expect(all.entries.find((e) => e.amountCents === 100)!.hasReceipt).toBe(
      true,
    );
    expect(all.entries.find((e) => e.amountCents === 200)!.hasReceipt).toBe(
      false,
    );
    expect(
      (await listBusinessEntries(db, new URLSearchParams("kind=EXPENSE")))
        .entries,
    ).toHaveLength(2);
    expect(
      (
        await listBusinessEntries(
          db,
          new URLSearchParams("from=2026-12-11&to=2026-12-11"),
        )
      ).entries,
    ).toHaveLength(1);
    const p1 = await listBusinessEntries(db, new URLSearchParams("limit=2"));
    expect(p1.hasMore).toBe(true);
    expect(p1.nextOffset).toBe(2);
    const p2 = await listBusinessEntries(
      db,
      new URLSearchParams("limit=2&offset=2"),
    );
    expect(p2.entries).toHaveLength(1);
    expect(p2.hasMore).toBe(false);
    for (const bad of [
      "kind=X",
      "status=Y",
      "from=nope",
      "limit=0",
      "limit=201",
      "offset=-1",
    ])
      await expect(
        listBusinessEntries(db, new URLSearchParams(bad)),
      ).rejects.toMatchObject({ status: 422 });
    await expect(getBusinessEntry(db, "BEN-none")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("routes", () => {
  it("owner-only, step-up, CSRF and idempotency key required; borrowers and anonymous callers get nothing", async () => {
    const db = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const body = {
      kind: "CAPITAL_IN",
      amountCents: 250_000,
      entryDate: "2026-12-01",
      accountId: "fa1",
      description: "Opening capital",
    };
    const ok = await call(app, o, "POST", "/business/entries", body);
    expect(ok.status).toBe(200);
    const id = ok.data.entryId as string;
    expect(
      (await call(app, o, "GET", `/business/entries/${id}`)).data.amountCents,
    ).toBe(250_000);
    expect(
      (await call(app, o, "GET", "/business/entries")).data.entries,
    ).toHaveLength(1);
    expect(
      (await call(app, o, "GET", "/business/categories")).data
        .expenseCategories,
    ).toHaveLength(6);
    const rev = await call(app, o, "POST", `/business/entries/${id}/reversal`, {
      reason: "wrong amount was entered",
    });
    expect(rev.status).toBe(200);
    expect(bal(await trialBalance(db, "2026-12-17"), "1000")).toBe(0);

    // missing idempotency key, missing CSRF, no step-up, wrong origin
    expect(
      (await call(app, o, "POST", "/business/entries", body, { key: null }))
        .status,
    ).toBe(400);
    expect(
      (await call(app, o, "POST", "/business/entries", body, { csrf: false }))
        .status,
    ).toBe(403);
    const stale = await sessionFor(db, "owner", false);
    expect(
      (await call(app, stale, "POST", "/business/entries", body)).status,
    ).toBe(403);
    expect(
      (
        await call(app, o, "POST", "/business/entries", body, {
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);

    // borrowers and anonymous callers
    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    for (const [m, p] of [
      ["GET", "/business/entries"],
      ["GET", "/business/categories"],
      ["GET", `/business/entries/${id}`],
      ["POST", "/business/entries"],
      ["POST", `/business/entries/${id}/reversal`],
    ] as const) {
      expect((await call(app, b, m, p, {})).status).toBe(403);
      expect((await call(app, null, m, p, {})).status).toBe(401);
    }

    // field validation through the route
    const badBodies = [
      { ...body, amountCents: "100" },
      { ...body, amountCents: 1.5 },
      { ...body, kind: undefined },
      { ...body, description: "" },
      { ...body, entryDate: "2026-12-18" },
    ];
    for (const x of badBodies)
      expect((await call(app, o, "POST", "/business/entries", x)).status).toBe(
        422,
      );
    expect(
      (await call(app, o, "GET", "/business/entries?kind=bad")).status,
    ).toBe(422);
    expect(
      (await call(app, o, "GET", "/business/entries/BEN-none")).status,
    ).toBe(404);
    await balanced(db);
  });
});

describe("business entries on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("record, duplicate-reference index, reversal, immutability and balanced books behave the same on D1", async () => {
    const db = ctx.db;
    await capital(db);
    const e = await expense(db, 2_500, { reference: "INV-1" });
    await expect(
      expense(db, 2_500, { reference: "inv 1" }),
    ).rejects.toMatchObject({ code: "DUPLICATE_ENTRY" });
    await expect(
      db.run("UPDATE business_entries SET amount_cents = 1 WHERE id = ?", [
        e.outcome.entryId,
      ]),
    ).rejects.toBeDefined();
    await reverseBusinessEntry(owner(db), {
      entryId: e.outcome.entryId,
      reason: "recorded on the wrong date",
    });
    await expense(db, 2_500, { reference: "INV-1" }); // allowed again once the first is reversed
    const tb = await trialBalance(db, "2026-12-17");
    expect(tb.balanced).toBe(true);
    expect(bal(tb, "1000")).toBe(497_500);
    expect(bal(tb, "5210")).toBe(2_500);
  }, 120_000);
});
