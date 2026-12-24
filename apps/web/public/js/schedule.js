import { ApiError, get, post, today } from "./api.js";
import { ask, opener } from "./kit.js";
import {
  MAX_PARTS,
  addDays,
  dayOff,
  evenRows,
  leftOver,
  nextRow,
  rowProblems,
  weekday,
  workingDay,
} from "./plan.js";
import { actionButton, date, h, money, parseMoney, plainMoney } from "./ui.js";

/* The lender's repayment schedule: equal parts in one step, or their own dates and amounts. */

const holidayMap = async () =>
  new Map((await get("/holidays")).holidays.map((x) => [x.date, x.name]));

/** Equal fortnightly parts, with a way on to the lender's own plan starting from the same numbers. */
export function evenDialog(loan) {
  const d = ask(
    "Set a repayment schedule",
    [
      `Splits the ${money(loan.balances.principalCents)} of the loan still owing into equal parts, one each fortnight. Weekends and holidays you have entered are moved to a working day.`,
    ],
    {
      id: "schedule",
      fields: [
        {
          name: "count",
          label: "Number of repayments",
          type: "number",
          min: 1,
          max: MAX_PARTS,
          value: "4",
        },
        {
          name: "firstNominalDate",
          label: "First repayment",
          type: "date",
          min: today(),
          optional: true,
          hint: "Leave empty for 14 days after the first transfer",
        },
      ],
      extra: h(
        "p",
        {},
        actionButton(
          "Choose my own dates and amounts",
          async () => {
            const total = loan.balances.principalCents;
            const val = (n) => d.querySelector(`#schedule-${n}`).value;
            const count = Math.min(
              Math.max(Math.trunc(Number(val("count"))) || 1, 1),
              MAX_PARTS,
              total,
            );
            const first = val("firstNominalDate");
            const holidays = await holidayMap();
            d.close();
            planDialog(
              loan,
              evenRows(
                total,
                count,
                first >= today() ? first : addDays(today(), 14),
                holidays,
              ),
              holidays,
            );
          },
          "plain",
        ),
      ),
      submit: "Save schedule",
      onsubmit: (v, key) =>
        post(
          `/loans/${loan.id}/schedule`,
          { kind: "EQUAL_PRINCIPAL", ...v, count: Number(v.count) },
          key,
        ),
    },
    "Schedule saved",
  );
}

/** Starts from the repayments that are still to come on the schedule in use. */
export const changeDialog = async (loan, sch) =>
  planDialog(
    loan,
    sch.instalments
      .filter((r) => r.remainingCents > 0)
      .map((r) => ({ date: r.dueDate, cents: r.remainingCents })),
    await holidayMap(),
  );

function planDialog(loan, start, holidays) {
  const total = loan.balances.principalCents;
  // the text as typed is kept too, so an amount that cannot be read yet is not lost when a row is added
  let rows = start.map((r) => ({ ...r, text: plainMoney(r.cents) }));
  let tried = false;
  const list = h("div", { class: "parts" });
  const sum = h("p", { role: "status" });
  const rest = opener("Put the difference on the last repayment", () => {
    const last = rows.at(-1);
    last.cents = (last.cents ?? 0) + leftOver(rows, total);
    last.text = plainMoney(last.cents);
    draw();
    focus("amount", rows.length - 1);
  });
  const add = opener("Add a repayment", () => {
    const r = nextRow(rows, total, today(), holidays);
    rows.push({ ...r, text: r.cents ? plainMoney(r.cents) : "" });
    draw();
    focus("date", rows.length - 1);
  });
  const focus = (what, i) =>
    list.querySelector(`#plan-${what}-${i + 1}`)?.focus();

  /** Brings every message up to date without touching the boxes being typed in. */
  function check() {
    const problems = rowProblems(rows, today());
    rows.forEach((r, i) => {
      const el = (what) => list.querySelector(`#plan-${what}-${i + 1}`);
      for (const [what, m] of [
        ["date", problems[i].date],
        ["amount", problems[i].cents],
      ]) {
        el(`${what}-e`).textContent = (tried && m) || "";
        if (tried && m) el(what).setAttribute("aria-invalid", "true");
        else el(what).removeAttribute("aria-invalid");
      }
      const off = r.date && dayOff(r.date, holidays);
      const free = off && workingDay(r.date, holidays);
      el("day").replaceChildren(
        ...(!r.date
          ? []
          : off
            ? [
                `${date(r.date)} is ${off}. `,
                h(
                  "button",
                  {
                    type: "button",
                    class: "plain small",
                    onclick: () => {
                      r.date = free;
                      draw();
                      focus("date", i);
                    },
                  },
                  `Move to ${weekday(free)} ${date(free)}`,
                ),
              ]
            : [weekday(r.date)]),
      );
    });
    const left = leftOver(rows, total);
    sum.className = left === 0 ? "sum ok" : "sum";
    const text =
      left === 0
        ? `Adds up to ${money(total)}`
        : left > 0
          ? `${money(left)} of ${money(total)} still to place`
          : `${money(-left)} more than the ${money(total)} owing`;
    if (sum.textContent !== text) sum.textContent = text;
    rest.hidden = left === 0 || (rows.at(-1).cents ?? 0) + left <= 0;
    add.hidden = rows.length >= MAX_PARTS;
    return { problems, left };
  }

  function draw() {
    list.replaceChildren(
      ...rows.map((r, i) => {
        const n = i + 1;
        const box = (what, label, attrs, wrap = (x) => x) =>
          h(
            "div",
            {},
            h("label", { for: `plan-${what}-${n}` }, label),
            wrap(
              h("input", {
                id: `plan-${what}-${n}`,
                "aria-describedby": `${what === "date" ? `plan-day-${n} ` : ""}plan-${what}-e-${n}`,
                ...attrs,
              }),
            ),
            h("p", { class: "err", id: `plan-${what}-e-${n}` }),
          );
        return h(
          "fieldset",
          {},
          h("legend", {}, `Repayment ${n}`),
          box("date", "Date", {
            type: "date",
            min: today(),
            value: r.date,
            oninput: (e) => {
              r.date = e.target.value;
              check();
            },
          }),
          box(
            "amount",
            "Amount",
            {
              type: "text",
              inputmode: "decimal",
              autocomplete: "off",
              value: r.text,
              oninput: (e) => {
                r.text = e.target.value;
                r.cents = parseMoney(r.text);
                check();
              },
            },
            (input) =>
              h(
                "div",
                { class: "money" },
                h("span", { "aria-hidden": "true" }, "$"),
                input,
              ),
          ),
          h("p", { class: "hint day", id: `plan-day-${n}` }),
          rows.length > 1 &&
            h(
              "button",
              {
                type: "button",
                class: "plain small",
                "aria-label": `Remove repayment ${n}`,
                onclick: () => {
                  rows = rows.filter((x) => x !== r);
                  draw();
                  focus("date", Math.min(i, rows.length - 1));
                },
              },
              "Remove",
            ),
        );
      }),
    );
    check();
  }

  if (!rows.length) rows = [nextRow([], total, today(), holidays)];
  draw();
  ask(
    "Your own dates and amounts",
    [
      `Share out the ${money(total)} of the loan still owing. Interest and fees are extra and are not part of these amounts.`,
      "The borrower sees the new schedule in the app but gets no message, so agree it with them first.",
    ],
    {
      id: "plan",
      fields: [],
      extra: h("div", {}, list, h("div", { class: "actions" }, add, rest), sum),
      submit: "Save schedule",
      onsubmit: (_, key) => {
        tried = true;
        const { problems, left } = check();
        const bad = problems.findIndex((p) => p.date || p.cents);
        if (bad >= 0) {
          setTimeout(() => focus(problems[bad].date ? "date" : "amount", bad));
          throw new ApiError(422, "VALIDATION", "Check the marked boxes.");
        }
        if (left !== 0)
          throw new ApiError(
            422,
            "VALIDATION",
            `The repayments must add up to exactly ${money(total)}. ${sum.textContent}.`,
          );
        return post(
          `/loans/${loan.id}/schedule`,
          {
            kind: "CUSTOM",
            items: rows.map((r) => ({
              dueDate: r.date,
              principalCents: r.cents,
            })),
          },
          key,
        );
      },
    },
    "Schedule saved",
  );
}
