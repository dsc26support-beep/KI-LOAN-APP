import { addDays } from "../../../../packages/domain/src";
import { randomToken, sha256Hex } from "../crypto";
import { stmt } from "../db";
import { AppError, canonicalJson } from "../util";
import {
  Ctx,
  auditBase,
  notFound,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";
import { holidayYears } from "./load";
import { LATEST, Loaded, gateFor, isMadeUp, loadVersions } from "./products";
import { validDate } from "./schedules";

/*
 * The lender records here that somebody qualified has checked a product's terms, and that a year's public holidays are complete.
 * The app cannot know whether either is true: it keeps who said so, when, and a fingerprint of the document. Neither one starts real
 * lending. That needs the LIVE_LENDING_ENABLED switch too, which is outside the app on purpose.
 */

/** Limit against typing mistakes only. How long a check stays good is for the reviewer to say. */
export const MAX_CHECK_DAYS = 731;

const bad = (field: string, message: string) =>
  new AppError(422, "VALIDATION", message, { [field]: message });

function text(
  v: unknown,
  field: string,
  min: number,
  max: number,
  message: string,
) {
  const s = typeof v === "string" ? v.normalize("NFC").trim() : "";
  if (s.length < min || s.length > max) throw bad(field, message);
  if (/[^\P{Cc}\n]|\p{Cf}|\p{Co}|\p{Cs}/u.test(s))
    throw bad(field, "This has hidden characters in it. Type it again by hand");
  return s;
}

/** Says exactly which terms were checked, so a record cannot be made for terms other than those on the lender's screen. */
const termsHash = (x: Loaded) =>
  sha256Hex(
    canonicalJson({
      productVersionId: x.row.id,
      durationUnit: x.row.duration_unit,
      ...x.terms,
    }),
  );

type State = "NONE" | "APPROVED" | "REJECTED" | "EXPIRED";
const stateOf = (x: Loaded, today: string): State =>
  !x.row.reviewer
    ? "NONE"
    : x.row.decision !== "APPROVED"
      ? "REJECTED"
      : x.row.expiry_date < today
        ? "EXPIRED"
        : "APPROVED";

const endsSoon = (x: Loaded, today: string) =>
  x.row.expiry_date <= addDays(today, 30);

async function versionView(c: Ctx, x: Loaded) {
  const today = tarawaDate(c.now);
  const state = stateOf(x, today);
  return {
    id: x.row.id,
    productId: x.row.product_id,
    name: x.row.name,
    termsVersion: x.row.version,
    newest: x.row.version === x.row.latest,
    offered: x.row.status === "ACTIVE",
    ...x.terms,
    termsSha256: await termsHash(x),
    state,
    expiryDate: state === "NONE" ? null : x.row.expiry_date,
    endsSoon: state === "APPROVED" && endsSoon(x, today),
  };
}

async function holidayView(c: Ctx) {
  const today = tarawaDate(c.now);
  const needed = holidayYears(today);
  const first = Number(today.slice(0, 4));
  const years = [String(first), String(first + 1)];
  const all = await c.db.all<{ date: string; name: string }>(
    "SELECT date, name FROM holidays WHERE date >= ? AND date <= ? ORDER BY date",
    [`${years[0]}-01-01`, `${years[1]}-12-31`],
  );
  const said = await c.db.all<{
    year: string;
    holiday_count: number;
    source: string;
    created_at: string;
  }>(
    "SELECT year, holiday_count, source, created_at FROM holiday_confirmations WHERE year IN (?,?) ORDER BY rowid DESC",
    years,
  );
  return years.map((year) => {
    const holidays = all.filter((h) => h.date.startsWith(year));
    const mine = said.filter((s) => s.year === year);
    const now = mine.find((s) => s.holiday_count === holidays.length);
    return {
      year,
      needed: needed.includes(year),
      holidays,
      state: now ? "CONFIRMED" : mine.length ? "CHANGED" : "NONE",
      source: now?.source ?? null,
      confirmedAt: now?.created_at ?? null,
    };
  });
}

/** Terms that need a check: the newest of every product, and older ones that applications or open loans still depend on. */
const IN_USE = `EXISTS (SELECT 1 FROM applications a LEFT JOIN loans l ON l.application_id = a.id WHERE a.product_version_id = v.id
  AND (a.status IN ('SUBMITTED','UNDER_REVIEW','INFO_REQUESTED') OR (a.status = 'APPROVED' AND (l.id IS NULL OR l.closure_status = 'OPEN'))))`;

export async function legalOverview(c: Ctx) {
  requireOwner(c);
  const rows = await loadVersions(c.db, `(${LATEST} OR ${IN_USE})`, []);
  return {
    practice: isMadeUp(c) === 1,
    liveLending:
      c.env.liveLendingEnabled === true || c.env.liveLendingEnabled === "true",
    terms: await Promise.all(rows.map((x) => versionView(c, x))),
    years: await holidayView(c),
  };
}

/**
 * What will soon stop new lending, or has stopped it, because a date has passed: checks with 30 days or less to go, and holiday years,
 * from a month before they are needed. Only for terms on offer or still in use, so a product nobody can get does not nag.
 */
export async function legalReminders(c: Ctx) {
  requireOwner(c);
  const today = tarawaDate(c.now);
  const rows = await loadVersions(
    c.db,
    `((p.status = 'ACTIVE' AND ${LATEST}) OR ${IN_USE})`,
    [],
  );
  const checks = rows
    .map((x) => ({ x, state: stateOf(x, today) }))
    .filter(
      ({ x, state }) =>
        state === "EXPIRED" || (state === "APPROVED" && endsSoon(x, today)),
    )
    .map(({ x, state }) => ({
      kind: "CHECK" as const,
      versionId: x.row.id,
      name: x.row.name,
      newest: x.row.version === x.row.latest,
      stopped: state === "EXPIRED",
      date: x.row.expiry_date,
    }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const month = today.slice(5, 7);
  const years = rows.length ? await holidayView(c) : [];
  const holidays = years
    .filter((y) => y.state !== "CONFIRMED" && (y.needed || month === "11"))
    .map((y) => ({
      kind: "HOLIDAYS" as const,
      year: y.year,
      changed: y.state === "CHANGED",
      stopped: y.needed,
      date: `${Number(y.year) - 1}-12-01`,
    }));
  return {
    practice: isMadeUp(c) === 1,
    reminders: [...holidays, ...checks].sort(
      (a, b) => Number(b.stopped) - Number(a.stopped),
    ),
  };
}

export async function legalCheck(c: Ctx, versionId: string) {
  requireOwner(c);
  const [x] = await loadVersions(c.db, "v.id = ?", [versionId]);
  if (!x) throw notFound();
  const reviews = await c.db.all<{
    id: string;
    decision: string;
    reviewer: string;
    reviewerRole: string | null;
    jurisdiction: string;
    reviewDate: string;
    expiryDate: string;
    evidenceName: string | null;
    evidenceSha256: string;
    notes: string | null;
    recordedAt: string;
  }>(
    `SELECT id, decision, reviewer, reviewer_role AS reviewerRole, jurisdiction, review_date AS reviewDate, expiry_date AS expiryDate,
      evidence_name AS evidenceName, evidence_sha256 AS evidenceSha256, notes, created_at AS recordedAt
     FROM compliance_reviews WHERE product_version_id = ? ORDER BY rowid DESC LIMIT 50`,
    [versionId],
  );
  return {
    ...(await versionView(c, x)),
    practice: isMadeUp(c) === 1,
    blockedBy: (await gateFor(c))(x).reasons,
    reviews,
  };
}

/** Records one check of one version's terms. The newest record counts, so a refusal also takes back an earlier approval. */
export async function recordReview(
  c: Ctx,
  versionId: string,
  b: Record<string, unknown>,
) {
  requireOwner(c);
  const today = tarawaDate(c.now);
  if (b.decision !== "APPROVED" && b.decision !== "REJECTED")
    throw bad("decision", "Choose the result of the check");
  const decision = b.decision;
  const reviewer = text(
    b.reviewer,
    "reviewer",
    3,
    100,
    "Write the full name of the person who checked, 3 to 100 characters",
  );
  const reviewerRole = text(
    b.reviewerRole,
    "reviewerRole",
    3,
    150,
    "Write their job and where they work, 3 to 150 characters",
  );
  const jurisdiction = text(
    b.jurisdiction,
    "jurisdiction",
    2,
    60,
    "Write the country whose law was checked",
  );
  const reviewDate = String(b.reviewDate ?? "");
  if (!validDate(reviewDate) || reviewDate > today)
    throw bad(
      "reviewDate",
      "Enter the date of the check, not later than today",
    );
  // a refusal does not run out; the column needs a date, so it gets the day of the check
  const expiryDate =
    decision === "APPROVED" ? String(b.expiryDate ?? "") : reviewDate;
  if (decision === "APPROVED") {
    if (!validDate(expiryDate) || expiryDate <= today)
      throw bad("expiryDate", "Enter a date after today");
    if (expiryDate > addDays(reviewDate, MAX_CHECK_DAYS))
      throw bad(
        "expiryDate",
        "This cannot be more than 2 years after the check",
      );
  }
  const evidenceSha256 = String(b.evidenceSha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(evidenceSha256))
    throw bad("evidenceSha256", "Choose the signed document");
  const evidenceName = text(
    b.evidenceName,
    "evidenceName",
    1,
    200,
    "The name of the document must be 1 to 200 characters",
  );
  const notes = b.notes
    ? text(b.notes, "notes", 1, 500, "Write at most 500 characters")
    : null;
  if (b.independent !== true)
    throw bad(
      "independent",
      "Confirm that somebody qualified, and not you, made this check",
    );
  const id = `REV-${randomToken(8)}`;
  const record = {
    decision,
    reviewer,
    reviewerRole,
    jurisdiction,
    reviewDate,
    expiryDate,
    evidenceName,
    evidenceSha256,
    notes,
    termsSha256: b.termsSha256,
  };
  return run(
    c,
    "legal.review",
    { versionId, ...record },
    auditBase(c, "legal.review", "product_version", versionId, undefined, {
      reviewId: id,
      ...record,
    }),
    async () => {
      const [x] = await loadVersions(c.db, "v.id = ?", [versionId]);
      if (!x) throw notFound();
      if ((await termsHash(x)) !== b.termsSha256)
        throw new AppError(
          409,
          "TERMS_CHANGED",
          "These terms were changed after you opened this page. Check them again",
        );
      return {
        statements: [
          // Writes nothing if a fee was added since the terms were read; the next statement then fails and undoes it all.
          stmt(
            `INSERT INTO compliance_reviews(id,scope,jurisdiction,reviewer,review_date,expiry_date,evidence_sha256,decision,approved_by,created_at,product_version_id,reviewer_role,evidence_name,terms_sha256,notes)
             SELECT ?,'product terms',?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM fee_definitions WHERE product_version_id = ?) = ?`,
            id,
            jurisdiction,
            reviewer,
            reviewDate,
            expiryDate,
            evidenceSha256,
            decision,
            c.actor.userId,
            c.now,
            versionId,
            reviewerRole,
            evidenceName,
            b.termsSha256 as string,
            notes,
            versionId,
            x.terms.fees.length,
          ),
          stmt(
            "UPDATE product_versions SET compliance_review_id = ? WHERE id = ?",
            id,
            versionId,
          ),
        ],
        outcome: { reviewId: id, decision },
      };
    },
  );
}

/** Says that the holidays entered for a year are all of them. Adding one more later means saying so again. */
export async function confirmHolidays(c: Ctx, b: Record<string, unknown>) {
  requireOwner(c);
  const today = tarawaDate(c.now);
  const year = String(b.year ?? "");
  const now = Number(today.slice(0, 4));
  if (year !== String(now) && year !== String(now + 1))
    throw bad("year", "Only this year and next year can be confirmed");
  const source = text(
    b.source,
    "source",
    5,
    200,
    "Write where the list comes from, 5 to 200 characters",
  );
  const id = `HC-${randomToken(8)}`;
  return run(
    c,
    "holiday.confirm",
    { year, source, count: b.count },
    auditBase(c, "holiday.confirm", "holiday_year", year, undefined, {
      source,
      count: b.count,
    }),
    async () => {
      const r = await c.db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM holidays WHERE substr(date,1,4) = ?",
        [year],
      );
      const n = r?.n ?? 0;
      if (!n)
        throw new AppError(
          409,
          "NO_HOLIDAYS",
          `Enter the public holidays of ${year} first`,
        );
      if (n !== b.count)
        throw new AppError(
          409,
          "STALE_VERSION",
          "The list of holidays has changed. Look at it again",
        );
      return {
        statements: [
          stmt(
            "INSERT INTO holiday_confirmations(id,year,holiday_count,source,confirmed_by,created_at) VALUES (?,?,?,?,?,?)",
            id,
            year,
            n,
            source,
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: { year, count: n },
      };
    },
  );
}
