import {
  ProductVersionForGate,
  evaluateReleaseGate,
} from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import { Db, Stmt, stmt, versionGuardedUpdate } from "../db";
import { AppError, canonicalJson } from "../util";
import { holidaysConfirmed } from "./load";
import {
  Ctx,
  auditBase,
  gateEnv,
  notFound,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";

/*
 * The lender's loan products. Terms belong to a version and a version never changes, so a change makes the next version and existing
 * applications and loans keep theirs. Preparing a product is always allowed; offering it needs the release gate to be open for it, so
 * rates that nobody has checked legally can be written down but never used for real lending.
 */

export const MAX_BANDS = 6;
/** Limits against typing mistakes only. They are NOT legal limits; those need a review. */
export const MAX_RATE_BPS = 5_000;
const MAX_FORTNIGHT = 260;
const MAX_LOAN_CENTS = 100_000_000;
const MAX_GRACE_DAYS = 30;
const MAX_PRODUCTS = 50;

export interface ProductTerms {
  minCents: number;
  maxCents: number;
  graceDays: number;
  bands: {
    startFortnight: number;
    endFortnight: number | null;
    rateBps: number;
  }[];
  fees: { feeType: string; amountCents: number }[];
}
interface VersionRow {
  id: string;
  product_id: string;
  name: string;
  code: string;
  status: "DRAFT" | "ACTIVE" | "RETIRED";
  row_version: number;
  version: number;
  latest: number;
  synthetic: number;
  duration_unit: "WEEK" | "FORTNIGHT" | "MONTH" | null;
  min_cents: number;
  max_cents: number;
  grace_days: number;
  created_at: string;
  uses: number;
  reviewer: string | null;
  review_date: string;
  expiry_date: string;
  jurisdiction: string;
  evidence_sha256: string;
  decision: "APPROVED" | "REJECTED" | "PENDING";
}

/** Versions with everything needed to show them and to ask the gate. Always three queries, however many there are. */
export async function loadVersions(db: Db, where: string, params: string[]) {
  const rows = await db.all<VersionRow>(
    `SELECT v.id, v.product_id, p.name, p.code, p.status, p.row_version, v.version, v.synthetic, v.duration_unit, v.min_cents, v.max_cents, v.grace_days, v.created_at,
      (SELECT MAX(x.version) FROM product_versions x WHERE x.product_id = v.product_id) AS latest,
      (SELECT COUNT(*) FROM applications a WHERE a.product_version_id = v.id AND a.status IN ('SUBMITTED','UNDER_REVIEW','INFO_REQUESTED','APPROVED')) AS uses,
      c.reviewer, c.review_date, c.expiry_date, c.jurisdiction, c.evidence_sha256, c.decision
     FROM product_versions v JOIN products p ON p.id = v.product_id LEFT JOIN compliance_reviews c ON c.id = v.compliance_review_id AND c.product_version_id = v.id
     WHERE ${where} ORDER BY p.rowid, v.version DESC`,
    params,
  );
  const ids = JSON.stringify(rows.map((r) => r.id));
  const bands = await db.all<{
    v: string;
    start_fortnight: number;
    end_fortnight: number | null;
    rate_bps: number;
  }>(
    "SELECT product_version_id AS v, start_fortnight, end_fortnight, rate_bps FROM rate_bands WHERE product_version_id IN (SELECT value FROM json_each(?)) ORDER BY ordinal",
    [ids],
  );
  const fees = await db.all<{
    v: string;
    fee_type: string;
    amount_cents: number;
  }>(
    "SELECT product_version_id AS v, fee_type, amount_cents FROM fee_definitions WHERE product_version_id IN (SELECT value FROM json_each(?)) ORDER BY fee_type",
    [ids],
  );
  return rows.map((row) => ({
    row,
    terms: {
      minCents: row.min_cents,
      maxCents: row.max_cents,
      graceDays: row.grace_days,
      bands: bands
        .filter((b) => b.v === row.id)
        .map((b) => ({
          startFortnight: b.start_fortnight,
          endFortnight: b.end_fortnight,
          rateBps: b.rate_bps,
        })),
      fees: fees
        .filter((f) => f.v === row.id)
        .map((f) => ({ feeType: f.fee_type, amountCents: f.amount_cents })),
    } satisfies ProductTerms,
  }));
}
export type Loaded = Awaited<ReturnType<typeof loadVersions>>[number];

export const LATEST =
  "v.version = (SELECT MAX(x.version) FROM product_versions x WHERE x.product_id = v.product_id)";

function gate(c: Ctx, { row, terms }: Loaded, holidays: boolean) {
  const synthetic = row.synthetic === 1;
  const pv: ProductVersionForGate = {
    id: row.id,
    synthetic,
    durationUnit: row.duration_unit ?? undefined,
    ratePlan: terms.bands.length
      ? { version: row.id, synthetic, bands: terms.bands }
      : undefined,
    compliance: row.reviewer
      ? {
          reviewer: row.reviewer,
          reviewDate: row.review_date,
          expiryDate: row.expiry_date,
          jurisdiction: row.jurisdiction,
          evidenceSha256: row.evidence_sha256,
          decision: row.decision,
        }
      : undefined,
    holidayCalendarReviewed: holidays,
  };
  return evaluateReleaseGate(gateEnv(c), pv);
}

/** The release gate for any number of versions, with the holiday list looked up once. */
export async function gateFor(c: Ctx) {
  const holidays = await holidaysConfirmed(c.db, tarawaDate(c.now));
  return (x: Loaded) => gate(c, x, holidays);
}

/** What can be applied for: the newest version of each offered product. Borrowers see only those whose release gate is open. */
export async function listProductVersions(c: Ctx) {
  const all = await loadVersions(c.db, `p.status = 'ACTIVE' AND ${LATEST}`, []);
  const g = await gateFor(c);
  return all
    .map((x) => ({
      id: x.row.id,
      code: x.row.code,
      name: x.row.name,
      durationUnit: x.row.duration_unit,
      ...x.terms,
      available: g(x).allowed,
      ...(c.actor.role === "OWNER" ? { synthetic: x.row.synthetic === 1 } : {}),
    }))
    .filter((x) => c.actor.role === "OWNER" || x.available);
}

/** The terms one application was made under, and whether those are still the ones on offer. */
export async function applicationProduct(db: Db, versionId: string) {
  const [x] = await loadVersions(db, "v.id = ?", [versionId]);
  return x
    ? {
        name: x.row.name,
        ...x.terms,
        current: x.row.status === "ACTIVE" && x.row.version === x.row.latest,
      }
    : null;
}

/** Applications can only be started or sent on what is on offer now. */
export async function requireOffered(db: Db, versionId: string) {
  const ok = await db.first(
    `SELECT 1 AS x FROM product_versions v JOIN products p ON p.id = v.product_id WHERE v.id = ? AND p.status = 'ACTIVE' AND ${LATEST}`,
    [versionId],
  );
  if (!ok)
    throw new AppError(
      409,
      "PRODUCT_CHANGED",
      "This loan type has changed or is no longer offered. Start a new application",
    );
}

const ownerView = (x: Loaded, g: ReturnType<typeof gate>) => {
  return {
    id: x.row.product_id,
    name: x.row.name,
    status: x.row.status,
    version: x.row.row_version,
    termsVersion: x.row.version,
    versionId: x.row.id,
    termsSince: x.row.created_at,
    ...x.terms,
    allowed: g.allowed,
    needsReview: x.row.synthetic !== 1,
    blockedBy: g.reasons,
  };
};

export async function listProducts(c: Ctx) {
  requireOwner(c);
  const g = await gateFor(c);
  return {
    products: (await loadVersions(c.db, LATEST, [])).map((x) =>
      ownerView(x, g(x)),
    ),
  };
}

export async function getProduct(c: Ctx, id: string) {
  requireOwner(c);
  const all = await loadVersions(c.db, "v.product_id = ?", [id]);
  if (!all.length) throw notFound();
  return {
    ...ownerView(all[0]!, (await gateFor(c))(all[0]!)),
    history: all.map((x) => ({
      termsVersion: x.row.version,
      since: x.row.created_at,
      applications: x.row.uses,
      ...x.terms,
    })),
  };
}

/* ------------------------------------------------------------------ commands */

const bad = (field: string, message: string) =>
  new AppError(422, "VALIDATION", message, { [field]: message });

const whole = (
  v: unknown,
  field: string,
  min: number,
  max: number,
  message: string,
) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
    throw bad(field, message);
  return v;
};

function readTerms(b: Record<string, unknown>): ProductTerms {
  const amount = "Enter an amount from $1 to $1,000,000";
  const minCents = whole(b.minCents, "minCents", 100, MAX_LOAN_CENTS, amount);
  const maxCents = whole(b.maxCents, "maxCents", 100, MAX_LOAN_CENTS, amount);
  if (maxCents < minCents)
    throw bad("maxCents", "The largest loan cannot be less than the smallest");
  const graceDays = whole(
    b.graceDays,
    "graceDays",
    0,
    MAX_GRACE_DAYS,
    `Enter a number of days from 0 to ${MAX_GRACE_DAYS}`,
  );
  if (!Array.isArray(b.bands) || !b.bands.length || b.bands.length > MAX_BANDS)
    throw bad("bands", `Enter from 1 to ${MAX_BANDS} interest rates`);
  const steps = b.bands.map((x: unknown) => {
    const s = (x ?? {}) as Record<string, unknown>;
    return {
      startFortnight: whole(
        s.startFortnight,
        "bands",
        1,
        MAX_FORTNIGHT,
        `A rate must start in a fortnight from 1 to ${MAX_FORTNIGHT}`,
      ),
      rateBps: whole(
        s.rateBps,
        "bands",
        0,
        MAX_RATE_BPS,
        `An interest rate must be from 0% to ${MAX_RATE_BPS / 100}% each fortnight`,
      ),
    };
  });
  if (steps[0]!.startFortnight !== 1)
    throw bad("bands", "The first interest rate must start in fortnight 1");
  if (
    steps.some((s, i) => i && s.startFortnight <= steps[i - 1]!.startFortnight)
  )
    throw bad(
      "bands",
      "Each interest rate must start later than the one above",
    );
  const fees = (
    [
      ["ADMIN", "adminFeeCents"],
      ["LATE_PAYMENT", "lateFeeCents"],
    ] as const
  ).flatMap(([feeType, field]) =>
    b[field] === undefined || b[field] === null
      ? []
      : [
          {
            feeType,
            amountCents: whole(
              b[field],
              field,
              1,
              minCents,
              "A fee must be more than zero and not more than the smallest loan. Leave it empty for no fee",
            ),
          },
        ],
  );
  return {
    minCents,
    maxCents,
    graceDays,
    bands: steps.map((s, i) => ({
      ...s,
      endFortnight: steps[i + 1] ? steps[i + 1]!.startFortnight - 1 : null,
    })),
    fees,
  };
}

function readName(v: unknown): string {
  const s = typeof v === "string" ? v.normalize("NFC").trim() : "";
  if (s.length < 3 || s.length > 60)
    throw bad("name", "Write a name of 3 to 60 characters");
  if (/\p{Cc}|\p{Cf}|\p{Co}|\p{Cs}/u.test(s))
    throw bad(
      "name",
      "This has hidden characters in it. Type it again by hand",
    );
  return s;
}

async function requireFreeName(db: Db, name: string, self: string) {
  const same = await db.all<{ name: string }>(
    "SELECT name FROM products WHERE id <> ? AND status <> 'RETIRED'",
    [self],
  );
  if (same.some((p) => p.name.toLowerCase() === name.toLowerCase()))
    throw bad("name", "Another loan product already has this name");
}

/** Demo and test copies may only ever hold made-up terms, and other copies only real ones, which then wait for a legal review. */
export const isMadeUp = (c: Ctx) =>
  c.env.appEnv === "demo" || c.env.appEnv === "test" ? 1 : 0;

function versionStatements(
  c: Ctx,
  productId: string,
  version: number,
  t: ProductTerms,
): { versionId: string; statements: Stmt[] } {
  const id = `PV-${randomToken(8)}`;
  return {
    versionId: id,
    statements: [
      stmt(
        "INSERT INTO product_versions(id,product_id,version,synthetic,duration_unit,min_cents,max_cents,grace_days,effective_date,created_at) VALUES (?,?,?,?,'FORTNIGHT',?,?,?,?,?)",
        id,
        productId,
        version,
        isMadeUp(c),
        t.minCents,
        t.maxCents,
        t.graceDays,
        tarawaDate(c.now),
        c.now,
      ),
      ...t.bands.map((b, i) =>
        stmt(
          "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,end_fortnight,rate_bps) VALUES (?,?,?,?,?,?)",
          `RB-${randomToken(8)}`,
          id,
          i + 1,
          b.startFortnight,
          b.endFortnight,
          b.rateBps,
        ),
      ),
      ...t.fees.map((f) =>
        stmt(
          "INSERT INTO fee_definitions(id,product_version_id,fee_type,amount_cents,created_by,created_at) VALUES (?,?,?,?,?,?)",
          `FEE-${randomToken(8)}`,
          id,
          f.feeType,
          f.amountCents,
          c.actor.userId,
          c.now,
        ),
      ),
    ],
  };
}

/** Adds a product that is not offered yet. */
export async function createProduct(c: Ctx, b: Record<string, unknown>) {
  requireOwner(c);
  const name = readName(b.name);
  const terms = readTerms(b);
  const id = `PRD-${randomToken(8)}`;
  return run(
    c,
    "product.create",
    { name, terms },
    auditBase(c, "product.create", "product", id, undefined, {
      name,
      ...terms,
    }),
    async () => {
      await requireFreeName(c.db, name, "");
      const n = await c.db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM products",
      );
      if ((n?.n ?? 0) >= MAX_PRODUCTS)
        throw new AppError(
          409,
          "TOO_MANY_PRODUCTS",
          "There are too many loan products. Change one you have instead",
        );
      const v = versionStatements(c, id, 1, terms);
      return {
        statements: [
          stmt(
            "INSERT INTO products(id,code,name,status,created_at) VALUES (?,?,?,'DRAFT',?)",
            id,
            id,
            name,
            c.now,
          ),
          ...v.statements,
        ],
        outcome: { productId: id, productVersionId: v.versionId },
      };
    },
  );
}

async function current(c: Ctx, id: string, expected: unknown) {
  const [x] = await loadVersions(c.db, `v.product_id = ? AND ${LATEST}`, [id]);
  if (!x) throw notFound();
  if (x.row.row_version !== expected)
    throw new AppError(
      409,
      "STALE_VERSION",
      "This loan product was changed on another device",
    );
  return x;
}

/** New name and/or terms. New terms make the next version; applications and loans already made keep the version they have. */
export async function changeProduct(
  c: Ctx,
  id: string,
  b: Record<string, unknown>,
) {
  requireOwner(c);
  const name = readName(b.name);
  const terms = readTerms(b);
  return run(
    c,
    "product.change",
    { id, name, terms, expectedVersion: b.expectedVersion },
    auditBase(c, "product.change", "product", id, undefined, {
      name,
      ...terms,
    }),
    async () => {
      const x = await current(c, id, b.expectedVersion);
      await requireFreeName(c.db, name, id);
      const newTerms = canonicalJson(x.terms) !== canonicalJson(terms);
      if (!newTerms && name === x.row.name)
        throw new AppError(422, "NOTHING_CHANGED", "Nothing has been changed");
      const v = newTerms
        ? versionStatements(c, id, x.row.version + 1, terms)
        : { versionId: x.row.id, statements: [] };
      return {
        statements: [
          ...versionGuardedUpdate(
            "products",
            id,
            x.row.row_version,
            "name = ?",
            [name],
          ),
          ...v.statements,
        ],
        outcome: {
          productId: id,
          productVersionId: v.versionId,
          termsVersion: x.row.version + (newTerms ? 1 : 0),
        },
      };
    },
  );
}

/** Puts a product on offer, or takes it off. Taking it off is always possible; offering needs the release gate to be open for it. */
export async function setProductOffered(
  c: Ctx,
  id: string,
  offered: boolean,
  expectedVersion: unknown,
) {
  requireOwner(c);
  const operation = offered ? "product.offer" : "product.stop";
  return run(
    c,
    operation,
    { id, expectedVersion },
    auditBase(c, operation, "product", id),
    async () => {
      const x = await current(c, id, expectedVersion);
      if ((x.row.status === "ACTIVE") === offered)
        throw new AppError(
          409,
          "BAD_STATE",
          offered ? "This is already offered" : "This is not offered now",
        );
      if (offered) {
        const g = (await gateFor(c))(x);
        if (!g.allowed)
          throw new AppError(
            422,
            "RELEASE_GATE_CLOSED",
            `Release gate closed: ${g.reasons.join("; ")}`,
          );
        await requireFreeName(c.db, x.row.name, id);
      }
      return {
        statements: versionGuardedUpdate(
          "products",
          id,
          x.row.row_version,
          "status = ?",
          [offered ? "ACTIVE" : "RETIRED"],
        ),
        outcome: { productId: id, status: offered ? "ACTIVE" : "RETIRED" },
      };
    },
  );
}
