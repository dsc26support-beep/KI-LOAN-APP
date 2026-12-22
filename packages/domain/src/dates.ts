/** Local business dates are ISO YYYY-MM-DD strings (Pacific/Tarawa). No timezone/DST arithmetic is used. */
export type IsoDate = string;

const RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function toDayNumber(d: IsoDate): number {
  const m = RE.exec(d);
  if (!m) throw new RangeError(`Invalid ISO date: ${d}`);
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, da);
  const back = new Date(t);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== da
  ) {
    throw new RangeError(`Invalid calendar date: ${d}`);
  }
  return Math.round(t / 86_400_000);
}

export function fromDayNumber(n: number): IsoDate {
  return new Date(n * 86_400_000).toISOString().slice(0, 10);
}

export function addDays(d: IsoDate, days: number): IsoDate {
  return fromDayNumber(toDayNumber(d) + days);
}

/** Whole calendar days from a (inclusive) to b (exclusive). Negative if b < a. */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  return toDayNumber(b) - toDayNumber(a);
}

/** 0 = Sunday ... 6 = Saturday */
export function dayOfWeek(d: IsoDate): number {
  return new Date(toDayNumber(d) * 86_400_000).getUTCDay();
}

export function compareDates(a: IsoDate, b: IsoDate): number {
  return toDayNumber(a) - toDayNumber(b);
}

export function isBusinessDay(
  d: IsoDate,
  holidays: ReadonlySet<IsoDate>,
): boolean {
  const dow = dayOfWeek(d);
  return dow !== 0 && dow !== 6 && !holidays.has(d);
}

/** Next business day on or after d. Bounded search so a malformed calendar cannot loop forever. */
export function nextBusinessDay(
  d: IsoDate,
  holidays: ReadonlySet<IsoDate>,
): IsoDate {
  let cur = d;
  for (let i = 0; i < 400; i++) {
    if (isBusinessDay(cur, holidays)) return cur;
    cur = addDays(cur, 1);
  }
  throw new RangeError(
    "No business day found within 400 days; check holiday calendar",
  );
}

/** Age in whole years on a local date; 18th birthday counts as 18. Feb-29 birthdays turn a year older on Mar 1 in non-leap years. */
export function ageOn(dob: IsoDate, on: IsoDate): number {
  toDayNumber(dob);
  toDayNumber(on);
  const [by, bm, bd] = dob.split("-").map(Number) as [number, number, number];
  const [oy, om, od] = on.split("-").map(Number) as [number, number, number];
  let age = oy - by;
  if (om < bm || (om === bm && od < bd)) age -= 1;
  return age;
}
