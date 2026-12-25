import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import type { Db } from "../src/db";
import { verifyAuditChain } from "../src/audit";
import {
  PROD,
  seedShared,
  seedBorrower,
  seedApp,
  fundedLoan,
  count,
  decl,
  writeOff,
  defaultable,
  mkApp,
  sessionFor,
  Sess,
  call,
} from "../../../tests/helpers/lending-fixtures";

describe("draft applications over HTTP", () => {
  const draft = (
    db: Db,
    app: (r: Request) => Promise<Response>,
    s: Sess,
    cents: number,
    over: Record<string, unknown> = {},
  ) =>
    call(app, s, "POST", "/applications", {
      productVersionId: "pv1",
      requestedCents: cents,
      ...over,
    });

  it("creates drafts for borrowers only, within product limits, with the release gate open", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    expect((await draft(db, app, o, 50_000)).error?.code).toBe("FORBIDDEN");
    const ok = await draft(db, app, b1, 50_000);
    expect([ok.status, ok.data.status]).toEqual([200, "DRAFT"]);
    expect((await draft(db, app, b1, 5_000)).error?.code).toBe(
      "AMOUNT_OUT_OF_BOUNDS",
    );
    expect((await draft(db, app, b1, 9_999_999)).error?.code).toBe(
      "AMOUNT_OUT_OF_BOUNDS",
    );
    expect((await draft(db, app, b1, 50_000.5)).status).toBe(422);
    expect(
      (await draft(db, app, b1, 50_000, { productVersionId: "nope" })).status,
    ).toBe(422);
    // a real (non-synthetic, unreviewed) product version is closed: nothing can be applied for
    expect(
      (await draft(db, app, b1, 50_000, { productVersionId: "pv-real" })).error
        ?.code,
    ).toBe("RELEASE_GATE_CLOSED");
    const { app: prod } = mkApp(db, PROD);
    expect(
      (await draft(db, prod, await sessionFor(db, "u1"), 50_000)).error?.code,
    ).toBe("RELEASE_GATE_CLOSED");
    // the borrower id comes from the session, never the body
    await draft(db, app, b1, 20_000, {
      borrowerId: "b-other",
      status: "APPROVED",
    });
    expect(
      (
        await db.all<{ borrower_id: string; status: string }>(
          "SELECT borrower_id, status FROM applications",
        )
      ).every((r) => r.borrower_id === "b1" && r.status === "DRAFT"),
    ).toBe(true);
  });

  it("clientDraftId makes offline retries safe; at most three open drafts; withdraw frees a slot", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    await seedBorrower(db, "2");
    const { app } = mkApp(db);
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");
    const a = await draft(db, app, b1, 50_000, { clientDraftId: "dev-1" });
    const again = await draft(db, app, b1, 50_000, { clientDraftId: "dev-1" }); // new idempotency key, same draft id
    expect(again.data.applicationId).toBe(a.data.applicationId);
    expect(await count(db, "SELECT id FROM applications")).toBe(1);
    expect(
      (await draft(db, app, b1, 60_000, { clientDraftId: "dev-1" })).error
        ?.code,
    ).toBe("DRAFT_ID_CONFLICT");
    await draft(db, app, b1, 20_000);
    await draft(db, app, b1, 30_000);
    expect((await draft(db, app, b1, 40_000)).error?.code).toBe(
      "TOO_MANY_DRAFTS",
    );
    expect((await draft(db, app, b2, 40_000)).status).toBe(200); // limits are per borrower

    const id = a.data.applicationId as string;
    const ver = async () =>
      (await db.first<{ v: number }>(
        "SELECT row_version v FROM applications WHERE id = ?",
        [id],
      ))!.v;
    expect(
      (
        await call(app, b2, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: 99,
        })
      ).error?.code,
    ).toBe("CONFLICT");
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: await ver(),
        })
      ).data,
    ).toMatchObject({ status: "WITHDRAWN" });
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: await ver(),
        })
      ).error?.code,
    ).toBe("BAD_STATE");
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/submit`, {
          expectedVersion: await ver(),
        })
      ).error?.code,
    ).toBe("BAD_STATE");
    expect((await draft(db, app, b1, 40_000)).status).toBe(200); // slot freed
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("an approved application cannot be withdrawn; draft -> submit -> approve works end to end", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const id = (await draft(db, app, b1, 50_000)).data.applicationId as string;
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/submit`, {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    const ap = await call(app, o, "POST", `/applications/${id}/approve`, {
      approvedCents: 50_000,
      expectedVersion: 2,
      reason: "meets checklist",
    });
    expect(ap.status).toBe(200);
    expect(
      (
        await call(app, b1, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: 3,
        })
      ).error?.code,
    ).toBe("BAD_STATE");
    expect(
      (await call(app, b1, "GET", `/applications/${id}`)).data,
    ).toMatchObject({ status: "APPROVED", loanId: ap.data.loanId });
  });
});

describe("read routes over HTTP", () => {
  it("product versions: borrowers see only open ones; owners see all with flags", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const { app } = mkApp(db);
    const bv = (await call(app, b1, "GET", "/product-versions")).data as {
      id: string;
    }[];
    expect(bv.map((p) => p.id)).toEqual(["pv1"]);
    const ov = (await call(app, o, "GET", "/product-versions")).data as {
      id: string;
      available: boolean;
      synthetic?: boolean;
    }[];
    expect(ov.map((p) => [p.id, p.available])).toEqual([
      ["pv1", true],
      ["pv-real", false],
    ]);
    expect(ov[0]!.synthetic).toBe(true);
    // the borrower sees what the loan costs before applying, but nothing about the safety lock
    expect(bv[0]).toMatchObject({
      bands: [{ rateBps: 1250 }, { rateBps: 500 }],
      graceDays: 3,
      fees: [],
    });
    expect(JSON.stringify(bv)).not.toMatch(/synthetic"|blockedBy|review/i);
    const { app: prod } = mkApp(db, PROD);
    expect(
      (await call(prod, await sessionFor(db, "u1"), "GET", "/product-versions"))
        .data,
    ).toEqual([]);
    expect((await call(app, null, "GET", "/product-versions")).status).toBe(
      401,
    );
  });

  it("applications and loans: scoped lists, filters, pagination, 404 for other people's records", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await fundedLoan(db, "2");
    await seedApp(db, "1", 20_000, "DRAFT", "pv1", "app-extra");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");

    const mine = (await call(app, b1, "GET", "/applications")).data;
    expect(mine.items).toHaveLength(2);
    expect(JSON.stringify(mine)).not.toContain("Fake Person"); // borrowers do not get the owner-only fields
    const all = (await call(app, o, "GET", "/applications")).data;
    expect(all.items).toHaveLength(3);
    expect(all.items[0]).toHaveProperty("borrowerName");
    expect(
      (await call(app, o, "GET", "/applications?status=DRAFT")).data.items,
    ).toHaveLength(1);
    const p1 = (await call(app, o, "GET", "/applications?limit=2")).data;
    expect([p1.items.length, p1.nextCursor !== null]).toEqual([2, true]);
    const p2 = (
      await call(app, o, "GET", `/applications?limit=2&cursor=${p1.nextCursor}`)
    ).data;
    expect([p2.items.length, p2.nextCursor]).toEqual([1, null]);
    expect(
      new Set([...p1.items, ...p2.items].map((x: { id: string }) => x.id)).size,
    ).toBe(3);
    for (const bad of [
      "limit=0",
      "limit=500",
      "limit=x",
      "cursor=-1",
      "cursor=abc",
    ])
      expect((await call(app, o, "GET", `/applications?${bad}`)).status).toBe(
        422,
      );

    const ls = (await call(app, b1, "GET", "/loans")).data;
    expect(ls.items.map((l: { id: string }) => l.id)).toEqual([loanId]);
    expect((await call(app, o, "GET", "/loans")).data.items).toHaveLength(2);
    expect(
      (await call(app, o, "GET", "/loans?lifecycle=CLOSED")).data.items,
    ).toHaveLength(0);
    expect(
      (await call(app, o, "GET", "/loans?lifecycle=ACTIVE")).data.items,
    ).toHaveLength(2);
    expect((await call(app, o, "GET", "/applications/nope")).status).toBe(404);
    const other = (await call(app, o, "GET", "/applications")).data.items.find(
      (x: { loanId: string | null }) => x.loanId && x.loanId !== loanId,
    );
    expect(
      (await call(app, b1, "GET", `/applications/${other.id}`)).status,
    ).toBe(404);
    expect((await call(app, b1, "GET", `/loans/${other.loanId}`)).status).toBe(
      404,
    );
    expect((await call(app, null, "GET", "/loans")).status).toBe(401);
    expect((await call(app, o, "POST", "/loans", {})).status).toBe(404); // no such write route
  });

  it("loan detail shows derived balances; write-off details are owner-only; agreement terms are scoped", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    await seedBorrower(db, "2");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");
    const d = (await call(app, b1, "GET", `/loans/${loanId}`)).data;
    expect(d).toMatchObject({
      lifecycleStatus: "ACTIVE",
      creditStatus: "CURRENT",
      balances: {
        principalCents: 100_000,
        interestDueCents: 7_500,
        feesDueCents: 1_000,
        excessCreditCents: 0,
      },
      disbursedCents: 100_000,
      pendingTranches: 0,
      agreement: { status: "ACCEPTED" },
    });
    expect(d).not.toHaveProperty("borrowerName");
    expect((await call(app, b2, "GET", `/loans/${loanId}`)).status).toBe(404);

    const ag = await call(app, b1, "GET", `/agreements/${d.agreement.id}`);
    expect(ag.data).toMatchObject({ status: "ACCEPTED", version: 1 });
    expect(ag.data.acceptedAt).not.toBeNull();
    expect(ag.data.sha256).toHaveLength(64);
    expect(typeof ag.data.terms).toBe("object");
    expect(
      (await call(app, b2, "GET", `/agreements/${d.agreement.id}`)).status,
    ).toBe(404);
    expect(
      (await call(app, o, "GET", `/agreements/${d.agreement.id}`)).status,
    ).toBe(200);

    await decl(db, loanId);
    await writeOff(db, loanId);
    const after = (await call(app, o, "GET", `/loans/${loanId}`)).data;
    expect(after).toMatchObject({
      creditStatus: "WRITTEN_OFF",
      closureStatus: "WRITTEN_OFF_NOT_RELEASED",
      balances: { principalCents: 0, interestDueCents: 0, feesDueCents: 0 },
      writtenOff: {
        principalCents: 100_000,
        interestCents: 7_500,
        feeCents: 1_000,
      },
    });
    expect(
      (await call(app, b1, "GET", `/loans/${loanId}`)).data,
    ).not.toHaveProperty("writtenOff");
  });
});

describe("draft and reads on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("draft, list, detail and withdraw through the router", async () => {
    const db = ctx.db;
    await seedBorrower(db, "1");
    const { app } = mkApp(db);
    const b = await sessionFor(db, "u1");
    const o = await sessionFor(db, "owner");
    const r = await call(app, b, "POST", "/applications", {
      productVersionId: "pv1",
      requestedCents: 50_000,
      clientDraftId: "d1",
    });
    expect(r.status).toBe(200);
    const id = r.data.applicationId as string;
    expect(
      (await call(app, o, "GET", "/applications")).data.items[0],
    ).toMatchObject({ id, status: "DRAFT" });
    expect(
      (
        await call(app, b, "POST", `/applications/${id}/withdraw`, {
          expectedVersion: 1,
        })
      ).data,
    ).toMatchObject({ status: "WITHDRAWN" });
    expect((await call(app, b, "GET", `/applications/${id}`)).data.status).toBe(
      "WITHDRAWN",
    );
  }, 120_000);
});
