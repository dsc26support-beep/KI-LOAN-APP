import { ApiError, get, post, today } from "./api.js";
import { go, reload } from "./app.js";
import {
  REASON,
  accountsActive,
  ask,
  exportButtons,
  moneyNav,
  opener,
} from "./kit.js";
import { readLines, statementProblem } from "./statement.js";
import {
  accountOptions,
  actionButton,
  confirmBox,
  date,
  dialog,
  facts,
  form,
  h,
  link,
  money,
  month,
  more,
  note,
  plainMoney,
  section,
  stamp,
  status,
  table,
  title,
  toast,
} from "./ui.js";

/* The lender's bank statement and year-end screens. There is no bank connection: the lender types or pastes the statement. */

const nextDay = (iso) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
const invalid = (field, message) =>
  new ApiError(422, "VALIDATION", "Check the marked box.", {
    [field]: message,
  });

function importForm(accounts) {
  const f = form({
    id: "import",
    fields: [
      {
        name: "accountId",
        label: "Account",
        options: accountOptions(accounts),
      },
      {
        name: "periodStart",
        label: "First day on the statement",
        type: "date",
        max: today(),
      },
      {
        name: "periodEnd",
        label: "Last day on the statement",
        type: "date",
        max: today(),
      },
      { name: "openingCents", label: "Balance at the start", type: "balance" },
      { name: "closingCents", label: "Balance at the end", type: "balance" },
      {
        name: "lines",
        label: "Statement lines",
        type: "textarea",
        rows: 8,
        maxlength: 400_000,
        spellcheck: "false",
        class: "code",
        hint: "One per line: date, description, amount. Put a minus in front of money that went out. For example: 25/12/2026, Bank fee, -2.50",
      },
    ],
    submit: "Check and import",
    onsubmit: async (v, key) => {
      const { lines, problem } = readLines(v.lines);
      if (problem) throw invalid("lines", problem);
      const p = statementProblem({
        start: v.periodStart,
        end: v.periodEnd,
        opening: v.openingCents,
        closing: v.closingCents,
        lines,
      });
      if (typeof p === "string")
        throw invalid(p.startsWith("The last") ? "periodEnd" : "lines", p);
      if (p)
        throw invalid(
          "closingCents",
          `The start balance plus the lines is ${money(v.closingCents - p.diff)}, which is ${money(Math.abs(p.diff))} ${p.diff > 0 ? "less" : "more"} than this. Check for a missing line or a wrong minus sign.`,
        );
      const sum = (want) =>
        lines
          .filter((l) => l.amountCents > 0 === want)
          .reduce((s, l) => s + Math.abs(l.amountCents), 0);
      const ok = await confirmBox(
        "Import this statement?",
        [
          facts([
            ["Lines", String(lines.length)],
            ["Money in", money(sum(true))],
            ["Money out", money(sum(false))],
            ["Balance at the end", money(v.closingCents), true],
          ]),
          "The lines cannot be changed or removed afterwards, so check them against the statement. Importing does not change your books.",
        ],
        "Import",
      );
      if (!ok) return;
      const r = await post("/bank/statements", { ...v, lines }, key);
      toast("Statement imported");
      go(`statement-${r.statementId}`);
    },
  });
  // carry on from the last statement, so the periods and balances join up
  const follow = async () => {
    const id = f.elements.accountId.value;
    if (!id) return;
    const { statements } = await get(
      `/bank/statements?accountId=${encodeURIComponent(id)}&limit=1`,
    );
    if (f.elements.accountId.value !== id || !statements[0]) return;
    f.fill({
      periodStart: nextDay(statements[0].periodEnd),
      openingCents: plainMoney(statements[0].closingCents),
    });
  };
  f.elements.accountId.addEventListener("change", () =>
    follow().catch(() => {}),
  );
  follow().catch(() => {});
  const file = h("input", {
    id: "import-file",
    type: "file",
    accept: ".csv,text/csv,text/plain",
    onchange: async (e) => {
      const x = e.target.files[0];
      if (!x) return;
      if (x.size > 400_000) toast("That file is too large");
      else f.fill({ lines: await x.text() });
    },
  });
  return h(
    "div",
    {},
    h(
      "div",
      { class: "field" },
      h(
        "label",
        { for: "import-file" },
        "Load the lines from a CSV file",
        h("span", { class: "opt" }, " (optional)"),
      ),
      h(
        "p",
        { class: "hint" },
        "Its columns must be date, description, amount. The lines appear in the box below for you to check.",
      ),
      file,
    ),
    f,
  );
}

const WHAT = {
  true: [["CAPITAL_IN", "Money I put in"]],
  false: [
    ["EXPENSE", "A cost of the business"],
    ["DRAWING", "Money I took out"],
  ],
};

async function matchDialog(line) {
  const [{ candidates }, { expenseCategories }] = await Promise.all([
    get(`/bank/lines/${line.id}/candidates`),
    get("/business/categories"),
  ]);
  const inflow = line.amountCents > 0;
  const head = `${date(line.date)}, ${line.description}, ${money(line.amountCents)}`;
  const choose = () =>
    ask(
      "Match this line",
      [head, "Choose the entry in your books that is the same money."],
      {
        id: "match",
        fields: [
          {
            name: "journalLineId",
            label: "Entry in the books",
            options: [
              ...(candidates.length > 1 ? [["", "Choose an entry"]] : []),
              ...candidates.map((c) => [
                c.journalLineId,
                `${date(c.effectiveDate)}: ${c.description}`,
              ]),
            ],
          },
        ],
        submit: "Match",
        onsubmit: (v, key) => post(`/bank/lines/${line.id}/match`, v, key),
      },
      "Matched",
    );
  const book = () => {
    const d = ask(
      "Record this in the books",
      [
        head,
        inflow
          ? "Use this only for your own money going in. If a borrower paid it, record the payment on their loan first, then match it here."
          : "This adds the entry to your books with the statement's date and matches it. If you sent this to a borrower, record the transfer on their loan first, then match it here.",
      ],
      {
        id: "book",
        fields: [
          { name: "kind", label: "What is it?", options: WHAT[inflow] },
          !inflow && {
            name: "categoryCode",
            label: "Type of cost",
            options: expenseCategories.map((c) => [c.code, c.name]),
          },
          {
            name: "description",
            label: "Description",
            maxlength: 200,
            value: line.description,
          },
        ].filter(Boolean),
        submit: "Record and match",
        onsubmit: (v, key) => {
          if (v.kind !== "EXPENSE") delete v.categoryCode;
          return post(`/bank/lines/${line.id}/book`, v, key);
        },
      },
      "Recorded and matched",
    );
    const kind = d.querySelector("#book-kind");
    const cat = d.querySelector("#book-categoryCode")?.closest(".field");
    kind.addEventListener("change", () => {
      if (cat) cat.hidden = kind.value !== "EXPENSE";
    });
  };
  if (!candidates.length) return book();
  const next = (step) => () => {
    d.close();
    step();
  };
  const d = dialog(
    "What is this line?",
    h(
      "div",
      {},
      h("p", {}, head),
      h(
        "p",
        {},
        candidates.length === 1
          ? "One entry in your books could be the same money."
          : `${candidates.length} entries in your books could be the same money.`,
      ),
      h(
        "div",
        { class: "actions" },
        opener("It is already in my books", next(choose), null),
        opener("It is not in my books yet", next(book)),
      ),
    ),
  );
}

const METHOD = {
  AUTO: "Matched automatically",
  MANUAL: "Matched by you",
  BOOKED: "Recorded from here",
};

export const bookViews = {
  async statements() {
    const [{ statements, hasMore }, accounts] = await Promise.all([
      get("/bank/statements"),
      accountsActive(),
    ]);
    const usable = accounts.filter((a) => !a.sharedLedgerAccount);
    return [
      title("Bank statements"),
      moneyNav("statements"),
      h(
        "p",
        {},
        "Compare your books with what the bank or wallet says. Every line on the statement should have a matching entry.",
      ),
      usable.length
        ? more("Add a statement", importForm(usable))
        : note("wait", h("p", {}, "Add an account first, under Accounts.")),
      table(
        "Statements",
        [
          [
            "Period",
            (s) =>
              link(
                `statement-${s.id}`,
                `${date(s.periodStart)} to ${date(s.periodEnd)}`,
              ),
          ],
          ["Account", (s) => s.account],
          ["Balance at the end", (s) => money(s.closingCents), "num"],
          ["Matched", (s) => `${s.matchedCount} of ${s.lineCount}`, "num"],
          ["Status", (s) => statementStatus(s)],
        ],
        statements,
        "No statements yet.",
      ),
      hasMore && h("p", { class: "hint" }, "Showing the newest 50."),
    ];
  },

  async statement(id) {
    const [s, p] = await Promise.all([
      get(`/bank/statements/${id}`),
      get(`/bank/statements/${id}/position`),
    ]);
    const open = s.status === "OPEN";
    const left = s.summary.unmatched;
    const undo = (l) =>
      opener(
        "Undo match",
        () =>
          ask(
            "Undo this match",
            [
              "The line goes back to unmatched. An entry you recorded from here stays in your books; reverse it under Income and costs if it was wrong.",
            ],
            {
              id: "unmatch",
              fields: [REASON()],
              submit: "Undo match",
              onsubmit: (v, key) =>
                post(`/bank/matches/${l.match.id}/unmatch`, v, key),
            },
            "Match undone",
          ),
        "plain small",
      );
    return [
      title(
        `${s.account} statement`,
        h(
          "p",
          { class: "hint" },
          `${date(s.periodStart)} to ${date(s.periodEnd)}`,
        ),
      ),
      facts([
        ["Status", statementStatus(s)],
        ["Balance at the start", money(s.openingCents)],
        ["Balance at the end", money(s.closingCents)],
        ["Balance in your books that day", money(p.bookBalanceCents)],
        p.outstandingLedgerNetCents !== 0 && [
          "In your books, not on a statement",
          money(p.outstandingLedgerNetCents),
        ],
        p.unmatchedBankNetCents !== 0 && [
          "On a statement, not matched yet",
          money(p.unmatchedBankNetCents),
        ],
        p.firstStatementOpeningCents !== 0 && [
          "Balance before your first statement",
          money(p.firstStatementOpeningCents),
        ],
      ]),
      p.unexplainedCents !== 0 &&
        note(
          "bad",
          h(
            "p",
            {},
            `${money(Math.abs(p.unexplainedCents))} is not explained. Check for an entry matched to a different month.`,
          ),
        ),
      open &&
        note(
          "wait",
          h(
            "p",
            {},
            left
              ? `${left} of ${s.summary.lineCount} lines still need a match.`
              : "Every line is matched. Mark the statement as finished.",
          ),
        ),
      h(
        "div",
        { class: "actions" },
        open &&
          left > 0 &&
          actionButton("Match automatically", async (key) => {
            const r = await post(`/bank/statements/${id}/auto-match`, {}, key);
            toast(
              r.matched
                ? `${r.matched} matched, ${r.unmatched} left for you`
                : "No certain matches found. Choose them yourself below.",
            );
            reload();
          }),
        open &&
          left === 0 &&
          actionButton("Mark as finished", async (key) => {
            await post(`/bank/statements/${id}/reconcile`, {}, key);
            toast("Statement finished");
            reload();
          }),
        !open &&
          opener("Open it again", () =>
            ask(
              "Open this statement again",
              [
                "Do this to fix a wrong match. Only the latest finished statement can be opened, and its months must be unlocked.",
              ],
              {
                id: "reopen",
                fields: [REASON()],
                submit: "Open again",
                onsubmit: (v, key) =>
                  post(`/bank/statements/${id}/reopen`, v, key),
              },
              "Statement opened",
            ),
          ),
        link("statements", "All statements", "button plain"),
      ),
      section(
        "Lines",
        table(
          "Lines",
          [
            ["Date", (l) => date(l.date)],
            ["Description", (l) => l.description],
            ["Amount", (l) => money(l.amountCents), "num"],
            [
              "Match",
              (l) =>
                l.match
                  ? [
                      h(
                        "span",
                        { class: "status good" },
                        METHOD[l.match.method],
                      ),
                      open && [" ", undo(l)],
                    ]
                  : actionButton("Match", () => matchDialog(l), "small"),
            ],
          ],
          s.lines,
        ),
        exportButtons(
          `/exports/bank-statement?statementId=${id}`,
          "bank-statement",
        ),
      ),
      p.outstandingLedgerItems.length > 0 &&
        section(
          "In your books, not on a statement",
          h(
            "p",
            { class: "hint" },
            "Normal for money still on its way. If something here is old, it may be a mistake.",
          ),
          table(
            "Not on a statement",
            [
              ["Date", (g) => date(g.effectiveDate)],
              ["What", (g) => g.description],
              ["Amount", (g) => money(g.amountCents), "num"],
            ],
            p.outstandingLedgerItems,
          ),
        ),
      s.reopens.length > 0 &&
        section(
          "Opened again",
          table(
            "Opened again",
            [
              ["When", (r) => stamp(r.reopenedAt)],
              ["Reason", (r) => r.reason],
            ],
            s.reopens,
          ),
        ),
    ];
  },

  async year(y) {
    const d = await get(`/year-end/${y}`);
    const k = d.checks;
    const back = link("months", "Back to month end", "button plain");
    const sums = facts([
      ["Income", money(d.incomeCents)],
      ["Costs", money(d.expenseCents)],
      [d.netCents < 0 ? "Loss" : "Profit", money(Math.abs(d.netCents)), true],
    ]);
    if (d.closed)
      return [
        title(`Year ${d.year}`),
        note("good", h("p", {}, `Closed ${stamp(d.closedAt)}.`)),
        sums,
        h("div", { class: "actions" }, back),
      ];
    const todo = [
      !k.yearFinished && `The year ends on 31 December ${d.year}.`,
      k.earlierYearsNotClosed.length > 0 &&
        `Close ${k.earlierYearsNotClosed.join(", ")} first.`,
      k.monthsNotLocked.length > 0 &&
        `Lock these months first: ${k.monthsNotLocked.map(month).join(", ")}.`,
      !k.trialBalanced && "The books do not balance. Get this checked.",
    ].filter(Boolean);
    return [
      title(`Close ${d.year}`),
      h(
        "p",
        {},
        "Closing moves the year's profit or loss into the profit kept in the business, so the next year starts from zero. No money moves.",
      ),
      sums,
      todo.length
        ? note(
            "wait",
            h("p", {}, "Not ready to close yet:"),
            h(
              "ul",
              {},
              todo.map((t) => h("li", {}, t)),
            ),
          )
        : section(
            "Close the year",
            note(
              "bad",
              h(
                "p",
                {},
                "This is final. Nothing can be recorded or changed in this year afterwards, and its months cannot be unlocked.",
              ),
            ),
            form({
              id: "year-close",
              fields: [
                {
                  name: "agreed",
                  type: "check",
                  label: `An accountant has agreed the figures for ${d.year}`,
                },
              ],
              submit: `Close ${d.year} for good`,
              onsubmit: async (_v, key) => {
                await post(`/year-end/${d.year}/close`, {}, key);
                toast("Year closed");
                reload();
              },
            }),
          ),
      d.lines.length > 0 &&
        more(
          "See the closing entry",
          table(
            "Closing entry",
            [
              ["Account", (l) => `${l.code} ${l.name}`],
              [
                "Debit",
                (l) => (l.debitCents ? money(l.debitCents) : "–"),
                "num",
              ],
              [
                "Credit",
                (l) => (l.creditCents ? money(l.creditCents) : "–"),
                "num",
              ],
            ],
            d.lines,
          ),
        ),
      h("div", { class: "actions" }, back),
    ];
  },
};

const statementStatus = (s) =>
  s.status === "RECONCILED"
    ? status("VERIFIED", "Finished")
    : status("PENDING", "To match");
