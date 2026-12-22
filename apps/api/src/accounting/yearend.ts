import { randomToken } from "../crypto";
import type { Db } from "../db";
import { stmt } from "../db";
import {
  Ctx,
  auditBase,
  requireOwner,
  run,
  tarawaDate,
} from "../lending/commands";
import { journalStatements } from "../lending/ledger";
import { AppError } from "../util";
import { bad } from "./business";
import { trialBalance } from "./reports";

/*
 * Year-end close (calendar year, Pacific/Tarawa dates). One balanced journal dated 31 December moves every income and expense
 * balance of the year into Retained earnings (3200). Owner capital and drawings are NOT closed (accountant treatment unconfirmed).
 * Rules (also enforced by database triggers):
 *   - the year must be finished (before the current Pacific/Tarawa year)
 *   - the previous year must already be closed (when it has journals)
 *   - every month of the year that has journals must be locked first
 *   - the trial balance at 31 December must balance
 *   - a close is final: nothing else may be dated in that year and its months cannot be unlocked
 * Fiscal year = calendar year is an engineering default and is not confirmed by the owner or an accountant.
 */

const YEAR = /^\d{4}$/;
const year = (v: unknown, field = "year") => {
  if (typeof v !== "string" || !YEAR.test(v)) throw bad(field, "YYYY");
  return v;
};

interface CloseLine {
  code: string;
  name: string;
  type: "INCOME" | "EXPENSE";
  debitCents: number;
  creditCents: number;
}

/** What closing would do: the closing lines for every income/expense account with a balance in the year. */
async function plan(db: Db, y: string) {
  const rows = await db.all<{
    id: string;
    code: string;
    name: string;
    type: "INCOME" | "EXPENSE";
    d: number;
    c: number;
  }>(
    `SELECT a.id, a.code, a.name, a.type, SUM(l.debit_cents) AS d, SUM(l.credit_cents) AS c
       FROM chart_accounts a
       JOIN journal_lines l ON l.account_id = a.id
       JOIN journals j ON j.id = l.journal_id AND j.status = 'POSTED'
        AND j.source_type <> 'YEAR_END_CLOSE' AND substr(j.effective_date, 1, 4) = ?
      WHERE a.type IN ('INCOME','EXPENSE')
      GROUP BY a.id HAVING SUM(l.debit_cents) <> SUM(l.credit_cents)
      ORDER BY a.code`,
    [y],
  );
  let incomeCents = 0;
  let expenseCents = 0;
  const lines: (CloseLine & { accountId: string })[] = rows.map((r) => {
    const d = Number(r.d);
    const c = Number(r.c);
    if (r.type === "INCOME") incomeCents += c - d;
    else expenseCents += d - c;
    // closing line is the opposite of the account's balance
    return {
      accountId: r.id,
      code: r.code,
      name: r.name,
      type: r.type,
      debitCents: c > d ? c - d : 0,
      creditCents: d > c ? d - c : 0,
    };
  });
  const netCents = incomeCents - expenseCents;
  return { lines, incomeCents, expenseCents, netCents };
}

async function checks(db: Db, y: string, now: string) {
  const unlockedMonths = await db.all<{ m: string }>(
    `SELECT DISTINCT substr(j.effective_date, 1, 7) AS m FROM journals j
      WHERE substr(j.effective_date, 1, 4) = ? AND j.source_type <> 'YEAR_END_CLOSE'
        AND NOT EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(j.effective_date, 1, 7) AND p.unlocked_at IS NULL)
      ORDER BY 1 LIMIT 12`,
    [y],
  );
  const earlier = await db.all<{ y: string }>(
    `SELECT DISTINCT substr(j.effective_date, 1, 4) AS y FROM journals j
      WHERE substr(j.effective_date, 1, 4) < ? AND j.source_type <> 'YEAR_END_CLOSE'
        AND NOT EXISTS (SELECT 1 FROM year_end_closes e WHERE e.fiscal_year = substr(j.effective_date, 1, 4))
      ORDER BY 1 LIMIT 50`,
    [y],
  );
  const tb = await trialBalance(db, `${y}-12-31`);
  return {
    yearFinished: y < tarawaDate(now).slice(0, 4),
    earlierYearsNotClosed: earlier.map((r) => r.y),
    monthsNotLocked: unlockedMonths.map((r) => r.m),
    trialBalanced: tb.balanced,
  };
}

export async function closeYear(c: Ctx, i: { year: string }) {
  requireOwner(c);
  return run(
    c,
    "year.close",
    i,
    auditBase(c, "year.closed", "year_end", String(i.year)),
    async () => {
      const y = year(i.year);
      if (y >= tarawaDate(c.now).slice(0, 4))
        throw bad("year", "only a finished year can be closed");
      if (
        await c.db.first(
          "SELECT 1 AS x FROM year_end_closes WHERE fiscal_year = ?",
          [y],
        )
      )
        throw new AppError(
          409,
          "ALREADY_CLOSED",
          "That year is already closed",
        );
      const k = await checks(c.db, y, c.now);
      if (k.earlierYearsNotClosed.length)
        throw new AppError(
          409,
          "EARLIER_YEAR_OPEN",
          "Close the earlier years first",
        );
      if (k.monthsNotLocked.length)
        throw new AppError(
          409,
          "MONTH_NOT_LOCKED",
          "Lock every month of the year first",
        );
      if (!k.trialBalanced)
        throw new AppError(
          409,
          "NOT_BALANCED",
          "The trial balance does not balance",
        );
      const p = await plan(c.db, y);
      const id = `YEC-${randomToken(8)}`;
      let journalId: string | null = null;
      const statements = [];
      if (p.lines.length) {
        const jr = journalStatements({
          sourceType: "YEAR_END_CLOSE",
          sourceId: y,
          eventKind: "CLOSE",
          effectiveDate: `${y}-12-31`,
          postedAt: c.now,
          description: `Year-end close ${y}`,
          lines: [
            ...p.lines.map((l) => ({
              accountId: l.accountId,
              debit: l.debitCents,
              credit: l.creditCents,
            })),
            {
              accountId: "acc-3200",
              debit: p.netCents < 0 ? -p.netCents : 0,
              credit: p.netCents > 0 ? p.netCents : 0,
            },
          ],
        });
        journalId = jr.id;
        statements.push(...jr.statements);
      }
      statements.push(
        stmt(
          "INSERT INTO year_end_closes(id,fiscal_year,journal_id,income_cents,expense_cents,net_cents,closed_at,closed_by) VALUES (?,?,?,?,?,?,?,?)",
          id,
          y,
          journalId,
          p.incomeCents,
          p.expenseCents,
          p.netCents,
          c.now,
          c.actor.userId,
        ),
      );
      return {
        statements,
        outcome: {
          closeId: id,
          year: y,
          journalId,
          incomeCents: p.incomeCents,
          expenseCents: p.expenseCents,
          netCents: p.netCents,
        },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

export async function listYearEnds(db: Db) {
  const rows = await db.all<{
    y: string;
    closed_at: string | null;
    net: number | null;
  }>(
    `SELECT y.y, e.closed_at, e.net_cents AS net
       FROM (SELECT substr(effective_date, 1, 4) AS y FROM journals WHERE source_type <> 'YEAR_END_CLOSE'
             UNION SELECT fiscal_year FROM year_end_closes) y
       LEFT JOIN year_end_closes e ON e.fiscal_year = y.y
      GROUP BY y.y ORDER BY y.y DESC LIMIT 100`,
  );
  return {
    years: rows.map((r) => ({
      year: r.y,
      closed: r.closed_at !== null,
      closedAt: r.closed_at,
      netCents: r.net === null ? null : Number(r.net),
    })),
  };
}

/** Preview (or the record, if closed): the closing lines and every condition, so the owner sees what is blocking. */
export async function getYearEnd(db: Db, y: string, now: string) {
  year(y);
  const done = await db.first<{
    id: string;
    journal_id: string | null;
    income_cents: number;
    expense_cents: number;
    net_cents: number;
    closed_at: string;
  }>("SELECT * FROM year_end_closes WHERE fiscal_year = ?", [y]);
  const p = await plan(db, y);
  const k = await checks(db, y, now);
  return {
    year: y,
    closed: !!done,
    closedAt: done?.closed_at ?? null,
    journalId: done?.journal_id ?? null,
    incomeCents: Number(done?.income_cents ?? p.incomeCents),
    expenseCents: Number(done?.expense_cents ?? p.expenseCents),
    netCents: Number(done?.net_cents ?? p.netCents),
    // after the close the lines are no longer derivable from open balances, so they are shown only for an open year
    lines: done
      ? []
      : [
          ...p.lines.map(({ accountId: _a, ...l }) => l),
          ...(p.netCents === 0
            ? []
            : [
                {
                  code: "3200",
                  name: "Retained earnings",
                  type: "EQUITY" as const,
                  debitCents: p.netCents < 0 ? -p.netCents : 0,
                  creditCents: p.netCents > 0 ? p.netCents : 0,
                },
              ]),
        ],
    checks: {
      ...k,
      canClose:
        !done &&
        k.yearFinished &&
        k.earlierYearsNotClosed.length === 0 &&
        k.monthsNotLocked.length === 0 &&
        k.trialBalanced,
    },
  };
}
