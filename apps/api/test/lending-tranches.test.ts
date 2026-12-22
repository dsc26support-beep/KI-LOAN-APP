import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { loadLedgerState } from "../src/lending/load";
import {
  acceptAgreementDigital,
  approveApplication,
  createAgreement,
  createTranche,
  failTranche,
  startAgreementAcceptance,
  submitApplication,
  verifyTranche,
} from "../src/lending/commands";
import {
  PEPPER,
  PROD,
  owner,
  borrower,
  code,
  sms,
  seedShared,
  seedBorrower,
  seedApp,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
} from "../../../tests/helpers/lending-fixtures";

describe("T05 tranches", () => {
  it("pending/failed transfers carry no principal and post nothing; cap enforced; duplicate reference blocked", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1", 100_000);
    // loan fully funded by fundedLoan; make a second loan with partial funding
    await seedBorrower(db, "2");
    const app = await seedApp(db, "2", 100_000);
    await submitApplication(borrower(db, "2"), {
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
    const { challengeId } = await startAgreementAcceptance(
      borrower(db, "2"),
      sms,
      PEPPER,
      { agreementId: ag.agreementId },
    );
    await acceptAgreementDigital(borrower(db, "2"), PEPPER, {
      agreementId: ag.agreementId,
      challengeId,
      code: code.last!,
    });
    const l2 = outcome.loanId;
    const { outcome: tA } = await createTranche(owner(db), {
      loanId: l2,
      approvedCents: 60_000,
    });
    expect((await loadLedgerState(db, l2)).totalPrincipalCents).toBe(0); // pending: nothing
    await expect(
      createTranche(owner(db), { loanId: l2, approvedCents: 40_001 }),
    ).rejects.toMatchObject({ code: "CAP_EXCEEDED" });
    const { outcome: tB } = await createTranche(owner(db), {
      loanId: l2,
      approvedCents: 40_000,
    });
    const jBefore = await count(db, "SELECT id FROM journals");
    await failTranche(owner(db), {
      trancheId: tB.trancheId,
      reason: "transfer failed at provider",
    });
    expect(await count(db, "SELECT id FROM journals")).toBe(jBefore);
    expect(
      (await db.first<{ status: string }>(
        "SELECT status FROM tranches WHERE id = ?",
        [tB.trancheId],
      ))!.status,
    ).toBe("FAILED");
    const ev = await seedAttachment(db, "owner");
    // duplicate transfer reference (already used by loan 1's tranche)
    await expect(
      verifyTranche(owner(db), {
        trancheId: tA.trancheId,
        disbursedCents: 60_000,
        transferDate: "2026-12-10",
        provider: "MWALLET",
        reference: "out 1-1".replace("out 1-1", "OUT-1-1"),
        sourceAccountId: "fa1",
        evidenceId: ev,
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_TRANSFER" });
    // unscanned evidence, future date, over-amount
    const dirty = await seedAttachment(db, "owner", "PENDING");
    await expect(
      verifyTranche(owner(db), {
        trancheId: tA.trancheId,
        disbursedCents: 60_000,
        transferDate: "2026-12-10",
        provider: "MWALLET",
        reference: "OUT-2-1",
        sourceAccountId: "fa1",
        evidenceId: dirty,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });
    await expect(
      verifyTranche(owner(db), {
        trancheId: tA.trancheId,
        disbursedCents: 60_000,
        transferDate: "2026-12-18",
        provider: "MWALLET",
        reference: "OUT-2-1",
        sourceAccountId: "fa1",
        evidenceId: ev,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      verifyTranche(owner(db), {
        trancheId: tA.trancheId,
        disbursedCents: 60_001,
        transferDate: "2026-12-10",
        provider: "MWALLET",
        reference: "OUT-2-1",
        sourceAccountId: "fa1",
        evidenceId: ev,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await verifyTranche(owner(db), {
      trancheId: tA.trancheId,
      disbursedCents: 60_000,
      transferDate: "2026-12-10",
      provider: "MWALLET",
      reference: "OUT-2-1",
      sourceAccountId: "fa1",
      evidenceId: ev,
    });
    expect(
      (await db.first<{ funding_status: string }>(
        "SELECT funding_status FROM loans WHERE id = ?",
        [l2],
      ))!.funding_status,
    ).toBe("PARTIALLY_FUNDED");
    expect((await loadLedgerState(db, l2)).totalPrincipalCents).toBe(60_000);
    expect(loanId).toBeDefined();
    await balanced(db);
  });
  it("concurrent verification of the same tranche: exactly one succeeds, one journal", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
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
    const { outcome: t } = await createTranche(owner(db), {
      loanId: outcome.loanId,
      approvedCents: 100_000,
    });
    const ev = await seedAttachment(db, "owner");
    const mk = (ref: string) =>
      verifyTranche(owner(db), {
        trancheId: t.trancheId,
        disbursedCents: 100_000,
        transferDate: "2026-12-10",
        provider: "MWALLET",
        reference: ref,
        sourceAccountId: "fa1",
        evidenceId: ev,
      });
    const r = await Promise.allSettled([mk("A-1"), mk("B-2")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(
      await count(
        db,
        "SELECT id FROM journals WHERE event_kind = 'DISBURSEMENT'",
      ),
    ).toBe(1);
    await balanced(db);
  });
  it("production gate blocks new disbursements and tranches", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1", 50_000);
    await expect(
      createTranche(owner(db, PROD), { loanId, approvedCents: 1_000 }),
    ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
  });
});
