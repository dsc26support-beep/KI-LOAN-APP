import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import type { Db } from "../src/db";
import { verifyAuditChain } from "../src/audit";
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

const TERMS = {
  name: "School fees loan",
  minCents: 5_000,
  maxCents: 40_000,
  graceDays: 2,
  bands: [
    { startFortnight: 1, rateBps: 400 },
    { startFortnight: 3, rateBps: 250 },
  ],
  adminFeeCents: 500,
};
type App = (r: Request) => Promise<Response>;

async function setUp(db: Db, env?: typeof PROD) {
  await seedShared(db);
  await seedBorrower(db, "1");
  const { app } = env ? mkApp(db, env) : mkApp(db);
  return {
    app,
    o: await sessionFor(db, "owner"),
    b: await sessionFor(db, "u1"),
  };
}
const add = async (app: App, o: Sess, over: Record<string, unknown> = {}) =>
  call(app, o, "POST", "/products", { ...TERMS, ...over });
const catalogue = async (app: App, s: Sess) =>
  (await call(app, s, "GET", "/product-versions")).data as {
    id: string;
    name: string;
  }[];
const view = async (app: App, o: Sess, id: string) =>
  (await call(app, o, "GET", `/products/${id}`)).data;

/** The whole life of a product, on either database. */
async function life(db: Db) {
  const { app, o, b } = await setUp(db);
  const made = await add(app, o);
  expect(made.status).toBe(200);
  const id = made.data.productId as string;
  const v1 = made.data.productVersionId as string;
  const p = await view(app, o, id);
  expect(p).toMatchObject({
    name: "School fees loan",
    status: "DRAFT",
    version: 1,
    termsVersion: 1,
    allowed: true,
    needsReview: false,
    bands: [
      { startFortnight: 1, endFortnight: 2, rateBps: 400 },
      { startFortnight: 3, endFortnight: null, rateBps: 250 },
    ],
    fees: [{ feeType: "ADMIN", amountCents: 500 }],
  });

  // prepared, not offered: borrowers neither see it nor can apply by guessing its id
  const apply = (versionId: string) =>
    call(app, b, "POST", "/applications", {
      productVersionId: versionId,
      requestedCents: 10_000,
    });
  expect((await catalogue(app, b)).map((x) => x.id)).toEqual(["pv1"]);
  expect((await apply(v1)).error?.code).toBe("PRODUCT_CHANGED");

  const offer = await call(app, o, "POST", `/products/${id}/offer`, {
    expectedVersion: 1,
  });
  expect(offer.data.status).toBe("ACTIVE");
  expect((await catalogue(app, b)).map((x) => x.id)).toEqual(["pv1", v1]);
  const early = await apply(v1);
  const sent = await apply(v1);
  expect([early.status, sent.status]).toEqual([200, 200]);
  const submit = (appId: unknown) =>
    call(app, b, "POST", `/applications/${appId}/submit`, {
      expectedVersion: 1,
    });
  expect((await submit(sent.data.applicationId)).status).toBe(200);

  // new terms make a second version; the application already sent keeps the first
  const change = await call(app, o, "POST", `/products/${id}/change`, {
    ...TERMS,
    maxCents: 60_000,
    adminFeeCents: null,
    lateFeeCents: 700,
    expectedVersion: 2,
  });
  expect(change.data).toMatchObject({ termsVersion: 2 });
  const v2 = change.data.productVersionId as string;
  expect((await catalogue(app, b)).map((x) => x.id)).toEqual(["pv1", v2]);
  const kept = await call(
    app,
    b,
    "GET",
    `/applications/${sent.data.applicationId}`,
  );
  expect(kept.data.product).toMatchObject({
    maxCents: 40_000,
    fees: [{ feeType: "ADMIN", amountCents: 500 }],
    current: false,
  });
  // an unsent one must be started again
  expect((await submit(early.data.applicationId)).error?.code).toBe(
    "PRODUCT_CHANGED",
  );
  expect((await apply(v1)).error?.code).toBe("PRODUCT_CHANGED");

  // the application sent before can still be approved, on its own terms
  const ok = await call(
    app,
    o,
    "POST",
    `/applications/${sent.data.applicationId}/approve`,
    { approvedCents: 10_000, expectedVersion: 2, reason: "meets checklist" },
  );
  expect(ok.status).toBe(200);
  const ag = await call(
    app,
    o,
    "POST",
    `/loans/${ok.data.loanId}/agreement`,
    {},
  );
  expect(ag.status).toBe(200);
  const terms = (await db.first<{ t: string }>(
    "SELECT canonical_terms_json AS t FROM agreements",
  ))!.t;
  expect(JSON.parse(terms)).toMatchObject({
    graceDays: 2,
    fees: [{ feeType: "ADMIN", amountCents: 500 }],
  });

  // a new name alone makes no new version of the terms
  const rename = await call(app, o, "POST", `/products/${id}/change`, {
    ...TERMS,
    name: "School loan",
    maxCents: 60_000,
    adminFeeCents: undefined,
    lateFeeCents: 700,
    expectedVersion: 3,
  });
  expect(rename.data).toMatchObject({ termsVersion: 2, productVersionId: v2 });

  const stop = await call(app, o, "POST", `/products/${id}/stop`, {
    expectedVersion: 4,
  });
  expect(stop.data.status).toBe("RETIRED");
  expect((await catalogue(app, b)).map((x) => x.id)).toEqual(["pv1"]);
  expect((await apply(v2)).error?.code).toBe("PRODUCT_CHANGED");
  const end = await view(app, o, id);
  expect(
    (end.history as { termsVersion: number; applications: number }[]).map(
      (h) => [h.termsVersion, h.applications],
    ),
  ).toEqual([
    [2, 0],
    [1, 1],
  ]);
  expect((await verifyAuditChain(db)).ok).toBe(true);
}

describe("the lender's loan products", () => {
  it("add, offer, apply, change, stop", async () => life(memoryDb()));

  it("is for the lender only, with a recent authenticator code to change anything", async () => {
    const db = memoryDb();
    const { app, o, b } = await setUp(db);
    const weak = await sessionFor(db, "owner", false);
    for (const [path, body] of [
      ["/products", TERMS],
      ["/products/p1/change", { ...TERMS, expectedVersion: 1 }],
      ["/products/p1/offer", { expectedVersion: 1 }],
      ["/products/p1/stop", { expectedVersion: 1 }],
    ] as const) {
      expect((await call(app, b, "POST", path, body)).status, path).toBe(403);
      expect((await call(app, null, "POST", path, body)).status).toBe(401);
      expect([401, 403]).toContain(
        (await call(app, weak, "POST", path, body)).status,
      );
    }
    expect((await call(app, b, "GET", "/products")).status).toBe(403);
    expect((await call(app, b, "GET", "/products/p1")).status).toBe(403);
    expect((await call(app, o, "GET", "/products/none")).status).toBe(404);
    expect(
      (
        await call(app, o, "POST", "/products/none/stop", {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(404);
    expect(await count(db, "SELECT id FROM products")).toBe(2);
    expect(await count(db, "SELECT id FROM product_versions")).toBe(2);
  });

  it("refuses terms that make no sense and says which box is wrong", async () => {
    const db = memoryDb();
    const { app, o } = await setUp(db);
    const one = (rateBps: unknown, startFortnight: unknown = 1) => ({
      bands: [{ startFortnight, rateBps }],
    });
    const cases: [Record<string, unknown>, string][] = [
      [{ name: "ab" }, "name"],
      [{ name: "x".repeat(61) }, "name"],
      [{ name: "Loan\u202eevil" }, "name"],
      [{ name: "synthetic FIXTURE" }, "name"],
      [{ minCents: 99 }, "minCents"],
      [{ minCents: "5000" }, "minCents"],
      [{ minCents: 5_000.5 }, "minCents"],
      [{ maxCents: 4_999 }, "maxCents"],
      [{ maxCents: 100_000_001 }, "maxCents"],
      [{ graceDays: -1 }, "graceDays"],
      [{ graceDays: 31 }, "graceDays"],
      [{ bands: [] }, "bands"],
      [{ bands: undefined }, "bands"],
      [{ bands: [null] }, "bands"],
      [one(-1), "bands"],
      [one(5_001), "bands"],
      [one("400"), "bands"],
      [one(400, 2), "bands"],
      [
        {
          bands: [1, 3, 3].map((startFortnight) => ({
            startFortnight,
            rateBps: 1,
          })),
        },
        "bands",
      ],
      [
        {
          bands: [1, 2, 3, 4, 5, 6, 7].map((startFortnight) => ({
            startFortnight,
            rateBps: 1,
          })),
        },
        "bands",
      ],
      [{ adminFeeCents: 0 }, "adminFeeCents"],
      [{ lateFeeCents: 5_001 }, "lateFeeCents"],
    ];
    for (const [over, field] of cases) {
      const r = await add(app, o, over);
      expect(r.status, JSON.stringify(over)).toBe(422);
      expect(JSON.stringify(r.error), JSON.stringify(over)).toContain(field);
    }
    expect(await count(db, "SELECT id FROM products")).toBe(2);
  });

  it("old pages, repeats and empty changes do no harm", async () => {
    const db = memoryDb();
    const { app, o } = await setUp(db);
    const first = await call(app, o, "POST", "/products", TERMS, {
      key: "same-key-0001",
    });
    const again = await call(app, o, "POST", "/products", TERMS, {
      key: "same-key-0001",
    });
    expect(again.data).toEqual(first.data);
    expect(await count(db, "SELECT id FROM products")).toBe(3);
    const id = first.data.productId as string;
    const post = (path: string, body: unknown) =>
      call(app, o, "POST", `/products/${id}/${path}`, body);
    expect(
      (await post("change", { ...TERMS, expectedVersion: 1 })).error?.code,
    ).toBe("NOTHING_CHANGED");
    expect(
      (await post("change", { ...TERMS, graceDays: 5, expectedVersion: 9 }))
        .error?.code,
    ).toBe("STALE_VERSION");
    expect((await post("change", { ...TERMS, graceDays: 5 })).error?.code).toBe(
      "STALE_VERSION",
    );
    expect((await post("stop", { expectedVersion: 1 })).error?.code).toBe(
      "BAD_STATE",
    );
    expect((await post("offer", { expectedVersion: 1 })).status).toBe(200);
    expect((await post("offer", { expectedVersion: 2 })).error?.code).toBe(
      "BAD_STATE",
    );
  });

  it("the client cannot mark terms as checked or made up", async () => {
    const db = memoryDb();
    const { app, o } = await setUp(db);
    const r = await add(app, o, {
      synthetic: false,
      compliance_review_id: "x",
      active: 1,
      status: "ACTIVE",
    });
    expect(
      await db.first(
        "SELECT v.synthetic, v.active, v.compliance_review_id AS c, p.status FROM product_versions v JOIN products p ON p.id = v.product_id WHERE v.id = ?",
        [r.data.productVersionId as string],
      ),
    ).toEqual({ synthetic: 1, active: 0, c: null, status: "DRAFT" });
  });
});

describe("the safety lock on rates and fees", () => {
  for (const live of [false, true])
    it(`outside demo and test, new rates can be written down but not offered (live lending ${live ? "on" : "off"})`, async () => {
      const db = memoryDb();
      const { app, o, b } = await setUp(db, {
        ...PROD,
        liveLendingEnabled: live,
      });
      const made = await add(app, o);
      expect(made.status).toBe(200);
      const id = made.data.productId as string;
      const p = await view(app, o, id);
      expect(p).toMatchObject({ allowed: false, needsReview: true });
      expect(p.blockedBy).toContain("no compliance review recorded");
      const offer = await call(app, o, "POST", `/products/${id}/offer`, {
        expectedVersion: 1,
      });
      expect(offer.error?.code).toBe("RELEASE_GATE_CLOSED");

      // even if the row were switched on by hand, the lock is asked again at every step
      await db.run("UPDATE products SET status = 'ACTIVE' WHERE id = ?", [id]);
      expect(await catalogue(app, b)).toEqual([]);
      const r = await call(app, b, "POST", "/applications", {
        productVersionId: made.data.productVersionId,
        requestedCents: 10_000,
      });
      expect(r.error?.code).toBe("RELEASE_GATE_CLOSED");
    });

  it("checked terms are open until they are changed, and then wait for a new check", async () => {
    const db = memoryDb();
    const { app, o, b } = await setUp(db, {
      ...PROD,
      liveLendingEnabled: true,
    });
    const made = await add(app, o);
    const id = made.data.productId as string;
    await db.run(
      "INSERT INTO compliance_reviews(id,scope,jurisdiction,reviewer,review_date,expiry_date,evidence_sha256,decision,created_at,product_version_id) VALUES ('cr','rates','KI','Fake Reviewer','2026-12-01','2027-12-01',?,'APPROVED','t',?)",
      ["a".repeat(64), made.data.productVersionId as string],
    );
    await db.run(
      "UPDATE product_versions SET compliance_review_id = 'cr' WHERE id = ?",
      [made.data.productVersionId as string],
    );
    for (const y of ["2026", "2027"]) {
      await db.run(
        "INSERT INTO holidays(date,name,created_by,created_at) VALUES (?,'Sample day','owner','t')",
        [`${y}-12-25`],
      );
      await db.run(
        "INSERT INTO holiday_confirmations(id,year,holiday_count,source,confirmed_by,created_at) VALUES (?,?,1,'Sample notice','owner','t')",
        [y, y],
      );
    }
    expect(
      (
        await call(app, o, "POST", `/products/${id}/offer`, {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    expect(await catalogue(app, b)).toHaveLength(1);
    await call(app, o, "POST", `/products/${id}/change`, {
      ...TERMS,
      bands: [{ startFortnight: 1, rateBps: 900 }],
      expectedVersion: 2,
    });
    expect(await catalogue(app, b)).toEqual([]);
    expect(await view(app, o, id)).toMatchObject({
      status: "ACTIVE",
      allowed: false,
    });
  });

  it("the database itself keeps terms as they were", async () => {
    const db = memoryDb();
    await setUp(db);
    for (const sql of [
      "UPDATE product_versions SET max_cents = 1000000 WHERE id = 'pv1'",
      "UPDATE product_versions SET synthetic = 0 WHERE id = 'pv1'",
      "UPDATE rate_bands SET rate_bps = 1 WHERE id = 'rb1'",
      "DELETE FROM rate_bands WHERE id = 'rb1'",
      "DELETE FROM product_versions WHERE id = 'pv1'",
      "DELETE FROM products WHERE id = 'p1'",
    ])
      await expect(db.run(sql), sql).rejects.toThrow();
    await db.run(
      "INSERT INTO applications(id,borrower_id,product_version_id,requested_cents,status,created_at,updated_at) VALUES ('a','b1','pv1',20000,'DRAFT','t','t')",
    );
    await expect(
      db.run(
        "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,rate_bps) VALUES ('rb9','pv1',9,90,1)",
      ),
    ).rejects.toThrow(/in use/);
  });
});

describe("loan products on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("add, offer, apply, change, stop", async () => life(ctx.db), 60_000);
});
