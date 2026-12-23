import {
  addDays,
  compareDates,
  daysBetween,
} from "../../../../packages/domain/src";
import { randomToken, sha256Hex } from "../crypto";
import type { Db } from "../db";
import { stmt } from "../db";
import {
  Ctx,
  auditBase,
  normalizeReference,
  notFound,
  requireOwner,
  run,
  tarawaDate,
} from "../lending/commands";
import { AppError } from "../util";
import { EntryKind, bad, planBusinessEntry, text } from "./business";
import { isoDate } from "./reports";

/*
 * Bank reconciliation. There is NO bank connection and no automatic feed: the owner supplies a statement as CSV text or JSON
 * lines plus the statement's own opening and closing balances. The system proves the lines add up, stores them immutably and
 * lets the owner match each statement line to ONE ledger line on that account's ledger account (same signed amount).
 *
 *   - auto-match pairs only unambiguous 1:1 candidates (same amount, within +/- 5 days, unique on BOTH sides); ties go to manual
 *   - a bank line with no ledger line (a bank fee, an owner drawing, a capital deposit) is BOOKED: one command records the
 *     business entry and matches it in the same atomic batch
 *   - a statement can be reconciled only when every line has a live match and the previous statement is reconciled
 *   - matches are never edited or deleted: an unmatch keeps a record with its reason
 * The database refuses a match whose amount, account or journal state disagrees with the statement line (migration 0015).
 */

const MAX_LINES = 2000;
const MAX_CSV_CHARS = 500_000;
const MAX_LINE_CENTS = 1_000_000_000_000; // a typo guard, not a business rule
export const MATCH_WINDOW_DAYS = 5;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface StatementLineInput {
  date: string;
  description: string;
  amountCents: number;
  reference?: string;
}

/** Strict decimal dollars -> cents. No thousands separators, no currency symbols, at most two decimals. */
export function parseCents(raw: string): number | null {
  const m = /^([+-])?(\d{1,12})(?:\.(\d{1,2}))?$/.exec(raw.trim());
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] === "-" ? -cents : cents;
}

function csvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let k = 0; k < input.length; k++) {
    const ch = input[k]!;
    if (quoted) {
      if (ch === '"') {
        if (input[k + 1] === '"') {
          field += '"';
          k++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[k + 1] === "\n") k++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw bad("csv", "unterminated quote");
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

/** Header row required: date,description,amount[,reference]. Dates are YYYY-MM-DD; amounts are plain decimals, negative = out. */
export function parseStatementCsv(input: string): StatementLineInput[] {
  if (typeof input !== "string" || input.length > MAX_CSV_CHARS)
    throw bad("csv", "too large");
  const rows = csvRows(input.replace(/^\uFEFF/, ""));
  const head = (rows.shift() ?? []).map((h) => h.trim().toLowerCase());
  const ok =
    (head.length === 3 || head.length === 4) &&
    head[0] === "date" &&
    head[1] === "description" &&
    head[2] === "amount" &&
    (head.length === 3 || head[3] === "reference");
  if (!ok)
    throw bad("csv", "header must be date,description,amount[,reference]");
  if (rows.length > MAX_LINES) throw bad("csv", `at most ${MAX_LINES} lines`);
  return rows.map((r, idx) => {
    if (r.length !== head.length)
      throw bad("csv", `line ${idx + 1}: wrong number of columns`);
    const cents = parseCents(r[2]!);
    if (cents === null)
      throw bad("csv", `line ${idx + 1}: amount must be a plain decimal`);
    return {
      date: r[0]!.trim(),
      description: r[1]!,
      amountCents: cents,
      ...(head.length === 4 && r[3]!.trim() !== "" ? { reference: r[3]! } : {}),
    };
  });
}

const money = (v: unknown, field: string) => {
  if (
    typeof v !== "number" ||
    !Number.isSafeInteger(v) ||
    Math.abs(v) > MAX_LINE_CENTS
  )
    throw bad(field, "must be a whole number of cents");
  return v;
};

export async function importBankStatement(
  c: Ctx,
  i: {
    accountId: string;
    periodStart: string;
    periodEnd: string;
    openingCents: number;
    closingCents: number;
    lines?: StatementLineInput[];
    csv?: string;
  },
) {
  requireOwner(c);
  const id = `BST-${randomToken(8)}`;
  return run(
    c,
    "bank.import",
    i,
    auditBase(c, "bank.statement_imported", "bank_statement", id, undefined, {
      accountId: i.accountId,
      source: i.csv !== undefined ? "CSV" : "JSON",
    }),
    async () => {
      if ((i.csv === undefined) === (i.lines === undefined))
        throw bad("lines", "give exactly one of lines or csv");
      const start = isoDate(i.periodStart, "periodStart");
      const end = isoDate(i.periodEnd, "periodEnd");
      if (compareDates(start, end) > 0)
        throw bad("periodEnd", "must not be before periodStart");
      if (compareDates(end, tarawaDate(c.now)) > 0)
        throw bad("periodEnd", "must not be in the future");
      const opening = money(i.openingCents, "openingCents");
      const closing = money(i.closingCents, "closingCents");

      const raw = i.csv !== undefined ? parseStatementCsv(i.csv) : i.lines!;
      if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_LINES)
        throw bad("lines", `between 1 and ${MAX_LINES} lines`);
      let sum = 0;
      const lines = raw.map((l, idx) => {
        const f = `lines[${idx}]`;
        if (typeof l !== "object" || l === null) throw bad(f);
        const date = isoDate(l.date, `${f}.date`);
        if (compareDates(date, start) < 0 || compareDates(date, end) > 0)
          throw bad(`${f}.date`, "outside the statement period");
        const amount = money(l.amountCents, `${f}.amountCents`);
        if (amount === 0) throw bad(`${f}.amountCents`, "must not be zero");
        const description = text(l.description, `${f}.description`, 200, true)!;
        const ref = text(l.reference, `${f}.reference`, 128, false);
        sum += amount;
        return {
          id: `BSL-${randomToken(8)}`,
          date,
          amount,
          description,
          ref: ref ? normalizeReference(ref) : null,
        };
      });
      if (opening + sum !== closing)
        throw new AppError(
          422,
          "STATEMENT_DOES_NOT_ADD_UP",
          "Opening balance plus the lines does not equal the closing balance",
          { differenceCents: String(closing - (opening + sum)) },
        );

      const acct = await c.db.first<{ ledger_account_id: string }>(
        "SELECT ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
        [i.accountId],
      );
      if (!acct) throw bad("accountId", "unknown account");
      const shared = await c.db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM financial_accounts WHERE ledger_account_id = ? AND status = 'ACTIVE'",
        [acct.ledger_account_id],
      );
      if (Number(shared!.n) > 1)
        throw new AppError(
          409,
          "SHARED_LEDGER_ACCOUNT",
          "Another active account uses the same ledger account, so lines cannot be matched safely",
        );

      const fingerprint = await sha256Hex(
        JSON.stringify([
          i.accountId,
          start,
          end,
          opening,
          closing,
          lines.map((l) => [l.date, l.amount, l.description, l.ref]),
        ]),
      );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM bank_statements WHERE financial_account_id = ? AND fingerprint = ?",
          [i.accountId, fingerprint],
        )
      )
        throw new AppError(
          409,
          "DUPLICATE_STATEMENT",
          "This statement has already been imported",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM bank_statements WHERE financial_account_id = ? AND period_start <= ? AND period_end >= ?",
          [i.accountId, end, start],
        )
      )
        throw new AppError(
          409,
          "PERIOD_OVERLAP",
          "This period overlaps a statement already imported for that account",
        );
      const prev = await c.db.first<{ closing_cents: number }>(
        "SELECT closing_cents FROM bank_statements WHERE financial_account_id = ? AND period_end < ? ORDER BY period_end DESC LIMIT 1",
        [i.accountId, start],
      );
      if (prev && Number(prev.closing_cents) !== opening)
        throw new AppError(
          409,
          "STATEMENT_GAP",
          "The opening balance does not equal the previous statement's closing balance",
        );
      const next = await c.db.first<{ opening_cents: number }>(
        "SELECT opening_cents FROM bank_statements WHERE financial_account_id = ? AND period_start > ? ORDER BY period_start LIMIT 1",
        [i.accountId, end],
      );
      if (next && Number(next.opening_cents) !== closing)
        throw new AppError(
          409,
          "STATEMENT_GAP",
          "The closing balance does not equal the next statement's opening balance",
        );

      return {
        statements: [
          stmt(
            "INSERT INTO bank_statements(id,financial_account_id,period_start,period_end,opening_cents,closing_cents,line_count,fingerprint,imported_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            id,
            i.accountId,
            start,
            end,
            opening,
            closing,
            lines.length,
            fingerprint,
            c.actor.userId,
            c.now,
          ),
          // one statement for all lines: D1 limits how many queries one request may make
          stmt(
            `INSERT INTO bank_statement_lines(id,statement_id,line_no,txn_date,amount_cents,description,normalized_reference)
               SELECT json_extract(value,'$[0]'), ?, key + 1, json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]'), json_extract(value,'$[4]') FROM json_each(?)`,
            id,
            JSON.stringify(
              lines.map((l) => [l.id, l.date, l.amount, l.description, l.ref]),
            ),
          ),
        ],
        outcome: { statementId: id, lineCount: lines.length },
      };
    },
  );
}

/* ------------------------------------------------------------------ matching */

interface LineCtx {
  line_id: string;
  amount_cents: number;
  txn_date: string;
  description: string;
  normalized_reference: string | null;
  statement_id: string;
  status: string;
  financial_account_id: string;
  ledger_account_id: string;
  active_match: string | null;
}

async function loadLine(db: Db, lineId: string): Promise<LineCtx> {
  const r = await db.first<LineCtx>(
    `SELECT l.id AS line_id, l.amount_cents, l.txn_date, l.description, l.normalized_reference, s.id AS statement_id, s.status,
            s.financial_account_id, f.ledger_account_id,
            (SELECT m.id FROM bank_matches m WHERE m.statement_line_id = l.id AND m.unmatched_at IS NULL) AS active_match
       FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
       JOIN financial_accounts f ON f.id = s.financial_account_id WHERE l.id = ?`,
    [lineId],
  );
  if (!r) throw notFound();
  return r;
}

const open = (l: { status: string }) => {
  if (l.status !== "OPEN")
    throw new AppError(
      409,
      "BAD_STATE",
      "That statement is already reconciled",
    );
};

interface LedgerRow {
  id: string;
  journal_id: string;
  effective_date: string;
  description: string;
  source_type: string;
  amount: number;
}

const LEDGER_SELECT = `SELECT jl.id, jl.journal_id, j.effective_date, j.description, j.source_type, jl.debit_cents - jl.credit_cents AS amount
  FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
  WHERE j.status = 'POSTED' AND jl.account_id = ?
    AND NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.journal_line_id = jl.id AND m.unmatched_at IS NULL)`;

const matchRow = (
  c: Ctx,
  id: string,
  lineId: string,
  jlId: string,
  m: string,
) =>
  stmt(
    "INSERT INTO bank_matches(id,statement_line_id,journal_line_id,method,matched_by,matched_at) VALUES (?,?,?,?,?,?)",
    id,
    lineId,
    jlId,
    m,
    c.actor.userId,
    c.now,
  );

export async function autoMatchStatement(c: Ctx, i: { statementId: string }) {
  requireOwner(c);
  return run(
    c,
    "bank.auto_match",
    i,
    auditBase(c, "bank.auto_matched", "bank_statement", i.statementId),
    async () => {
      const s = await c.db.first<{ status: string; ledger_account_id: string }>(
        "SELECT s.status, f.ledger_account_id FROM bank_statements s JOIN financial_accounts f ON f.id = s.financial_account_id WHERE s.id = ?",
        [i.statementId],
      );
      if (!s) throw notFound();
      open(s);
      const lines = await c.db.all<{
        id: string;
        txn_date: string;
        amount_cents: number;
      }>(
        "SELECT l.id, l.txn_date, l.amount_cents FROM bank_statement_lines l WHERE l.statement_id = ? AND NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = l.id AND m.unmatched_at IS NULL) ORDER BY l.line_no",
        [i.statementId],
      );
      if (lines.length === 0)
        return { statements: [], outcome: { matched: 0, unmatched: 0 } };
      const dates = lines.map((l) => l.txn_date).sort();
      const lo = addDays(dates[0]!, -MATCH_WINDOW_DAYS);
      const hi = addDays(dates[dates.length - 1]!, MATCH_WINDOW_DAYS);
      const ledger = await c.db.all<LedgerRow>(
        `${LEDGER_SELECT} AND j.effective_date >= ? AND j.effective_date <= ? ORDER BY j.effective_date, jl.id`,
        [s.ledger_account_id, lo, hi],
      );
      const near = (a: string, b: string) =>
        Math.abs(daysBetween(a, b)) <= MATCH_WINDOW_DAYS;
      const candidatesOf = (l: (typeof lines)[number]) =>
        ledger.filter(
          (g) =>
            Number(g.amount) === Number(l.amount_cents) &&
            near(g.effective_date, l.txn_date),
        );
      const linesOf = (g: LedgerRow) =>
        lines.filter(
          (l) =>
            Number(g.amount) === Number(l.amount_cents) &&
            near(g.effective_date, l.txn_date),
        );
      const pairs: [string, string, string][] = [];
      for (const l of lines) {
        const cand = candidatesOf(l);
        if (cand.length !== 1) continue;
        const g = cand[0]!;
        if (linesOf(g).length !== 1) continue; // ambiguous from the ledger side: leave both for the owner
        pairs.push([`BMT-${randomToken(8)}`, l.id, g.id]);
      }
      return {
        statements: pairs.length
          ? [
              stmt(
                `INSERT INTO bank_matches(id,statement_line_id,journal_line_id,method,matched_by,matched_at)
                   SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'), 'AUTO', ?, ? FROM json_each(?)`,
                c.actor.userId,
                c.now,
                JSON.stringify(pairs),
              ),
            ]
          : [],
        outcome: {
          matched: pairs.length,
          unmatched: lines.length - pairs.length,
        },
      };
    },
  );
}

export async function matchLine(
  c: Ctx,
  i: { lineId: string; journalLineId: string },
) {
  requireOwner(c);
  return run(
    c,
    "bank.match",
    i,
    auditBase(c, "bank.line_matched", "bank_statement_line", i.lineId),
    async () => {
      const l = await loadLine(c.db, i.lineId);
      open(l);
      if (l.active_match)
        throw new AppError(
          409,
          "ALREADY_MATCHED",
          "That line is already matched",
        );
      const g = await c.db.first<{
        account_id: string;
        amount: number;
        status: string;
        used: number;
      }>(
        `SELECT jl.account_id, jl.debit_cents - jl.credit_cents AS amount, j.status,
                (SELECT COUNT(*) FROM bank_matches m WHERE m.journal_line_id = jl.id AND m.unmatched_at IS NULL) AS used
           FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id WHERE jl.id = ?`,
        [i.journalLineId],
      );
      if (!g) throw bad("journalLineId", "unknown ledger line");
      if (g.status !== "POSTED") throw bad("journalLineId", "not posted");
      if (g.account_id !== l.ledger_account_id)
        throw bad("journalLineId", "not on this bank account");
      if (Number(g.amount) !== Number(l.amount_cents))
        throw bad("journalLineId", "amount differs from the statement line");
      if (Number(g.used) > 0)
        throw new AppError(
          409,
          "ALREADY_MATCHED",
          "That ledger line is already matched",
        );
      const id = `BMT-${randomToken(8)}`;
      return {
        statements: [matchRow(c, id, l.line_id, i.journalLineId, "MANUAL")],
        outcome: { matchId: id },
      };
    },
  );
}

export async function unmatchLine(
  c: Ctx,
  i: { matchId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "bank.unmatch",
    i,
    auditBase(c, "bank.line_unmatched", "bank_match", i.matchId),
    async () => {
      const reason = text(i.reason, "reason", 500, true)!;
      if (reason.length < 10) throw bad("reason", "at least 10 characters");
      const m = await c.db.first<{
        unmatched_at: string | null;
        status: string;
      }>(
        "SELECT m.unmatched_at, s.status FROM bank_matches m JOIN bank_statement_lines l ON l.id = m.statement_line_id JOIN bank_statements s ON s.id = l.statement_id WHERE m.id = ?",
        [i.matchId],
      );
      if (!m) throw notFound();
      open(m);
      if (m.unmatched_at !== null)
        throw new AppError(409, "BAD_STATE", "Already unmatched");
      return {
        statements: [
          stmt(
            "UPDATE bank_matches SET unmatched_at = ?, unmatched_by = ?, unmatch_reason = ? WHERE id = ? AND unmatched_at IS NULL",
            c.now,
            c.actor.userId,
            reason,
            i.matchId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { matchId: i.matchId },
      };
    },
  );
}

/** Records the business entry a bank line represents AND matches it, atomically. Inflows can only be owner capital. */
export async function bookStatementLine(
  c: Ctx,
  i: {
    lineId: string;
    kind: EntryKind;
    categoryCode?: string;
    description?: string;
    payee?: string;
  },
) {
  requireOwner(c);
  const entryId = `BEN-${randomToken(8)}`;
  return run(
    c,
    "bank.book",
    i,
    auditBase(
      c,
      "bank.line_booked",
      "bank_statement_line",
      i.lineId,
      undefined,
      {
        kind: i.kind,
        entryId,
      },
    ),
    async () => {
      const l = await loadLine(c.db, i.lineId);
      open(l);
      if (l.active_match)
        throw new AppError(
          409,
          "ALREADY_MATCHED",
          "That line is already matched",
        );
      const inflow = Number(l.amount_cents) > 0;
      if (inflow && i.kind !== "CAPITAL_IN")
        throw bad("kind", "money in can only be booked as owner capital");
      if (!inflow && i.kind === "CAPITAL_IN")
        throw bad("kind", "money out cannot be owner capital");
      const plan = await planBusinessEntry(c, entryId, {
        kind: i.kind,
        amountCents: Math.abs(Number(l.amount_cents)),
        entryDate: l.txn_date,
        accountId: l.financial_account_id,
        categoryCode: i.categoryCode,
        description: i.description ?? l.description,
        payee: i.payee,
        reference: l.normalized_reference ?? undefined,
      });
      const matchId = `BMT-${randomToken(8)}`;
      return {
        statements: [
          ...plan.statements,
          stmt(
            "INSERT INTO bank_matches(id,statement_line_id,journal_line_id,method,matched_by,matched_at) SELECT ?, ?, jl.id, 'BOOKED', ?, ? FROM journal_lines jl WHERE jl.journal_id = ? AND jl.account_id = ?",
            matchId,
            l.line_id,
            c.actor.userId,
            c.now,
            plan.outcome.journalId,
            l.ledger_account_id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { ...plan.outcome, matchId },
      };
    },
  );
}

export async function reconcileStatement(c: Ctx, i: { statementId: string }) {
  requireOwner(c);
  return run(
    c,
    "bank.reconcile",
    i,
    auditBase(c, "bank.statement_reconciled", "bank_statement", i.statementId),
    async () => {
      const s = await c.db.first<{
        status: string;
        financial_account_id: string;
        period_start: string;
      }>(
        "SELECT status, financial_account_id, period_start FROM bank_statements WHERE id = ?",
        [i.statementId],
      );
      if (!s) throw notFound();
      open(s);
      const u = await c.db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM bank_statement_lines l WHERE l.statement_id = ? AND NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = l.id AND m.unmatched_at IS NULL)",
        [i.statementId],
      );
      if (Number(u!.n) > 0)
        throw new AppError(
          409,
          "UNMATCHED_LINES",
          "Every statement line must be matched first",
          { unmatched: String(Number(u!.n)) },
        );
      const p = await c.db.first<{ status: string }>(
        "SELECT status FROM bank_statements WHERE financial_account_id = ? AND period_end < ? ORDER BY period_end DESC LIMIT 1",
        [s.financial_account_id, s.period_start],
      );
      if (p && p.status !== "RECONCILED")
        throw new AppError(
          409,
          "PRIOR_NOT_RECONCILED",
          "Reconcile the previous statement first",
        );
      return {
        statements: [
          stmt(
            "UPDATE bank_statements SET status = 'RECONCILED', reconciled_at = ?, reconciled_by = ? WHERE id = ? AND status = 'OPEN'",
            c.now,
            c.actor.userId,
            i.statementId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { statementId: i.statementId, status: "RECONCILED" },
      };
    },
  );
}

/**
 * Re-opens a RECONCILED statement so wrong matches can be unmatched and fixed, then reconciled again. Rules (the database enforces
 * them too): owner, a reason of at least 10 characters, only the LATEST reconciled statement of the account, and no locked month
 * may overlap the statement's period. The reopen record (who, when, why, who had reconciled it) is permanent.
 */
export async function reopenStatement(
  c: Ctx,
  i: { statementId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "bank.reopen",
    i,
    auditBase(c, "bank.statement_reopened", "bank_statement", i.statementId),
    async () => {
      const reason = text(i.reason, "reason", 500, true)!;
      if (reason.length < 10) throw bad("reason", "at least 10 characters");
      const s = await c.db.first<{
        status: string;
        financial_account_id: string;
        period_start: string;
        period_end: string;
      }>(
        "SELECT status, financial_account_id, period_start, period_end FROM bank_statements WHERE id = ?",
        [i.statementId],
      );
      if (!s) throw notFound();
      if (s.status !== "RECONCILED")
        throw new AppError(
          409,
          "BAD_STATE",
          "That statement is not reconciled",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM bank_statements WHERE financial_account_id = ? AND period_start > ? AND status = 'RECONCILED' LIMIT 1",
          [s.financial_account_id, s.period_end],
        )
      )
        throw new AppError(
          409,
          "LATER_RECONCILED",
          "Re-open the latest reconciled statement first",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM period_locks WHERE unlocked_at IS NULL AND month >= substr(?, 1, 7) AND month <= substr(?, 1, 7) LIMIT 1",
          [s.period_start, s.period_end],
        )
      )
        throw new AppError(
          409,
          "PERIOD_LOCKED",
          "Unlock the month first: a locked month overlaps this statement",
        );
      const id = `BRO-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            `INSERT INTO bank_statement_reopens(id,statement_id,seq,reason,was_reconciled_at,was_reconciled_by,reopened_at,reopened_by)
               SELECT ?, id, reopens + 1, ?, reconciled_at, reconciled_by, ?, ? FROM bank_statements WHERE id = ? AND status = 'RECONCILED'`,
            id,
            reason,
            c.now,
            c.actor.userId,
            i.statementId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          stmt(
            "UPDATE bank_statements SET status = 'OPEN', reconciled_at = NULL, reconciled_by = NULL, reopens = reopens + 1 WHERE id = ? AND status = 'RECONCILED'",
            i.statementId,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { statementId: i.statementId, status: "OPEN", reopenId: id },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

const page = (q: URLSearchParams, k: string, def: number, max: number) => {
  const raw = q.get(k);
  if (raw === null) return def;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) > max) throw bad(k);
  return Number(raw);
};

export async function listBankStatements(db: Db, q: URLSearchParams) {
  const limit = Math.max(1, page(q, "limit", 50, 200));
  const offset = page(q, "offset", 0, 1_000_000);
  const acct = q.get("accountId");
  const rows = await db.all<{
    id: string;
    label: string;
    period_start: string;
    period_end: string;
    opening_cents: number;
    closing_cents: number;
    line_count: number;
    status: string;
    matched: number;
    created_at: string;
  }>(
    `SELECT s.id, f.label, s.period_start, s.period_end, s.opening_cents, s.closing_cents, s.line_count, s.status, s.created_at,
            (SELECT COUNT(*) FROM bank_matches m JOIN bank_statement_lines l ON l.id = m.statement_line_id WHERE l.statement_id = s.id AND m.unmatched_at IS NULL) AS matched
       FROM bank_statements s JOIN financial_accounts f ON f.id = s.financial_account_id
      ${acct !== null ? "WHERE s.financial_account_id = ?" : ""}
      ORDER BY s.period_end DESC, s.id LIMIT ? OFFSET ?`,
    [...(acct !== null ? [acct] : []), limit + 1, offset],
  );
  return {
    statements: rows.slice(0, limit).map((r) => ({
      id: r.id,
      account: r.label,
      periodStart: r.period_start,
      periodEnd: r.period_end,
      openingCents: Number(r.opening_cents),
      closingCents: Number(r.closing_cents),
      lineCount: Number(r.line_count),
      matchedCount: Number(r.matched),
      status: r.status,
      createdAt: r.created_at,
    })),
    hasMore: rows.length > limit,
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function getBankStatement(db: Db, id: string) {
  const s = await db.first<{
    id: string;
    label: string;
    financial_account_id: string;
    period_start: string;
    period_end: string;
    opening_cents: number;
    closing_cents: number;
    status: string;
    reconciled_at: string | null;
    created_at: string;
  }>(
    "SELECT s.id, f.label, s.financial_account_id, s.period_start, s.period_end, s.opening_cents, s.closing_cents, s.status, s.reconciled_at, s.created_at FROM bank_statements s JOIN financial_accounts f ON f.id = s.financial_account_id WHERE s.id = ?",
    [id],
  );
  if (!s) throw notFound();
  const lines = await db.all<{
    id: string;
    line_no: number;
    txn_date: string;
    amount_cents: number;
    description: string;
    match_id: string | null;
    journal_line_id: string | null;
    method: string | null;
    journal_id: string | null;
  }>(
    `SELECT l.id, l.line_no, l.txn_date, l.amount_cents, l.description, m.id AS match_id, m.journal_line_id, m.method, jl.journal_id
       FROM bank_statement_lines l
       LEFT JOIN bank_matches m ON m.statement_line_id = l.id AND m.unmatched_at IS NULL
       LEFT JOIN journal_lines jl ON jl.id = m.journal_line_id
      WHERE l.statement_id = ? ORDER BY l.line_no`,
    [id],
  );
  const unmatched = lines.filter((l) => l.match_id === null);
  const reopens = await db.all<{
    id: string;
    seq: number;
    reason: string;
    was_reconciled_at: string;
    reopened_at: string;
  }>(
    "SELECT id, seq, reason, was_reconciled_at, reopened_at FROM bank_statement_reopens WHERE statement_id = ? ORDER BY seq",
    [id],
  );
  return {
    reopens: reopens.map((r) => ({
      id: r.id,
      seq: Number(r.seq),
      reason: r.reason,
      wasReconciledAt: r.was_reconciled_at,
      reopenedAt: r.reopened_at,
    })),
    id: s.id,
    account: s.label,
    periodStart: s.period_start,
    periodEnd: s.period_end,
    openingCents: Number(s.opening_cents),
    closingCents: Number(s.closing_cents),
    status: s.status,
    reconciledAt: s.reconciled_at,
    createdAt: s.created_at,
    summary: {
      lineCount: lines.length,
      matched: lines.length - unmatched.length,
      unmatched: unmatched.length,
      unmatchedNetCents: unmatched.reduce(
        (a, l) => a + Number(l.amount_cents),
        0,
      ),
    },
    lines: lines.map((l) => ({
      id: l.id,
      lineNo: Number(l.line_no),
      date: l.txn_date,
      amountCents: Number(l.amount_cents),
      description: l.description,
      match: l.match_id
        ? {
            id: l.match_id,
            method: l.method,
            journalLineId: l.journal_line_id,
            journalId: l.journal_id,
          }
        : null,
    })),
  };
}

/** Unmatched ledger lines that could pair with this statement line: same signed amount, within the window. */
export async function lineCandidates(db: Db, lineId: string) {
  const l = await loadLine(db, lineId);
  const rows = await db.all<LedgerRow>(
    `${LEDGER_SELECT} AND j.effective_date >= ? AND j.effective_date <= ? ORDER BY j.effective_date, jl.id`,
    [
      l.ledger_account_id,
      addDays(l.txn_date, -MATCH_WINDOW_DAYS),
      addDays(l.txn_date, MATCH_WINDOW_DAYS),
    ],
  );
  return {
    candidates: rows
      .filter((g) => Number(g.amount) === Number(l.amount_cents))
      .map((g) => ({
        journalLineId: g.id,
        journalId: g.journal_id,
        effectiveDate: g.effective_date,
        description: g.description,
        sourceType: g.source_type,
        amountCents: Number(g.amount),
      })),
  };
}

/**
 * Where the books and the bank stand at the statement's end date.
 *   expected book = statement closing + ledger items not on any statement - bank lines not yet in the books - first opening
 * `unexplainedCents` is book minus that figure. It is 0 when the statement chain and the ledger tell the same story, and
 * non-zero e.g. when a matched ledger line is dated after the statement period. It is a flag for the owner, not an audit opinion.
 */
export async function bankPosition(db: Db, statementId: string) {
  const s = await db.first<{
    financial_account_id: string;
    ledger_account_id: string;
    period_end: string;
    closing_cents: number;
  }>(
    "SELECT s.financial_account_id, f.ledger_account_id, s.period_end, s.closing_cents FROM bank_statements s JOIN financial_accounts f ON f.id = s.financial_account_id WHERE s.id = ?",
    [statementId],
  );
  if (!s) throw notFound();
  const book = await db.first<{ n: number | null }>(
    "SELECT SUM(jl.debit_cents - jl.credit_cents) AS n FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id WHERE j.status = 'POSTED' AND jl.account_id = ? AND j.effective_date <= ?",
    [s.ledger_account_id, s.period_end],
  );
  const outstanding = await db.all<LedgerRow>(
    `${LEDGER_SELECT} AND j.effective_date <= ? ORDER BY j.effective_date, jl.id LIMIT 500`,
    [s.ledger_account_id, s.period_end],
  );
  const outstandingNet = await db.first<{ n: number | null }>(
    `SELECT SUM(x.amount) AS n FROM (${LEDGER_SELECT} AND j.effective_date <= ?) x`,
    [s.ledger_account_id, s.period_end],
  );
  const unmatchedBank = await db.first<{ n: number | null }>(
    `SELECT SUM(l.amount_cents) AS n FROM bank_statement_lines l JOIN bank_statements st ON st.id = l.statement_id
      WHERE st.financial_account_id = ? AND st.period_end <= ?
        AND NOT EXISTS (SELECT 1 FROM bank_matches m WHERE m.statement_line_id = l.id AND m.unmatched_at IS NULL)`,
    [s.financial_account_id, s.period_end],
  );
  const first = await db.first<{ opening_cents: number }>(
    "SELECT opening_cents FROM bank_statements WHERE financial_account_id = ? ORDER BY period_start LIMIT 1",
    [s.financial_account_id],
  );
  const bookCents = Number(book?.n ?? 0);
  const outstandingNetCents = Number(outstandingNet?.n ?? 0);
  const unmatchedBankNetCents = Number(unmatchedBank?.n ?? 0);
  const firstOpening = Number(first?.opening_cents ?? 0);
  const closing = Number(s.closing_cents);
  return {
    asAt: s.period_end,
    bookBalanceCents: bookCents,
    statementClosingCents: closing,
    outstandingLedgerNetCents: outstandingNetCents,
    unmatchedBankNetCents,
    firstStatementOpeningCents: firstOpening,
    unexplainedCents:
      bookCents -
      (closing + outstandingNetCents - unmatchedBankNetCents - firstOpening),
    outstandingLedgerItems: outstanding.map((g) => ({
      journalLineId: g.id,
      journalId: g.journal_id,
      effectiveDate: g.effective_date,
      description: g.description,
      amountCents: Number(g.amount),
    })),
  };
}
