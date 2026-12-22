/** Money is signed integer AUD cents. Floats are never used. Internally BigInt is used for products. */
export type Cents = number;

export const MAX_CENTS = 9_007_199_254_740_991; // Number.MAX_SAFE_INTEGER

export function assertCents(v: unknown, label = "amount"): asserts v is Cents {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new RangeError(`${label} must be a safe integer number of cents`);
  }
}

export function assertPositiveCents(
  v: unknown,
  label = "amount",
): asserts v is Cents {
  assertCents(v, label);
  if (v <= 0) throw new RangeError(`${label} must be positive`);
}

export function assertNonNegativeCents(
  v: unknown,
  label = "amount",
): asserts v is Cents {
  assertCents(v, label);
  if (v < 0) throw new RangeError(`${label} must not be negative`);
}

/** Convert an exact bigint result back to safe-integer cents, throwing on overflow. */
export function toCents(v: bigint, label = "amount"): Cents {
  if (v > BigInt(MAX_CENTS) || v < -BigInt(MAX_CENTS)) {
    throw new RangeError(`${label} overflows safe integer cents`);
  }
  return Number(v);
}

export function addCents(a: Cents, b: Cents): Cents {
  assertCents(a);
  assertCents(b);
  return toCents(BigInt(a) + BigInt(b));
}

export function sumCents(values: readonly Cents[]): Cents {
  let t = 0n;
  for (const v of values) {
    assertCents(v);
    t += BigInt(v);
  }
  return toCents(t);
}

/** Round-half-up division for non-negative numerator and positive denominator. */
export function divRoundHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new RangeError("denominator must be positive");
  if (num < 0n) throw new RangeError("numerator must be non-negative");
  return (2n * num + den) / (2n * den);
}

export function formatAud(c: Cents): string {
  assertCents(c);
  const sign = c < 0 ? "-" : "";
  const abs = Math.abs(c);
  const whole = Math.trunc(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}A$${whole.toLocaleString("en-AU")}.${frac}`;
}
