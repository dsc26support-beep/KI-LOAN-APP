import { IsoDate, addDays, compareDates, daysBetween } from "./dates";
import {
  Cents,
  assertNonNegativeCents,
  assertPositiveCents,
  divRoundHalfUp,
  toCents,
} from "./money";

export interface RateBand {
  /** 1-based fortnight of tranche age, inclusive */
  startFortnight: number;
  /** inclusive; null = open ended */
  endFortnight: number | null;
  rateBps: number;
}

export interface RatePlan {
  version: string;
  bands: readonly RateBand[];
  /** true for synthetic/candidate fixtures that must never reach a production transaction */
  synthetic: boolean;
}

export interface PrincipalReduction {
  /** Reduction applies from this date: the repayment day itself is NOT charged for the repaid portion. */
  effectiveDate: IsoDate;
  cents: Cents;
}

export interface TrancheState {
  id: string;
  /** verified actual transfer date; interest includes this day */
  originDate: IsoDate;
  disbursedCents: Cents;
  reductions: readonly PrincipalReduction[];
}

export const DAYS_PER_FORTNIGHT = 14;
const BPS_DENOMINATOR = 10_000n;
const DEN = BPS_DENOMINATOR * BigInt(DAYS_PER_FORTNIGHT);

/** Throws unless bands start at 1, are contiguous, non-overlapping and the last is open-ended. */
export function validateRatePlan(plan: RatePlan): void {
  const bands = plan.bands;
  if (bands.length === 0) throw new RangeError("rate plan has no bands");
  let expected = 1;
  bands.forEach((b, i) => {
    if (!Number.isInteger(b.rateBps) || b.rateBps < 0)
      throw new RangeError("rateBps must be a non-negative integer");
    if (b.startFortnight !== expected)
      throw new RangeError(
        `gap/overlap at band ${i + 1}: expected start ${expected}`,
      );
    const last = i === bands.length - 1;
    if (last) {
      if (b.endFortnight !== null)
        throw new RangeError("last band must be open ended");
    } else {
      if (b.endFortnight === null || b.endFortnight < b.startFortnight)
        throw new RangeError("invalid band end");
      expected = b.endFortnight + 1;
    }
  });
}

export function rateBpsForFortnight(plan: RatePlan, fortnight: number): number {
  for (const b of plan.bands) {
    if (
      fortnight >= b.startFortnight &&
      (b.endFortnight === null || fortnight <= b.endFortnight)
    )
      return b.rateBps;
  }
  throw new RangeError(`no rate band for fortnight ${fortnight}`);
}

export interface AccrualResult {
  /** exact interest = numerator / denominator cents (no rounding applied yet) */
  numerator: bigint;
  denominator: bigint;
  /** cumulative interest through the end date, half-up rounded once */
  cumulativeCents: Cents;
}

export function principalOn(t: TrancheState, date: IsoDate): Cents {
  assertPositiveCents(t.disbursedCents, "disbursedCents");
  let p = BigInt(t.disbursedCents);
  for (const r of t.reductions) {
    assertNonNegativeCents(r.cents, "reduction");
    if (compareDates(r.effectiveDate, date) <= 0) p -= BigInt(r.cents);
  }
  if (p < 0n)
    throw new RangeError("principal reductions exceed disbursed amount");
  return toCents(p);
}

/**
 * Exact cumulative interest for one tranche from its origin (inclusive) to `through` (exclusive).
 * Rate clock is tranche age, never reset. Simple interest only: no compounding, no interest on fees.
 * Rounding happens once on the cumulative total, so posting `cumulative(now) - cumulative(prev)`
 * carries fractions deterministically without daily rounding inflation.
 */
export function accrueTranche(
  t: TrancheState,
  plan: RatePlan,
  through: IsoDate,
): AccrualResult {
  validateRatePlan(plan);
  const total = daysBetween(t.originDate, through);
  if (total <= 0)
    return { numerator: 0n, denominator: DEN, cumulativeCents: 0 };

  const points = new Set<number>([0, total]);
  for (const b of plan.bands) {
    const off = (b.startFortnight - 1) * DAYS_PER_FORTNIGHT;
    if (off > 0 && off < total) points.add(off);
  }
  for (const r of t.reductions) {
    const off = daysBetween(t.originDate, r.effectiveDate);
    if (off > 0 && off < total) points.add(off);
  }
  const sorted = [...points].sort((a, b) => a - b);

  let numerator = 0n;
  for (let i = 0; i < sorted.length - 1; i++) {
    const s = sorted[i]!;
    const e = sorted[i + 1]!;
    const startDate = addDays(t.originDate, s);
    const principal = BigInt(principalOn(t, startDate));
    if (principal === 0n) continue;
    const bps = BigInt(
      rateBpsForFortnight(plan, Math.floor(s / DAYS_PER_FORTNIGHT) + 1),
    );
    numerator += principal * bps * BigInt(e - s);
  }
  return {
    numerator,
    denominator: DEN,
    cumulativeCents: toCents(divRoundHalfUp(numerator, DEN)),
  };
}

/** Interest increment to post now = cumulative(now) - cumulative already posted. Never negative for a valid history. */
export function incrementToPost(
  cumulativeCents: Cents,
  alreadyPostedCents: Cents,
): Cents {
  const inc = cumulativeCents - alreadyPostedCents;
  if (inc < 0)
    throw new RangeError(
      "posted interest exceeds exact accrual; a compensating reversal is required",
    );
  return inc;
}
