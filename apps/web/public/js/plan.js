/*
 * The sums and dates behind the lender's own repayment plan. No page code here, so it can be tested on its own.
 * A row is { date: "YYYY-MM-DD" | "", cents: number | null }; null means the amount cannot be read. The server checks everything again.
 */

export const MAX_PARTS = 60;
const DAYS = "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(
  " ",
);

const at = (iso) => Date.parse(`${iso}T00:00:00Z`);
export const addDays = (iso, n) =>
  new Date(at(iso) + n * 864e5).toISOString().slice(0, 10);
export const weekday = (iso) => DAYS[new Date(at(iso)).getUTCDay()];

/** Why this is not a working day ("a Sunday", "Christmas Day"), or null. `holidays` is a Map of date to name. */
export function dayOff(iso, holidays) {
  const day = weekday(iso);
  return holidays.get(iso) ?? (/^S[au]/.test(day) ? `a ${day}` : null);
}
export function workingDay(iso, holidays) {
  let d = iso;
  for (let i = 0; i < 400 && dayOff(d, holidays); i++) d = addDays(d, 1);
  return d;
}

/** Equal parts a fortnight apart; the last one takes the odd cents, as on the server. */
export function evenRows(total, count, first, holidays) {
  const part = Math.floor(total / count);
  return Array.from({ length: count }, (_, i) => ({
    date: workingDay(addDays(first, 14 * i), holidays),
    cents: i === count - 1 ? total - part * (count - 1) : part,
  }));
}

/** The next row: a fortnight after the last date, for whatever has not been placed yet. */
export function nextRow(rows, total, today, holidays) {
  const last = rows
    .map((r) => r.date)
    .filter(Boolean)
    .sort()
    .at(-1);
  const left = leftOver(rows, total);
  return {
    date: workingDay(
      addDays(last && last > today ? last : today, 14),
      holidays,
    ),
    cents: left > 0 ? left : null,
  };
}

/** What still has to be placed; negative when the rows add up to too much. */
export const leftOver = (rows, total) =>
  total - rows.reduce((s, r) => s + (r.cents ?? 0), 0);

/** Problems per row, in words: [{ date?, cents? }]. Empty objects when all is well. */
export function rowProblems(rows, today) {
  let before = "";
  return rows.map((r) => {
    const p = {};
    if (!r.date) p.date = "Enter a date";
    else if (r.date < today) p.date = "This day has already passed";
    else if (r.date > addDays(today, 3650))
      p.date = "This is more than 10 years away";
    else if (r.date <= before)
      p.date = "This must be later than the repayment above";
    if (r.date > before) before = r.date;
    if (!(r.cents > 0)) p.cents = "Enter an amount like 250 or 250.50";
    return p;
  });
}
