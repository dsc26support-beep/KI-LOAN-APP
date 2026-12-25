import { Db, stmt } from "./db";
import { Ctx, auditBase, requireOwner, run } from "./lending/commands";
import { bad, clean } from "./profile";
import { AppError } from "./util";

/*
 * The few friendly messages a lender may put in their own words. Agreements, amounts, warnings and payment safety are not on the
 * list, so nobody can change them here. The app has the same list, with the standard words, in apps/web/public/js/own.js.
 */
export const WORDING_KEYS = [
  "welcome",
  "greeting",
  "noLoan",
  "identity",
  "overdue",
  "thanks",
] as const;
const FIELDS = WORDING_KEYS.flatMap((k) => [`${k}En`, `${k}Gil`]);
/** The only message shown to people who are not signed in. */
const PUBLIC = ["welcomeEn", "welcomeGil"];

/**
 * False until a fluent speaker has checked every line of docs/kiribati-translations.md. While it is false, borrowers can choose
 * Kiribati only in demo and test copies.
 */
const KIRIBATI_CHECKED: boolean = false;
export const kiribatiOffered = (appEnv: unknown) =>
  KIRIBATI_CHECKED || appEnv === "demo" || appEnv === "test";

const newest = (db: Db) =>
  db.first<{ version: number; words_json: string }>(
    "SELECT version, words_json FROM wordings ORDER BY version DESC LIMIT 1",
  );

export async function getWording(db: Db, signedIn: boolean) {
  const r = await newest(db);
  const words = JSON.parse(r?.words_json ?? "{}") as Record<string, string>;
  return {
    wordsVersion: r?.version ?? 0,
    words: Object.fromEntries(
      Object.entries(words).filter(
        ([k]) => FIELDS.includes(k) && (signedIn || PUBLIC.includes(k)),
      ),
    ),
  };
}

/** Saves a new version of all messages. One left out goes back to the standard words. */
export async function saveWording(c: Ctx, b: Record<string, unknown>) {
  requireOwner(c);
  const { expectedVersion, ...given } = b;
  if (!Number.isSafeInteger(expectedVersion))
    throw bad("expectedVersion", "Reload the page and try again");
  const words: Record<string, string> = {};
  for (const k of Object.keys(given)) {
    if (!FIELDS.includes(k)) throw bad(k, "These words cannot be changed");
    const s = clean(b, k, 200, true);
    if (s === null) continue;
    // a number to pay or call belongs with the dated payment instructions, never in a friendly message
    if (/\p{Nd}(?:[\s().\-/]*\p{Nd}){5}/u.test(s))
      throw bad(
        k,
        "Put phone numbers and account numbers under Your business, not here",
      );
    words[k] = s;
  }
  const saved = { words, expectedVersion };
  return run(
    c,
    "wording.save",
    saved,
    auditBase(c, "wording.save", "business", "wording", undefined, saved),
    async () => {
      const at = (await newest(c.db))?.version ?? 0;
      if (at !== expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The wording was changed on another device",
        );
      return {
        statements: [
          stmt(
            "INSERT INTO wordings(version,words_json,created_by,created_at) VALUES (?,?,?,?)",
            at + 1,
            JSON.stringify(words),
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: { version: at + 1 },
      };
    },
  );
}
