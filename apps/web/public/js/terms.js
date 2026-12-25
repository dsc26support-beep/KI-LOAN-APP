/*
 * The sums and words behind loan products. No page code here, so it can be tested on its own. The server checks everything again.
 * A step is { start: number | null, bps: number | null }: from this fortnight on, this rate. null means it cannot be read.
 */

export const MAX_STEPS = 6;
export const MAX_BPS = 5000;
export const MAX_START = 260;

export const percent = (bps) => `${bps / 100}%`;

/** "12.5" or "12.5%" as hundredths of a percent; null when it is not a rate with at most two decimals. */
export function parsePercent(text) {
  const m = /^(\d{1,3})(?:[.,](\d{1,2}))?\s*%?$/.exec(text.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}

/** One line for each rate: "12.5% each fortnight for fortnights 1 and 2". */
export const rateLines = (bands) =>
  bands.map((b) => {
    const rate = `${percent(b.rateBps)} each fortnight`;
    if (b.endFortnight === null)
      return b.startFortnight === 1
        ? rate
        : `${rate} from fortnight ${b.startFortnight} on`;
    return b.startFortnight === b.endFortnight
      ? `${rate} for fortnight ${b.startFortnight}`
      : `${rate} for fortnights ${b.startFortnight} to ${b.endFortnight}`;
  });

/** Simple interest on an amount that stays owing for whole fortnights, rounded once like the server does. */
export function interestFor(cents, bands, fortnights) {
  let bps = 0;
  for (let n = 1; n <= fortnights; n++)
    bps += bands.find(
      (b) =>
        n >= b.startFortnight &&
        (b.endFortnight === null || n <= b.endFortnight),
    ).rateBps;
  return Math.floor((cents * bps + 5000) / 10000);
}

export const stepsOf = (bands) =>
  bands.map((b) => ({ start: b.startFortnight, bps: b.rateBps }));
export const bandsOf = (steps) =>
  steps.map((s, i) => ({
    startFortnight: s.start,
    endFortnight: steps[i + 1] ? steps[i + 1].start - 1 : null,
    rateBps: s.bps,
  }));

/** Problems per step, in words: [{ start?, bps? }]. Empty objects when all is well. */
export const stepProblems = (steps) =>
  steps.map((s, i) => {
    const p = {};
    if (!Number.isInteger(s.start) || s.start < 1 || s.start > MAX_START)
      p.start = `Enter a whole number from 1 to ${MAX_START}`;
    else if (i === 0 && s.start !== 1) p.start = "The first rate starts at 1";
    else if (i && s.start <= (steps[i - 1].start ?? 0))
      p.start = "This must be later than the rate above";
    if (s.bps === null) p.bps = "Enter a rate like 5 or 12.5";
    else if (s.bps > MAX_BPS)
      p.bps = `This cannot be more than ${percent(MAX_BPS)}`;
    return p;
  });

/** Why borrowers cannot get this product, in plain words. `reasons` are the safety lock's own. */
export function blockedWords(reasons) {
  const out = reasons.map((r) =>
    /LIVE_LENDING/.test(r)
      ? "Real lending is switched off in this copy of the app."
      : /no compliance review|not approved|lacks reviewer|evidence hash/.test(r)
        ? "These rates and fees have not been legally checked and approved."
        : /expired/.test(r)
          ? "The legal check of these rates and fees has run out."
          : /holiday/.test(r)
            ? "The list of public holidays has not been confirmed."
            : /synthetic/.test(r)
              ? "These are made-up terms for practice, or this copy of the app only allows made-up terms."
              : "The terms are not complete.",
  );
  return [...new Set(out)];
}

/** One reminder as [what, what it means]. `date` writes a date the way the page does. */
export function reminderWords(r, date) {
  if (r.kind === "HOLIDAYS")
    return [
      r.changed
        ? `A holiday was added to ${r.year}, so that list must be confirmed again.`
        : `The public holidays of ${r.year} are not confirmed yet.`,
      r.stopped
        ? "New loans, charges and interest are stopped until they are confirmed."
        : `From ${date(r.date)}, new loans, charges and interest stop until they are confirmed.`,
    ];
  const what = r.newest ? r.name : `${r.name} (earlier terms)`;
  return r.stopped
    ? [
        `The legal check of ${what} ran out after ${date(r.date)}.`,
        "New loans, charges and interest on these terms are stopped until a new check is recorded.",
      ]
    : [
        `The legal check of ${what} is good until ${date(r.date)}.`,
        "After that day, new loans, charges and interest on these terms stop until a new check is recorded.",
      ];
}
