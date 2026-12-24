import { describe, expect, it } from "vitest";
import {
  buildDueDates,
  equalPrincipalSchedule,
} from "../../../packages/domain/src";
import {
  dayOff,
  evenRows,
  leftOver,
  nextRow,
  rowProblems,
  weekday,
  workingDay,
  // @ts-expect-error plain JavaScript without types
} from "../public/js/plan.js";

const HOLIDAYS = new Map([
  ["2026-12-25", "Christmas Day"],
  ["2027-01-01", "New Year's Day"],
]);
const TODAY = "2026-12-23"; // a Wednesday

describe("the lender's own repayment plan", () => {
  it("starts from exactly the dates and parts the server would make", () => {
    for (const [total, count] of [
      [100_000, 3],
      [70_001, 7],
      [60, 60],
    ] as const) {
      const due = buildDueDates(
        "2026-12-25",
        count,
        new Set(HOLIDAYS.keys()),
        3,
      );
      expect(evenRows(total, count, "2026-12-25", HOLIDAYS)).toEqual(
        equalPrincipalSchedule(total, due.dues).map((p) => ({
          date: p.dueDate,
          cents: p.principalCents,
        })),
      );
    }
  });

  it("knows weekends and holidays, and the next working day", () => {
    expect(weekday("2026-12-23")).toBe("Wednesday");
    expect(dayOff("2026-12-24", HOLIDAYS)).toBeNull();
    expect(dayOff("2026-12-25", HOLIDAYS)).toBe("Christmas Day");
    expect(dayOff("2026-12-26", HOLIDAYS)).toBe("a Saturday");
    expect(dayOff("2026-12-27", HOLIDAYS)).toBe("a Sunday");
    expect(workingDay("2026-12-25", HOLIDAYS)).toBe("2026-12-28");
    expect(workingDay("2026-12-24", HOLIDAYS)).toBe("2026-12-24");
  });

  it("offers the next row a fortnight on, for what is left", () => {
    const rows = [{ date: "2027-01-04", cents: 30_000 }];
    expect(nextRow(rows, 50_000, TODAY, HOLIDAYS)).toEqual({
      date: "2027-01-18",
      cents: 20_000,
    });
    expect(nextRow(rows, 30_000, TODAY, HOLIDAYS).cents).toBeNull();
    // never before today, even when the old plan is long overdue
    expect(
      nextRow([{ date: "2026-06-01", cents: 1 }], 2, TODAY, HOLIDAYS).date,
    ).toBe("2027-01-06");
    expect(nextRow([], 500, TODAY, HOLIDAYS)).toEqual({
      date: "2027-01-06",
      cents: 500,
    });
  });

  it("counts what is left, treating an unreadable amount as nothing", () => {
    const rows = [
      { date: "", cents: 40_000 },
      { date: "", cents: null },
    ];
    expect(leftOver(rows, 50_000)).toBe(10_000);
    expect(leftOver(rows, 30_000)).toBe(-10_000);
  });

  it("marks each row that cannot be saved, and only those", () => {
    const p = rowProblems(
      [
        { date: "2026-12-22", cents: 1 },
        { date: "2026-12-23", cents: 1 },
        { date: "2026-12-23", cents: null },
        { date: "", cents: 0 },
        { date: "2027-01-04", cents: 5 },
        { date: "2072-01-04", cents: 5 },
      ],
      TODAY,
    );
    expect(p[0].date).toMatch(/already passed/);
    expect(p[1]).toEqual({});
    expect(p[2].date).toMatch(/later than/);
    expect(p[2].cents).toBeTruthy();
    expect(p[3]).toEqual({
      date: "Enter a date",
      cents: expect.any(String),
    });
    expect(p[4]).toEqual({});
    expect(p[5].date).toMatch(/10 years/);
  });
});
