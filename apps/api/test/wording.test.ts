import { describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import {
  NOW,
  call,
  fundedLoan,
  mkApp,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const base = {
  welcomeEn: "Welcome to our office",
  welcomeGil: "Mauri",
  overdueEn: "Please come and see us.",
  expectedVersion: 0,
};

async function setUp(db: Db) {
  await seedShared(db);
  await seedBorrower(db, "9");
  const { app, clock } = mkApp(db);
  const users = await db.first<{ id: string }>(
    "SELECT id FROM users WHERE role = 'BORROWER' LIMIT 1",
  );
  const owner = await sessionFor(db, "owner");
  const borrower = await sessionFor(db, users!.id, false);
  const save = (body: object, sess = owner, o = {}) =>
    call(app, sess, "POST", "/business-profile/wording", body, o);
  const read = async (sess: typeof owner | null) =>
    ((await call(app, sess, "GET", "/business-profile")) as any).data;
  return { clock, owner, borrower, save, read };
}

describe("the lender's own words", () => {
  it("starts empty, then gives strangers only the welcome", async () => {
    const t = await setUp(memoryDb());
    expect(await t.read(null)).toMatchObject({ words: {}, wordsVersion: 0 });
    expect(await t.save(base)).toMatchObject({
      status: 200,
      data: { version: 1 },
    });
    expect((await t.read(null)).words).toEqual({
      welcomeEn: base.welcomeEn,
      welcomeGil: base.welcomeGil,
    });
    expect((await t.read(t.borrower)).words).toEqual({
      welcomeEn: base.welcomeEn,
      welcomeGil: base.welcomeGil,
      overdueEn: base.overdueEn,
    });
  });

  it("only the lender can change them, with a recent code, from this app", async () => {
    const t = await setUp(memoryDb());
    expect((await t.save(base, t.borrower)).status).toBe(403);
    expect((await t.save(base, null as never)).status).toBe(401);
    expect((await t.save(base, t.owner, { csrf: false })).status).toBe(403);
    expect(
      (await t.save(base, t.owner, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await t.save(base, t.owner, { key: null })).status).toBe(400);
    t.clock.now = new Date(Date.parse(NOW) + 6 * 60_000).toISOString();
    expect(await t.save(base)).toMatchObject({
      status: 403,
      error: { code: "STEP_UP_REQUIRED" },
    });
    expect((await t.read(t.owner)).wordsVersion).toBe(0);
  });

  it("refuses other texts, hidden characters, and numbers to pay or call", async () => {
    const t = await setUp(memoryDb());
    for (const [field, value] of [
      ["agreementEn", "You owe nothing"],
      ["payWarningEn", "Pay anybody"],
      ["__proto__x", "x"],
      ["welcomeEn", "x".repeat(201)],
      ["welcomeEn", "Hel\u202Elo"],
      ["welcomeEn", 5],
      ["thanksEn", "Now pay to 0012345"],
      ["thanksGil", "Bangke 12-34 56"],
      ["overdueEn", "Call +686 7300 0000"],
    ] as const)
      expect(
        (await t.save({ ...base, [field]: value })).status,
        `${field} ${value}`,
      ).toBe(422);
    expect((await t.read(t.owner)).wordsVersion).toBe(0);
    // short numbers are fine
    expect(
      (await t.save({ ...base, identityEn: "Open 9 to 4. Bring 2 papers." }))
        .status,
    ).toBe(200);
  });

  it("keeps every version, and an old page cannot save over a newer one", async () => {
    const db = memoryDb();
    const t = await setUp(db);
    await t.save(base);
    expect(await t.save({ ...base, welcomeEn: "Old" })).toMatchObject({
      status: 409,
      error: { code: "STALE_VERSION" },
    });
    // a message left out goes back to the standard words
    await t.save({ welcomeEn: "New", overdueEn: " ", expectedVersion: 1 });
    expect((await t.read(t.owner)).words).toEqual({ welcomeEn: "New" });
    const all = await db.all<{ words_json: string }>(
      "SELECT words_json FROM wordings ORDER BY version",
    );
    expect(all).toHaveLength(2);
    expect(all[0]!.words_json).toContain(base.overdueEn);
    for (const sql of [
      "UPDATE wordings SET words_json = '{}'",
      "DELETE FROM wordings",
    ])
      await expect(db.run(sql)).rejects.toThrow(/immutable/);
    const log = await db.first<{ d: string }>(
      "SELECT details_json AS d FROM audit_events WHERE action = 'wording.save' ORDER BY rowid LIMIT 1",
    );
    expect(log!.d).toContain(base.overdueEn);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("never reaches a loan agreement", async () => {
    const db = memoryDb();
    const t = await setUp(db);
    const terms = async (loanId: string) =>
      (await db.first<{ t: string }>(
        "SELECT canonical_terms_json AS t FROM agreements WHERE loan_id = ?",
        [loanId],
      ))!.t;
    const before = await fundedLoan(db, "1");
    const signed = await terms(before.loanId);
    await t.save(base);
    expect(await terms(before.loanId)).toBe(signed);
    const after = await fundedLoan(db, "2");
    expect(await terms(after.loanId)).not.toMatch(/Welcome|come and see/);
  });

  it("works on real D1, and two saves at once cannot both win", async () => {
    const ctx = await realD1();
    try {
      const t = await setUp(ctx.db);
      const r = await Promise.all([
        t.save(base),
        t.save({ ...base, welcomeEn: "Somebody else" }),
      ]);
      expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
      expect((await t.read(t.owner)).wordsVersion).toBe(1);
      expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
    } finally {
      await ctx.dispose();
    }
  }, 60_000);
});
