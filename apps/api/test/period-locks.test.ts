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
  recordBusinessEntry,
  reverseBusinessEntry,
} from "../src/accounting/business";
import {
  getPeriod,
  listPeriods,
  lockPeriod,
  monthEnd,
  unlockPeriod,
} from "../src/accounting/periods";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const cap = (db: Db, entryDate: string, cents = 10_000) =>
  recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: cents,
    entryDate,
    accountId: "fa1",
    description: "Capital",
  });
const lock = (db: Db, month: string) => lockPeriod(owner(db), { month });
const unlock = (db: Db, month: string, reason = "need to correct an entry") =>
  unlockPeriod(owner(db), { month, reason });

const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};

describe("locking", () => {
  it("monthEnd handles month lengths", () => {
    expect(monthEnd("2026-02")).toBe("2026-02-28");
    expect(monthEnd("2028-02")).toBe("2028-02-29");
    expect(monthEnd("2026-12")).toBe("2026-12-31");
  });

  it("locks finished months in order and refuses new journals dated in them", async () => {
    const db = await fresh();
    const oct = await cap(db, "2026-10-10");
    await cap(db, "2026-11-10");
    await cap(db, "2026-12-01");

    await expect(lock(db, "2026-11")).rejects.toMatchObject({
      code: "EARLIER_MONTH_OPEN",
    });
    await expect(lock(db, "2026-12")).rejects.toMatchObject({
      code: "VALIDATION",
    }); // current month
    await expect(lock(db, "2027-01")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(lock(db, "2026-13")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await lock(db, "2026-10");
    await expect(lock(db, "2026-10")).rejects.toMatchObject({
      code: "ALREADY_LOCKED",
    });
    await lock(db, "2026-11");

    // a new entry in a locked month is refused; an open month is fine
    await expect(cap(db, "2026-11-25")).rejects.toMatchObject({
      code: "PERIOD_LOCKED",
    });
    await expect(cap(db, "2026-10-31")).rejects.toMatchObject({
      code: "PERIOD_LOCKED",
    });
    await cap(db, "2026-12-05");

    // a reversal is dated today (open), so a locked month's entry can still be corrected going forward
    await reverseBusinessEntry(owner(db), {
      entryId: oct.outcome.entryId,
      reason: "recorded twice by mistake",
    });
    await balanced(db);

    // the database itself refuses, whatever the code does
    await expect(
      db.run(
        "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('J-x','X','x','X','2026-11-30','t','d')",
      ),
    ).rejects.toBeDefined();

    const list = (await listPeriods(db)).periods;
    expect(list.map((p) => [p.month, p.locked])).toEqual([
      ["2026-12", false],
      ["2026-11", true],
      ["2026-10", true],
    ]);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("unlocks only the latest locked month, with a reason, and keeps the history", async () => {
    const db = await fresh();
    await cap(db, "2026-10-10");
    await cap(db, "2026-11-10");
    await lock(db, "2026-10");
    await lock(db, "2026-11");
    await expect(unlock(db, "2026-10")).rejects.toMatchObject({
      code: "LATER_MONTH_LOCKED",
    });
    await expect(unlock(db, "2026-11", "short")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(unlock(db, "2026-09")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await unlock(db, "2026-11");
    await cap(db, "2026-11-25"); // open again
    await lock(db, "2026-11"); // can be locked again

    const p = await getPeriod(db, "2026-11");
    expect(p.locked).toBe(true);
    expect(p.history).toHaveLength(2);
    expect(p.history[0]!.unlockReason).toBe("need to correct an entry");
    expect(p.checks).toMatchObject({
      trialBalanced: true,
      earlierOpenMonths: 0,
    });

    for (const sql of [
      "DELETE FROM period_locks",
      "UPDATE period_locks SET month = '2026-01'",
      "UPDATE period_locks SET unlocked_at = 't', unlocked_by = 'owner', unlock_reason = 'x' WHERE unlocked_at IS NOT NULL",
    ])
      await expect(db.run(sql)).rejects.toBeDefined();
  });
});

describe("routes", () => {
  it("owner only, step-up, CSRF and idempotency; borrowers and anonymous callers get nothing", async () => {
    const db = await fresh();
    await cap(db, "2026-11-10");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    expect((await call(app, o, "GET", "/periods")).data.periods).toHaveLength(
      1,
    );
    expect((await call(app, o, "GET", "/periods/2026-11")).data.locked).toBe(
      false,
    );
    expect(
      (await call(app, o, "POST", "/periods/2026-11/lock", {}, { key: null }))
        .status,
    ).toBe(400);
    expect(
      (await call(app, o, "POST", "/periods/2026-11/lock", {}, { csrf: false }))
        .status,
    ).toBe(403);
    const stale = await sessionFor(db, "owner", false);
    expect(
      (await call(app, stale, "POST", "/periods/2026-11/lock", {})).status,
    ).toBe(403);
    expect(
      (await call(app, o, "POST", "/periods/2026-11/lock", {})).status,
    ).toBe(200);
    expect(
      (await call(app, o, "POST", "/periods/2026-11/lock", {})).status,
    ).toBe(409);
    expect((await call(app, o, "POST", "/periods/bad/lock", {})).status).toBe(
      422,
    );
    expect(
      (await call(app, o, "POST", "/periods/2026-11/unlock", { reason: "x" }))
        .status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", "/periods/2026-11/unlock", {
          reason: "fixing a wrong date",
        })
      ).status,
    ).toBe(200);

    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    for (const [m, p] of [
      ["GET", "/periods"],
      ["GET", "/periods/2026-11"],
      ["POST", "/periods/2026-11/lock"],
      ["POST", "/periods/2026-11/unlock"],
    ] as const) {
      expect((await call(app, b, m, p, {})).status).toBe(403);
      expect((await call(app, null, m, p, {})).status).toBe(401);
    }
  });
});

describe("period locks on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("the trigger and the PERIOD_LOCKED mapping behave the same on D1", async () => {
    const db = ctx.db;
    await cap(db, "2026-11-10");
    await lock(db, "2026-11");
    await expect(cap(db, "2026-11-12")).rejects.toMatchObject({
      code: "PERIOD_LOCKED",
    });
    await unlock(db, "2026-11");
    await cap(db, "2026-11-12");
  }, 120_000);
});
