import { compareDates } from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import type { Db } from "../db";
import { stmt } from "../db";
import {
  Ctx,
  auditBase,
  normalizeReference,
  notFound,
  requireCleanEvidence,
  requireOwner,
  run,
  tarawaDate,
} from "../lending/commands";
import { journalStatements } from "../lending/ledger";
import { AppError } from "../util";
import { isoDate } from "./reports";

/*
 * Owner capital, owner drawings and business expenses. The owner records what already happened (the system never moves money);
 * each entry posts ONE balanced journal in the same atomic batch as the entry row, the audit event and the idempotency record.
 *
 *   CAPITAL_IN  Dr paying/receiving account   Cr 3000 Owner capital
 *   DRAWING     Dr 3100 Owner drawings        Cr account
 *   EXPENSE     Dr 52xx category              Cr account
 *
 * Entries are never edited or deleted. A mistake is corrected by REVERSING the entry (a mirror journal dated today, so an
 * already-reported earlier date is not silently rewritten) and recording it again. Receipts are optional but, if given, must be
 * CLEAN attachments. Month locks are not built yet, so any past date is accepted; future dates are not.
 * The chart and the treatment of drawings/expenses are engineering defaults awaiting accountant review.
 */

export type EntryKind = "CAPITAL_IN" | "DRAWING" | "EXPENSE";
export const EXPENSE_CODES = ["5200", "5210", "5220", "5230", "5240", "5290"];
export const MAX_ENTRY_CENTS = 1_000_000_000; // AUD 10,000,000: a typo guard, not a business rule
const CONTROL = /[\u0000-\u001f\u007f]/;

export const bad = (field: string, msg = "invalid") =>
  new AppError(422, "VALIDATION", `Invalid ${field}`, { [field]: msg });

export function text(
  v: unknown,
  field: string,
  max: number,
  required: boolean,
) {
  if (v === undefined || v === null) {
    if (required) throw bad(field);
    return null;
  }
  if (typeof v !== "string") throw bad(field);
  const t = v.trim();
  if (t.length === 0 || t.length > max || CONTROL.test(t)) throw bad(field);
  return t;
}

export interface EntryInput {
  kind: EntryKind;
  amountCents: number;
  entryDate: string;
  accountId: string;
  categoryCode?: string;
  description: string;
  payee?: string;
  reference?: string;
  evidenceId?: string;
}

export async function recordBusinessEntry(c: Ctx, i: EntryInput) {
  requireOwner(c);
  const id = `BEN-${randomToken(8)}`; // fixed before the build so a retried build keeps the same id
  return run(
    c,
    "business.entry",
    i,
    auditBase(c, "business.entry_recorded", "business_entry", id, undefined, {
      kind: i.kind,
      amountCents: i.amountCents,
    }),
    () => planBusinessEntry(c, id, i),
  );
}

/** Validates an entry and builds its statements (journal + entry row). Shared by the entry command and "book this bank line". */
export async function planBusinessEntry(c: Ctx, id: string, i: EntryInput) {
  {
    {
      if (!["CAPITAL_IN", "DRAWING", "EXPENSE"].includes(i.kind))
        throw bad("kind");
      if (
        !Number.isSafeInteger(i.amountCents) ||
        i.amountCents <= 0 ||
        i.amountCents > MAX_ENTRY_CENTS
      )
        throw bad("amountCents", "must be a positive whole number of cents");
      isoDate(i.entryDate, "entryDate"); // a real calendar date
      if (compareDates(i.entryDate, tarawaDate(c.now)) > 0)
        throw bad("entryDate", "must not be in the future");
      const description = text(i.description, "description", 200, true)!;
      const payee = text(i.payee, "payee", 100, false);
      const refRaw = text(i.reference, "reference", 128, false);
      const ref = refRaw ? normalizeReference(refRaw) : null;

      let categoryAccountId: string;
      if (i.kind === "EXPENSE") {
        if (!EXPENSE_CODES.includes(i.categoryCode ?? ""))
          throw bad("categoryCode", "unknown expense category");
        categoryAccountId = `acc-${i.categoryCode}`;
      } else {
        if (i.categoryCode !== undefined)
          throw bad("categoryCode", "not allowed");
        categoryAccountId = i.kind === "CAPITAL_IN" ? "acc-3000" : "acc-3100";
      }
      const acct = await c.db.first<{ ledger_account_id: string }>(
        "SELECT ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
        [i.accountId],
      );
      if (!acct) throw bad("accountId", "unknown account");
      if (i.evidenceId !== undefined)
        await requireCleanEvidence(c.db, i.evidenceId);
      if (
        ref &&
        (await c.db.first(
          "SELECT 1 AS x FROM business_entries WHERE financial_account_id = ? AND kind = ? AND normalized_reference = ? AND status = 'POSTED'",
          [i.accountId, i.kind, ref],
        ))
      )
        throw new AppError(
          409,
          "DUPLICATE_ENTRY",
          "This reference has already been recorded on that account",
        );

      const lines =
        i.kind === "CAPITAL_IN"
          ? [
              { accountId: acct.ledger_account_id, debit: i.amountCents },
              { accountId: categoryAccountId, credit: i.amountCents },
            ]
          : [
              { accountId: categoryAccountId, debit: i.amountCents },
              { accountId: acct.ledger_account_id, credit: i.amountCents },
            ];
      const jr = journalStatements({
        sourceType: "BUSINESS_ENTRY",
        sourceId: id,
        eventKind: i.kind,
        effectiveDate: i.entryDate,
        postedAt: c.now,
        description:
          i.kind === "CAPITAL_IN"
            ? "Owner capital contribution"
            : i.kind === "DRAWING"
              ? "Owner drawing"
              : "Business expense",
        lines,
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "INSERT INTO business_entries(id,kind,entry_date,amount_cents,financial_account_id,category_account_id,description,payee,normalized_reference,evidence_id,journal_id,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            id,
            i.kind,
            i.entryDate,
            i.amountCents,
            i.accountId,
            categoryAccountId,
            description,
            payee,
            ref,
            i.evidenceId ?? null,
            jr.id,
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: {
          entryId: id,
          kind: i.kind,
          amountCents: i.amountCents,
          journalId: jr.id,
        },
      };
    }
  }
}

export async function reverseBusinessEntry(
  c: Ctx,
  i: { entryId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "business.reverse",
    i,
    auditBase(c, "business.entry_reversed", "business_entry", i.entryId),
    async () => {
      const reason = text(i.reason, "reason", 500, true)!;
      if (reason.length < 10) throw bad("reason", "at least 10 characters");
      const e = await c.db.first<{
        id: string;
        status: string;
        journal_id: string;
        kind: string;
        amount_cents: number;
      }>(
        "SELECT id, status, journal_id, kind, amount_cents FROM business_entries WHERE id = ?",
        [i.entryId],
      );
      if (!e) throw notFound();
      if (e.status !== "POSTED")
        throw new AppError(409, "BAD_STATE", "Entry is already reversed");
      const orig = await c.db.all<{
        account_id: string;
        debit_cents: number;
        credit_cents: number;
      }>(
        "SELECT account_id, debit_cents, credit_cents FROM journal_lines WHERE journal_id = ? ORDER BY id",
        [e.journal_id],
      );
      const jr = journalStatements({
        sourceType: "BUSINESS_ENTRY",
        sourceId: e.id,
        eventKind: "REVERSAL",
        effectiveDate: tarawaDate(c.now),
        postedAt: c.now,
        description: "Reversal of business entry",
        reversedJournalId: e.journal_id,
        lines: orig.map((l) => ({
          accountId: l.account_id,
          debit: Number(l.credit_cents),
          credit: Number(l.debit_cents),
        })),
      });
      return {
        statements: [
          ...jr.statements,
          stmt(
            "UPDATE business_entries SET status = 'REVERSED', reversal_journal_id = ?, reversed_at = ?, reversed_by = ?, reversal_reason = ? WHERE id = ? AND status = 'POSTED'",
            jr.id,
            c.now,
            c.actor.userId,
            reason,
            e.id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { entryId: e.id, reversalJournalId: jr.id },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

interface EntryRow {
  id: string;
  kind: EntryKind;
  entry_date: string;
  amount_cents: number;
  account_label: string;
  category_code: string;
  category_name: string;
  description: string;
  payee: string | null;
  evidence_id: string | null;
  journal_id: string;
  status: string;
  reversal_journal_id: string | null;
  reversed_at: string | null;
  reversal_reason: string | null;
  created_at: string;
}

const shape = (r: EntryRow) => ({
  id: r.id,
  kind: r.kind,
  entryDate: r.entry_date,
  amountCents: Number(r.amount_cents),
  account: r.account_label,
  category: { code: r.category_code, name: r.category_name },
  description: r.description,
  payee: r.payee,
  hasReceipt: r.evidence_id !== null,
  journalId: r.journal_id,
  status: r.status,
  reversalJournalId: r.reversal_journal_id,
  reversedAt: r.reversed_at,
  reversalReason: r.reversal_reason,
  createdAt: r.created_at,
});

const SELECT_ENTRY =
  "SELECT e.id, e.kind, e.entry_date, e.amount_cents, f.label AS account_label, a.code AS category_code, a.name AS category_name, e.description, e.payee, e.evidence_id, e.journal_id, e.status, e.reversal_journal_id, e.reversed_at, e.reversal_reason, e.created_at FROM business_entries e JOIN financial_accounts f ON f.id = e.financial_account_id JOIN chart_accounts a ON a.id = e.category_account_id";

export async function listBusinessEntries(db: Db, q: URLSearchParams) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  const kind = q.get("kind");
  if (kind !== null) {
    if (!["CAPITAL_IN", "DRAWING", "EXPENSE"].includes(kind)) throw bad("kind");
    where.push("e.kind = ?");
    params.push(kind);
  }
  const status = q.get("status");
  if (status !== null) {
    if (!["POSTED", "REVERSED"].includes(status)) throw bad("status");
    where.push("e.status = ?");
    params.push(status);
  }
  for (const [k, op] of [
    ["from", ">="],
    ["to", "<="],
  ] as const) {
    const v = q.get(k);
    if (v === null) continue;
    isoDate(v, k);
    where.push(`e.entry_date ${op} ?`);
    params.push(v);
  }
  const num = (k: string, def: number, min: number, max: number) => {
    const raw = q.get(k);
    if (raw === null) return def;
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max)
      throw bad(k);
    return Number(raw);
  };
  const limit = num("limit", 50, 1, 200);
  const offset = num("offset", 0, 0, 1_000_000);
  const rows = await db.all<EntryRow>(
    `${SELECT_ENTRY}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY e.entry_date DESC, e.created_at DESC, e.id LIMIT ? OFFSET ?`,
    [...params, limit + 1, offset],
  );
  return {
    entries: rows.slice(0, limit).map(shape),
    hasMore: rows.length > limit,
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function getBusinessEntry(db: Db, id: string) {
  const r = await db.first<EntryRow>(`${SELECT_ENTRY} WHERE e.id = ?`, [id]);
  if (!r) throw notFound();
  return shape(r);
}

export async function listBusinessCategories(db: Db) {
  const rows = await db.all<{ code: string; name: string }>(
    `SELECT code, name FROM chart_accounts WHERE code IN (${EXPENSE_CODES.map(() => "?").join(",")}) ORDER BY code`,
    EXPENSE_CODES,
  );
  return { expenseCategories: rows };
}
