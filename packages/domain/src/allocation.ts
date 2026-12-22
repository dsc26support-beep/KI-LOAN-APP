import { Cents, assertNonNegativeCents, sumCents } from "./money";

export interface TrancheBalance {
  id: string;
  principalCents: Cents;
}

export interface AllocationInput {
  paymentCents: Cents;
  /** accrued, unpaid interest (already accrued through the payment effective date) */
  interestDueCents: Cents;
  tranches: readonly TrancheBalance[];
  /** lawfully assessed and approved unpaid fees only */
  feesDueCents: Cents;
}

export interface Allocation {
  interestCents: Cents;
  principalCents: Cents;
  principalByTranche: Record<string, Cents>;
  feeCents: Cents;
  /** borrower credit / refund liability, never income */
  excessCents: Cents;
}

/**
 * Proportional principal split: floor(q*p_i/P), leftover cents by largest fractional remainder,
 * stable ID tie-break (ascending), never exceeding a tranche balance. Result sums exactly to q.
 */
export function allocatePrincipalProportionally(
  tranches: readonly TrancheBalance[],
  q: Cents,
): Record<string, Cents> {
  assertNonNegativeCents(q, "principal to allocate");
  const P = sumCents(tranches.map((t) => t.principalCents));
  if (q > P)
    throw new RangeError("cannot allocate more than outstanding principal");
  const out: Record<string, Cents> = {};
  for (const t of tranches) out[t.id] = 0;
  if (q === 0 || P === 0) return out;

  const Pb = BigInt(P);
  const qb = BigInt(q);
  const rows = tranches.map((t) => {
    const prod = qb * BigInt(t.principalCents);
    return {
      id: t.id,
      bal: t.principalCents,
      floor: prod / Pb,
      rem: prod % Pb,
    };
  });
  let assigned = rows.reduce((a, r) => a + r.floor, 0n);
  let leftover = qb - assigned;
  const order = [...rows].sort((a, b) =>
    a.rem === b.rem
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.rem > b.rem
        ? -1
        : 1,
  );
  for (const r of order) {
    if (leftover === 0n) break;
    if (r.floor < BigInt(r.bal)) {
      r.floor += 1n;
      leftover -= 1n;
    }
  }
  if (leftover !== 0n) throw new Error("allocation invariant violated");
  for (const r of rows) out[r.id] = Number(r.floor);
  return out;
}

/** Controlling order: interest -> principal -> fees -> excess credit. */
export function allocatePayment(input: AllocationInput): Allocation {
  assertNonNegativeCents(input.paymentCents, "payment");
  assertNonNegativeCents(input.interestDueCents, "interestDue");
  assertNonNegativeCents(input.feesDueCents, "feesDue");
  const P = sumCents(input.tranches.map((t) => t.principalCents));

  let remaining = input.paymentCents;
  const interest = Math.min(remaining, input.interestDueCents);
  remaining -= interest;
  const principal = Math.min(remaining, P);
  remaining -= principal;
  const fee = Math.min(remaining, input.feesDueCents);
  remaining -= fee;

  return {
    interestCents: interest,
    principalCents: principal,
    principalByTranche: allocatePrincipalProportionally(
      input.tranches,
      principal,
    ),
    feeCents: fee,
    excessCents: remaining,
  };
}
