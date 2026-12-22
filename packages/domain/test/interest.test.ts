import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  SYNTHETIC_CANDIDATE_RATE_PLAN as PLAN,
  accrueTranche,
  addDays,
  incrementToPost,
  validateRatePlan,
} from "../src";

const T0 = "2026-01-05";
const tr = (
  cents: number,
  reductions: { effectiveDate: string; cents: number }[] = [],
) => ({
  id: "TRN-A",
  originDate: T0,
  disbursedCents: cents,
  reductions,
});

describe("T06 interest engine (synthetic candidate rates)", () => {
  it("14 days at 1250bps on 100,000 = 12,500; 7 days = 6,250", () => {
    expect(
      accrueTranche(tr(100_000), PLAN, addDays(T0, 14)).cumulativeCents,
    ).toBe(12_500);
    expect(
      accrueTranche(tr(100_000), PLAN, addDays(T0, 7)).cumulativeCents,
    ).toBe(6_250);
  });
  it("day 28 starts the 500bps band; next 14 days = 5,000", () => {
    const at28 = accrueTranche(
      tr(100_000),
      PLAN,
      addDays(T0, 28),
    ).cumulativeCents;
    const at42 = accrueTranche(
      tr(100_000),
      PLAN,
      addDays(T0, 42),
    ).cumulativeCents;
    expect(at28).toBe(25_000);
    expect(at42 - at28).toBe(5_000);
  });
  it("mixed band proration across day 28", () => {
    // 7 days at 1250 + 7 days at 500 on 100,000 => 6,250 + 2,500
    const a = accrueTranche(tr(100_000), PLAN, addDays(T0, 35)).cumulativeCents;
    expect(a).toBe(25_000 + 2_500);
  });
  it("zero days and before-origin accrue nothing (undisbursed has no interest)", () => {
    expect(accrueTranche(tr(100_000), PLAN, T0).cumulativeCents).toBe(0);
    expect(
      accrueTranche(tr(100_000), PLAN, addDays(T0, -3)).cumulativeCents,
    ).toBe(0);
  });
  it("principal repaid on a date is not charged for that day; band clock is not reset", () => {
    const t = tr(100_000, [{ effectiveDate: addDays(T0, 10), cents: 40_000 }]);
    // 10 days on 100,000 @1250 => 8,928.57; 4 days on 60,000 @1250 => 2,142.857 ; exact total rounded once
    const exact = (100_000 * 1250 * 10 + 60_000 * 1250 * 4) / 140_000;
    expect(accrueTranche(t, PLAN, addDays(T0, 14)).cumulativeCents).toBe(
      Math.round(exact),
    );
    // after day 28 the reduced principal is at the lower band, not a fresh high band
    const a = accrueTranche(t, PLAN, addDays(T0, 42)).cumulativeCents;
    const b = accrueTranche(t, PLAN, addDays(T0, 28)).cumulativeCents;
    expect(a - b).toBe(Math.round((60_000 * 500 * 14) / 140_000));
  });
  it("same-day payment: reduction on origin date means zero charge", () => {
    const t = tr(50_000, [{ effectiveDate: T0, cents: 50_000 }]);
    expect(accrueTranche(t, PLAN, addDays(T0, 20)).cumulativeCents).toBe(0);
  });
  it("leap day counts as a calendar day", () => {
    const t = { ...tr(100_000), originDate: "2028-02-27" };
    expect(accrueTranche(t, PLAN, "2028-03-01").cumulativeCents).toBe(
      Math.round((100_000 * 1250 * 3) / 140_000),
    );
  });
  it("rejects reductions exceeding disbursed principal", () => {
    expect(() =>
      accrueTranche(
        tr(1000, [{ effectiveDate: addDays(T0, 1), cents: 2000 }]),
        PLAN,
        addDays(T0, 5),
      ),
    ).toThrow();
  });
  it("rate plan validation: gaps, overlaps, closed final band", () => {
    expect(() =>
      validateRatePlan({
        version: "x",
        synthetic: true,
        bands: [
          { startFortnight: 1, endFortnight: 2, rateBps: 1 },
          { startFortnight: 4, endFortnight: null, rateBps: 1 },
        ],
      }),
    ).toThrow();
    expect(() =>
      validateRatePlan({
        version: "x",
        synthetic: true,
        bands: [{ startFortnight: 1, endFortnight: 3, rateBps: 1 }],
      }),
    ).toThrow();
    expect(() =>
      validateRatePlan({ version: "x", synthetic: true, bands: [] }),
    ).toThrow();
  });
  it("property: posting increments never inflate vs one-shot accrual (carry)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5_000_000 }),
        fc.array(fc.integer({ min: 1, max: 20 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (p, steps) => {
          let posted = 0;
          let day = 0;
          for (const s of steps) {
            day += s;
            const cum = accrueTranche(
              tr(p),
              PLAN,
              addDays(T0, day),
            ).cumulativeCents;
            posted += incrementToPost(cum, posted);
          }
          expect(posted).toBe(
            accrueTranche(tr(p), PLAN, addDays(T0, day)).cumulativeCents,
          );
        },
      ),
    );
  });
  it("property: interest is monotonic non-decreasing in time and no compounding", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 50 }),
        (p, d1, extra) => {
          const a = accrueTranche(tr(p), PLAN, addDays(T0, d1)).cumulativeCents;
          const b = accrueTranche(
            tr(p),
            PLAN,
            addDays(T0, d1 + extra),
          ).cumulativeCents;
          expect(b).toBeGreaterThanOrEqual(a);
          // simple interest upper bound: never above principal * max rate * days / 140000 (+1 rounding)
          expect(b).toBeLessThanOrEqual(
            Math.ceil((p * 1250 * (d1 + extra)) / 140_000) + 1,
          );
        },
      ),
    );
  });
});
