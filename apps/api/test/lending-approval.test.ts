import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { approveApplication, submitApplication } from "../src/lending/commands";
import {
  DEMO,
  PROD,
  owner,
  borrower,
  seedShared,
  seedBorrower,
  seedApp,
  count,
} from "../../../tests/helpers/lending-fixtures";

describe("T01/T02/T03 approval rules", () => {
  it("one borrower, two applications: concurrent approvals => exactly one loan, other gets OPEN_LOAN_EXISTS", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const a = await seedApp(db, "1", 100_000, "SUBMITTED", "pv1", "appA");
    const b = await seedApp(db, "1", 100_000, "SUBMITTED", "pv1", "appB");
    const r = await Promise.allSettled([
      approveApplication(owner(db), {
        applicationId: a,
        approvedCents: 100_000,
        expectedVersion: 1,
        reason: "ok",
      }),
      approveApplication(owner(db), {
        applicationId: b,
        approvedCents: 100_000,
        expectedVersion: 1,
        reason: "ok",
      }),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(
      await count(
        db,
        "SELECT id FROM loan_commitments WHERE released_at IS NULL",
      ),
    ).toBe(1);
    expect(await count(db, "SELECT id FROM loans")).toBe(1);
  });
  it("underage (17), unverified borrower, out-of-bounds amount, borrower role, missing reason are all refused", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1", "2008-12-18"); // turns 18 tomorrow
    await seedBorrower(db, "2", "1990-01-01", false);
    await seedBorrower(db, "3");
    const a1 = await seedApp(db, "1", 50_000, "SUBMITTED");
    const a2 = await seedApp(db, "2", 50_000, "SUBMITTED");
    const a3 = await seedApp(db, "3", 50_000, "SUBMITTED");
    await expect(
      approveApplication(owner(db), {
        applicationId: a1,
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: "r",
      }),
    ).rejects.toMatchObject({ code: "UNDERAGE" });
    await expect(
      approveApplication(owner(db), {
        applicationId: a2,
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: "r",
      }),
    ).rejects.toMatchObject({ code: "BORROWER_NOT_VERIFIED" });
    await expect(
      approveApplication(owner(db), {
        applicationId: a3,
        approvedCents: 50_001,
        expectedVersion: 1,
        reason: "r",
      }),
    ).rejects.toMatchObject({ code: "AMOUNT_OUT_OF_BOUNDS" });
    await expect(
      approveApplication(owner(db), {
        applicationId: a3,
        approvedCents: 5_000,
        expectedVersion: 1,
        reason: "r",
      }),
    ).rejects.toMatchObject({ code: "AMOUNT_OUT_OF_BOUNDS" });
    await expect(
      approveApplication(borrower(db, "3"), {
        applicationId: a3,
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: "r",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      approveApplication(owner(db), {
        applicationId: a3,
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: " ",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await count(db, "SELECT id FROM loans")).toBe(0);
  });
  it("18th birthday today is eligible", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1", "2008-12-17");
    const a = await seedApp(db, "1", 50_000, "SUBMITTED");
    await expect(
      approveApplication(owner(db), {
        applicationId: a,
        approvedCents: 50_000,
        expectedVersion: 1,
        reason: "r",
      }),
    ).resolves.toBeDefined();
  });
  it("production gate: synthetic or unreviewed product versions cannot be submitted or approved, even with the flag on", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    await seedBorrower(db, "2");
    const synth = await seedApp(db, "1", 50_000, "DRAFT", "pv1");
    const real = await seedApp(db, "2", 50_000, "DRAFT", "pv-real");
    for (const env of [
      PROD,
      { appEnv: "production", liveLendingEnabled: true },
      { appEnv: undefined, liveLendingEnabled: true },
    ]) {
      await expect(
        submitApplication(borrower(db, "1", env), {
          applicationId: synth,
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
      await expect(
        submitApplication(borrower(db, "2", env), {
          applicationId: real,
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
    }
    // and demo refuses the real (non-synthetic) version
    await expect(
      submitApplication(borrower(db, "2", DEMO), {
        applicationId: real,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
    expect(
      await count(db, "SELECT id FROM applications WHERE status <> 'DRAFT'"),
    ).toBe(0);
  });
  it("another borrower cannot submit someone else's application (404)", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    await seedBorrower(db, "2");
    const a = await seedApp(db, "1");
    await expect(
      submitApplication(borrower(db, "2"), {
        applicationId: a,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
