import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  balanced,
  call,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import {
  autoMatchStatement,
  getBankStatement,
  importBankStatement,
  matchLine,
  reconcileStatement,
  reopenStatement,
  unmatchLine,
} from "../src/accounting/bank";
import { recordBusinessEntry } from "../src/accounting/business";
import { lockPeriod, unlockPeriod } from "../src/accounting/periods";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const entry = (
  db: Db,
  kind: "CAPITAL_IN" | "EXPENSE",
  cents: number,
  entryDate: string,
) =>
  recordBusinessEntry(owner(db), {
    kind,
    amountCents: cents,
    entryDate,
    accountId: "fa1",
    ...(kind === "EXPENSE" ? { categoryCode: "5210" } : {}),
    description: kind === "CAPITAL_IN" ? "Capital" : "SMS credits",
  });

/** a reconciled statement for [start, end] with +10,000 on `d1` and -2,500 on `d2` */
const reconciled = async (
  db: Db,
  start: string,
  end: string,
  d1: string,
  d2: string,
  opening = 0,
) => {
  await entry(db, "CAPITAL_IN", 10_000, d1);
  await entry(db, "EXPENSE", 2_500, d2);
  const s = await importBankStatement(owner(db), {
    accountId: "fa1",
    periodStart: start,
    periodEnd: end,
    openingCents: opening,
    closingCents: opening + 7_500,
    lines: [
      { date: d1, description: "Deposit", amountCents: 10_000 },
      { date: d2, description: "SMS", amountCents: -2_500 },
    ],
  });
  const statementId = (s.outcome as { statementId: string }).statementId;
  await autoMatchStatement(owner(db), { statementId });
  await reconcileStatement(owner(db), { statementId });
  return statementId;
};
const reopen = (db: Db, statementId: string, reason = "wrong match found") =>
  reopenStatement(owner(db), { statementId, reason });
const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};

describe("re-opening a reconciled statement", () => {
  it("re-opens, lets a wrong match be fixed, and reconciles again", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );

    // before: final
    const before = await getBankStatement(db, id);
    const wrong = before.lines[1]!.match!;
    await expect(
      unmatchLine(owner(db), {
        matchId: wrong.id,
        reason: "changed my mind later",
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });

    const r = await reopen(
      db,
      id,
      "the SMS line was matched to the wrong entry",
    );
    expect(r.outcome).toMatchObject({ statementId: id, status: "OPEN" });
    const open = await getBankStatement(db, id);
    expect(open.status).toBe("OPEN");
    expect(open.reconciledAt).toBeNull();
    expect(open.reopens).toHaveLength(1);
    expect(open.reopens[0]).toMatchObject({
      seq: 1,
      reason: "the SMS line was matched to the wrong entry",
    });
    expect(open.reopens[0]!.wasReconciledAt).toBeTruthy();

    // now the match can be undone, the statement cannot be reconciled while a line is unmatched, and a re-match works
    await unmatchLine(owner(db), {
      matchId: wrong.id,
      reason: "matched the wrong entry",
    });
    await expect(
      reconcileStatement(owner(db), { statementId: id }),
    ).rejects.toMatchObject({ code: "UNMATCHED_LINES" });
    await matchLine(owner(db), {
      lineId: open.lines[1]!.id,
      journalLineId: wrong.journalLineId!,
    });
    await reconcileStatement(owner(db), { statementId: id });
    const again = await getBankStatement(db, id);
    expect(again.status).toBe("RECONCILED");
    expect(again.reopens).toHaveLength(1); // history stays after re-reconciling

    // and it can be re-opened a second time; the history keeps both
    await reopen(db, id, "checking one more thing");
    const twice = await getBankStatement(db, id);
    expect(twice.reopens.map((x) => x.seq)).toEqual([1, 2]);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("validates: a reason, a known statement, and only a reconciled one", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    await expect(
      reopenStatement(owner(db), { statementId: id, reason: "short" }),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(reopen(db, "BST-nope")).rejects.toMatchObject({ status: 404 });
    await reopen(db, id);
    await expect(reopen(db, id)).rejects.toMatchObject({ code: "BAD_STATE" }); // already open
  });

  it("is idempotent under the same key and rejects a different payload", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    const c = owner(db);
    const a = await reopenStatement(c, {
      statementId: id,
      reason: "wrong match found",
    });
    const b = await reopenStatement(c, {
      statementId: id,
      reason: "wrong match found",
    });
    expect(b.outcome).toEqual(a.outcome);
    expect((await getBankStatement(db, id)).reopens).toHaveLength(1);
    await expect(
      reopenStatement(c, {
        statementId: id,
        reason: "a different reason here",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("only the LATEST reconciled statement of an account can be re-opened", async () => {
    const db = await fresh();
    const a = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    const b = await reconciled(
      db,
      "2026-12-11",
      "2026-12-17",
      "2026-12-12",
      "2026-12-13",
      7_500,
    );
    await expect(reopen(db, a)).rejects.toMatchObject({
      code: "LATER_RECONCILED",
    });
    await reopen(db, b);
    await expect(reopen(db, a)).resolves.toBeTruthy();
  });

  it("is refused while a locked month overlaps the statement, and allowed once unlocked", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-11-01",
      "2026-11-30",
      "2026-11-05",
      "2026-11-06",
    );
    await lockPeriod(owner(db), { month: "2026-11" });
    await expect(reopen(db, id)).rejects.toMatchObject({
      code: "PERIOD_LOCKED",
    });
    expect((await getBankStatement(db, id)).status).toBe("RECONCILED");
    await unlockPeriod(owner(db), {
      month: "2026-11",
      reason: "need to fix a bank match",
    });
    await expect(reopen(db, id)).resolves.toBeTruthy();
  });

  it("the database refuses every other way out of RECONCILED", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    // no reopen record
    await expect(
      db.run(
        "UPDATE bank_statements SET status='OPEN', reconciled_at=NULL, reconciled_by=NULL WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow(/final/);
    await expect(
      db.run(
        "UPDATE bank_statements SET status='OPEN', reconciled_at=NULL, reconciled_by=NULL, reopens=1 WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow(/final/);
    // a reopen counter that moves on its own
    await expect(
      db.run("UPDATE bank_statements SET reopens = 5 WHERE id = ?", [id]),
    ).rejects.toThrow();
    // a forged record for a statement that is not reconciled / does not match
    await expect(
      db.run(
        "INSERT INTO bank_statement_reopens(id,statement_id,seq,reason,was_reconciled_at,was_reconciled_by,reopened_at,reopened_by) VALUES ('x',?,2,'a forged reason','t','owner','t','owner')",
        [id],
      ),
    ).rejects.toThrow(/does not match/);
    await reopen(db, id);
    await expect(
      db.run(
        "INSERT INTO bank_statement_reopens(id,statement_id,seq,reason,was_reconciled_at,was_reconciled_by,reopened_at,reopened_by) VALUES ('y',?,2,'a forged reason','t','owner','t','owner')",
        [id],
      ),
    ).rejects.toThrow(/only a reconciled statement/);
    // records are permanent
    const rec = (await db.first<{ id: string }>(
      "SELECT id FROM bank_statement_reopens",
    ))!.id;
    await expect(
      db.run("DELETE FROM bank_statement_reopens WHERE id = ?", [rec]),
    ).rejects.toThrow(/never deleted/);
    await expect(
      db.run(
        "UPDATE bank_statement_reopens SET reason = 'rewritten history!' WHERE id = ?",
        [rec],
      ),
    ).rejects.toThrow(/immutable/);
    // the later-statement and lock rules hold in SQL too
  });

  it("the database refuses a re-open behind a later reconciled statement or inside a locked month", async () => {
    const db = await fresh();
    const a = await reconciled(
      db,
      "2026-11-01",
      "2026-11-30",
      "2026-11-05",
      "2026-11-06",
    );
    await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
      7_500,
    );
    const forge = (sid: string, n: number) =>
      db.batch([
        {
          sql: `INSERT INTO bank_statement_reopens(id,statement_id,seq,reason,was_reconciled_at,was_reconciled_by,reopened_at,reopened_by)
                SELECT 'f${n}', id, reopens + 1, 'forged but consistent', reconciled_at, reconciled_by, 't', 'owner' FROM bank_statements WHERE id = ?`,
          params: [sid],
        },
        {
          sql: "UPDATE bank_statements SET status='OPEN', reconciled_at=NULL, reconciled_by=NULL, reopens=reopens+1 WHERE id = ?",
          params: [sid],
        },
      ]);
    await expect(forge(a, 1)).rejects.toThrow(/later statement is reconciled/);

    // a locked month, with nothing later: only the lock rule stands in the way
    const db2 = await fresh();
    const n = await reconciled(
      db2,
      "2026-11-01",
      "2026-11-30",
      "2026-11-05",
      "2026-11-06",
    );
    await lockPeriod(owner(db2), { month: "2026-11" });
    await expect(
      db2.batch([
        {
          sql: `INSERT INTO bank_statement_reopens(id,statement_id,seq,reason,was_reconciled_at,was_reconciled_by,reopened_at,reopened_by)
                SELECT 'g1', id, reopens + 1, 'forged but consistent', reconciled_at, reconciled_by, 't', 'owner' FROM bank_statements WHERE id = ?`,
          params: [n],
        },
        {
          sql: "UPDATE bank_statements SET status='OPEN', reconciled_at=NULL, reconciled_by=NULL, reopens=reopens+1 WHERE id = ?",
          params: [n],
        },
      ]),
    ).rejects.toThrow(/period is locked/);
    expect((await getBankStatement(db2, n)).status).toBe("RECONCILED");
    expect((await getBankStatement(db2, n)).reopens).toHaveLength(0); // the forged record rolled back too
  });
});

describe("HTTP route", () => {
  it("is owner only, needs step-up, CSRF and an Idempotency-Key, and works end to end", async () => {
    const db = await fresh();
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const p = `/bank/statements/${id}/reopen`;
    expect(
      (
        await call(
          app,
          o,
          "POST",
          p,
          { reason: "wrong match found" },
          { key: null },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          app,
          o,
          "POST",
          p,
          { reason: "wrong match found" },
          { csrf: false },
        )
      ).status,
    ).toBe(403);
    const stale = await sessionFor(db, "owner", false);
    expect(
      (await call(app, stale, "POST", p, { reason: "wrong match found" }))
        .status,
    ).toBe(403);
    expect((await call(app, o, "POST", p, { reason: "x" })).status).toBe(422);
    expect(
      (await call(app, o, "POST", p, { reason: "wrong match found" })).status,
    ).toBe(200);
    expect(
      (await call(app, o, "POST", p, { reason: "wrong match found again" }))
        .status,
    ).toBe(409);
    const s = await call(app, o, "GET", `/bank/statements/${id}`);
    expect(s.data.status).toBe("OPEN");
    expect(s.data.reopens).toHaveLength(1);
    expect(
      (
        await call(app, o, "POST", "/bank/statements/BST-none/reopen", {
          reason: "wrong match found",
        })
      ).status,
    ).toBe(404);

    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    expect(
      (await call(app, b, "POST", p, { reason: "wrong match found" })).status,
    ).toBe(403);
    expect(
      (await call(app, null, "POST", p, { reason: "wrong match found" }))
        .status,
    ).toBe(401);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});

describe("on local D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("the triggers and the single door behave the same on D1", async () => {
    const db = ctx.db;
    const id = await reconciled(
      db,
      "2026-12-01",
      "2026-12-10",
      "2026-12-05",
      "2026-12-06",
    );
    await expect(
      db.run(
        "UPDATE bank_statements SET status='OPEN', reconciled_at=NULL, reconciled_by=NULL WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow();
    await reopen(db, id);
    expect((await getBankStatement(db, id)).status).toBe("OPEN");
    await reconcileStatement(owner(db), { statementId: id });
    expect((await getBankStatement(db, id)).status).toBe("RECONCILED");
  }, 120_000);
});
