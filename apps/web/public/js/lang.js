import { KIRIBATI } from "./kiribati.js";

/*
 * English or Kiribati. The English text in the code is also the key: t("Sign in") looks it up in kiribati.js and falls back to
 * English when it is not there. No page code here, so it can be tested on its own.
 */

/** Screens that can be shown in Kiribati. All others stay in English, above all agreements: what is signed must not change. */
export const TRANSLATED = [
  "signin",
  "expired",
  "register",
  "reset",
  "home",
  "loans",
  "loan",
  "pay",
  "account",
];

const WORDS = new Map(KIRIBATI.map(([en, gil]) => [en, gil]));
let chosen = "en";
let page = "en";

/** What the person picked: used for the menu and the strips at the top. */
export const chosenLanguage = () => chosen;
/** What the open screen is written in. */
export const pageLanguage = () => page;
export const setPage = (screen) =>
  (page = TRANSLATED.includes(screen) ? chosen : "en");

/** `vars` fill {places}. They go in as they are, so names, amounts and dates are never translated. */
export function t(text, vars, language = page) {
  const s = language === "gil" ? (WORDS.get(text) ?? text) : text;
  return vars
    ? s.replace(/\{(\w+)\}/g, (all, k) =>
        Object.hasOwn(vars, k) ? String(vars[k]) : all,
      )
    : s;
}
/** The same, in the language the person picked, whatever the open screen is written in. */
export const tMenu = (text, vars) => t(text, vars, chosen);

export const setLanguage = (language) => (chosen = language);

/* The choice is not private, and is needed before anybody signs in, so it is a plain cookie on this device. */
export const readChoice = (cookies) =>
  /(?:^|;\s*)lang=gil(?:;|$)/.test(cookies) ? "gil" : "en";
export const choiceCookie = (language) =>
  `lang=${language}; Max-Age=31536000; Path=/; SameSite=Lax`;
