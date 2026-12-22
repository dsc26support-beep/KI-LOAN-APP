import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import {
  askFix,
  call,
  claimAndVerify,
  fundedLoan,
  mkApp,
  seedApp,
  seedBorrower,
  seedShared,
  sessionFor,
  submitClaim,
} from "../../../tests/helpers/lending-fixtures";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const db = memoryDb();
  await seedShared(db);
  const { app, clock } = mkApp(db);
  return { db, app, clock, owner: await sessionFor(db, "owner") };
}

describe("borrower profile and payment accounts", () => {
  it("shows a borrower only their own masked profile and never account balances", async () => {
    const { db, app, owner } = await setup();
    await seedBorrower(db, "1");
    const b1 = await sessionFor(db, "u1");
    const p = (await call(app, b1, "GET", "/profile")).data as Any;
    expect(p).toEqual({
      publicId: "BRW-1",
      fullName: "Fake Person",
      phoneMasked: "•••• 001",
      verificationStatus: "VERIFIED",
    });
    const a = (await call(app, b1, "GET", "/payment-accounts")).data as Any;
    expect(a.accounts).toEqual([
      { id: "fa1", label: "Test mobile wallet", accountType: "MOBILE" },
    ]);
    // owner has no borrower profile; anonymous gets nothing
    expect((await call(app, owner, "GET", "/profile")).status).toBe(403);
    expect((await call(app, null, "GET", "/profile")).status).toBe(401);
    expect((await call(app, null, "GET", "/payment-accounts")).status).toBe(
      401,
    );
  });
});

describe("loan activity", () => {
  it("lists transfers and payments; another borrower gets 404 and references are masked for borrowers", async () => {
    const { db, app, owner } = await setup();
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    await claimAndVerify(db, "1", loanId, 30_000, "2026-12-17", "RCV-12345");
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");
    const path = `/loans/${loanId}/activity`;
    const mine = (await call(app, b1, "GET", path)).data as Any;
    expect(mine.tranches).toHaveLength(1);
    expect(mine.payments).toHaveLength(1);
    expect(mine.payments[0].split).toEqual({
      interestCents: 12_500,
      principalCents: 17_500,
      feeCents: 0,
      excessCents: 0,
    });
    expect(mine.payments[0].reference).toBe("****2345");
    expect(JSON.stringify(mine)).not.toContain("RCV12345");
    const all = (await call(app, owner, "GET", path)).data as Any;
    expect(all.payments[0].reference).toBe("RCV12345");
    expect((await call(app, b2, "GET", path)).status).toBe(404);
    expect((await call(app, null, "GET", path)).status).toBe(401);
    // the id listed here opens the receipt
    expect(
      (
        await call(
          app,
          b1,
          "GET",
          `/payments/${mine.payments[0].id as string}/receipt`,
        )
      ).status,
    ).toBe(200);
  });
});

describe("owner claim queue", () => {
  it("gives the owner what is needed to verify, flags a reused reference, and is owner-only", async () => {
    const { db, app, owner } = await setup();
    const { loanId } = await fundedLoan(db, "1");
    await claimAndVerify(db, "1", loanId, 30_000, "2026-12-17", "DUP-REF-1");
    const id = await submitClaim(db, "1", loanId, 5_000, "dup ref 1");
    const q = (await call(app, owner, "GET", "/payment-claims")).data as Any;
    expect(q.claims).toHaveLength(1);
    expect(q.claims[0]).toMatchObject({
      id,
      loanId,
      version: 1,
      amountCents: 5_000,
      accountLabel: "Test mobile wallet",
      possibleDuplicate: true,
    });
    expect(q.claims[0].evidenceId).toMatch(/^att/);
    const done = (
      await call(app, owner, "GET", "/payment-claims?status=VERIFIED")
    ).data as Any;
    expect(done.claims).toHaveLength(1);
    expect(done.claims[0].possibleDuplicate).toBe(false); // its own payment is not a duplicate of itself
    expect(
      (await call(app, owner, "GET", "/payment-claims?status=NOPE")).status,
    ).toBe(422);
    const b1 = await sessionFor(db, "u1");
    expect((await call(app, b1, "GET", "/payment-claims")).status).toBe(403);
  });
});

describe("owner claim queue after a correction", () => {
  it("drops a corrected claim from the waiting list and keeps its account for the borrower", async () => {
    const { db, app, owner } = await setup();
    const { loanId } = await fundedLoan(db, "1");
    const first = await submitClaim(db, "1", loanId, 5_000, "FIX-1");
    await askFix(db, first);
    const path = "/payment-claims?status=CORRECTION_REQUESTED";
    expect(
      ((await call(app, owner, "GET", path)).data as Any).claims.map(
        (c: Any) => c.id,
      ),
    ).toEqual([first]);
    const b1 = await sessionFor(db, "u1");
    const mine = (await call(app, b1, "GET", `/loans/${loanId}/claims`))
      .data as Any;
    expect(mine[0]).toMatchObject({ awaitingBorrower: true, accountId: "fa1" });
    const second = await submitClaim(db, "1", loanId, 5_500, "FIX-1", {
      priorClaimId: first,
    });
    expect(
      ((await call(app, owner, "GET", path)).data as Any).claims,
    ).toHaveLength(0);
    expect(
      ((await call(app, owner, "GET", "/payment-claims")).data as Any).claims.map(
        (c: Any) => c.id,
      ),
    ).toEqual([second]);
  });
});

describe("borrower list and identity decision", () => {
  it("searches literally, flags a same-name same-birthday profile, and is owner-only", async () => {
    const { db, app, owner } = await setup();
    await seedBorrower(db, "1", "1990-01-01", false);
    await seedBorrower(db, "2", "1990-01-01", true);
    await seedBorrower(db, "3", "1985-05-05", true);
    const all = (await call(app, owner, "GET", "/borrowers")).data as Any;
    expect(all.borrowers.map((b: Any) => b.possibleDuplicate)).toEqual([
      false,
      true,
      true,
    ]);
    const get = async (q: string) =>
      ((await call(app, owner, "GET", `/borrowers?${q}`)).data as Any).borrowers
        .length;
    expect(await get("search=brw-3")).toBe(1);
    expect(await get("search=%25")).toBe(0); // % is a character, not a wildcard
    expect(await get("status=UNVERIFIED")).toBe(1);
    const b1 = await sessionFor(db, "u1");
    expect((await call(app, b1, "GET", "/borrowers")).status).toBe(403);
  });

  it("needs a reason, the current version, step-up MFA and the owner role; then approval becomes possible", async () => {
    const { db, app, clock, owner } = await setup();
    await seedBorrower(db, "1", "1990-01-01", false);
    const appId = await seedApp(db, "1", 50_000, "SUBMITTED");
    const path = "/borrowers/b1/verification";
    const ok = {
      status: "VERIFIED",
      expectedVersion: 1,
      reason: "checked passport in person",
    };
    const approve = () =>
      call(app, owner, "POST", `/applications/${appId}/approve`, {
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: "meets checklist",
      });
    expect((await approve()).error?.code).toBe("BORROWER_NOT_VERIFIED");

    const b1 = await sessionFor(db, "u1");
    expect((await call(app, b1, "POST", path, ok)).status).toBe(403);
    expect(
      (await call(app, owner, "POST", path, { ...ok, reason: "ok" })).status,
    ).toBe(422);
    expect(
      (await call(app, owner, "POST", path, { ...ok, status: "ADMIN" })).status,
    ).toBe(422);
    expect(
      (await call(app, owner, "POST", path, { ...ok, expectedVersion: 9 }))
        .error?.code,
    ).toBe("STALE_VERSION");
    expect(
      (await call(app, owner, "POST", "/borrowers/nope/verification", ok))
        .status,
    ).toBe(404);

    expect((await call(app, owner, "POST", path, ok)).status).toBe(200);
    expect((await approve()).status).toBe(200);
    expect((await verifyAuditChain(db)).ok).toBe(true);

    clock.now = "2026-12-17T01:10:00.000Z"; // MFA is ten minutes old
    expect(
      (
        await call(app, owner, "POST", path, {
          ...ok,
          status: "RESTRICTED",
          expectedVersion: 2,
        })
      ).error?.code,
    ).toBe("STEP_UP_REQUIRED");
  });
});
