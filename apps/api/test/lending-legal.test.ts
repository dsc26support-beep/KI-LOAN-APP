import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import type { Db } from "../src/db";
import { verifyAuditChain } from "../src/audit";
import { holidayYears, holidaysConfirmed } from "../src/lending/load";
import {
  PROD,
  Sess,
  call,
  count,
  mkApp,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";

/* The clock in these tests is 17 December 2026 in Tarawa, so both 2026 and 2027 need confirmed holidays. All names are made up. */
const LIVE = { ...PROD, liveLendingEnabled: true };
const TERMS = {
  name: "School fees loan",
  minCents: 5_000,
  maxCents: 40_000,
  graceDays: 2,
  bands: [{ startFortnight: 1, rateBps: 400 }],
  adminFeeCents: 500,
};
const REVIEW = {
  decision: "APPROVED",
  reviewer: "Fake Reviewer",
  reviewerRole: "Lawyer, Sample Law Office",
  jurisdiction: "Kiribati",
  reviewDate: "2026-12-10",
  expiryDate: "2027-12-01",
  evidenceSha256: "a".repeat(64),
  evidenceName: "letter.pdf",
  independent: true,
};
type App = (r: Request) => Promise<Response>;
type Env = typeof PROD;

async function setUp(db: Db, env: Env = LIVE) {
  await seedShared(db);
  await seedBorrower(db, "1");
  const { app, clock } = mkApp(db, env);
  const o = await sessionFor(db, "owner");
  const b = await sessionFor(db, "u1");
  const made = await call(app, o, "POST", "/products", TERMS);
  return {
    app,
    clock,
    o,
    b,
    id: made.data.productId as string,
    v: made.data.productVersionId as string,
  };
}
const look = async (app: App, o: Sess, v: string) =>
  (await call(app, o, "GET", `/legal/${v}`)).data;
const review = async (
  app: App,
  o: Sess,
  v: string,
  over: Record<string, unknown> = {},
) =>
  call(app, o, "POST", `/legal/${v}/reviews`, {
    ...REVIEW,
    termsSha256: (await look(app, o, v)).termsSha256,
    ...over,
  });
const holiday = (app: App, o: Sess, date: string) =>
  call(app, o, "POST", "/holidays", { date, name: "Sample day" });
const confirm = (app: App, o: Sess, year: string, n: number) =>
  call(app, o, "POST", "/holidays/confirm", {
    year,
    count: n,
    source: "Sample government notice",
  });
async function calendar(app: App, o: Sess) {
  for (const y of ["2026", "2027"]) {
    await holiday(app, o, `${y}-12-25`);
    expect((await confirm(app, o, y, 1)).status).toBe(200);
  }
}
const reasons = async (app: App, o: Sess, v: string) =>
  (await look(app, o, v)).blockedBy as string[];

/** From new terms to an open lock, on either database. */
async function life(db: Db) {
  const { app, o, b, id, v } = await setUp(db);
  expect(await reasons(app, o, v)).toEqual([
    "no compliance review recorded",
    "holiday calendar not reviewed",
  ]);
  expect((await review(app, o, v)).data.decision).toBe("APPROVED");
  expect(await reasons(app, o, v)).toEqual(["holiday calendar not reviewed"]);
  await calendar(app, o);
  expect(await reasons(app, o, v)).toEqual([]);
  const offer = await call(app, o, "POST", `/products/${id}/offer`, {
    expectedVersion: 1,
  });
  expect(offer.status).toBe(200);
  const apply = () =>
    call(app, b, "POST", "/applications", {
      productVersionId: v,
      requestedCents: 10_000,
    });
  expect((await apply()).status).toBe(200);

  // a later refusal takes the approval back at once, and both stay on record
  expect((await review(app, o, v, { decision: "REJECTED" })).status).toBe(200);
  expect((await apply()).error?.code).toBe("RELEASE_GATE_CLOSED");
  expect(await look(app, o, v)).toMatchObject({
    state: "REJECTED",
    reviews: [
      { decision: "REJECTED" },
      { decision: "APPROVED", reviewer: "Fake Reviewer" },
    ],
  });
  expect((await review(app, o, v)).status).toBe(200);
  expect(await reasons(app, o, v)).toEqual([]);
  expect(await verifyAuditChain(db)).toMatchObject({ ok: true });
}

describe("recording a legal check", () => {
  it("opens the lock only with an approval, confirmed holidays and the switch (SQLite)", () =>
    life(memoryDb()));

  it("does not open anything while real lending is switched off", async () => {
    const db = memoryDb();
    const { app, o, id, v } = await setUp(db, PROD);
    await review(app, o, v);
    await calendar(app, o);
    expect(await reasons(app, o, v)).toEqual([
      "LIVE_LENDING_ENABLED is not true",
    ]);
    const r = await call(app, o, "POST", `/products/${id}/offer`, {
      expectedVersion: 1,
    });
    expect(r.error?.code).toBe("RELEASE_GATE_CLOSED");
  });

  it("covers one exact version: changed terms wait for a new check", async () => {
    const db = memoryDb();
    const { app, o, id, v } = await setUp(db);
    await review(app, o, v);
    await calendar(app, o);
    const next = await call(app, o, "POST", `/products/${id}/change`, {
      ...TERMS,
      adminFeeCents: 900,
      expectedVersion: 1,
    });
    const v2 = next.data.productVersionId as string;
    expect(await look(app, o, v2)).toMatchObject({
      state: "NONE",
      reviews: [],
    });
    expect(await reasons(app, o, v2)).toContain(
      "no compliance review recorded",
    );
    // the fingerprint of the old terms does not fit the new ones
    const old = (await look(app, o, v)).termsSha256;
    expect((await review(app, o, v2, { termsSha256: old })).error?.code).toBe(
      "TERMS_CHANGED",
    );
    // and the database refuses to lend one version's check to another
    await expect(
      db.run(
        "UPDATE product_versions SET compliance_review_id = (SELECT id FROM compliance_reviews LIMIT 1) WHERE id = ?",
        [v2],
      ),
    ).rejects.toThrow(/not of these terms/);
  });

  it("terms cannot be added to once they were checked", async () => {
    const db = memoryDb();
    const { app, o, v } = await setUp(db);
    await review(app, o, v);
    const fee = await call(app, o, "POST", `/product-versions/${v}/fees`, {
      feeType: "LATE_PAYMENT",
      amountCents: 700,
    });
    expect(fee.error?.code).toBe("TERMS_CHECKED");
    await expect(
      db.run(
        "INSERT INTO fee_definitions(id,product_version_id,fee_type,amount_cents,created_by,created_at) VALUES ('f',?,'LATE_PAYMENT',700,'owner','t')",
        [v],
      ),
    ).rejects.toThrow(/legally checked/);
    await expect(
      db.run(
        "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,rate_bps) VALUES ('r',?,9,9,1)",
        [v],
      ),
    ).rejects.toThrow(/legally checked/);
  });

  it("runs out after its last day", async () => {
    const db = memoryDb();
    const { app, o, v } = await setUp(db);
    await review(app, o, v, { expiryDate: "2026-12-18" });
    expect(await look(app, o, v)).toMatchObject({
      state: "APPROVED",
      endsSoon: true,
    });
    // an approval whose last day has passed, as it will look later on
    await db.run(
      `INSERT INTO compliance_reviews(id,scope,jurisdiction,reviewer,review_date,expiry_date,evidence_sha256,decision,created_at,product_version_id)
       VALUES ('old','x','KI','Fake','2025-12-01','2026-12-16',?,'APPROVED','t',?)`,
      ["b".repeat(64), v],
    );
    await db.run(
      "UPDATE product_versions SET compliance_review_id = 'old' WHERE id = ?",
      [v],
    );
    expect(await look(app, o, v)).toMatchObject({ state: "EXPIRED" });
    expect(await reasons(app, o, v)).toContain("compliance review expired");
  });

  it.each([
    ["decision", { decision: "PENDING" }],
    ["reviewer", { reviewer: " x " }],
    ["reviewer", { reviewer: "Fake\u202eReviewer" }],
    ["reviewerRole", { reviewerRole: "" }],
    ["jurisdiction", { jurisdiction: "" }],
    ["reviewDate", { reviewDate: "2026-12-18" }],
    ["reviewDate", { reviewDate: "2026-02-30" }],
    ["expiryDate", { expiryDate: "2026-12-17" }],
    ["expiryDate", { expiryDate: "2029-01-01" }],
    ["expiryDate", { expiryDate: undefined }],
    ["evidenceSha256", { evidenceSha256: "abc" }],
    ["evidenceName", { evidenceName: "" }],
    ["independent", { independent: "true" }],
  ])("refuses a record with a wrong %s", async (field, over) => {
    const db = memoryDb();
    const { app, o, v } = await setUp(db);
    const r = await review(app, o, v, over);
    expect(r.status).toBe(422);
    expect(Object.keys(r.error?.fieldErrors ?? {})).toEqual([field]);
    expect(await count(db, "SELECT id FROM compliance_reviews")).toBe(0);
  });

  it("is for the lender only, and needs a recent sign-in code", async () => {
    const db = memoryDb();
    const { app, clock, o, b, v } = await setUp(db);
    const { termsSha256 } = await look(app, o, v);
    expect((await call(app, b, "GET", "/legal")).status).toBe(403);
    expect((await call(app, b, "GET", `/legal/${v}`)).status).toBe(403);
    const body = { ...REVIEW, termsSha256 };
    expect(
      (await call(app, b, "POST", `/legal/${v}/reviews`, body)).status,
    ).toBe(403);
    expect((await confirm(app, b, "2026", 1)).status).toBe(403);
    clock.now = "2026-12-17T01:10:00.000Z"; // the sign-in code is 10 minutes old
    expect(
      (await call(app, o, "POST", `/legal/${v}/reviews`, body)).error?.code,
    ).toBe("STEP_UP_REQUIRED");
    expect(await count(db, "SELECT id FROM compliance_reviews")).toBe(0);
  });

  it("in a practice copy it can be tried, but changes nothing", async () => {
    const db = memoryDb();
    const { app, o, v } = await setUp(db, {
      appEnv: "demo",
      liveLendingEnabled: false,
    });
    expect((await review(app, o, v, { decision: "REJECTED" })).status).toBe(
      200,
    );
    expect(await look(app, o, v)).toMatchObject({
      practice: true,
      state: "REJECTED",
      blockedBy: [],
    });
  });
});

describe("confirming the public holidays", () => {
  it("adding a holiday means confirming that year again", async () => {
    const db = memoryDb();
    const { app, o, v } = await setUp(db);
    await review(app, o, v);
    await calendar(app, o);
    await holiday(app, o, "2027-07-12");
    expect(await reasons(app, o, v)).toEqual(["holiday calendar not reviewed"]);
    const { years } = (await call(app, o, "GET", "/legal")).data as {
      years: { year: string; state: string }[];
    };
    expect(years.map((y) => [y.year, y.state])).toEqual([
      ["2026", "CONFIRMED"],
      ["2027", "CHANGED"],
    ]);
    // the page still showed one holiday: look again first
    expect((await confirm(app, o, "2027", 1)).error?.code).toBe(
      "STALE_VERSION",
    );
    expect((await confirm(app, o, "2027", 2)).status).toBe(200);
    expect(await reasons(app, o, v)).toEqual([]);
  });

  it("refuses an empty year and years too far away", async () => {
    const db = memoryDb();
    const { app, o } = await setUp(db);
    expect((await confirm(app, o, "2026", 0)).error?.code).toBe("NO_HOLIDAYS");
    for (const y of ["2025", "2028", "x"])
      expect((await confirm(app, o, y, 1)).error?.code).toBe("VALIDATION");
  });

  it("needs this year, and from 1 December next year too", async () => {
    expect(holidayYears("2026-11-30")).toEqual(["2026"]);
    expect(holidayYears("2026-12-01")).toEqual(["2026", "2027"]);
    const db = memoryDb();
    const { app, o } = await setUp(db);
    await holiday(app, o, "2026-12-25");
    await confirm(app, o, "2026", 1);
    expect(await holidaysConfirmed(db, "2026-11-30")).toBe(true);
    expect(await holidaysConfirmed(db, "2026-12-01")).toBe(false);
    expect(await holidaysConfirmed(db, "2027-01-01")).toBe(false);
  });

  it("a confirmation cannot be edited or removed", async () => {
    const db = memoryDb();
    const { app, o } = await setUp(db);
    await calendar(app, o);
    await expect(
      db.run("UPDATE holiday_confirmations SET holiday_count = 5"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM holiday_confirmations")).rejects.toThrow(
      /immutable/,
    );
  });
});

describe("on the real local D1", () => {
  let d1: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    d1 = await realD1();
  }, 60_000);
  afterAll(() => d1?.dispose());
  it(
    "records checks and confirmations the same way",
    () => life(d1.db),
    60_000,
  );
});
