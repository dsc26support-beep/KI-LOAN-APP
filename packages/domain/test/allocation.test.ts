import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { allocatePayment, allocatePrincipalProportionally } from "../src";

describe("T07 allocation: interest -> principal -> fees -> excess", () => {
  it("15,000 payment: 5,000 interest / 8,000 principal / 1,000 fees / 1,000 excess", () => {
    const a = allocatePayment({
      paymentCents: 15_000,
      interestDueCents: 5_000,
      feesDueCents: 1_000,
      tranches: [{ id: "A", principalCents: 8_000 }],
    });
    expect([
      a.interestCents,
      a.principalCents,
      a.feeCents,
      a.excessCents,
    ]).toEqual([5_000, 8_000, 1_000, 1_000]);
  });
  it("with principal 20,000 no fee receives funds", () => {
    const a = allocatePayment({
      paymentCents: 15_000,
      interestDueCents: 5_000,
      feesDueCents: 1_000,
      tranches: [{ id: "A", principalCents: 20_000 }],
    });
    expect([
      a.interestCents,
      a.principalCents,
      a.feeCents,
      a.excessCents,
    ]).toEqual([5_000, 10_000, 0, 0]);
  });
  it("tranche A 60,000 / B 40,000 reduced by 20,000 => 12,000 / 8,000", () => {
    const r = allocatePrincipalProportionally(
      [
        { id: "A", principalCents: 60_000 },
        { id: "B", principalCents: 40_000 },
      ],
      20_000,
    );
    expect(r).toEqual({ A: 12_000, B: 8_000 });
  });
  it("1/1/1 cents with 2 cents reduction hits exactly two tranches, stable ID order", () => {
    const r = allocatePrincipalProportionally(
      [
        { id: "C", principalCents: 1 },
        { id: "A", principalCents: 1 },
        { id: "B", principalCents: 1 },
      ],
      2,
    );
    expect(r).toEqual({ A: 1, B: 1, C: 0 });
  });
  it("fees-only and excess-only payments, zero balances", () => {
    expect(
      allocatePayment({
        paymentCents: 500,
        interestDueCents: 0,
        feesDueCents: 500,
        tranches: [],
      }).feeCents,
    ).toBe(500);
    expect(
      allocatePayment({
        paymentCents: 500,
        interestDueCents: 0,
        feesDueCents: 0,
        tranches: [],
      }).excessCents,
    ).toBe(500);
    expect(
      allocatePayment({
        paymentCents: 0,
        interestDueCents: 10,
        feesDueCents: 10,
        tranches: [{ id: "A", principalCents: 5 }],
      }).interestCents,
    ).toBe(0);
  });
  it("rejects non-integer / negative inputs", () => {
    expect(() =>
      allocatePayment({
        paymentCents: 1.5,
        interestDueCents: 0,
        feesDueCents: 0,
        tranches: [],
      }),
    ).toThrow();
    expect(() =>
      allocatePayment({
        paymentCents: -1,
        interestDueCents: 0,
        feesDueCents: 0,
        tranches: [],
      }),
    ).toThrow();
  });
  it("property: sums exact, no negative balances, strict ordering, deterministic", () => {
    const tranche = fc.array(fc.integer({ min: 0, max: 1_000_000 }), {
      minLength: 0,
      maxLength: 6,
    });
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        tranche,
        (pay, intDue, feeDue, bals) => {
          const tranches = bals.map((b, i) => ({
            id: `T${String(i).padStart(2, "0")}`,
            principalCents: b,
          }));
          const a = allocatePayment({
            paymentCents: pay,
            interestDueCents: intDue,
            feesDueCents: feeDue,
            tranches,
          });
          const P = bals.reduce((x, y) => x + y, 0);
          expect(
            a.interestCents + a.principalCents + a.feeCents + a.excessCents,
          ).toBe(pay);
          expect(a.interestCents).toBe(Math.min(pay, intDue));
          if (a.principalCents > 0)
            expect(a.interestCents).toBe(Math.min(pay, intDue)); // principal only after interest
          if (a.feeCents > 0) expect(a.principalCents).toBe(P); // fees only after principal cleared
          if (a.excessCents > 0) expect(a.feeCents).toBe(feeDue);
          let sum = 0;
          for (const t of tranches) {
            const x = a.principalByTranche[t.id]!;
            expect(x).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThanOrEqual(t.principalCents);
            sum += x;
          }
          expect(sum).toBe(a.principalCents);
          expect(
            allocatePayment({
              paymentCents: pay,
              interestDueCents: intDue,
              feesDueCents: feeDue,
              tranches,
            }),
          ).toEqual(a);
        },
      ),
      { numRuns: 500 },
    );
  });
});
