import { Db, stmt } from "./db";
import { sha256Hex } from "./crypto";
import { Ctx, auditBase, requireOwner, run } from "./lending/commands";
import { cleanLogo, fromBase64, toBase64 } from "./logo";
import { AppError } from "./util";

/*
 * How the lender presents the business. Name, colour, logo and contact details are public (they are on the sign-in page); payment
 * instructions are only for people who are signed in. Saving needs the owner's recent second factor, because changed payment
 * instructions could send borrowers' money to somebody else. Every version is kept.
 */

export const DEFAULT_NAME = "Kiribati Loans";
export const DEFAULT_COLOUR = "#0b4b57";
/** Enough for the largest logo as text plus the other fields. */
export const MAX_PROFILE_BYTES = 220 * 1024;

interface Row {
  version: number;
  name: string;
  colour: string;
  logo_id: string | null;
  phone: string | null;
  address: string | null;
  hours: string | null;
  pay_how: string | null;
  pay_how_since: string | null;
  created_at: string;
}
export const currentProfile = (db: Db) =>
  db.first<Row>(
    "SELECT version, name, colour, logo_id, phone, address, hours, pay_how, pay_how_since, created_at FROM business_profiles ORDER BY version DESC LIMIT 1",
  );
const logoUrl = (id: string | null) =>
  id ? `/api/v1/business-profile/logo/${id}` : null;

export async function getBusiness(db: Db, signedIn: boolean) {
  const p = await currentProfile(db);
  return {
    version: p?.version ?? 0,
    name: p?.name ?? DEFAULT_NAME,
    colour: p?.colour ?? DEFAULT_COLOUR,
    logoUrl: logoUrl(p?.logo_id ?? null),
    phone: p?.phone ?? null,
    address: p?.address ?? null,
    hours: p?.hours ?? null,
    updatedAt: p?.created_at ?? null,
    ...(signedIn
      ? { payHow: p?.pay_how ?? null, payHowSince: p?.pay_how_since ?? null }
      : {}),
  };
}

export async function getLogo(db: Db, id: string): Promise<Uint8Array | null> {
  const r = await db.first<{ b: string }>(
    "SELECT png_base64 AS b FROM business_logos WHERE id = ?",
    [id],
  );
  return r && fromBase64(r.b);
}

/** What the phone uses when the app is added to its home screen. */
export async function installManifest(db: Db) {
  const p = await currentProfile(db);
  const name = p?.name ?? DEFAULT_NAME;
  const logo = logoUrl(p?.logo_id ?? null);
  const icon = (size: number, purpose?: string) => ({
    src: `/icon-${size}.png`,
    sizes: `${size}x${size}`,
    type: "image/png",
    ...(purpose ? { purpose } : {}),
  });
  return {
    name,
    short_name: name,
    description: "See your loan, report payments and read your agreement.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: p?.colour ?? DEFAULT_COLOUR,
    lang: "en",
    icons: logo
      ? [{ src: logo, sizes: "256x256", type: "image/png" }]
      : [icon(192), icon(512), icon(512, "maskable")],
  };
}

export const bad = (field: string, message: string) =>
  new AppError(422, "VALIDATION", message, { [field]: message });

/** Tidy text or null. Characters that are invisible or reverse the reading direction could disguise an account number. */
export function clean(
  b: Record<string, unknown>,
  k: string,
  max: number,
  lines = false,
): string | null {
  const v = b[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(k, "This is not text");
  const s = v
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!s) return null;
  if (s.length > max) throw bad(k, `Use at most ${max} characters`);
  if (
    /\p{Cf}|\p{Co}|\p{Cs}/u.test(s) ||
    /\p{Cc}/u.test(lines ? s.replace(/\n/g, "") : s)
  )
    throw bad(k, "This has hidden characters in it. Type it again by hand");
  return s;
}

/** Saves a new version. `logoPng` left out keeps the logo, null removes it. */
export async function saveBusiness(c: Ctx, b: Record<string, unknown>) {
  requireOwner(c);
  const name = clean(b, "name", 40);
  if (!name || name.length < 2)
    throw bad("name", "Write a name of at least 2 characters");
  const colour = typeof b.colour === "string" ? b.colour.toLowerCase() : "";
  if (!/^#[0-9a-f]{6}$/.test(colour)) throw bad("colour", "Choose a colour");
  const phone = clean(b, "phone", 24);
  if (phone && !/^\+?[0-9][0-9 ()-]{4,}$/.test(phone))
    throw bad("phone", "Enter a phone number like +686 7300 0000");
  const i = {
    name,
    colour,
    phone,
    address: clean(b, "address", 200, true),
    hours: clean(b, "hours", 200, true),
    payHow: clean(b, "payHow", 500, true),
    expectedVersion: b.expectedVersion,
  };
  if (!Number.isSafeInteger(i.expectedVersion))
    throw bad("expectedVersion", "Reload the page and try again");
  let logo: { id: string; png: string } | null | undefined;
  if (b.logoPng === null) logo = null;
  else if (b.logoPng !== undefined) {
    const raw = typeof b.logoPng === "string" ? fromBase64(b.logoPng) : null;
    const png = raw && cleanLogo(raw);
    if (!png)
      throw bad("logo", "This picture cannot be used. Choose another one");
    const s = toBase64(png);
    logo = { id: await sha256Hex(s), png: s };
  }
  const saved = {
    ...i,
    logo: logo === undefined ? "keep" : (logo?.id ?? null),
  };
  return run(
    c,
    "business.save",
    saved,
    // instructions are written out in full: this is the entry to look at if money ever goes to the wrong place
    auditBase(c, "business.save", "business", "profile", undefined, saved),
    async () => {
      const p = await currentProfile(c.db);
      if ((p?.version ?? 0) !== i.expectedVersion)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The business details were changed on another device",
        );
      const version = (p?.version ?? 0) + 1;
      return {
        statements: [
          ...(logo
            ? [
                stmt(
                  "INSERT INTO business_logos(id,png_base64,created_at) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM business_logos WHERE id = ?)",
                  logo.id,
                  logo.png,
                  c.now,
                  logo.id,
                ),
              ]
            : []),
          stmt(
            "INSERT INTO business_profiles(version,name,colour,logo_id,phone,address,hours,pay_how,pay_how_since,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            version,
            i.name,
            i.colour,
            logo === undefined ? (p?.logo_id ?? null) : (logo?.id ?? null),
            i.phone,
            i.address,
            i.hours,
            i.payHow,
            i.payHow === null
              ? null
              : i.payHow === p?.pay_how
                ? p.pay_how_since
                : c.now,
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: { version },
      };
    },
  );
}
