import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  acceptAgreementDigital,
  approveApplication,
  createAgreement,
  createTranche,
  startAgreementAcceptance,
  submitApplication,
} from "../src/lending/commands";
import {
  PEPPER,
  owner,
  borrower,
  code,
  sms,
  seedShared,
  seedBorrower,
  seedApp,
} from "../../../tests/helpers/lending-fixtures";

describe("T04 agreements", () => {
  async function setup() {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    await seedBorrower(db, "2");
    const app = await seedApp(db, "1", 100_000);
    await submitApplication(borrower(db, "1"), {
      applicationId: app,
      expectedVersion: 1,
    });
    const { outcome } = await approveApplication(owner(db), {
      applicationId: app,
      approvedCents: 100_000,
      expectedVersion: 2,
      reason: "ok",
    });
    const { outcome: ag } = await createAgreement(owner(db), {
      loanId: outcome.loanId,
    });
    return { db, loanId: outcome.loanId, ag };
  }
  it("no transfer can be created before acceptance; wrong code rejected; correct code accepts once", async () => {
    const { db, loanId, ag } = await setup();
    await expect(
      createTranche(owner(db), { loanId, approvedCents: 50_000 }),
    ).rejects.toMatchObject({ code: "NO_ACCEPTED_AGREEMENT" });
    const { challengeId } = await startAgreementAcceptance(
      borrower(db, "1"),
      sms,
      PEPPER,
      { agreementId: ag.agreementId },
    );
    const good = code.last!;
    const bad = good === "000000" ? "111111" : "000000";
    await expect(
      acceptAgreementDigital(borrower(db, "1"), PEPPER, {
        agreementId: ag.agreementId,
        challengeId,
        code: bad,
      }),
    ).rejects.toMatchObject({ status: 401 });
    await acceptAgreementDigital(borrower(db, "1"), PEPPER, {
      agreementId: ag.agreementId,
      challengeId,
      code: good,
    });
    await expect(
      acceptAgreementDigital(borrower(db, "1"), PEPPER, {
        agreementId: ag.agreementId,
        challengeId,
        code: good,
      }),
    ).rejects.toBeDefined();
    expect(
      (await db.first<{ lifecycle_status: string }>(
        "SELECT lifecycle_status FROM loans WHERE id = ?",
        [loanId],
      ))!.lifecycle_status,
    ).toBe("AWAITING_FUNDING");
    await expect(
      createTranche(owner(db), { loanId, approvedCents: 50_000 }),
    ).resolves.toBeDefined();
  });
  it("another borrower cannot start or accept (404); acceptance cannot be tampered with or deleted", async () => {
    const { db, ag } = await setup();
    await expect(
      startAgreementAcceptance(borrower(db, "2"), sms, PEPPER, {
        agreementId: ag.agreementId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    const { challengeId } = await startAgreementAcceptance(
      borrower(db, "1"),
      sms,
      PEPPER,
      { agreementId: ag.agreementId },
    );
    await acceptAgreementDigital(borrower(db, "1"), PEPPER, {
      agreementId: ag.agreementId,
      challengeId,
      code: code.last!,
    });
    await expect(
      db.run("UPDATE agreements SET canonical_terms_json = '{}' WHERE id = ?", [
        ag.agreementId,
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.run("UPDATE agreements SET status = 'PRESENTED' WHERE id = ?", [
        ag.agreementId,
      ]),
    ).rejects.toThrow(/reopened/);
    await expect(db.run("DELETE FROM agreement_acceptances")).rejects.toThrow(
      /immutable/,
    );
  });
  it("a challenge issued for one agreement version cannot accept a different version", async () => {
    const { db, loanId, ag } = await setup();
    const { challengeId } = await startAgreementAcceptance(
      borrower(db, "1"),
      sms,
      PEPPER,
      { agreementId: ag.agreementId },
    );
    const stale = code.last!;
    const { outcome: v2 } = await createAgreement(owner(db), { loanId }); // supersedes v1
    expect(v2.version).toBe(2);
    await expect(
      acceptAgreementDigital(borrower(db, "1"), PEPPER, {
        agreementId: ag.agreementId,
        challengeId,
        code: stale,
      }),
    ).rejects.toMatchObject({ code: "BAD_STATE" });
    await expect(
      acceptAgreementDigital(borrower(db, "1"), PEPPER, {
        agreementId: v2.agreementId,
        challengeId,
        code: stale,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
  it("the database rejects an acceptance whose hash differs from the agreement hash", async () => {
    const { db, ag } = await setup();
    await expect(
      db.run(
        "INSERT INTO agreement_acceptances(id,agreement_id,borrower_id,method,exact_terms_hash,otp_challenge_id,signed_at) VALUES ('x',?,?,?,?,?,?)",
        [ag.agreementId, "b1", "DIGITAL_OTP", "f".repeat(64), "c", "t"],
      ),
    ).rejects.toBeDefined();
  });
});
