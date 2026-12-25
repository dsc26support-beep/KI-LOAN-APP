import {
  type IsoDate,
  addDays,
  buildDueDates,
  compareDates,
  equalPrincipalSchedule,
  formatAud,
  firstNominalDate,
  instalmentStatus,
  toDayNumber,
  validateCustomSchedule,
} from "../../../../packages/domain/src";
import { randomToken } from "../crypto";
import { Db, Stmt, stmt, versionGuardedUpdate } from "../db";
import { AppError } from "../util";
import {
  Actor,
  Ctx,
  auditBase,
  notFound,
  outbox,
  requireGate,
  requireOwner,
  run,
  tarawaDate,
} from "./commands";
import { planFeeCharge } from "./fees";
import { loadLedgerState, loadLoan } from "./load";

const MAX_DAYS = 3650;

export const validDate = (d: unknown): d is IsoDate => {
  if (typeof d !== "string") return false;
  try {
    toDayNumber(d);
    return true;
  } catch {
    return false;
  }
};

async function holidaySet(db: Db): Promise<Set<string>> {
  const rows = await db.all<{ date: string }>("SELECT date FROM holidays");
  return new Set(rows.map((r) => r.date));
}

/* ------------------------------------------------------------------ holidays */

/**
 * Adds a holiday to the calendar used for FUTURE schedules. Existing schedules keep the dates they were created with. Nothing is
 * pre-loaded: the owner enters each holiday, and the calendar must be reviewed before real use.
 */
export async function addHoliday(c: Ctx, i: { date: string; name: string }) {
  requireOwner(c);
  return run(
    c,
    "holiday.add",
    i,
    auditBase(c, "holiday.add", "holiday", String(i.date)),
    async () => {
      if (!validDate(i.date))
        throw new AppError(422, "VALIDATION", "Invalid date", {
          date: "invalid",
        });
      if (!(i.name ?? "").trim())
        throw new AppError(422, "VALIDATION", "A name is required", {
          name: "required",
        });
      if (
        await c.db.first("SELECT 1 AS x FROM holidays WHERE date = ?", [i.date])
      )
        throw new AppError(409, "HOLIDAY_EXISTS", "Already in the calendar");
      return {
        statements: [
          stmt(
            "INSERT INTO holidays(date,name,created_by,created_at) VALUES (?,?,?,?)",
            i.date,
            i.name.trim(),
            c.actor.userId,
            c.now,
          ),
        ],
        outcome: { date: i.date },
      };
    },
  );
}

/** The owner's holiday calendar, newest first. Holidays are never edited or removed, so existing due dates cannot shift. */
export async function listHolidays(db: Ctx["db"]) {
  return {
    holidays: await db.all<{ date: string; name: string }>(
      "SELECT date, name FROM holidays ORDER BY date DESC LIMIT 500",
    ),
  };
}

/* ------------------------------------------------------------------ schedules */

export type CreateScheduleInput =
  | {
      loanId: string;
      kind: "EQUAL_PRINCIPAL";
      count: number;
      firstNominalDate?: string;
    }
  | {
      loanId: string;
      kind: "CUSTOM";
      items: { dueDate: string; principalCents: number }[];
    };

/**
 * Creates the next version of a loan's repayment schedule, superseding any ACTIVE one. The schedule covers the principal
 * outstanding NOW, so only payments made after this moment count toward its instalments. Due dates are business-day adjusted
 * (weekends and the owner's holidays) without drifting; collisions are flagged, never merged. A schedule that would start in the
 * past is refused so lateness can never be created retroactively.
 */
export async function createSchedule(c: Ctx, i: CreateScheduleInput) {
  requireOwner(c);
  return run(
    c,
    "schedule.create",
    i,
    auditBase(c, "schedule.create", "loan", i.loanId, undefined, {
      kind: i.kind,
    }),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (
        await c.db.first(
          "SELECT 1 AS x FROM tranches WHERE loan_id = ? AND status = 'PENDING'",
          [loan.id],
        )
      )
        throw new AppError(
          409,
          "PENDING_TRANCHE",
          "A disbursement is still pending; verify or fail it before scheduling",
        );
      const st = await loadLedgerState(c.db, loan.id);
      const principal = st.totalPrincipalCents;
      if (principal <= 0)
        throw new AppError(409, "NOTHING_OUTSTANDING", "No principal is owing");
      const disbursed = st.tranches.reduce((a, t) => a + t.disbursedCents, 0);
      const grace = (await c.db.first<{ g: number }>(
        "SELECT pv.grace_days g FROM product_versions pv JOIN applications a ON a.product_version_id = pv.id WHERE a.id = ?",
        [loan.application_id],
      ))!.g;

      type Row = {
        sequence: number;
        nominal: IsoDate;
        due: IsoDate;
        graceEnd: IsoDate;
        principal: number;
        collides: boolean;
      };
      let rows: Row[];
      if (i.kind === "EQUAL_PRINCIPAL") {
        if (!Number.isInteger(i.count) || i.count < 1 || i.count > 60)
          throw new AppError(422, "VALIDATION", "Count must be 1 to 60", {
            count: "invalid",
          });
        if (i.firstNominalDate !== undefined && !validDate(i.firstNominalDate))
          throw new AppError(422, "VALIDATION", "Invalid first date", {
            firstNominalDate: "invalid",
          });
        const first = firstNominalDate(
          st.tranches[0]!.originDate,
          i.firstNominalDate,
        );
        let built;
        let planned;
        try {
          built = buildDueDates(first, i.count, await holidaySet(c.db), grace);
          planned = equalPrincipalSchedule(principal, built.dues);
        } catch (e) {
          if (e instanceof RangeError)
            throw new AppError(422, "VALIDATION", e.message);
          throw e;
        }
        const collide = new Set(built.collisions.map((x) => x.sequenceB));
        rows = built.dues.map((d, k) => ({
          sequence: d.sequence,
          nominal: d.nominal,
          due: d.adjusted,
          graceEnd: d.graceEnd,
          principal: planned[k]!.principalCents,
          collides: collide.has(d.sequence),
        }));
      } else {
        const items = Array.isArray(i.items) ? i.items : [];
        const planned = items.map((it, k) => ({
          sequence: k + 1,
          dueDate: it?.dueDate,
          principalCents: it?.principalCents,
        }));
        if (planned.some((p) => !validDate(p.dueDate)))
          throw new AppError(422, "VALIDATION", "Invalid due date in schedule");
        const sum = planned.reduce((a, p) => a + p.principalCents, 0);
        if (Number.isSafeInteger(sum) && sum !== principal)
          throw new AppError(
            422,
            "SCHEDULE_TOTAL",
            `The repayments add up to ${formatAud(sum)}, but ${formatAud(principal)} of the loan is owing now. They must match exactly.`,
          );
        const errors = validateCustomSchedule(principal, planned);
        if (errors.length)
          throw new AppError(422, "VALIDATION", "Invalid schedule", {
            schedule: errors.join("; "),
          });
        rows = planned.map((p, k) => ({
          sequence: p.sequence,
          nominal: p.dueDate,
          due: p.dueDate,
          graceEnd: addDays(p.dueDate, grace),
          principal: p.principalCents,
          collides: false,
        }));
      }
      if (compareDates(rows[0]!.due, tarawaDate(c.now)) < 0)
        throw new AppError(
          422,
          "DATE_IN_PAST",
          "The first due date has already passed; choose a later start so lateness is not created retroactively",
        );

      // a mistyped year must not quietly put a repayment out of reach
      if (
        compareDates(rows.at(-1)!.due, addDays(tarawaDate(c.now), MAX_DAYS)) > 0
      )
        throw new AppError(
          422,
          "DATE_TOO_FAR",
          "A repayment date is more than 10 years away; check the year",
        );

      const prev = await c.db.first<{ v: number | null }>(
        "SELECT MAX(version) AS v FROM repayment_schedules WHERE loan_id = ?",
        [loan.id],
      );
      const version = (prev?.v ?? 0) + 1;
      const baseline = (await c.db.first<{ m: number }>(
        "SELECT COALESCE(MAX(rowid),0) AS m FROM payments WHERE loan_id = ?",
        [loan.id],
      ))!.m;
      const scheduleId = `SCH-${randomToken(8)}`;
      const stmts: Stmt[] = [
        stmt(
          "UPDATE repayment_schedules SET status='SUPERSEDED' WHERE loan_id = ? AND status = 'ACTIVE'",
          loan.id,
        ),
        stmt(
          "INSERT INTO repayment_schedules(id,loan_id,version,kind,principal_cents,disbursed_cents,grace_days,baseline_payment_rowid,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
          scheduleId,
          loan.id,
          version,
          i.kind,
          principal,
          disbursed,
          grace,
          baseline,
          c.actor.userId,
          c.now,
        ),
        // one statement for all rows: D1 limits how many queries one request may make
        stmt(
          `INSERT INTO instalments(id,schedule_id,sequence,nominal_date,due_date,grace_end,principal_cents,collides_with_previous)
             SELECT json_extract(value,'$[0]'), ?, json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]'), json_extract(value,'$[6]') FROM json_each(?)`,
          scheduleId,
          JSON.stringify(
            rows.map((r) => [
              `INS-${randomToken(8)}`,
              r.sequence,
              r.nominal,
              r.due,
              r.graceEnd,
              r.principal,
              r.collides ? 1 : 0,
            ]),
          ),
        ),
        ...versionGuardedUpdate(
          "loans",
          loan.id,
          loan.row_version,
          "updated_at = ?",
          [c.now],
        ),
        outbox("schedule.created", scheduleId, { loanId: loan.id }, c.now),
      ];
      return {
        statements: stmts,
        outcome: {
          scheduleId,
          version,
          principalCents: principal,
          instalments: rows.map((r) => ({
            sequence: r.sequence,
            dueDate: r.due,
            graceEnd: r.graceEnd,
            principalCents: r.principal,
          })),
          collisions: rows.filter((r) => r.collides).map((r) => r.sequence),
        },
      };
    },
  );
}

/** Cancels the ACTIVE schedule (e.g. before reversing an older payment, or to rebuild from scratch). History is kept. */
export async function cancelSchedule(
  c: Ctx,
  i: { loanId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "schedule.cancel",
    i,
    auditBase(c, "schedule.cancel", "loan", i.loanId, i.reason),
    async () => {
      if ((i.reason ?? "").trim().length < 5)
        throw new AppError(422, "VALIDATION", "A reason is required", {
          reason: "required",
        });
      const sch = await c.db.first<{ id: string }>(
        "SELECT id FROM repayment_schedules WHERE loan_id = ? AND status = 'ACTIVE'",
        [i.loanId],
      );
      if (!sch) throw notFound();
      return {
        statements: [
          stmt(
            "UPDATE repayment_schedules SET status='CANCELLED' WHERE id = ? AND status = 'ACTIVE'",
            sch.id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
          outbox("schedule.cancelled", sch.id, { loanId: i.loanId }, c.now),
        ],
        outcome: { scheduleId: sch.id, status: "CANCELLED" },
      };
    },
  );
}

/* ------------------------------------------------------------------ views */

export interface InstalmentView {
  id: string;
  sequence: number;
  nominalDate: string;
  dueDate: string;
  graceEnd: string;
  plannedPrincipalCents: number;
  paidCents: number;
  remainingCents: number;
  status: "PAID" | "NOT_DUE" | "DUE" | "IN_GRACE" | "OVERDUE";
  collidesWithPrevious: boolean;
}

export interface ScheduleView {
  scheduleId: string;
  version: number;
  kind: string;
  principalCents: number;
  /** a tranche was verified after this schedule was made; create a new schedule version */
  stale: boolean;
  instalments: InstalmentView[];
  overdueCount: number;
  overdueCents: number;
  nextDue: { sequence: number; dueDate: string; remainingCents: number } | null;
}

/**
 * Instalment status is DERIVED, never stored. Principal repaid by verified payments made after the schedule's baseline is applied
 * to instalments oldest-first (so a prepayment clears the next ones). Because payments are allocated interest -> principal ->
 * fees, a payment that only covers interest does not reduce an instalment: instalments track PRINCIPAL; interest and fees due are
 * reported separately on the loan.
 */
export async function scheduleState(
  db: Db,
  loanId: string,
  asOf: IsoDate,
): Promise<(ScheduleView & { loanId: string }) | null> {
  const sch = await db.first<{
    id: string;
    version: number;
    kind: string;
    principal_cents: number;
    disbursed_cents: number;
    baseline: number;
  }>(
    "SELECT id, version, kind, principal_cents, disbursed_cents, baseline_payment_rowid AS baseline FROM repayment_schedules WHERE loan_id = ? AND status = 'ACTIVE'",
    [loanId],
  );
  if (!sch) return null;
  const ins = await db.all<{
    id: string;
    sequence: number;
    nominal_date: string;
    due_date: string;
    grace_end: string;
    principal_cents: number;
    collides_with_previous: number;
  }>(
    "SELECT id, sequence, nominal_date, due_date, grace_end, principal_cents, collides_with_previous FROM instalments WHERE schedule_id = ? ORDER BY sequence",
    [sch.id],
  );
  let left = (await db.first<{ s: number }>(
    "SELECT COALESCE(SUM(pa.cents),0) AS s FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = ? AND p.status = 'VERIFIED' AND pa.component = 'PRINCIPAL' AND p.rowid > ?",
    [loanId, sch.baseline],
  ))!.s;
  const disb = (await db.first<{ s: number }>(
    "SELECT COALESCE(SUM(disbursed_cents),0) AS s FROM tranches WHERE loan_id = ? AND status = 'VERIFIED'",
    [loanId],
  ))!.s;
  const instalments: InstalmentView[] = ins.map((r) => {
    const paid = Math.min(left, r.principal_cents);
    left -= paid;
    const remaining = r.principal_cents - paid;
    return {
      id: r.id,
      sequence: r.sequence,
      nominalDate: r.nominal_date,
      dueDate: r.due_date,
      graceEnd: r.grace_end,
      plannedPrincipalCents: r.principal_cents,
      paidCents: paid,
      remainingCents: remaining,
      status: instalmentStatus(
        { adjusted: r.due_date, graceEnd: r.grace_end },
        remaining,
        asOf,
      ),
      collidesWithPrevious: r.collides_with_previous === 1,
    };
  });
  const overdue = instalments.filter((x) => x.status === "OVERDUE");
  const next = instalments.find((x) => x.status !== "PAID");
  return {
    loanId,
    scheduleId: sch.id,
    version: sch.version,
    kind: sch.kind,
    principalCents: sch.principal_cents,
    stale: disb !== sch.disbursed_cents,
    instalments,
    overdueCount: overdue.length,
    overdueCents: overdue.reduce((a, x) => a + x.remainingCents, 0),
    nextDue: next
      ? {
          sequence: next.sequence,
          dueDate: next.dueDate,
          remainingCents: next.remainingCents,
        }
      : null,
  };
}

/** Owners see any loan's schedule; a borrower only their own (anything else is a 404). Returns null when no schedule is active. */
export async function getSchedule(
  db: Db,
  actor: Actor,
  loanId: string,
  asOf: IsoDate,
): Promise<ScheduleView | null> {
  if (!validDate(asOf))
    throw new AppError(422, "VALIDATION", "Invalid date", { asOf: "invalid" });
  const loan = await db.first<{ borrower_id: string }>(
    "SELECT borrower_id FROM loans WHERE id = ?",
    [loanId],
  );
  if (!loan) throw notFound();
  if (actor.role === "BORROWER") {
    const mine = await db.first(
      "SELECT 1 AS x FROM borrowers WHERE id = ? AND user_id = ?",
      [loan.borrower_id, actor.userId],
    );
    if (!mine) throw notFound();
  } else if (actor.role !== "OWNER") {
    throw new AppError(403, "FORBIDDEN", "Forbidden");
  }
  const s = await scheduleState(db, loanId, asOf);
  if (!s) return null;
  const { loanId: _omit, ...view } = s;
  void _omit;
  return view;
}

/* ------------------------------------------------------------------ late fees */

/**
 * Charges the LATE_PAYMENT fee once for each OVERDUE instalment that has not been charged yet (period key INSTALMENT:<id>), in one
 * atomic command. Overdue means unpaid principal after the grace period ended. The fee must be disclosed in the borrower's accepted
 * agreement and the release gate must be open. Re-running charges nothing new. There is no scheduler yet: the owner runs this.
 */
export async function assessLateFees(c: Ctx, i: { loanId: string }) {
  requireOwner(c);
  return run(
    c,
    "fee.assess_late",
    i,
    auditBase(c, "fee.assess_late", "loan", i.loanId),
    async () => {
      const loan = await loadLoan(c.db, i.loanId);
      if (!loan) throw notFound();
      if (loan.lifecycle_status !== "ACTIVE")
        throw new AppError(409, "BAD_STATE", "Loan is not active");
      if (["DEFAULT_DECLARED", "RECOVERY"].includes(loan.credit_status))
        throw new AppError(
          409,
          "IN_DEFAULT",
          "No new fees after default is declared",
        );
      await requireGate(c, loan.product_version_id);
      const today = tarawaDate(c.now);
      const sch = await scheduleState(c.db, loan.id, today);
      if (!sch)
        throw new AppError(
          409,
          "NO_SCHEDULE",
          "The loan has no active repayment schedule",
        );
      const charged = new Set(
        (
          await c.db.all<{ period_key: string }>(
            "SELECT period_key FROM fee_charges WHERE loan_id = ? AND fee_type = 'LATE_PAYMENT'",
            [loan.id],
          )
        ).map((r) => r.period_key),
      );
      const todo = sch.instalments.filter(
        (x) => x.status === "OVERDUE" && !charged.has(`INSTALMENT:${x.id}`),
      );
      if (!todo.length)
        return {
          statements: [],
          outcome: { charged: 0, chargeIds: [] as string[], amountCents: 0 },
        };
      const stmts: Stmt[] = [];
      const ids: string[] = [];
      let total = 0;
      for (const x of todo) {
        const p = await planFeeCharge(
          c,
          loan.id,
          "LATE_PAYMENT",
          `INSTALMENT:${x.id}`,
          `Instalment ${x.sequence} overdue (due ${x.dueDate}, grace ended ${x.graceEnd})`,
        );
        stmts.push(...p.statements);
        ids.push(p.chargeId);
        total += p.amountCents;
      }
      stmts.push(
        ...versionGuardedUpdate(
          "loans",
          loan.id,
          loan.row_version,
          "updated_at = ?",
          [c.now],
        ),
        outbox("fee.late_assessed", loan.id, { chargeIds: ids }, c.now),
      );
      return {
        statements: stmts,
        outcome: { charged: ids.length, chargeIds: ids, amountCents: total },
      };
    },
  );
}
