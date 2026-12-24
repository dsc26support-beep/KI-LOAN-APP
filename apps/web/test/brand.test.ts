import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DARK,
  LIGHT,
  contrast,
  palette,
  // @ts-expect-error plain JavaScript without types
} from "../public/js/brand.js";

const css = readFileSync(
  fileURLToPath(new URL("../public/app.css", import.meta.url)),
  "utf8",
);

describe("the lender's own colour", () => {
  it("measures contrast as WCAG does", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#767676")).toBeCloseTo(4.54, 2);
  });

  it("stays readable whatever is picked", () => {
    const parts = ["00", "40", "80", "c0", "ff"];
    for (const r of parts)
      for (const g of parts)
        for (const b of parts) {
          const c = `#${r}${g}${b}`;
          const p = palette(c);
          expect(contrast(p.bar, "#ffffff"), c).toBeGreaterThanOrEqual(4.5);
          expect(contrast(p.barDark, "#ffffff"), c).toBeGreaterThanOrEqual(4.5);
          for (const on of LIGHT)
            expect(contrast(p.act, on), c).toBeGreaterThanOrEqual(4.5);
          for (const on of [...DARK, "#06222a"])
            expect(contrast(p.actDark, on), c).toBeGreaterThanOrEqual(4.5);
        }
  });

  it("leaves a colour alone when it already works", () => {
    expect(palette("#7a1f5c").bar).toBe("#7a1f5c");
    expect(palette("#7a1f5c").act).toBe("#7a1f5c");
  });

  it("checks against the backgrounds the stylesheet really uses", () => {
    const names = ["bg", "panel", "red-bg", "gold-bg", "green-bg"];
    const long = (c: string) =>
      c.length === 4 ? c.replace(/[0-9a-f]/g, "$&$&") : c;
    const found = names.map(
      (n) => new RegExp(`--${n}: light-dark\\((#\\w+), (#\\w+)\\)`).exec(css)!,
    );
    expect(found.map((m) => long(m[1]!))).toEqual(LIGHT);
    expect(found.map((m) => long(m[2]!))).toEqual(DARK);
    expect(css).toContain("--act-ink: light-dark(#fff, #06222a)");
  });
});
