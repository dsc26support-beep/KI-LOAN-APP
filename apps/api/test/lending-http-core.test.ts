import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import {
  DEMO,
  PROD,
  seedShared,
  seedBorrower,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
  loanVersion,
  FEE_CENTS,
  feeLoan,
  claimVer,
  defaultable,
  mkApp,
  sessionFor,
  call,
  payBody,
} from "../../../tests/helpers/lending-fixtures";

describe("lending HTTP routes: access control", () => {
  it("deny by default: no session, no MFA, no CSRF, bad origin, wrong role, unknown route", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    const { app } = mkApp(db);
    const ownerS = await sessionFor(db, "owner");
    const noMfa = await sessionFor(db, "owner", false);
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");
    const quote = `/loans/${loanId}/quote`;

    expect((await call(app, null, "GET", quote)).status).toBe(401);
    expect((await call(app, noMfa, "GET", quote)).status).toBe(403);
    expect((await call(app, ownerS, "GET", quote)).status).toBe(200);
    expect((await call(app, b1, "GET", quote)).status).toBe(200); // own loan
    expect((await call(app, b2, "GET", quote)).status).toBe(404); // someone else's loan is invisible
    // CSRF and Origin on writes
    const pay = `/loans/${loanId}/payments`;
    expect(
      (
        await call(app, ownerS, "POST", pay, payBody(1_000, "H-1"), {
          csrf: false,
        })
      ).error?.code,
    ).toBe("CSRF");
    expect(
      (
        await call(app, ownerS, "POST", pay, payBody(1_000, "H-1"), {
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    // roles: borrowers cannot reach owner routes; owners cannot submit borrower claims
    expect(
      (await call(app, b1, "POST", pay, payBody(1_000, "H-2"))).error?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, b1, "POST", `/loans/${loanId}/write-off`, {})).error
        ?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, b1, "GET", `/loans/${loanId}/status-history`)).error
        ?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, ownerS, "POST", `/loans/${loanId}/payment-claims`, {}))
        .error?.code,
    ).toBe("FORBIDDEN");
    // unknown routes and methods are 404, odd ids never match
    expect(
      (await call(app, ownerS, "GET", `/loans/${loanId}/nope`)).status,
    ).toBe(404);
    expect(
      (await call(app, ownerS, "POST", `/loans/${loanId}/quote`, {})).status,
    ).toBe(404);
    expect((await call(app, ownerS, "GET", "/loans/a%20b/quote")).status).toBe(
      404,
    );
    expect((await call(app, ownerS, "GET", "/loans/x/y/quote")).status).toBe(
      404,
    );
    expect(await count(db, "SELECT id FROM payments")).toBe(0);
  });

  it("owner writes need RECENT MFA (step-up); reads do not", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const { app, clock } = mkApp(db);
    const ownerS = await sessionFor(db, "owner");
    clock.now = "2026-12-17T01:10:00.000Z"; // 10 minutes later: session alive, step-up window (5 min) over
    expect(
      (await call(app, ownerS, "GET", `/loans/${loanId}/quote`)).status,
    ).toBe(200);
    const r = await call(
      app,
      ownerS,
      "POST",
      `/loans/${loanId}/payments`,
      payBody(1_000, "SU-1"),
    );
    expect([r.status, r.error?.code]).toEqual([403, "STEP_UP_REQUIRED"]);
    expect(await count(db, "SELECT id FROM payments")).toBe(0);
  });

  it("the release gate comes from server config only: production or missing config keeps fees and interest closed", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    const body = {
      feeType: "LATE_PAYMENT",
      periodKey: "P-1",
      reason: "missed due date",
    };
    for (const env of [PROD, null]) {
      const { app } = mkApp(db, env);
      const o = await sessionFor(db, "owner");
      const r = await call(app, o, "POST", `/loans/${loanId}/fees`, body);
      expect([r.status, r.error?.code]).toEqual([422, "RELEASE_GATE_CLOSED"]);
    }
    // a client-supplied "env" in the body changes nothing
    const { app } = mkApp(db, PROD);
    const o = await sessionFor(db, "owner");
    const r = await call(app, o, "POST", `/loans/${loanId}/fees`, {
      ...body,
      env: DEMO,
      liveLendingEnabled: true,
    });
    expect(r.error?.code).toBe("RELEASE_GATE_CLOSED");
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(0);
  });
});

describe("lending HTTP routes: requests", () => {
  it("POST needs an Idempotency-Key; replay returns the first outcome once; a different body on the same key conflicts", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const pay = `/loans/${loanId}/payments`;
    expect(
      (await call(app, o, "POST", pay, payBody(5_000, "I-1"), { key: null }))
        .error?.code,
    ).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(
      (await call(app, o, "POST", pay, payBody(5_000, "I-1"), { key: "short" }))
        .error?.code,
    ).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const a = await call(app, o, "POST", pay, payBody(5_000, "I-1"), {
      key: "same-key-0001",
    });
    const b = await call(app, o, "POST", pay, payBody(5_000, "I-1"), {
      key: "same-key-0001",
    });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.data).toEqual(a.data);
    expect(await count(db, "SELECT id FROM payments")).toBe(1);
    const c = await call(app, o, "POST", pay, payBody(6_000, "I-2"), {
      key: "same-key-0001",
    });
    expect([c.status, c.error?.code]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    await balanced(db);
  });

  it("validates and whitelists bodies: wrong types, malformed JSON, wrong content type; the path decides the loan", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const { loanId: other } = await fundedLoan(db, "2");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const pay = `/loans/${loanId}/payments`;
    const s = await call(app, o, "POST", pay, {
      ...payBody(5_000, "V-1"),
      amountCents: "5000",
    });
    expect([s.status, s.error?.fieldErrors]).toEqual([
      422,
      { amountCents: "invalid" },
    ]);
    expect(
      (
        await call(app, o, "POST", pay, {
          ...payBody(5_000, "V-1"),
          amountCents: 50.5,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", pay, {
          ...payBody(5_000, "V-1"),
          method: "CASH",
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(app, o, "POST", pay, null, { raw: "{not json" })).status,
    ).toBe(400);
    // mass assignment: a loanId / status / journal field in the body is ignored; the PATH loan is credited
    const ok = await call(app, o, "POST", pay, {
      ...payBody(5_000, "V-2"),
      loanId: other,
      status: "REVERSED",
      journal_id: "x",
    });
    expect(ok.status).toBe(200);
    expect(
      (await db.first<{ loan_id: string; status: string }>(
        "SELECT loan_id, status FROM payments",
      ))!,
    ).toEqual({ loan_id: loanId, status: "VERIFIED" });
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("lending HTTP routes: end to end", () => {
  it("borrower claim -> owner correction -> payment, quote, fees, schedule; every response is scoped to who is asking", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await seedBorrower(db, "2");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");

    const claim = await call(
      app,
      b1,
      "POST",
      `/loans/${loanId}/payment-claims`,
      {
        amountCents: 4_000,
        transferDate: "2026-12-17",
        provider: "MWALLET",
        accountId: "fa1",
        reference: "HTTP-CLAIM-1",
        evidenceId: await seedAttachment(db, "u1"),
      },
    );
    expect(claim.status).toBe(200);
    const claimId = claim.data.claimId as string;
    expect((await call(app, b2, "GET", `/loans/${loanId}/claims`)).status).toBe(
      404,
    );
    const listed = await call(app, b1, "GET", `/loans/${loanId}/claims`);
    expect(listed.data).toHaveLength(1);

    const fix = await call(
      app,
      o,
      "POST",
      `/payment-claims/${claimId}/request-correction`,
      {
        expectedVersion: await claimVer(db, claimId),
        reason: "reference does not match the wallet statement",
        fields: ["reference"],
      },
    );
    expect(fix.status).toBe(200);
    expect(
      (
        await call(
          app,
          o,
          "POST",
          `/payment-claims/${claimId}/request-correction`,
          {
            expectedVersion: 1,
            reason: "again please",
            fields: [],
          },
        )
      ).status,
    ).toBe(422);

    const pay = await call(
      app,
      o,
      "POST",
      `/loans/${loanId}/payments`,
      payBody(20_000, "HTTP-PAY-1"),
    );
    expect(pay.status).toBe(200);
    const receipt = await call(
      app,
      b1,
      "GET",
      `/payments/${pay.data.paymentId}/receipt`,
    );
    expect(receipt.status).toBe(200);
    expect(
      (await call(app, b2, "GET", `/payments/${pay.data.paymentId}/receipt`))
        .status,
    ).toBe(404);

    const fee = await call(app, o, "POST", `/loans/${loanId}/fees`, {
      feeType: "LATE_PAYMENT",
      periodKey: "HTTP-P1",
      reason: "missed due date",
    });
    expect(fee.status).toBe(200);
    const q = await call(app, b1, "GET", `/loans/${loanId}/quote`);
    expect(q.data).toMatchObject({
      feesDueCents: FEE_CENTS,
      principalCents: 100_000 - 7_500,
    });

    const sch = await call(app, o, "POST", `/loans/${loanId}/schedule`, {
      kind: "EQUAL_PRINCIPAL",
      count: 3,
    });
    expect(sch.status).toBe(200);
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/schedule`, {
          kind: "WEIRD",
        })
      ).status,
    ).toBe(422);
    const view = await call(
      app,
      b1,
      "GET",
      `/loans/${loanId}/schedule?asOf=2026-12-17`,
    );
    expect(view.data.instalments).toHaveLength(3);
    expect(
      (await call(app, b2, "GET", `/loans/${loanId}/schedule`)).status,
    ).toBe(404);
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/schedule/cancel`, {
          reason: "rebuild",
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(app, b1, "GET", `/loans/${loanId}/schedule`)).data,
    ).toBeNull();

    // domain errors keep their codes and statuses through the router
    const dup = await call(
      app,
      o,
      "POST",
      `/loans/${loanId}/payments`,
      payBody(1_000, "HTTP-PAY-1"),
    );
    expect(dup.status).toBe(409);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("default -> write-off -> recovery -> release over HTTP, with history readable by the owner only", async () => {
    const db = memoryDb();
    await seedShared(db);
    const loanId = await defaultable(db);
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const v = () => loanVersion(db, loanId);
    const reason = "borrower uncontactable for ninety days";

    const stale = await call(app, o, "POST", `/loans/${loanId}/default`, {
      basis: "OWNER_DETERMINATION",
      reason,
      expectedVersion: 999,
    });
    expect(stale.error?.code).toBe("STALE_VERSION");
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/default`, {
          basis: "SOMETHING",
          reason,
          expectedVersion: await v(),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/default`, {
          basis: "OWNER_DETERMINATION",
          reason,
          expectedVersion: await v(),
        })
      ).data,
    ).toMatchObject({ creditStatus: "DEFAULT_DECLARED" });
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/recovery/start`, {
          reason: "collection started",
          expectedVersion: await v(),
        })
      ).status,
    ).toBe(200);
    const wo = await call(app, o, "POST", `/loans/${loanId}/write-off`, {
      reason: "uncollectable after recovery",
      expectedVersion: await v(),
    });
    expect(wo.data).toMatchObject({
      principalCents: 100_000,
      interestCents: 7_500,
      feeCents: 1_000,
    });
    const rec = await call(app, o, "POST", `/loans/${loanId}/recoveries`, {
      amountCents: 10_000,
      receivedDate: "2026-12-17",
      accountId: "fa1",
      provider: "MWALLET",
      reference: "HTTP-REC-1",
      evidenceId: await seedAttachment(db, "owner"),
    });
    expect(rec.data).toMatchObject({ recoveredCents: 10_000 });
    expect(
      (
        await call(app, o, "POST", `/loans/${loanId}/debt-release`, {
          reason: "forgiven after review",
          expectedVersion: await v(),
        })
      ).data,
    ).toMatchObject({ closureStatus: "DEBT_RELEASED" });

    const hist = await call(app, o, "GET", `/loans/${loanId}/status-history`);
    expect(
      (hist.data as { to_status: string }[]).map((h) => h.to_status),
    ).toEqual(["DEFAULT_DECLARED", "RECOVERY", "WRITTEN_OFF"]);
    expect(
      (await call(app, b1, "GET", `/loans/${loanId}/status-history`)).status,
    ).toBe(403);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});

describe("lending HTTP routes on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("owner payment and borrower quote through the router", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b = await sessionFor(db, "u1");
    expect(
      (
        await call(
          app,
          o,
          "POST",
          `/loans/${loanId}/payments`,
          payBody(5_000, "D1-HTTP-1"),
        )
      ).status,
    ).toBe(200);
    const q = await call(app, b, "GET", `/loans/${loanId}/quote`);
    expect(q.data).toMatchObject({ principalCents: 100_000 });
    expect(
      (
        await call(
          app,
          b,
          "POST",
          `/loans/${loanId}/payments`,
          payBody(1, "D1-HTTP-2"),
        )
      ).status,
    ).toBe(403);
    await balanced(db);
  }, 120_000);
});
