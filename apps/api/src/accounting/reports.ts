import type { Db } from "../db";
import { AppError } from "../util";

/*
 * Read-only accounting reports over the posted double-entry ledger (journals + journal_lines). Nothing here writes.
 * All amounts are integer AUD cents. Only POSTED journals count; reversals are ordinary posted journals so they net out naturally.
 * Dates are the journal's effective_date (YYYY-MM-DD, Pacific/Tarawa calendar day); "as of D" includes D.
 *
 * Sign convention: `balanceCents` is positive on the account's NORMAL side (debit for assets/expenses, credit for liabilities,
 * equity and income) and negative when the account is on the opposite side.
 *
 * Limits (stated, not hidden): the chart is the engineering default and needs accountant review; there are no equity/capital
 * journals yet, so bank balances can be negative in a ledger that has only loans in it; month locks, business expenses, CSV import and
 * bank reconciliation are not built, so these reports describe the ledger as it stands today and do not freeze any period.
 */

export type AccountType =
  | "ASSET"
  | "LIABILITY"
  | "EQUITY"
  | "INCOME"
  | "EXPENSE";

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: AccountType;
  normalSide: "DEBIT" | "CREDIT";
  debitCents: number;
  creditCents: number;
  balanceCents: number;
}

export const isoDate = (v: unknown, field: string): string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v))
    throw new AppError(422, "VALIDATION", `Invalid ${field}`, {
      [field]: "YYYY-MM-DD",
    });
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  if (
    t.getUTCFullYear() !== y ||
    t.getUTCMonth() !== m - 1 ||
    t.getUTCDate() !== d
  )
    throw new AppError(422, "VALIDATION", `Invalid ${field}`, {
      [field]: "YYYY-MM-DD",
    });
  return v;
};

const signed = (side: "DEBIT" | "CREDIT", d: number, c: number) =>
  side === "DEBIT" ? d - c : c - d;

interface RawRow {
  code: string;
  name: string;
  type: AccountType;
  normal_side: "DEBIT" | "CREDIT";
  d: number;
  c: number;
}

async function accountTotals(
  db: Db,
  from: string | null,
  to: string,
  excludeClose = false,
): Promise<TrialBalanceRow[]> {
  const rows = await db.all<RawRow>(
    `SELECT a.code, a.name, a.type, a.normal_side,
            COALESCE(SUM(l.debit_cents),0) AS d, COALESCE(SUM(l.credit_cents),0) AS c
       FROM chart_accounts a
       LEFT JOIN journal_lines l ON l.account_id = a.id
        AND l.journal_id IN (SELECT id FROM journals WHERE status = 'POSTED' AND effective_date <= ? AND (? IS NULL OR effective_date >= ?)
                                AND (? = 0 OR source_type <> 'YEAR_END_CLOSE'))
      GROUP BY a.id ORDER BY a.code`,
    [to, from, from, excludeClose ? 1 : 0],
  );
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    type: r.type,
    normalSide: r.normal_side,
    debitCents: Number(r.d),
    creditCents: Number(r.c),
    balanceCents: signed(r.normal_side, Number(r.d), Number(r.c)),
  }));
}

export async function trialBalance(db: Db, asOf: string) {
  const rows = await accountTotals(db, null, asOf);
  const totalDebitsCents = rows.reduce((s, r) => s + r.debitCents, 0);
  const totalCreditsCents = rows.reduce((s, r) => s + r.creditCents, 0);
  return {
    asOf,
    accounts: rows,
    totalDebitsCents,
    totalCreditsCents,
    balanced: totalDebitsCents === totalCreditsCents,
  };
}

/** Income and expense accounts over an inclusive date range. Net = income - expense (negative = loss). */
export async function incomeStatement(db: Db, from: string, to: string) {
  if (from > to)
    throw new AppError(422, "VALIDATION", "from must not be after to", {
      from: "after to",
    });
  // year-end close journals are excluded: the statement shows the year's real activity, not the transfer to retained earnings
  const rows = await accountTotals(db, from, to, true);
  const income = rows.filter((r) => r.type === "INCOME");
  const expenses = rows.filter((r) => r.type === "EXPENSE");
  const totalIncomeCents = income.reduce((s, r) => s + r.balanceCents, 0);
  const totalExpenseCents = expenses.reduce((s, r) => s + r.balanceCents, 0);
  return {
    from,
    to,
    income,
    expenses,
    totalIncomeCents,
    totalExpenseCents,
    netCents: totalIncomeCents - totalExpenseCents,
  };
}

/** Assets = liabilities + equity + cumulative earnings (income - expenses not yet moved to retained earnings by a year-end close). */
export async function balanceSheet(db: Db, asOf: string) {
  const rows = await accountTotals(db, null, asOf);
  const of = (t: AccountType) => rows.filter((r) => r.type === t);
  // by TYPE, not by each account's normal side, so contra accounts (owner drawings: a debit-side equity account) reduce the total
  const net = (rs: TrialBalanceRow[], side: "DEBIT" | "CREDIT") =>
    rs.reduce(
      (s, r) =>
        s +
        (side === "DEBIT"
          ? r.debitCents - r.creditCents
          : r.creditCents - r.debitCents),
      0,
    );
  const totalAssetsCents = net(of("ASSET"), "DEBIT");
  const totalLiabilitiesCents = net(of("LIABILITY"), "CREDIT");
  const totalEquityCents = net(of("EQUITY"), "CREDIT");
  const cumulativeEarningsCents =
    net(of("INCOME"), "CREDIT") - net(of("EXPENSE"), "DEBIT");
  return {
    asOf,
    assets: of("ASSET"),
    liabilities: of("LIABILITY"),
    equity: of("EQUITY"),
    totalAssetsCents,
    totalLiabilitiesCents,
    totalEquityCents,
    cumulativeEarningsCents,
    balanced:
      totalAssetsCents ===
      totalLiabilitiesCents + totalEquityCents + cumulativeEarningsCents,
  };
}

export const LEDGER_MAX_LIMIT = 500;

/** One account's activity with opening balance and running balance. Paged by limit/offset over a stable order. */
export async function accountLedger(
  db: Db,
  o: { code: string; from: string; to: string; limit: number; offset: number },
) {
  if (o.from > o.to)
    throw new AppError(422, "VALIDATION", "from must not be after to", {
      from: "after to",
    });
  const acct = await db.first<{
    id: string;
    code: string;
    name: string;
    type: AccountType;
    normal_side: "DEBIT" | "CREDIT";
  }>(
    "SELECT id, code, name, type, normal_side FROM chart_accounts WHERE code = ?",
    [o.code],
  );
  if (!acct) throw new AppError(404, "NOT_FOUND", "Not found");
  const side = acct.normal_side;
  const sign =
    side === "DEBIT"
      ? "l.debit_cents - l.credit_cents"
      : "l.credit_cents - l.debit_cents";
  const open = await db.first<{ b: number | null }>(
    `SELECT SUM(${sign}) AS b FROM journal_lines l JOIN journals j ON j.id = l.journal_id
      WHERE l.account_id = ? AND j.status = 'POSTED' AND j.effective_date < ?`,
    [acct.id, o.from],
  );
  const openingCents = Number(open?.b ?? 0);
  const lines = await db.all<{
    effective_date: string;
    journal_id: string;
    event_kind: string;
    description: string;
    loan_id: string | null;
    debit_cents: number;
    credit_cents: number;
    running: number;
  }>(
    `SELECT * FROM (
       SELECT j.effective_date, j.id AS journal_id, j.event_kind, j.description, l.loan_id, l.debit_cents, l.credit_cents,
              ? + SUM(${sign}) OVER (ORDER BY j.effective_date, j.posted_at, j.id, l.id) AS running,
              j.posted_at, l.id AS line_id
         FROM journal_lines l JOIN journals j ON j.id = l.journal_id
        WHERE l.account_id = ? AND j.status = 'POSTED' AND j.effective_date >= ? AND j.effective_date <= ?
     ) ORDER BY effective_date, posted_at, journal_id, line_id LIMIT ? OFFSET ?`,
    [openingCents, acct.id, o.from, o.to, o.limit + 1, o.offset],
  );
  const hasMore = lines.length > o.limit;
  const page = lines.slice(0, o.limit);
  const totals = await db.first<{ d: number | null; c: number | null }>(
    `SELECT SUM(l.debit_cents) AS d, SUM(l.credit_cents) AS c FROM journal_lines l JOIN journals j ON j.id = l.journal_id
      WHERE l.account_id = ? AND j.status = 'POSTED' AND j.effective_date >= ? AND j.effective_date <= ?`,
    [acct.id, o.from, o.to],
  );
  const periodDebits = Number(totals?.d ?? 0);
  const periodCredits = Number(totals?.c ?? 0);
  return {
    account: {
      code: acct.code,
      name: acct.name,
      type: acct.type,
      normalSide: side,
    },
    from: o.from,
    to: o.to,
    openingCents,
    periodDebitsCents: periodDebits,
    periodCreditsCents: periodCredits,
    closingCents: openingCents + signed(side, periodDebits, periodCredits),
    lines: page.map((r) => ({
      effectiveDate: r.effective_date,
      journalId: r.journal_id,
      eventKind: r.event_kind,
      description: r.description,
      loanId: r.loan_id,
      debitCents: Number(r.debit_cents),
      creditCents: Number(r.credit_cents),
      runningBalanceCents: Number(r.running),
    })),
    hasMore,
    nextOffset: hasMore ? o.offset + o.limit : null,
  };
}

const RECEIVABLE_CODES = ["1100", "1110", "1120"] as const;

/**
 * Loan sub-ledger vs control accounts: per-loan balances of principal/interest/fee receivable (from journal-line loan_id) must add up to
 * the control account in the trial balance. A difference, or any line with no loan_id on these accounts, is reported, not hidden.
 */
export async function receivablesReconciliation(db: Db, asOf: string) {
  const rows = await db.all<{
    code: string;
    loan_id: string | null;
    b: number;
  }>(
    `SELECT a.code, l.loan_id, SUM(l.debit_cents - l.credit_cents) AS b
       FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN chart_accounts a ON a.id = l.account_id
      WHERE j.status = 'POSTED' AND j.effective_date <= ? AND a.code IN (?,?,?)
      GROUP BY a.code, l.loan_id`,
    [asOf, ...RECEIVABLE_CODES],
  );
  const control = await trialBalance(db, asOf);
  const ctl = Object.fromEntries(
    control.accounts
      .filter((a) => (RECEIVABLE_CODES as readonly string[]).includes(a.code))
      .map((a) => [a.code, a.balanceCents]),
  ) as Record<string, number>;
  const byLoan = new Map<string, Record<string, number>>();
  let unattributed = 0;
  const sub: Record<string, number> = { "1100": 0, "1110": 0, "1120": 0 };
  for (const r of rows) {
    const b = Number(r.b);
    sub[r.code] = (sub[r.code] ?? 0) + b;
    if (!r.loan_id) {
      unattributed += Math.abs(b) > 0 ? 1 : 0;
      continue;
    }
    const m = byLoan.get(r.loan_id) ?? { "1100": 0, "1110": 0, "1120": 0 };
    m[r.code] = b;
    byLoan.set(r.loan_id, m);
  }
  const loans = [...byLoan.entries()]
    .filter(([, m]) => Object.values(m).some((v) => v !== 0))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([loanId, m]) => ({
      loanId,
      principalCents: m["1100"] ?? 0,
      interestCents: m["1110"] ?? 0,
      feesCents: m["1120"] ?? 0,
      totalCents: (m["1100"] ?? 0) + (m["1110"] ?? 0) + (m["1120"] ?? 0),
    }));
  const controlAccounts = RECEIVABLE_CODES.map((code) => ({
    code,
    controlCents: ctl[code] ?? 0,
    subLedgerCents: sub[code] ?? 0,
    differenceCents: (ctl[code] ?? 0) - (sub[code] ?? 0),
  }));
  return {
    asOf,
    loans,
    controlAccounts,
    unattributedLineGroups: unattributed,
    reconciled:
      controlAccounts.every((c) => c.differenceCents === 0) &&
      unattributed === 0,
  };
}
