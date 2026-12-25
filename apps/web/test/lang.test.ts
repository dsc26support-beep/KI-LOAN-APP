import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LIST, list } from "../../../scripts/translations";
import { WORDING_KEYS, kiribatiOffered } from "../../api/src/wording";

const js = fileURLToPath(new URL("../public/js", import.meta.url));
const load = (f: string) => import(`${js}/${f}`) as Promise<any>;
const lang = await load("lang.js");
const { SLOTS, own } = await load("own.js");
const { KIRIBATI } = (await load("kiribati.js")) as {
  KIRIBATI: [string, string, string?][];
};
const source = (f: string) => readFileSync(`${js}/${f}`, "utf8");
const places = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();

afterEach(() => {
  lang.setLanguage("en");
  lang.setPage("signin");
});

describe("the Kiribati texts", () => {
  it("has each English text once, always with a translation", () => {
    const seen = new Set<string>();
    for (const [en, gil] of KIRIBATI) {
      expect(seen.has(en), en).toBe(false);
      seen.add(en);
      expect(gil.trim(), en).not.toBe("");
    }
  });

  it("keeps every {place}, number and outer space of the English", () => {
    for (const [en, gil] of KIRIBATI) {
      expect(places(gil), en).toEqual(places(en));
      expect((gil.match(/\d+/g) ?? []).sort(), en).toEqual(
        (en.match(/\d+/g) ?? []).sort(),
      );
      expect([/^\s/.test(gil), /\s$/.test(gil)], en).toEqual([
        /^\s/.test(en),
        /\s$/.test(en),
      ]);
    }
  });

  it("covers every text the screens ask for", () => {
    const known = new Set(KIRIBATI.map((r) => r[0]));
    let found = 0;
    for (const f of readdirSync(js))
      for (const m of source(f).matchAll(
        /\bt(?:Menu)?\(\s*("(?:[^"\\]|\\.)*")/g,
      )) {
        found++;
        expect(known, `${f}: ${m[1]}`).toContain(JSON.parse(m[1]!));
      }
    expect(found).toBeGreaterThan(150);
  });

  it("matches the list for the reviewer (run `npm run translations`)", () => {
    expect(readFileSync(LIST, "utf8")).toBe(list());
  });
});

describe("choosing a language", () => {
  it("falls back to English, and never changes what is filled in", () => {
    expect(lang.t("Sign in", null, "gil")).not.toBe("Sign in");
    expect(lang.t("No such text", null, "gil")).toBe("No such text");
    expect(
      lang.t("Correct {what}: {amount}", { what: "$& {amount}", amount: "$1" }),
    ).toBe("Correct $& {amount}: $1");
  });

  it("keeps agreements, receipts, applying and the lender's screens in English", () => {
    lang.setLanguage("gil");
    for (const s of ["signin", "home", "loan", "pay", "account"])
      expect(lang.setPage(s), s).toBe("gil");
    for (const s of [
      "agreement",
      "receipt",
      "apply",
      "application",
      "owner",
      "business",
      "claims",
      "security",
    ])
      expect(lang.setPage(s), s).toBe("en");
    expect(lang.t("Approved")).toBe("Approved"); // on a screen that stays English
    expect(lang.tMenu("Approved")).not.toBe("Approved"); // the menu follows the person
  });

  it("reads the choice from the cookie, and English is the start", () => {
    expect(lang.readChoice("")).toBe("en");
    expect(lang.readChoice("a=1; lang=gil")).toBe("gil");
    expect(lang.readChoice("mylang=gil; lang=gilx")).toBe("en");
    expect(lang.readChoice(lang.choiceCookie("gil"))).toBe("gil");
  });

  it("offers the unchecked draft only in demo and test copies", () => {
    expect(["demo", "test"].map(kiribatiOffered)).toEqual([true, true]);
    for (const env of ["production", "staging", "DEMO", "", undefined, null])
      expect(kiribatiOffered(env), String(env)).toBe(false);
  });
});

describe("the lender's own words", () => {
  it("has the same messages on the server and in the app", () => {
    expect(SLOTS.map((s: { key: string }) => s.key)).toEqual([...WORDING_KEYS]);
  });

  it("uses the lender's words, then the standard ones", () => {
    const standard = "Sent. The lender will check it.";
    expect(own(undefined, "thanks", "en")).toBe(standard);
    expect(own({}, "thanks", "gil")).toBe(lang.t(standard, null, "gil"));
    const w = { thanksEn: "Thank you!", welcomeEn: "Hello" };
    expect(own(w, "thanks", "en")).toBe("Thank you!");
    // English words of their own do not replace a standard Kiribati text, but are better than nothing
    expect(own(w, "thanks", "gil")).toBe(lang.t(standard, null, "gil"));
    expect(own(w, "welcome", "gil")).toBe("Hello");
    expect(own({ thanksGil: "Ko rabwa" }, "thanks", "gil")).toBe("Ko rabwa");
    expect(own({ thanksGil: "Ko rabwa" }, "thanks", "en")).toBe(standard);
    expect(own({}, "welcome", "en")).toBe("");
  });
});
