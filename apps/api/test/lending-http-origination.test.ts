import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import {
  DEMO,
  code,
  seedShared,
  seedBorrower,
  seedApp,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
  mkApp,
  sessionFor,
  call,
} from "../../../tests/helpers/lending-fixtures";

describe("lending HTTP routes: origination", () => {
  it("application -> approval -> agreement -> OTP acceptance -> tranche -> verified, entirely over HTTP", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    await seedBorrower(db, "2");
    const appId = await seedApp(db, "1", 100_000);
    const { app } = mkApp(db, DEMO, true);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");

    // roles: only the borrower submits, only the owner approves
    expect(
      (
        await call(app, o, "POST", `/applications/${appId}/submit`, {
          expectedVersion: 1,
        })
      ).error?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, b1, "POST", `/applications/${appId}/approve`, {})).error
        ?.code,
    ).toBe("FORBIDDEN");
    // another borrower cannot submit it
    const stolen = await call(
      app,
      b2,
      "POST",
      `/applications/${appId}/submit`,
      { expectedVersion: 1 },
    );
    expect(stolen.status).toBeGreaterThanOrEqual(400);
    expect(stolen.status).toBeLessThan(500);
    expect(
      (
        await call(app, b1, "POST", `/applications/${appId}/submit`, {
          expectedVersion: "1",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(app, b1, "POST", `/applications/${appId}/submit`, {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await call(app, o, "POST", `/applications/${appId}/approve`, {
          approvedCents: 100_000,
          expectedVersion: 2,
          reason: "",
        })
      ).status,
    ).toBe(422);
    const ap = await call(app, o, "POST", `/applications/${appId}/approve`, {
      approvedCents: 100_000,
      expectedVersion: 2,
      reason: "meets checklist",
    });
    expect(ap.status).toBe(200);
    const loanId = ap.data.loanId as string;

    const ag = await call(app, o, "POST", `/loans/${loanId}/agreement`);
    expect(ag.status).toBe(200);
    const agreementId = ag.data.agreementId as string;

    // OTP acceptance: the owner cannot accept; a wrong code fails; the right code from the SMS port succeeds
    expect(
      (
        await call(
          app,
          o,
          "POST",
          `/agreements/${agreementId}/acceptance/start`,
        )
      ).error?.code,
    ).toBe("FORBIDDEN");
    const st = await call(
      app,
      b1,
      "POST",
      `/agreements/${agreementId}/acceptance/start`,
    );
    expect(st.status).toBe(200);
    expect(JSON.stringify(st.data)).not.toContain(code.last!); // the code is never returned over HTTP
    const challengeId = st.data.challengeId as string;
    const wrong = await call(
      app,
      b1,
      "POST",
      `/agreements/${agreementId}/accept`,
      { challengeId, code: "000000" === code.last ? "111111" : "000000" },
    );
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    const acc = await call(
      app,
      b1,
      "POST",
      `/agreements/${agreementId}/accept`,
      { challengeId, code: code.last },
    );
    expect(acc.status).toBe(200);

    // disbursement
    const tr = await call(app, o, "POST", `/loans/${loanId}/tranches`, {
      approvedCents: 100_000,
    });
    expect(tr.status).toBe(200);
    const trancheId = tr.data.trancheId as string;
    const vb = {
      disbursedCents: 100_000,
      transferDate: "2026-12-03",
      provider: "MWALLET",
      reference: "HTTP-OUT-1",
      sourceAccountId: "fa1",
      evidenceId: await seedAttachment(db, "owner"),
    };
    expect(
      (await call(app, b1, "POST", `/tranches/${trancheId}/verify`, vb)).error
        ?.code,
    ).toBe("FORBIDDEN");
    expect(
      (
        await call(app, o, "POST", `/tranches/${trancheId}/verify`, {
          ...vb,
          disbursedCents: "x",
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(app, o, "POST", `/tranches/${trancheId}/verify`, vb)).status,
    ).toBe(200);
    expect(
      (
        await call(app, o, "POST", `/tranches/${trancheId}/fail`, {
          reason: "late",
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    const q = await call(
      app,
      b1,
      "GET",
      `/loans/${loanId}/quote?date=2026-12-17`,
    );
    expect(q.data).toMatchObject({ principalCents: 100_000 });
    expect((await call(app, b2, "GET", `/loans/${loanId}/quote`)).status).toBe(
      404,
    );
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("failing a pending tranche over HTTP needs a reason and an owner", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1", 100_000, "2026-12-03", 50_000);
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const tr = await call(app, o, "POST", `/loans/${loanId}/tranches`, {
      approvedCents: 50_000,
    });
    expect(tr.status).toBe(200);
    const id = tr.data.trancheId as string;
    expect(
      (
        await call(app, b1, "POST", `/tranches/${id}/fail`, {
          reason: "bounced",
        })
      ).error?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, o, "POST", `/tranches/${id}/fail`, {})).status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", `/tranches/${id}/fail`, {
          reason: "transfer bounced",
        })
      ).status,
    ).toBe(200);
  });

  it("OTP-sending route: 503 when no SMS provider is wired; rate-limited to 5 per 15 minutes per borrower", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    const ag = (await db.first<{ id: string }>(
      "SELECT id FROM agreements WHERE loan_id = ?",
      [loanId],
    ))!.id;
    const { app: noSms } = mkApp(db);
    expect(
      (await call(noSms, b1, "POST", `/agreements/${ag}/acceptance/start`))
        .error?.code,
    ).toBe("UNAVAILABLE");
    void o;
    const { app } = mkApp(db, DEMO, true);
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++)
      statuses.push(
        (await call(app, b1, "POST", `/agreements/${ag}/acceptance/start`))
          .status,
      );
    // the first five get past the limiter (the agreement is already accepted, so the command itself answers 4xx);
    // the sixth and seventh are cut off by the limiter before anything is sent
    expect(statuses.slice(5)).toEqual([429, 429]);
    expect(statuses.slice(0, 5).every((s) => s !== 429)).toBe(true);
  });
});

describe("lending HTTP routes: settings", () => {
  it("holidays and fee definitions: owner-only, validated, immutable once defined, no amounts seeded", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const b1 = await sessionFor(db, "u1");
    expect(
      (
        await call(app, b1, "POST", "/holidays", {
          date: "2027-01-01",
          name: "New Year",
        })
      ).error?.code,
    ).toBe("FORBIDDEN");
    expect(
      (await call(app, o, "POST", "/holidays", { date: "2027-01-01" })).status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", "/holidays", {
          date: "not-a-date",
          name: "x",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(app, o, "POST", "/holidays", {
          date: "2027-01-01",
          name: "New Year",
        })
      ).status,
    ).toBe(200);
    expect(await count(db, "SELECT date FROM holidays")).toBe(1);

    const fee = `/product-versions/pv1/fees`;
    expect(
      (
        await call(app, b1, "POST", fee, {
          feeType: "ADMIN",
          amountCents: 1_000,
        })
      ).error?.code,
    ).toBe("FORBIDDEN");
    expect(
      (
        await call(app, o, "POST", fee, {
          feeType: "ADMIN",
          amountCents: "1000",
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(app, o, "POST", fee, { feeType: "ADMIN", amountCents: -5 }))
        .status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await call(app, o, "POST", fee, {
          feeType: "ADMIN",
          amountCents: 1_000,
        })
      ).status,
    ).toBe(200);
    const again = await call(app, o, "POST", fee, {
      feeType: "ADMIN",
      amountCents: 2_000,
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);
    expect(
      (await db.first<{ a: number }>(
        "SELECT amount_cents a FROM fee_definitions",
      ))!.a,
    ).toBe(1_000);
    expect(
      (
        await call(app, o, "POST", "/product-versions/nope/fees", {
          feeType: "ADMIN",
          amountCents: 500,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});
