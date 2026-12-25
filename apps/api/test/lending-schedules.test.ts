import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { createTranche, verifyTranche } from "../src/lending/commands";
import {
  addHoliday,
  assessLateFees,
  cancelSchedule,
  createSchedule,
  getSchedule,
} from "../src/lending/schedules";
import { defineFee } from "../src/lending/fees";
import { closeLoan, reversePayment } from "../src/lending/settlement";
import {
  PROD,
  owner,
  borrower,
  seedShared,
  seedBorrower,
  seedAttachment,
  fundedLoan,
  count,
  balanced,
  pay,
  loanVersion,
  FEE_CENTS,
  feeLoan,
  feesDue,
  owner_,
  at,
  view,
  sched3,
} from "../../../tests/helpers/lending-fixtures";

describe("holiday calendar", () => {
  it("owner-entered, validated, unique, immutable, and nothing is pre-loaded", async () => {
    const db = memoryDb();
    await seedShared(db);
    expect(await count(db, "SELECT date FROM holidays")).toBe(0);
    await expect(
      addHoliday(borrower(db, "1"), { date: "2026-12-25", name: "Christmas" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      addHoliday(owner(db), { date: "25/12/2026", name: "Christmas" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      addHoliday(owner(db), { date: "2026-02-30", name: "Impossible day" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      addHoliday(owner(db), { date: "2026-12-25", name: "  " }),
    ).rejects.toMatchObject({ status: 422 });
    await addHoliday(owner(db), { date: "2026-12-25", name: "Test holiday" });
    await expect(
      addHoliday(owner(db), { date: "2026-12-25", name: "Again" }),
    ).rejects.toMatchObject({ code: "HOLIDAY_EXISTS" });
    await expect(db.run("UPDATE holidays SET name = 'x'")).rejects.toThrow(
      /immutable/,
    );
    await expect(db.run("DELETE FROM holidays")).rejects.toThrow(/immutable/);
  });
});

describe("repayment schedules", () => {
  it("equal-principal schedule: 14-day dates, remainder on the last instalment, grace, statuses, versioning", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const r = await sched3(db, loanId);
    expect(r.outcome).toMatchObject({
      version: 1,
      principalCents: 100_000,
      collisions: [],
    });
    const v = await view(db, loanId);
    expect(
      v.instalments.map((x) => [
        x.dueDate,
        x.graceEnd,
        x.plannedPrincipalCents,
      ]),
    ).toEqual([
      ["2026-12-17", "2026-12-20", 33_333],
      ["2026-12-31", "2027-01-03", 33_333],
      ["2027-01-14", "2027-01-17", 33_334],
    ]);
    expect(v.instalments.map((x) => x.status)).toEqual([
      "DUE",
      "NOT_DUE",
      "NOT_DUE",
    ]);
    expect(v.nextDue).toMatchObject({ sequence: 1, remainingCents: 33_333 });
    expect(v.instalments.reduce((a, x) => a + x.plannedPrincipalCents, 0)).toBe(
      100_000,
    );
    // status is derived from the as-of date
    expect((await view(db, loanId, "2026-12-19")).instalments[0]?.status).toBe(
      "IN_GRACE",
    );
    expect((await view(db, loanId, "2026-12-21")).instalments[0]?.status).toBe(
      "OVERDUE",
    );

    // a new version supersedes the old one; business-day shift: Sat 12-19 -> holiday Mon 12-21 -> Tue 12-22; Sat 01-02 -> Mon 01-04
    await addHoliday(owner(db), { date: "2026-12-21", name: "Test holiday" });
    const r2 = await createSchedule(owner(db), {
      loanId,
      kind: "EQUAL_PRINCIPAL",
      count: 2,
      firstNominalDate: "2026-12-19",
    });
    expect(r2.outcome).toMatchObject({ version: 2 });
    const v2 = await view(db, loanId);
    expect(v2.version).toBe(2);
    expect(v2.instalments.map((x) => [x.nominalDate, x.dueDate])).toEqual([
      ["2026-12-19", "2026-12-22"],
      ["2027-01-02", "2027-01-04"],
    ]);
    expect(
      await count(
        db,
        "SELECT id FROM repayment_schedules WHERE loan_id = ? AND status = 'ACTIVE'",
        [loanId],
      ),
    ).toBe(1);
    expect(
      await count(
        db,
        "SELECT id FROM repayment_schedules WHERE status = 'SUPERSEDED'",
      ),
    ).toBe(1);
  });

  it("custom schedule: exact dates, must sum to the outstanding principal and strictly increase", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const mk = (items: { dueDate: string; principalCents: number }[]) =>
      createSchedule(owner(db), { loanId, kind: "CUSTOM", items });
    await expect(mk([])).rejects.toMatchObject({ status: 422 });
    await expect(
      mk([{ dueDate: "2026-12-20", principalCents: 90_000 }]),
    ).rejects.toMatchObject({ status: 422 }); // does not repay all principal
    await expect(
      mk([
        { dueDate: "2027-01-20", principalCents: 50_000 },
        { dueDate: "2026-12-20", principalCents: 50_000 },
      ]),
    ).rejects.toMatchObject({ status: 422 }); // dates go backwards
    await expect(
      mk([
        { dueDate: "nope", principalCents: 50_000 },
        { dueDate: "2027-01-20", principalCents: 50_000 },
      ]),
    ).rejects.toMatchObject({ status: 422 });
    await mk([
      { dueDate: "2026-12-20", principalCents: 40_000 },
      { dueDate: "2027-01-20", principalCents: 60_000 },
    ]);
    const v = await view(db, loanId);
    expect(v.kind).toBe("CUSTOM");
    expect(v.instalments.map((x) => [x.dueDate, x.graceEnd])).toEqual([
      ["2026-12-20", "2026-12-23"],
      ["2027-01-20", "2027-01-23"],
    ]);
  });

  it("custom schedule: says what is wrong with the total, and refuses a mistyped year", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const mk = (...items: [string, number][]) =>
      createSchedule(owner(db), {
        loanId,
        kind: "CUSTOM",
        items: items.map(([dueDate, principalCents]) => ({
          dueDate,
          principalCents,
        })),
      });
    await expect(mk(["2026-12-21", 90_000])).rejects.toMatchObject({
      code: "SCHEDULE_TOTAL",
      message: expect.stringMatching(/A\$900\.00, but A\$1,000\.00/),
    });
    await expect(
      mk(["2026-12-21", 150_000], ["2027-01-21", -50_000]),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      mk(["2026-12-21", 50_000], ["2072-01-21", 50_000]),
    ).rejects.toMatchObject({ code: "DATE_TOO_FAR" });
    await expect(
      createSchedule(owner(db), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: 2,
        firstNominalDate: "2062-01-20",
      }),
    ).rejects.toMatchObject({ code: "DATE_TOO_FAR" });
    expect(await count(db, "SELECT id FROM repayment_schedules")).toBe(0);
  });

  it("validation: owner only, bounds, no past start, loan must be active with nothing pending", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await expect(
      createSchedule(borrower(db, "1"), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: 3,
      }),
    ).rejects.toMatchObject({ status: 403 });
    for (const count_ of [0, 61, 1.5])
      await expect(
        createSchedule(owner(db), {
          loanId,
          kind: "EQUAL_PRINCIPAL",
          count: count_,
        }),
      ).rejects.toMatchObject({ status: 422 });
    await expect(
      createSchedule(owner(db), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: 3,
        firstNominalDate: "bad",
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      createSchedule(owner(db), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: 3,
        firstNominalDate: "2026-12-01",
      }),
    ).rejects.toMatchObject({ code: "DATE_IN_PAST" });
    await expect(
      createSchedule(owner(db), {
        loanId: "nope",
        kind: "EQUAL_PRINCIPAL",
        count: 3,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await count(db, "SELECT id FROM repayment_schedules")).toBe(0);
    await db.run(
      "INSERT INTO tranches(id,loan_id,approved_cents,created_at) VALUES ('tp',?,1000,'t')",
      [loanId],
    );
    await expect(sched3(db, loanId)).rejects.toMatchObject({
      code: "PENDING_TRANCHE",
    });

    // a settled loan has nothing to schedule
    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    await pay(db2, l2, 112_500, "S-1");
    await closeLoan(owner(db2), {
      loanId: l2,
      expectedVersion: await loanVersion(db2, l2),
    });
    await expect(sched3(db2, l2)).rejects.toMatchObject({ code: "BAD_STATE" });
  });

  it("principal repaid after the schedule is applied oldest-first; earlier payments are not double counted", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await sched3(db, loanId);
    await pay(db, loanId, 30_000, "P-1"); // 12,500 interest + 17,500 principal
    let v = await view(db, loanId);
    expect(v.instalments[0]).toMatchObject({
      paidCents: 17_500,
      remainingCents: 15_833,
      status: "DUE",
    });
    expect(v.overdueCount).toBe(0);
    await pay(db, loanId, 20_000, "P-2"); // all principal: finishes #1 and starts #2
    v = await view(db, loanId);
    expect(v.instalments.map((x) => [x.paidCents, x.status])).toEqual([
      [33_333, "PAID"],
      [4_167, "NOT_DUE"],
      [0, "NOT_DUE"],
    ]);
    expect(v.nextDue).toMatchObject({ sequence: 2, remainingCents: 29_166 });

    // a schedule made AFTER payments covers only what is still outstanding
    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    await pay(db2, l2, 30_000, "Q-1");
    await createSchedule(owner(db2), {
      loanId: l2,
      kind: "EQUAL_PRINCIPAL",
      count: 3,
    });
    const v2 = await view(db2, l2);
    expect(v2.principalCents).toBe(82_500);
    expect(
      v2.instalments.map((x) => [x.plannedPrincipalCents, x.paidCents]),
    ).toEqual([
      [27_500, 0],
      [27_500, 0],
      [27_500, 0],
    ]);
    await balanced(db2);
  });

  it("a later tranche marks the schedule stale", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(
      db,
      "1",
      200_000,
      "2026-12-03",
      100_000,
    );
    await createSchedule(owner(db), {
      loanId,
      kind: "EQUAL_PRINCIPAL",
      count: 2,
    });
    expect((await view(db, loanId)).stale).toBe(false);
    const { outcome: tr } = await createTranche(owner(db), {
      loanId,
      approvedCents: 100_000,
    });
    await verifyTranche(owner(db), {
      trancheId: tr.trancheId,
      disbursedCents: 100_000,
      transferDate: "2026-12-10",
      provider: "MWALLET",
      reference: "OUT-1-2",
      sourceAccountId: "fa1",
      evidenceId: await seedAttachment(db, "owner"),
    });
    expect((await view(db, loanId)).stale).toBe(true);
    await createSchedule(owner(db), {
      loanId,
      kind: "EQUAL_PRINCIPAL",
      count: 2,
    });
    const v = await view(db, loanId);
    expect([v.stale, v.principalCents]).toEqual([false, 200_000]);
  });

  it("reversal: an older payment is protected while a schedule is active; cancelling the schedule lifts that", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    const pA = await pay(db, loanId, 30_000, "B-1");
    await sched3(db, loanId); // baseline is after pA
    const pB = await pay(db, loanId, 10_000, "B-2");
    expect((await view(db, loanId)).instalments[0]?.paidCents).toBe(10_000);
    await reversePayment(owner(db), {
      paymentId: pB,
      reason: "wrong reference",
    });
    expect((await view(db, loanId)).instalments[0]?.paidCents).toBe(0);
    await expect(
      reversePayment(owner(db), { paymentId: pA, reason: "bounced cheque" }),
    ).rejects.toMatchObject({ code: "SCHEDULE_BASELINE" });
    await expect(
      cancelSchedule(owner(db), { loanId, reason: "x" }),
    ).rejects.toMatchObject({ status: 422 });
    await cancelSchedule(owner(db), {
      loanId,
      reason: "rebuild after reversal",
    });
    expect(await getSchedule(db, owner_, loanId, "2026-12-17")).toBeNull();
    await reversePayment(owner(db), {
      paymentId: pA,
      reason: "bounced cheque",
    });
    await expect(
      cancelSchedule(owner(db), { loanId, reason: "already cancelled" }),
    ).rejects.toMatchObject({ status: 404 });
    // history is kept
    expect(
      await count(
        db,
        "SELECT id FROM repayment_schedules WHERE status = 'CANCELLED'",
      ),
    ).toBe(1);
    await balanced(db);
  });

  it("access: borrowers see only their own schedule; unknown loans 404; no schedule is null", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await seedBorrower(db, "2");
    const me = { userId: "u1", role: "BORROWER" as const };
    expect(await getSchedule(db, me, loanId, "2026-12-17")).toBeNull();
    await sched3(db, loanId);
    expect(
      (await getSchedule(db, me, loanId, "2026-12-17"))?.instalments,
    ).toHaveLength(3);
    await expect(
      getSchedule(db, { userId: "u2", role: "BORROWER" }, loanId, "2026-12-17"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      getSchedule(db, owner_, "nope", "2026-12-17"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      getSchedule(db, owner_, loanId, "17-12-2026"),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("the database keeps schedules and instalments immutable, single-active and append-only", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await fundedLoan(db, "1");
    await sched3(db, loanId);
    const oldId = (await db.first<{ id: string }>(
      "SELECT id FROM repayment_schedules",
    ))!.id;
    await expect(
      db.run("UPDATE instalments SET principal_cents = 1"),
    ).rejects.toThrow(/immutable/);
    await expect(db.run("DELETE FROM instalments")).rejects.toThrow(
      /immutable/,
    );
    await expect(db.run("DELETE FROM repayment_schedules")).rejects.toThrow(
      /never deleted/,
    );
    await expect(
      db.run("UPDATE repayment_schedules SET principal_cents = 1"),
    ).rejects.toThrow(/immutable/);
    const ins =
      "INSERT INTO repayment_schedules(id,loan_id,version,kind,principal_cents,disbursed_cents,grace_days,created_by,created_at) VALUES ('s2',?,2,'CUSTOM',100,100,3,'owner','t')";
    await expect(db.run(ins, [loanId])).rejects.toThrow(/UNIQUE/); // a second ACTIVE schedule
    await sched3(db, loanId); // supersedes the first
    await expect(
      db.run("UPDATE repayment_schedules SET status = 'ACTIVE' WHERE id = ?", [
        oldId,
      ]),
    ).rejects.toThrow(/only an ACTIVE schedule/);
    await expect(
      db.run(
        "INSERT INTO instalments(id,schedule_id,sequence,nominal_date,due_date,grace_end,principal_cents) VALUES ('i9',?,9,'2027-01-01','2027-01-01','2027-01-04',5)",
        [oldId],
      ),
    ).rejects.toThrow(/not active/);
  });
});

describe("late-fee assessment", () => {
  it("charges once per overdue instalment: grace respected, paid instalments skipped, re-runs add nothing", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await sched3(db, loanId);
    await pay(db, loanId, 45_833, "L-1"); // 12,500 interest + 33,333 principal => instalment 1 PAID
    expect((await view(db, loanId)).instalments[0]?.status).toBe("PAID");

    // 2027-01-03 is instalment 2's last grace day: IN_GRACE, not overdue
    const early = await assessLateFees(at(db, "2027-01-03T01:00:00.000Z"), {
      loanId,
    });
    expect(early.outcome).toMatchObject({ charged: 0, amountCents: 0 });
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(0);

    // 2027-01-04: instalment 2 is overdue; instalment 1 (paid) and 3 (not due) are not charged
    const r = await assessLateFees(at(db, "2027-01-04T01:00:00.000Z"), {
      loanId,
    });
    expect(r.outcome).toMatchObject({ charged: 1, amountCents: FEE_CENTS });
    expect(await feesDue(db, loanId)).toBe(FEE_CENTS);
    const keyed = await db.first<{ period_key: string; reason: string }>(
      "SELECT period_key, reason FROM fee_charges",
    );
    expect(keyed!.period_key).toMatch(/^INSTALMENT:INS-/);
    expect(keyed!.reason).toMatch(/Instalment 2 overdue/);

    // running again the same day charges nothing new
    const again = await assessLateFees(at(db, "2027-01-04T05:00:00.000Z"), {
      loanId,
    });
    expect(again.outcome).toMatchObject({ charged: 0 });
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(1);

    // 2027-01-20: instalment 3 (grace ended 01-17) is now overdue too; instalment 2 is not charged twice
    const later = await assessLateFees(at(db, "2027-01-20T01:00:00.000Z"), {
      loanId,
    });
    expect(later.outcome).toMatchObject({ charged: 1 });
    expect(await feesDue(db, loanId)).toBe(2 * FEE_CENTS);
    expect((await view(db, loanId, "2027-01-20")).overdueCount).toBe(2);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("charges several instalments atomically in one command and replays safely under the same key", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    await sched3(db, loanId);
    const ctx = at(db, "2027-01-05T01:00:00.000Z");
    const a = await assessLateFees(ctx, { loanId });
    expect(a.outcome).toMatchObject({ charged: 2, amountCents: 2 * FEE_CENTS }); // instalments 1 and 2
    const b = await assessLateFees(ctx, { loanId });
    expect(b.outcome).toEqual(a.outcome);
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(2);
    expect(await feesDue(db, loanId)).toBe(2 * FEE_CENTS);
    await balanced(db);
  });

  it("refuses: non-owner, gate closed, no schedule, undisclosed fee, inactive loan", async () => {
    const db = memoryDb();
    await seedShared(db);
    const { loanId } = await feeLoan(db);
    const later = "2027-01-05T01:00:00.000Z";
    await expect(
      assessLateFees({ ...borrower(db, "1"), now: later }, { loanId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assessLateFees(at(db, later), { loanId }),
    ).rejects.toMatchObject({
      code: "NO_SCHEDULE",
    });
    await sched3(db, loanId);
    await expect(
      assessLateFees(at(db, later, PROD), { loanId }),
    ).rejects.toMatchObject({ code: "RELEASE_GATE_CLOSED" });
    await expect(
      assessLateFees(at(db, later), { loanId: "nope" }),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(await count(db, "SELECT id FROM fee_charges")).toBe(0);

    // a loan whose agreement never disclosed a late fee can never be charged one, and nothing is half-written
    const db2 = memoryDb();
    await seedShared(db2);
    const { loanId: l2 } = await fundedLoan(db2, "1");
    await sched3(db2, l2);
    await expect(
      assessLateFees(at(db2, later), { loanId: l2 }),
    ).rejects.toMatchObject({
      code: "FEE_NOT_IN_AGREEMENT",
    });
    expect(await count(db2, "SELECT id FROM fee_charges")).toBe(0);
  });
});

describe("schedules and late fees on real D1 (miniflare)", () => {
  it("saves the longest schedule in a few statements, so it stays inside D1's limit per request", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "2");
    let most = 0;
    const counting = {
      ...db,
      first: db.first.bind(db),
      all: db.all.bind(db),
      run: db.run.bind(db),
      batch: (s: Parameters<typeof db.batch>[0]) => {
        most = Math.max(most, s.length);
        return db.batch(s);
      },
    } as typeof db;
    await createSchedule(owner(counting), {
      loanId,
      kind: "CUSTOM",
      items: Array.from({ length: 60 }, (_, i) => ({
        dueDate: new Date(Date.UTC(2027, 0, 4 + 7 * i))
          .toISOString()
          .slice(0, 10),
        principalCents: i === 59 ? 100_000 - 59 * 1_600 : 1_600,
      })),
    });
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(20);
    const v = await view(db, loanId);
    expect(v.instalments).toHaveLength(60);
    expect(v.instalments[59]).toMatchObject({
      sequence: 60,
      dueDate: "2028-02-21",
      graceEnd: "2028-02-24",
      plannedPrincipalCents: 5_600,
    });
  }, 60_000);

  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
    await defineFee(owner(ctx.db), {
      productVersionId: "pv1",
      feeType: "LATE_PAYMENT",
      amountCents: 1_000,
    });
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("schedule, partial pay, late fees for the overdue instalments, supersede", async () => {
    const db = ctx.db;
    const { loanId } = await fundedLoan(db, "1");
    await sched3(db, loanId);
    await pay(db, loanId, 30_000, "D1-S-1");
    expect((await view(db, loanId)).instalments[0]).toMatchObject({
      paidCents: 17_500,
    });
    const r = await assessLateFees(at(db, "2027-01-05T01:00:00.000Z"), {
      loanId,
    });
    expect(r.outcome).toMatchObject({ charged: 2 });
    expect(await feesDue(db, loanId)).toBe(2 * FEE_CENTS);
    await expect(
      createSchedule(at(db, "2027-01-05T01:00:00.000Z"), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: 2,
        firstNominalDate: "2027-01-12",
      }),
    ).resolves.toBeDefined();
    expect((await view(db, loanId, "2027-01-05")).version).toBe(2);
    await balanced(db);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  }, 120_000);
});
