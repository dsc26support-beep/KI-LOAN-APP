import type { Db } from "../db";
import { AppError } from "../util";
import { getBankStatement } from "./bank";
import { listBusinessEntries } from "./business";
import type { PdfTable } from "./pdf";
import {
  LEDGER_MAX_LIMIT,
  accountLedger,
  incomeStatement,
  isoDate,
  trialBalance,
} from "./reports";

/*
 * CSV exports (owner only, step-up, GET). Plain text a spreadsheet can open, built so the file cannot attack the person opening it:
 *   - every text cell that starts with = + - @ TAB or CR is prefixed with an apostrophe (spreadsheet formula injection), after
 *     which it is quoted if needed; numbers are written by us and never pass through that guard
 *   - money is written twice: exact integer cents and a two-decimal AUD amount, computed with integer maths (no floats)
 *   - fixed column order, CRLF line ends, UTF-8 with a BOM so Excel reads non-ASCII text correctly
 *   - at most MAX_EXPORT_ROWS data rows: a bigger range fails with 422 and asks for a narrower one (never a silent truncation)
 * Exports contain business figures and free-text descriptions the owner typed. They contain no borrower names or contact details.
 */

export const MAX_EXPORT_ROWS = 20_000;
export const MAX_PDF_ROWS = 5_000; // about 125 pages; bigger ranges use the CSV or a narrower range
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NEGATIVE = /^-\d{1,15}(\.\d{1,2})?$/;

export type Cell = string | number | boolean | null | undefined;

/** Integer cents -> "-1234.50" without floating point. */
export function dollars(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error("not an integer amount");
  const a = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number");
    return String(v);
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  let s = v;
  // a plain signed number (our own "-25.50" amounts) cannot execute, so it is not defanged; anything longer is
  if (FORMULA_START.test(s) && !PLAIN_NEGATIVE.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers: string[], rows: Cell[][]): string {
  for (const r of rows)
    if (r.length !== headers.length) throw new Error("ragged csv row");
  return `\uFEFF${[headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export interface CsvExport {
  filename: string;
  csv: string;
  rows: number;
  /** the same rows, for the PDF renderer (so the CSV and the PDF cannot disagree) */
  table: PdfTable;
}

/** Builds the CSV text and the PDF table from ONE set of headers and rows. */
function withTable(
  meta: { title: string; subtitle: string[]; columns: number[] },
  headers: string[],
  rows: Cell[][],
): { csv: string; table: PdfTable } {
  return {
    csv: toCsv(headers, rows),
    table: { ...meta, headers, rows },
  };
}

const tooMany = () =>
  new AppError(
    422,
    "TOO_MANY_ROWS",
    `More than ${MAX_EXPORT_ROWS} rows; narrow the date range`,
    { range: "too wide" },
  );
const check = (n: number) => {
  if (n > MAX_EXPORT_ROWS) throw tooMany();
};

export async function exportTrialBalance(
  db: Db,
  asOf: string,
): Promise<CsvExport> {
  const tb = await trialBalance(db, asOf);
  const rows: Cell[][] = tb.accounts.map((a) => [
    a.code,
    a.name,
    a.type,
    a.normalSide,
    a.debitCents,
    dollars(a.debitCents),
    a.creditCents,
    dollars(a.creditCents),
    a.balanceCents,
    dollars(a.balanceCents),
  ]);
  rows.push([
    "TOTAL",
    "",
    "",
    "",
    tb.totalDebitsCents,
    dollars(tb.totalDebitsCents),
    tb.totalCreditsCents,
    dollars(tb.totalCreditsCents),
    "",
    tb.balanced ? "balanced" : "UNBALANCED",
  ]);
  return {
    filename: `trial-balance-${asOf}.csv`,
    rows: tb.accounts.length,
    ...withTable(
      {
        title: "Trial balance",
        subtitle: [
          `As at ${asOf}`,
          `Amounts in AUD. ${tb.balanced ? "Debits equal credits." : "WARNING: debits do not equal credits."}`,
        ],
        columns: [0, 1, 2, 3, 5, 7, 9],
      },
      [
        "code",
        "name",
        "type",
        "normal_side",
        "debit_cents",
        "debit_aud",
        "credit_cents",
        "credit_aud",
        "balance_cents",
        "balance_aud",
      ],
      rows,
    ),
  };
}

export async function exportIncomeStatement(
  db: Db,
  from: string,
  to: string,
): Promise<CsvExport> {
  const is = await incomeStatement(db, from, to);
  const line = (section: string, r: (typeof is.income)[number]): Cell[] => [
    section,
    r.code,
    r.name,
    r.balanceCents,
    dollars(r.balanceCents),
  ];
  const rows: Cell[][] = [
    ...is.income.map((r) => line("INCOME", r)),
    ...is.expenses.map((r) => line("EXPENSE", r)),
    ["TOTAL_INCOME", "", "", is.totalIncomeCents, dollars(is.totalIncomeCents)],
    [
      "TOTAL_EXPENSE",
      "",
      "",
      is.totalExpenseCents,
      dollars(is.totalExpenseCents),
    ],
    ["NET", "", "", is.netCents, dollars(is.netCents)],
  ];
  return {
    filename: `income-statement-${from}-to-${to}.csv`,
    rows: is.income.length + is.expenses.length,
    ...withTable(
      {
        title: "Income statement",
        subtitle: [`${from} to ${to}`, "Amounts in AUD"],
        columns: [0, 1, 2, 4],
      },
      ["section", "code", "name", "amount_cents", "amount_aud"],
      rows,
    ),
  };
}

export async function exportLedger(
  db: Db,
  code: string,
  from: string,
  to: string,
): Promise<CsvExport> {
  const rows: Cell[][] = [];
  let offset = 0;
  for (;;) {
    const p = await accountLedger(db, {
      code,
      from,
      to,
      limit: LEDGER_MAX_LIMIT,
      offset,
    });
    if (offset === 0)
      rows.push([
        p.from,
        "",
        "OPENING",
        "Opening balance",
        "",
        "",
        "",
        "",
        "",
        p.openingCents,
        dollars(p.openingCents),
      ]);
    for (const l of p.lines)
      rows.push([
        l.effectiveDate,
        l.journalId,
        l.eventKind,
        l.description,
        l.loanId,
        l.debitCents,
        dollars(l.debitCents),
        l.creditCents,
        dollars(l.creditCents),
        l.runningBalanceCents,
        dollars(l.runningBalanceCents),
      ]);
    check(rows.length - 1);
    if (!p.hasMore) break;
    offset = p.nextOffset!;
  }
  return {
    filename: `ledger-${code}-${from}-to-${to}.csv`,
    rows: rows.length - 1,
    ...withTable(
      {
        title: `Account ledger ${code}`,
        subtitle: [`${from} to ${to}`, "Amounts in AUD"],
        columns: [0, 2, 3, 4, 6, 8, 10],
      },
      [
        "date",
        "journal_id",
        "event",
        "description",
        "loan_id",
        "debit_cents",
        "debit_aud",
        "credit_cents",
        "credit_aud",
        "running_balance_cents",
        "running_balance_aud",
      ],
      rows,
    ),
  };
}

export async function exportBusinessEntries(
  db: Db,
  from: string,
  to: string,
): Promise<CsvExport> {
  if (from > to)
    throw new AppError(422, "VALIDATION", "from must not be after to", {
      from: "after to",
    });
  const rows: Cell[][] = [];
  let offset = 0;
  for (;;) {
    const q = new URLSearchParams({
      from,
      to,
      limit: "200",
      offset: String(offset),
    });
    const p = await listBusinessEntries(db, q);
    for (const e of p.entries)
      rows.push([
        e.id,
        e.entryDate,
        e.kind,
        e.status,
        e.amountCents,
        dollars(e.amountCents),
        e.account,
        e.category.code,
        e.category.name,
        e.description,
        e.payee,
        e.hasReceipt,
        e.journalId,
        e.reversalReason,
      ]);
    check(rows.length);
    if (!p.hasMore) break;
    offset = p.nextOffset!;
  }
  return {
    filename: `business-entries-${from}-to-${to}.csv`,
    rows: rows.length,
    ...withTable(
      {
        title: "Business entries",
        subtitle: [`${from} to ${to}`, "Amounts in AUD"],
        columns: [1, 2, 3, 5, 6, 8, 9, 10],
      },
      [
        "id",
        "date",
        "kind",
        "status",
        "amount_cents",
        "amount_aud",
        "account",
        "category_code",
        "category_name",
        "description",
        "payee",
        "has_receipt",
        "journal_id",
        "reversal_reason",
      ],
      rows,
    ),
  };
}

export async function exportBankStatement(
  db: Db,
  id: string,
): Promise<CsvExport> {
  const s = await getBankStatement(db, id);
  const rows: Cell[][] = s.lines.map((l) => [
    l.lineNo,
    l.date,
    l.amountCents,
    dollars(l.amountCents),
    l.description,
    l.match ? "matched" : "unmatched",
    l.match?.method ?? "",
    l.match?.journalId ?? "",
  ]);
  return {
    filename: `bank-statement-${s.periodStart}-to-${s.periodEnd}.csv`,
    rows: rows.length,
    ...withTable(
      {
        title: "Bank statement",
        subtitle: [
          `${s.account}, ${s.periodStart} to ${s.periodEnd} (${s.status})`,
          `Opening ${dollars(s.openingCents)}, closing ${dollars(s.closingCents)} AUD`,
        ],
        columns: [0, 1, 3, 4, 5, 6],
      },
      [
        "line_no",
        "date",
        "amount_cents",
        "amount_aud",
        "description",
        "match_status",
        "match_method",
        "journal_id",
      ],
      rows,
    ),
  };
}

export const exportDate = isoDate;
