import { describe, expect, it } from "vitest";
import {
  SYNTHETIC_CANDIDATE_RATE_PLAN as PLAN,
  ageOn,
  buildDueDates,
  equalPrincipalSchedule,
  evaluateReleaseGate,
  firstNominalDate,
  instalmentStatus,
  validateCustomSchedule,
  assertReleaseGate,
  type ProductVersionForGate,
} from "../src";

describe("T01 age boundary", () => {
  it("18th birthday is eligible, day before is not", () => {
    expect(ageOn("2008-12-17", "2026-12-17")).toBe(18);
    expect(ageOn("2008-12-18", "2026-12-17")).toBe(17);
  });
  it("leap-day birthday", () => {
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
  });
});

describe("T08/T14 schedule dates, grace and status", () => {
  const hol = new Set(["2027-01-01"]);
  it("first date = transfer + 14, alternative accepted", () => {
    expect(firstNominalDate("2026-12-17")).toBe("2026-12-31");
    expect(firstNominalDate("2026-12-17", "2027-01-05")).toBe("2027-01-05");
  });
  it("weekend/holiday shifts are independent and do not drift; year crossover", () => {
    const { dues } = buildDueDates("2026-12-31", 4, hol); // Thu, Fri Jan 1 holiday, ...
    expect(dues.map((d) => d.nominal)).toEqual([
      "2026-12-31",
      "2027-01-14",
      "2027-01-28",
      "2027-02-11",
    ]);
    const r = buildDueDates("2026-12-25", 3, new Set()); // Fri, then Fri
    expect(r.dues.every((d) => d.adjusted === d.nominal)).toBe(true);
    const sat = buildDueDates("2027-01-02", 2, new Set()); // Saturday nominal -> Monday
    expect(sat.dues[0]!.adjusted).toBe("2027-01-04");
    expect(sat.dues[1]!.adjusted).toBe("2027-01-18"); // nominal Sat Jan 16 -> Mon Jan 18, base not drifted
    const hh = buildDueDates("2027-01-01", 1, hol);
    expect(hh.dues[0]!.adjusted).toBe("2027-01-04");
  });
  it("grace = adjusted due + 3 days; overdue begins day after grace", () => {
    const d = buildDueDates("2027-01-04", 1, new Set()).dues[0]!; // Monday
    expect(d.graceEnd).toBe("2027-01-07");
    expect(instalmentStatus(d, 10_000, "2027-01-03")).toBe("NOT_DUE");
    expect(instalmentStatus(d, 10_000, "2027-01-04")).toBe("DUE");
    expect(instalmentStatus(d, 10_000, "2027-01-07")).toBe("IN_GRACE");
    expect(instalmentStatus(d, 10_000, "2027-01-08")).toBe("OVERDUE");
    expect(instalmentStatus(d, 6_000, "2027-01-08")).toBe("OVERDUE"); // partial payment does not cure
    expect(instalmentStatus(d, 0, "2027-01-08")).toBe("PAID");
  });
  it("equal principal repays exactly, remainder on the final instalment", () => {
    const { dues } = buildDueDates("2027-01-04", 3, new Set());
    const s = equalPrincipalSchedule(100_000, dues);
    expect(s.map((x) => x.principalCents)).toEqual([33_333, 33_333, 33_334]);
    expect(() => equalPrincipalSchedule(2, dues)).toThrow();
  });
  it("custom schedule validation", () => {
    const ok = [
      { sequence: 1, dueDate: "2027-01-04", principalCents: 600 },
      { sequence: 2, dueDate: "2027-01-18", principalCents: 400 },
    ];
    expect(validateCustomSchedule(1000, ok)).toEqual([]);
    expect(validateCustomSchedule(1001, ok).length).toBeGreaterThan(0);
    expect(
      validateCustomSchedule(1000, [ok[1]!, { ...ok[0]!, sequence: 2 }]).length,
    ).toBeGreaterThan(0);
    expect(
      validateCustomSchedule(1000, [{ ...ok[0]!, principalCents: -1 }, ok[1]!])
        .length,
    ).toBeGreaterThan(0);
  });
});

describe("T03/T30 release gate fails closed", () => {
  const goodReview = {
    reviewer: "Adviser",
    reviewDate: "2026-12-01",
    expiryDate: "2027-12-01",
    jurisdiction: "Kiribati",
    evidenceSha256: "a".repeat(64),
    decision: "APPROVED" as const,
  };
  const real: ProductVersionForGate = {
    id: "pv1",
    synthetic: false,
    durationUnit: "FORTNIGHT",
    ratePlan: { ...PLAN, synthetic: false },
    compliance: goodReview,
    holidayCalendarReviewed: true,
  };
  const synthetic: ProductVersionForGate = {
    id: "pvs",
    synthetic: true,
    durationUnit: "MONTH",
    ratePlan: PLAN,
    holidayCalendarReviewed: false,
  };
  const prod = {
    appEnv: "production",
    liveLendingEnabled: true,
    today: "2026-12-17",
  };

  it("production with everything approved is allowed", () => {
    expect(evaluateReleaseGate(prod, real).allowed).toBe(true);
  });
  it.each([undefined, null, "", "Production", "prod", 42, {}])(
    "unknown/malformed appEnv %p is treated as production",
    (appEnv) => {
      expect(
        evaluateReleaseGate(
          { appEnv, liveLendingEnabled: false, today: "2026-12-17" },
          synthetic,
        ).allowed,
      ).toBe(false);
    },
  );
  it.each([false, undefined, "false", "1", 1, "TRUE"])(
    "live flag %p keeps production closed",
    (flag) => {
      expect(
        evaluateReleaseGate({ ...prod, liveLendingEnabled: flag }, real)
          .allowed,
      ).toBe(false);
    },
  );
  it("synthetic candidate terms never pass in production even with the flag on", () => {
    const d = evaluateReleaseGate(prod, synthetic);
    expect(d.allowed).toBe(false);
    expect(d.reasons.join(" ")).toMatch(/synthetic/);
  });
  it("missing duration unit, expired/unapproved/unhashed compliance, unreviewed holidays all block", () => {
    expect(
      evaluateReleaseGate(prod, { ...real, durationUnit: undefined }).allowed,
    ).toBe(false);
    expect(
      evaluateReleaseGate(prod, {
        ...real,
        compliance: { ...goodReview, expiryDate: "2026-12-16" },
      }).allowed,
    ).toBe(false);
    expect(
      evaluateReleaseGate(prod, {
        ...real,
        compliance: { ...goodReview, decision: "PENDING" },
      }).allowed,
    ).toBe(false);
    expect(
      evaluateReleaseGate(prod, {
        ...real,
        compliance: { ...goodReview, evidenceSha256: "abc" },
      }).allowed,
    ).toBe(false);
    expect(
      evaluateReleaseGate(prod, { ...real, holidayCalendarReviewed: false })
        .allowed,
    ).toBe(false);
    expect(evaluateReleaseGate(prod, undefined).allowed).toBe(false);
  });
  it("demo allows synthetic only, still requires explicit duration unit", () => {
    const demo = {
      appEnv: "demo",
      liveLendingEnabled: false,
      today: "2026-12-17",
    };
    expect(evaluateReleaseGate(demo, synthetic).allowed).toBe(true);
    expect(evaluateReleaseGate(demo, real).allowed).toBe(false);
    expect(
      evaluateReleaseGate(demo, { ...synthetic, durationUnit: undefined })
        .allowed,
    ).toBe(false);
    expect(() => assertReleaseGate(prod, synthetic)).toThrow(
      /Release gate closed/,
    );
  });
});
