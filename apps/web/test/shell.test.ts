import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shell } from "../../../scripts/web-version";

const web = fileURLToPath(new URL("../public", import.meta.url));
const js = readdirSync(`${web}/js`);
const source = (f: string) => readFileSync(`${web}/js/${f}`, "utf8");

describe("app shell", () => {
  it("has an offline cache version that matches the files (run `npm run web:version`)", () => {
    const s = shell();
    expect(s.version).toBe(s.expected);
  });

  it("caches every script and nothing from the API", () => {
    const { files, sw } = shell();
    for (const f of js) expect(files).toContain(`/js/${f}`);
    expect(files.some((f) => f.startsWith("/api"))).toBe(false);
    expect(sw).not.toMatch(/\.put\(/); // nothing is added to the cache at run time
  });

  it("never turns text into markup and never stores secrets in the browser", () => {
    for (const f of js) {
      expect(source(f), f).not.toMatch(
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/,
      );
      expect(source(f), f).not.toMatch(/localStorage\.|sessionStorage\./);
    }
  });

  it("allows no inline or third-party code in the page policy", () => {
    const csp = /Content-Security-Policy: (.*)/.exec(
      readFileSync(`${web}/_headers`, "utf8"),
    )![1]!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe|https?:|\*/);
    expect(readFileSync(`${web}/index.html`, "utf8")).not.toMatch(
      /<script(?![^>]*src=)|\son\w+=|style="/,
    );
  });
});
