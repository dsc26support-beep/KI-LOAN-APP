import { describe, expect, it } from "vitest";
import {
  accrueTranche,
  addDays,
  validateRatePlan,
} from "../../../packages/domain/src";
import {
  bandsOf,
  blockedWords,
  interestFor,
  parsePercent,
  rateLines,
  reminderWords,
  stepProblems,
  stepsOf,
  // @ts-expect-error plain JavaScript without types
} from "../public/js/terms.js";

describe("loan terms on screen", () => {
  it("reads percentages exactly", () => {
    const cases: [string, number | null][] = [
      ["5", 500],
      ["12.5", 1250],
      [" 12.5 % ", 1250],
      ["0", 0],
      ["0.05", 5],
      ["1,5", 150],
      ["12.345", null],
      ["", null],
      ["-1", null],
      ["1e2", null],
      ["abc", null],
    ];
    for (const [t, v] of cases) expect(parsePercent(t), t).toBe(v);
  });

  it("the example interest is exactly what the server would charge", () => {
    const bands = bandsOf([
      { start: 1, bps: 1250 },
      { start: 3, bps: 505 },
      { start: 6, bps: 0 },
    ]);
    const plan = { version: "x", synthetic: true, bands };
    validateRatePlan(plan);
    for (const cents of [1, 99, 10_001, 45_000, 333_333, 100_000_000])
      for (let n = 1; n <= 8; n++) {
        const t = {
          id: "t",
          originDate: "2026-12-01",
          disbursedCents: cents,
          reductions: [],
        };
        expect(interestFor(cents, bands, n), `${cents} for ${n}`).toBe(
          accrueTranche(t, plan, addDays("2026-12-01", 14 * n)).cumulativeCents,
        );
      }
  });

  it("puts rates in words and turns steps into bands and back", () => {
    const steps = [
      { start: 1, bps: 1250 },
      { start: 2, bps: 700 },
      { start: 4, bps: 500 },
    ];
    expect(rateLines(bandsOf(steps))).toEqual([
      "12.5% each fortnight for fortnight 1",
      "7% each fortnight for fortnights 2 to 3",
      "5% each fortnight from fortnight 4 on",
    ]);
    expect(stepsOf(bandsOf(steps))).toEqual(steps);
    expect(rateLines(bandsOf([{ start: 1, bps: 300 }]))).toEqual([
      "3% each fortnight",
    ]);
  });

  it("explains each wrong step", () => {
    const p = stepProblems([
      { start: 1, bps: null },
      { start: 1, bps: 5001 },
      { start: 2.5, bps: 100 },
      { start: null, bps: 100 },
    ]);
    expect(p[0]).toEqual({ bps: "Enter a rate like 5 or 12.5" });
    expect(p[1].start).toMatch(/later/);
    expect(p[1].bps).toMatch(/50%/);
    expect(p[2].start).toMatch(/whole number/);
    expect(p[3].start).toMatch(/whole number/);
    expect(stepProblems([{ start: 1, bps: 0 }])).toEqual([{}]);
  });

  it("never hides that something blocks a product", () => {
    expect(
      blockedWords(["LIVE_LENDING_ENABLED is not true", "something new"]),
    ).toHaveLength(2);
  });

  it("says what a reminder is about and what it stops", () => {
    const say = (r: object) =>
      reminderWords(r, (d: string) => `<${d}>`).join(" ");
    const check = { kind: "CHECK", name: "Short loan", date: "2027-01-05" };
    expect(say({ ...check, newest: true, stopped: false })).toMatch(
      /check of Short loan is good until <2027-01-05>\. After that day, .* stop/,
    );
    expect(say({ ...check, newest: false, stopped: true })).toMatch(
      /Short loan \(earlier terms\) ran out after <2027-01-05>\. .* are stopped/,
    );
    const year = { kind: "HOLIDAYS", year: "2027", date: "2026-12-01" };
    expect(say({ ...year, changed: false, stopped: false })).toMatch(
      /2027 are not confirmed yet\. From <2026-12-01>/,
    );
    expect(say({ ...year, changed: true, stopped: true })).toMatch(
      /added to 2027.* are stopped until/,
    );
  });
});
