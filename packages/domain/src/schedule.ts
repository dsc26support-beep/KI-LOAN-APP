import {
  IsoDate,
  addDays,
  compareDates,
  nextBusinessDay,
  toDayNumber,
} from "./dates";
import { Cents, assertPositiveCents, sumCents } from "./money";

export const GRACE_DAYS_DEFAULT = 3;
export const PERIOD_DAYS = 14;

export interface DueDate {
  sequence: number;
  /** nominal date = first + 14*(n-1); shifts never drift */
  nominal: IsoDate;
  adjusted: IsoDate;
  graceEnd: IsoDate;
}

export interface DueDateResult {
  dues: DueDate[];
  /** adjusted-date collisions the owner must be alerted about (never silently merged) */
  collisions: { sequenceA: number; sequenceB: number; date: IsoDate }[];
}

/** First nominal date = agreed alternative, else transfer date + 14. */
export function firstNominalDate(
  transferDate: IsoDate,
  agreedAlternative?: IsoDate,
): IsoDate {
  return agreedAlternative ?? addDays(transferDate, PERIOD_DAYS);
}

export function buildDueDates(
  firstNominal: IsoDate,
  count: number,
  holidays: ReadonlySet<IsoDate>,
  graceDays: number = GRACE_DAYS_DEFAULT,
): DueDateResult {
  if (!Number.isInteger(count) || count < 1)
    throw new RangeError("count must be a positive integer");
  if (!Number.isInteger(graceDays) || graceDays < 0)
    throw new RangeError("graceDays must be non-negative");
  toDayNumber(firstNominal);
  const dues: DueDate[] = [];
  for (let i = 0; i < count; i++) {
    const nominal = addDays(firstNominal, PERIOD_DAYS * i);
    const adjusted = nextBusinessDay(nominal, holidays);
    dues.push({
      sequence: i + 1,
      nominal,
      adjusted,
      graceEnd: addDays(adjusted, graceDays),
    });
  }
  const collisions: DueDateResult["collisions"] = [];
  for (let i = 1; i < dues.length; i++) {
    if (dues[i]!.adjusted === dues[i - 1]!.adjusted) {
      collisions.push({
        sequenceA: i,
        sequenceB: i + 1,
        date: dues[i]!.adjusted,
      });
    }
  }
  return { dues, collisions };
}

export type InstalmentStatus =
  | "PAID"
  | "NOT_DUE"
  | "DUE"
  | "IN_GRACE"
  | "OVERDUE";

/**
 * On the adjusted due date an unpaid remainder is DUE; the following days through graceEnd are IN_GRACE
 * (still visible as owed); overdue begins the day AFTER grace expiry. Partial payments only reduce the remainder.
 */
export function instalmentStatus(
  due: Pick<DueDate, "adjusted" | "graceEnd">,
  remainingCents: Cents,
  asOf: IsoDate,
): InstalmentStatus {
  if (remainingCents <= 0) return "PAID";
  if (compareDates(asOf, due.adjusted) < 0) return "NOT_DUE";
  if (asOf === due.adjusted) return "DUE";
  if (compareDates(asOf, due.graceEnd) <= 0) return "IN_GRACE";
  return "OVERDUE";
}

export interface PlannedInstalment {
  sequence: number;
  dueDate: IsoDate;
  principalCents: Cents;
}

/** Equal-principal split. Deterministic remainder: the final instalment absorbs it. Interest is forecast separately. */
export function equalPrincipalSchedule(
  principalCents: Cents,
  dueDates: readonly DueDate[],
): PlannedInstalment[] {
  assertPositiveCents(principalCents, "principal");
  const n = dueDates.length;
  if (n < 1) throw new RangeError("at least one due date required");
  const base = Math.floor(principalCents / n);
  if (base < 1)
    throw new RangeError("principal too small for the number of instalments");
  const rem = principalCents - base * n;
  return dueDates.map((d, i) => ({
    sequence: d.sequence,
    dueDate: d.adjusted,
    principalCents: base + (i === n - 1 ? rem : 0),
  }));
}

/** Owner-entered custom schedule validation: positive amounts, strictly increasing dates, fully repays principal. */
export function validateCustomSchedule(
  principalCents: Cents,
  items: readonly PlannedInstalment[],
): string[] {
  const errors: string[] = [];
  if (items.length === 0) errors.push("schedule has no instalments");
  let prev: IsoDate | null = null;
  items.forEach((it, i) => {
    if (!Number.isSafeInteger(it.principalCents) || it.principalCents <= 0)
      errors.push(`instalment ${i + 1}: principal must be positive`);
    if (it.sequence !== i + 1)
      errors.push(`instalment ${i + 1}: sequence must be contiguous`);
    try {
      toDayNumber(it.dueDate);
      if (prev && compareDates(it.dueDate, prev) <= 0)
        errors.push(`instalment ${i + 1}: dates must strictly increase`);
      prev = it.dueDate;
    } catch {
      errors.push(`instalment ${i + 1}: invalid date`);
    }
  });
  try {
    if (sumCents(items.map((i) => i.principalCents)) !== principalCents)
      errors.push(
        "principal allocations must sum exactly to the loan principal (no negative amortization, no residual)",
      );
  } catch {
    errors.push("amounts overflow");
  }
  return errors;
}
