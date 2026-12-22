import { randomToken } from "../crypto";
import type { Db } from "../db";
import { stmt } from "../db";
import {
  Ctx,
  auditBase,
  notFound,
  requireOwner,
  run,
  tarawaDate,
} from "../lending/commands";
import { AppError } from "../util";
import { bad, text } from "./business";
import { trialBalance } from "./reports";

/*
 * Month locks. Locking a month closes the books for it: the database then refuses any new journal dated in that month (loan
 * postings, reversals, business entries - everything), and the command layer answers 409 PERIOD_LOCKED. Rules:
 *   - only a finished month (strictly before the current Pacific/Tarawa month) can be locked
 *   - months lock in order: every earlier month that has journals must already be locked
 *   - the trial balance as at month end must balance
 *   - only the LATEST locked month can be unlocked, with a reason; the lock record is kept and final
 * A correction to a locked month is made as a new entry dated in an open month. Whether this matches the accountant's close
 * procedure is not confirmed (engineering default).
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const month = (v: unknown, field = "month") => {
  if (typeof v !== "string" || !MONTH.test(v)) throw bad(field, "YYYY-MM");
  return v;
};
export const monthEnd = (m: string) => {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
};

export async function lockPeriod(c: Ctx, i: { month: string }) {
  requireOwner(c);
  return run(
    c,
    "period.lock",
    i,
    auditBase(c, "period.locked", "period", String(i.month)),
    async () => {
      const m = month(i.month);
      if (m >= tarawaDate(c.now).slice(0, 7))
        throw bad("month", "only a finished month can be locked");
      if (
        await c.db.first(
          "SELECT 1 AS x FROM period_locks WHERE month = ? AND unlocked_at IS NULL",
          [m],
        )
      )
        throw new AppError(
          409,
          "ALREADY_LOCKED",
          "That month is already locked",
        );
      if (
        await c.db.first(
          `SELECT 1 AS x FROM journals j WHERE substr(j.effective_date, 1, 7) < ? AND j.source_type <> 'YEAR_END_CLOSE'
             AND NOT EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(j.effective_date, 1, 7) AND p.unlocked_at IS NULL) LIMIT 1`,
          [m],
        )
      )
        throw new AppError(
          409,
          "EARLIER_MONTH_OPEN",
          "Lock the earlier months first",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM journals WHERE status = 'DRAFT' AND substr(effective_date, 1, 7) <= ? LIMIT 1",
          [m],
        )
      )
        throw new AppError(
          409,
          "BAD_STATE",
          "A draft journal exists in that period",
        );
      const tb = await trialBalance(c.db, monthEnd(m));
      if (!tb.balanced)
        throw new AppError(
          409,
          "NOT_BALANCED",
          "The trial balance does not balance",
        );
      const id = `PLK-${randomToken(8)}`;
      return {
        statements: [
          stmt(
            "INSERT INTO period_locks(id,month,locked_at,locked_by) VALUES (?,?,?,?)",
            id,
            m,
            c.now,
            c.actor.userId,
          ),
        ],
        outcome: { lockId: id, month: m },
      };
    },
  );
}

export async function unlockPeriod(
  c: Ctx,
  i: { month: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "period.unlock",
    i,
    auditBase(c, "period.unlocked", "period", String(i.month)),
    async () => {
      const m = month(i.month);
      const reason = text(i.reason, "reason", 500, true)!;
      if (reason.length < 10) throw bad("reason", "at least 10 characters");
      const lock = await c.db.first<{ id: string }>(
        "SELECT id FROM period_locks WHERE month = ? AND unlocked_at IS NULL",
        [m],
      );
      if (!lock) throw notFound();
      if (
        await c.db.first(
          "SELECT 1 AS x FROM year_end_closes WHERE fiscal_year = ?",
          [m.slice(0, 4)],
        )
      )
        throw new AppError(
          409,
          "YEAR_CLOSED",
          "That year has been closed; its months cannot be unlocked",
        );
      if (
        await c.db.first(
          "SELECT 1 AS x FROM period_locks WHERE month > ? AND unlocked_at IS NULL LIMIT 1",
          [m],
        )
      )
        throw new AppError(
          409,
          "LATER_MONTH_LOCKED",
          "Unlock the latest locked month first",
        );
      return {
        statements: [
          stmt(
            "UPDATE period_locks SET unlocked_at = ?, unlocked_by = ?, unlock_reason = ? WHERE id = ? AND unlocked_at IS NULL",
            c.now,
            c.actor.userId,
            reason,
            lock.id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { lockId: lock.id, month: m },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

export async function listPeriods(db: Db) {
  const rows = await db.all<{
    month: string;
    n: number;
    locked_at: string | null;
  }>(
    `SELECT m.month, m.n, (SELECT p.locked_at FROM period_locks p WHERE p.month = m.month AND p.unlocked_at IS NULL) AS locked_at
       FROM (SELECT substr(effective_date, 1, 7) AS month, COUNT(*) AS n FROM journals GROUP BY 1
             UNION SELECT month, 0 FROM period_locks WHERE unlocked_at IS NULL AND month NOT IN (SELECT substr(effective_date, 1, 7) FROM journals)) m
      ORDER BY m.month DESC LIMIT 600`,
  );
  return {
    periods: rows.map((r) => ({
      month: r.month,
      journalCount: Number(r.n),
      locked: r.locked_at !== null,
      lockedAt: r.locked_at,
    })),
  };
}

export async function getPeriod(db: Db, m: string) {
  month(m);
  const history = await db.all<{
    id: string;
    locked_at: string;
    unlocked_at: string | null;
    unlock_reason: string | null;
  }>(
    "SELECT id, locked_at, unlocked_at, unlock_reason FROM period_locks WHERE month = ? ORDER BY locked_at, (unlocked_at IS NULL), id",
    [m],
  );
  const tb = await trialBalance(db, monthEnd(m));
  const open = await db.first<{ n: number }>(
    `SELECT COUNT(DISTINCT substr(j.effective_date, 1, 7)) AS n FROM journals j WHERE substr(j.effective_date, 1, 7) < ? AND j.source_type <> 'YEAR_END_CLOSE'
       AND NOT EXISTS (SELECT 1 FROM period_locks p WHERE p.month = substr(j.effective_date, 1, 7) AND p.unlocked_at IS NULL)`,
    [m],
  );
  const stmts = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM bank_statements WHERE status = 'OPEN' AND period_end <= ?",
    [monthEnd(m)],
  );
  return {
    month: m,
    locked: history.some((h) => h.unlocked_at === null),
    history: history.map((h) => ({
      lockId: h.id,
      lockedAt: h.locked_at,
      unlockedAt: h.unlocked_at,
      unlockReason: h.unlock_reason,
    })),
    checks: {
      trialBalanced: tb.balanced,
      earlierOpenMonths: Number(open!.n),
      unreconciledBankStatements: Number(stmts!.n), // advisory: not a lock condition
    },
  };
}
