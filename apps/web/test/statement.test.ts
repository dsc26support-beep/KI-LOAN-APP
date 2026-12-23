import { describe, expect, it } from "vitest";

const load = async () =>
  (await import(
    new URL("../public/js/statement.js", import.meta.url).href
  )) as {
    signedCents(t: string): number | null;
    isoDay(t: string): string | null;
    readLines(t: string): {
      lines: { date: string; description: string; amountCents: number }[];
      problem?: string;
    };
    statementProblem(s: object): string | { diff: number } | null;
  };

describe("statement lines typed or pasted by the lender", () => {
  it("reads signed amounts exactly and refuses anything unclear", async () => {
    const { signedCents } = await load();
    for (const [text, cents] of [
      ["250", 25_000],
      ["-12.5", -1_250],
      ["\u22121,250.05", -125_005],
      ["$20.00", 2_000],
      ["-$20.00", -2_000],
      ["(20.00)", -2_000],
      ["+3.10", 310],
      ["0", 0],
      ["-0.00", 0],
    ] as const)
      expect(Object.is(signedCents(text), cents), text).toBe(true);
    for (const text of ["", "12.345", "1,25", "1e3", "-(5)", "5 CR", "--5"])
      expect(signedCents(text), text).toBeNull();
  });

  it("reads day/month/year and refuses dates that do not exist", async () => {
    const { isoDay } = await load();
    expect(isoDay("3/4/2026")).toBe("2026-04-03");
    expect(isoDay("2026-12-25")).toBe("2026-12-25");
    for (const t of ["31/2/2026", "12/25/2026", "25/12/26", "today"])
      expect(isoDay(t), t).toBeNull();
  });

  it("accepts commas, tabs, quotes and a heading, and names the line that is wrong", async () => {
    const { readLines } = await load();
    expect(
      readLines(
        '\uFEFFDate,Description,Amount\r\n25/12/2026,"Fee, monthly",-2.50\r\n\r\n2026-12-26\tPayment "A"\t1,250.00\r\n',
      ).lines,
    ).toEqual([
      { date: "2026-12-25", description: "Fee, monthly", amountCents: -250 },
      { date: "2026-12-26", description: 'Payment "A"', amountCents: 125_000 },
    ]);
    // an unquoted thousands comma must never be read as a smaller amount
    const bad = readLines("25/12/2026,Payment,10\n26/12/2026,Payment,1,250.00");
    expect(bad.lines).toEqual([]);
    expect(bad.problem).toMatch(/^Line 2/);
    expect(
      readLines("date,description,amount,reference\n25/12/2026,Fee,-2,R1")
        .lines,
    ).toHaveLength(1);
    expect(readLines("25/12/2026,Payment,0").problem).toMatch(/not an amount/);
    expect(readLines("Date,Amount,Description\n").problem).toMatch(/columns/);
    expect(readLines("  \n").problem).toMatch(/at least one/);
  });

  it("explains a statement that does not add up", async () => {
    const { statementProblem } = await load();
    const s = {
      start: "2026-12-01",
      end: "2026-12-31",
      opening: 1_000,
      closing: 750,
      lines: [{ date: "2026-12-25", description: "Fee", amountCents: -250 }],
    };
    expect(statementProblem(s)).toBeNull();
    expect(statementProblem({ ...s, closing: 700 })).toEqual({ diff: -50 });
    expect(statementProblem({ ...s, end: "2026-12-20" })).toMatch(/outside/);
    expect(statementProblem({ ...s, end: "2026-11-20" })).toMatch(/last day/);
  });
});
