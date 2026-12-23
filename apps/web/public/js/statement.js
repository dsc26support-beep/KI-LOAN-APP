/*
 * Reads statement lines the lender pasted or loaded from a CSV file. No page code here, so it can be tested on its own.
 * One line each: date, description, amount. Dates are YYYY-MM-DD or day/month/year. Money out is negative.
 * Nothing is guessed: a line that cannot be read exactly is reported with its number and nothing is sent.
 */

/** "-1,250.50", "$20", "(20.00)" to signed cents; null when it is not a plain amount with at most 2 decimals. */
export function signedCents(text) {
  let s = String(text)
    .trim()
    .replace(/\u2212/g, "-");
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1).trim();
  }
  const m =
    /^([+-])?\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m || (sign < 0 && m[1])) return null;
  const cents =
    Number(m[2].replace(/,/g, "")) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return cents === 0 ? 0 : m[1] === "-" ? -cents : sign * cents;
}

/** A real calendar date as YYYY-MM-DD, or null. 3/4/2026 is 3 April. */
export function isoDay(text) {
  const s = String(text).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  let y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)))
    [, d, mo, y] = m;
  else return null;
  const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const t = Date.parse(`${iso}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

/** Splits one line on commas, or on tabs when it was copied from a spreadsheet; "quoted, text" stays together. */
function cells(line) {
  const sep = line.includes("\t") ? "\t" : ",";
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') cur += ch;
      else if (line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && !cur.trim()) {
      quoted = true;
      cur = "";
    } else if (ch === sep) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return quoted ? null : out;
}

/** @returns {{ lines: {date:string, description:string, amountCents:number, reference?:string}[], problem?: string }} */
export function readLines(text) {
  const rows = String(text)
    .replace(/^\uFEFF/, "")
    .split(/\r\n|\r|\n/);
  const lines = [];
  let first = true;
  // a 4th column counts only when the heading names it; otherwise 1,250.00 without quotes would be read as 1
  let columns = 3;
  for (const [i, raw] of rows.entries()) {
    if (!raw.trim()) continue;
    const bad = (why) => ({ lines: [], problem: `Line ${i + 1}: ${why}` });
    const c = cells(raw);
    if (first) {
      first = false;
      if (c?.[0].toLowerCase() === "date") {
        const head = c.map((x) => x.toLowerCase());
        if (
          head[1] !== "description" ||
          head[2] !== "amount" ||
          head.length > 4 ||
          (head[3] !== undefined && head[3] !== "reference")
        )
          return bad(
            "the columns must be date, description, amount and, if you like, reference",
          );
        columns = head.length;
        continue;
      }
    }
    if (c?.length !== columns)
      return bad(
        'write date, description, amount. Put "quotes" around a description or amount that has a comma in it',
      );
    const date = isoDay(c[0]);
    if (!date) return bad(`"${c[0]}" is not a date like 25/12/2026`);
    if (!c[1]) return bad("the description is missing");
    if (c[1].length > 200) return bad("the description is too long");
    const amountCents = signedCents(c[2]);
    if (!amountCents)
      return bad(`"${c[2]}" is not an amount like 250.00 or -12.50`);
    lines.push({
      date,
      description: c[1],
      amountCents,
      ...(c[3] ? { reference: c[3] } : {}),
    });
  }
  if (lines.length > 2000)
    return { lines: [], problem: "A statement can have at most 2,000 lines" };
  return lines.length
    ? { lines }
    : { lines, problem: "Enter at least one line" };
}

/** What stops this statement from being imported, in words; null when it adds up. */
export function statementProblem({ start, end, opening, closing, lines }) {
  if (start > end) return "The last day is before the first day.";
  const out = lines.find((l) => l.date < start || l.date > end);
  if (out)
    return `"${out.description}" is dated ${out.date}, outside the days you entered.`;
  const diff =
    closing - (opening + lines.reduce((s, l) => s + l.amountCents, 0));
  return diff === 0 ? null : { diff };
}
