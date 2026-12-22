import { download, get, newKey, post, today, upload } from "./api.js";
import { go, reload } from "./app.js";
import {
  loanWords,
  owed,
  paymentsTable,
  receiptView,
  scheduleTable,
  termsView,
} from "./borrower.js";
import { sessionsPanel } from "./sessions.js";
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
  words,
} from "./ui.js";

const REASON = (label = "Reason") => ({
  name: "reason",
  label,
  type: "textarea",
  hint: "Kept in the audit record",
});
const METHOD = {
  name: "method",
  label: "How you checked the money arrived",
  options: [
    ["BANK_STATEMENT", "I saw it on the bank statement"],
    ["MOBILE_RECEIPT_AND_FUNDS_CHECK", "I saw it in the mobile wallet"],
    ["OWNER_ENTRY_WITH_EVIDENCE", "I have other proof (attach it)"],
  ],
};
const FILE = {
  type: "file",
  accept: "image/png,image/jpeg,image/webp,application/pdf",
  hint: "PNG, JPEG, WebP or PDF, up to 5 MB",
};
const accountsActive = async () =>
  (await get("/financial-accounts")).accounts.filter(
    (a) => a.status === "ACTIVE",
  );
const monthStart = () => `${today().slice(0, 7)}-01`;

/** Uploads once per chosen file, so repeating a form after a lost connection does not store it twice. */
function uploader() {
  let sent = null;
  return async (file, key) => {
    if (!file) return undefined;
    const tag = `${file.name}|${file.size}|${file.lastModified}`;
    if (sent?.tag !== tag)
      sent = {
        tag,
        id: (await upload("/receipts", file, `${key}-file`)).attachmentId,
      };
    return sent.id;
  };
}

/** A form in a dialog: used for every decision so the consequence is on screen next to the fields. */
function ask(heading, lines, spec, done) {
  const d = dialog(
    heading,
    h(
      "div",
      {},
      lines.map((l) => (l instanceof Node ? l : h("p", {}, l))),
      form({
        ...spec,
        secondary: h(
          "button",
          { type: "button", class: "plain", onclick: () => d.close() },
          "Cancel",
        ),
        onsubmit: async (v, key) => {
          const r = await spec.onsubmit(v, key);
          d.close();
          if (done) toast(done);
          reload();
          return r;
        },
      }),
    ),
  );
}
const opener = (text, fn, cls = "plain") =>
  h("button", { type: "button", class: cls, onclick: fn }, text);

/* ------------------------------------------------------------ claims */

function claimCard(c, accounts) {
  const verify = () =>
    ask(
      "Verify this payment",
      [
        "Check your bank or wallet first. Verifying records the payment, reduces the balance and issues a receipt. It can be reversed later, but not deleted.",
        c.possibleDuplicate &&
          note(
            "bad",
            h(
              "p",
              {},
              "A verified payment already uses this reference. Make sure this is not the same transfer.",
            ),
          ),
      ].filter(Boolean),
      {
        id: "verify",
        fields: [
          {
            name: "verifiedAmountCents",
            label: "Amount that arrived",
            type: "money",
            value: plainMoney(c.amountCents),
          },
          {
            name: "receivedDate",
            label: "Date it arrived",
            type: "date",
            max: today(),
            value: c.transferDate,
          },
          {
            name: "accountId",
            label: "Account it arrived in",
            options: accountOptions(accounts),
            value: c.accountId,
          },
          {
            name: "reference",
            label: "Reference on your statement",
            maxlength: 128,
            value: c.reference,
          },
          METHOD,
        ],
        submit: "Verify and record payment",
        onsubmit: (v, key) =>
          post(
            `/payment-claims/${c.id}/verify`,
            { ...v, expectedVersion: c.version },
            key,
          ),
      },
      "Payment recorded",
    );
  const correct = () =>
    ask(
      "Ask for a correction",
      [
        "The borrower sees your reason and can send the details again. Nothing changes on the loan.",
      ],
      {
        id: "correct",
        fields: [
          {
            name: "field",
            label: "What needs fixing",
            options: [
              ["amount", "Amount"],
              ["transferDate", "Date"],
              ["reference", "Reference"],
              ["account", "Account paid into"],
              ["evidence", "Receipt photo"],
              ["provider", "How it was paid"],
              ["senderName", "Sender's name"],
            ],
          },
          {
            ...REASON("What should they do?"),
            hint: "The borrower will read this",
          },
        ],
        submit: "Send to borrower",
        onsubmit: (v, key) =>
          post(
            `/payment-claims/${c.id}/request-correction`,
            { reason: v.reason, fields: [v.field], expectedVersion: c.version },
            key,
          ),
      },
      "Correction requested",
    );
  const reject = () =>
    ask(
      "Reject this payment report",
      [
        "Use this when the money did not arrive. The borrower sees your reason.",
      ],
      {
        id: "reject",
        fields: [{ ...REASON(), hint: "The borrower will read this" }],
        submit: "Reject",
        onsubmit: (v, key) =>
          post(
            `/payment-claims/${c.id}/reject`,
            { ...v, expectedVersion: c.version },
            key,
          ),
      },
      "Report rejected",
    );
  return h(
    "article",
    { class: "card" },
    h("h2", {}, `${money(c.amountCents)} from ${c.borrowerName}`),
    c.possibleDuplicate &&
      note(
        "bad",
        h(
          "p",
          {},
          "Possible duplicate: a verified payment already uses this reference.",
        ),
      ),
    facts([
      ["Paid on", date(c.transferDate)],
      ["Into", c.accountLabel],
      ["Through", c.provider],
      ["Reference", c.reference],
      c.senderName && ["Sent by", c.senderName],
      ["Loan", link(`loan-${c.loanId}`, c.loanId)],
      ["Reported", stamp(c.submittedAt)],
    ]),
    h(
      "div",
      { class: "actions" },
      c.status === "SUBMITTED" &&
        h("button", { type: "button", onclick: verify }, "Verify"),
      actionButton(
        "Download receipt",
        () => download(`/receipts/${c.evidenceId}/file`, `receipt-${c.id}`),
        "plain",
      ),
      c.status === "SUBMITTED" && opener("Ask for a correction", correct),
      c.status === "SUBMITTED" && opener("Reject", reject),
    ),
  );
}

/* ------------------------------------------------------------ loan actions */

function loanActions(loan, act, sch, accounts) {
  const id = loan.id;
  const uploadOnce = uploader();
  const pending = act.tranches.filter((t) => t.status === "PENDING");
  const active = loan.lifecycleStatus === "ACTIVE";
  const canFund =
    ["AWAITING_FUNDING", "ACTIVE"].includes(loan.lifecycleStatus) &&
    loan.fundingStatus !== "FUNDED";
  const left =
    loan.approvedCapCents -
    loan.disbursedCents -
    pending.reduce((s, t) => s + t.approvedCents, 0);
  const b = [];

  if (loan.lifecycleStatus === "PENDING_AGREEMENT")
    b.push(
      actionButton(
        loan.agreement ? "Replace the agreement" : "Create the agreement",
        async (key) => {
          if (
            loan.agreement &&
            !(await confirmBox(
              "Replace the agreement?",
              [
                "The current version is withdrawn and the borrower must read and accept the new one.",
              ],
              "Replace it",
            ))
          )
            return;
          await post(`/loans/${id}/agreement`, {}, key);
          toast("Agreement ready for the borrower");
          reload();
        },
        loan.agreement ? "plain" : null,
      ),
    );
  if (canFund && left > 0)
    b.push(
      opener(
        "Plan a transfer",
        () =>
          ask(
            "Plan a transfer to the borrower",
            [
              `Up to ${money(left)} is left on this loan. Planning does not send money or start interest. You record the real transfer afterwards.`,
            ],
            {
              id: "tranche",
              fields: [
                {
                  name: "approvedCents",
                  label: "Amount to send",
                  type: "money",
                  value: plainMoney(left),
                },
              ],
              submit: "Plan transfer",
              onsubmit: (v, key) => post(`/loans/${id}/tranches`, v, key),
            },
            "Transfer planned",
          ),
        pending.length || active ? "plain" : null,
      ),
    );
  for (const t of pending) {
    b.push(
      opener(
        `Record the ${money(t.approvedCents)} transfer`,
        () =>
          ask(
            "Record a completed transfer",
            [
              "Only do this after the money has really left your account. It is added to what the borrower owes, and interest starts from the transfer date.",
            ],
            {
              id: "fund",
              fields: [
                {
                  name: "disbursedCents",
                  label: "Amount sent",
                  type: "money",
                  value: plainMoney(t.approvedCents),
                },
                {
                  name: "transferDate",
                  label: "Date sent",
                  type: "date",
                  max: today(),
                  value: today(),
                },
                {
                  name: "sourceAccountId",
                  label: "Sent from",
                  options: accountOptions(accounts),
                },
                { name: "provider", label: "Sent through", maxlength: 64 },
                {
                  name: "reference",
                  label: "Transfer reference",
                  maxlength: 128,
                },
                { name: "evidence", label: "Proof of transfer", ...FILE },
              ],
              submit: "Record transfer",
              onsubmit: async ({ evidence, ...v }, key) =>
                post(
                  `/tranches/${t.id}/verify`,
                  { ...v, evidenceId: await uploadOnce(evidence, key) },
                  key,
                ),
            },
            "Transfer recorded",
          ),
        null,
      ),
      opener("This transfer failed", () =>
        ask(
          "Mark the transfer as failed",
          [
            "Use this when the money never left your account. The borrower owes nothing for it.",
          ],
          {
            id: "fail",
            fields: [REASON()],
            submit: "Mark as failed",
            onsubmit: (v, key) => post(`/tranches/${t.id}/fail`, v, key),
          },
          "Marked as failed",
        ),
      ),
    );
  }
  if (active) {
    b.push(
      opener(
        "Record a payment",
        () =>
          ask(
            "Record a payment you received",
            [
              "For money you can already see in your account. If the borrower reported it, verify their report under Payments instead, so it is not counted twice.",
            ],
            {
              id: "payment",
              fields: [
                {
                  name: "amountCents",
                  label: "Amount received",
                  type: "money",
                },
                {
                  name: "receivedDate",
                  label: "Date received",
                  type: "date",
                  max: today(),
                  value: today(),
                },
                {
                  name: "accountId",
                  label: "Received in",
                  options: accountOptions(accounts),
                },
                { name: "provider", label: "Paid through", maxlength: 64 },
                { name: "reference", label: "Reference", maxlength: 128 },
                METHOD,
                { name: "evidence", label: "Proof", optional: true, ...FILE },
              ],
              submit: "Record payment",
              onsubmit: async ({ evidence, ...v }, key) =>
                post(
                  `/loans/${id}/payments`,
                  { ...v, evidenceId: await uploadOnce(evidence, key) },
                  key,
                ),
            },
            "Payment recorded",
          ),
        pending.length ? "plain" : null,
      ),
      opener(sch ? "Replace the schedule" : "Set a repayment schedule", () =>
        ask(
          "Set a repayment schedule",
          [
            "Splits the principal owing now into equal parts, one each fortnight. Weekends and holidays you have entered are moved to a working day.",
          ],
          {
            id: "schedule",
            fields: [
              {
                name: "count",
                label: "Number of repayments",
                type: "number",
                min: 1,
                max: 60,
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
            submit: "Save schedule",
            onsubmit: (v, key) =>
              post(
                `/loans/${id}/schedule`,
                { kind: "EQUAL_PRINCIPAL", ...v, count: Number(v.count) },
                key,
              ),
          },
          "Schedule saved",
        ),
      ),
      sch &&
        opener("Charge late fees", () =>
          ask(
            "Charge late fees",
            [
              `${sch.overdueCount} repayment(s) are overdue. The late fee in the agreement is added once for each. Repayments already charged are skipped.`,
            ],
            {
              id: "late",
              fields: [],
              submit: "Charge late fees",
              onsubmit: (_v, key) =>
                post(`/loans/${id}/late-fee-assessments`, {}, key),
            },
            "Late fees checked",
          ),
        ),
      opener("Close as settled", () =>
        ask(
          "Close this loan",
          [
            "Only works when nothing is owing and nothing is held for the borrower. A closed loan cannot be opened again.",
          ],
          {
            id: "close",
            fields: [],
            submit: "Close loan",
            onsubmit: (_v, key) =>
              post(
                `/loans/${id}/close`,
                { expectedVersion: loan.version },
                key,
              ),
          },
          "Loan closed",
        ),
      ),
      !["DEFAULT_DECLARED", "RECOVERY"].includes(loan.creditStatus) &&
        opener("Declare a default", () =>
          ask(
            "Declare a default",
            [
              "A formal step. No new fees can be charged afterwards. Speak with the borrower first.",
            ],
            {
              id: "default",
              fields: [
                {
                  name: "basis",
                  label: "Because",
                  options: [
                    ["OVERDUE_INSTALMENT", "A repayment is overdue"],
                    ["OWNER_DETERMINATION", "Another reason"],
                  ],
                },
                REASON(),
              ],
              submit: "Declare default",
              onsubmit: (v, key) =>
                post(
                  `/loans/${id}/default`,
                  { ...v, expectedVersion: loan.version },
                  key,
                ),
            },
            "Default declared",
          ),
        ),
    );
  }
  return b.filter(Boolean);
}

/* ------------------------------------------------------------ money */

const KIND = {
  CAPITAL_IN: "Money you put in",
  DRAWING: "Money you took out",
  EXPENSE: "Expense",
};

const moneyNav = (here) =>
  h(
    "nav",
    { class: "tabs", "aria-label": "Money" },
    [
      ["money", "Accounts"],
      ["entries", "Income and costs"],
      ["reports", "Reports"],
      ["months", "Month end"],
    ].map(([k, t]) => {
      const a = link(k, t);
      if (k === here) a.setAttribute("aria-current", "page");
      return a;
    }),
  );
const exportButtons = (path, name) =>
  h(
    "div",
    { class: "actions" },
    ["csv", "pdf"].map((f) =>
      actionButton(
        `Download ${f.toUpperCase()}`,
        () =>
          download(
            `${path}${path.includes("?") ? "&" : "?"}format=${f}`,
            `${name}.${f}`,
          ),
        "plain",
      ),
    ),
  );
const accountRows = (rows) =>
  rows
    .filter((r) => r.debitCents || r.creditCents)
    .map((r) => [r.name, money(r.balanceCents)]);

export const ownerViews = {
  async home() {
    const t = today();
    const [bs, inc, claims, apps, unverified, accounts, control] =
      await Promise.all([
        get(`/accounting/balance-sheet?asOf=${t}`),
        get(`/accounting/income-statement?from=${monthStart()}&to=${t}`),
        get("/payment-claims"),
        get("/applications?status=SUBMITTED&limit=50"),
        get("/borrowers?status=UNVERIFIED"),
        get("/financial-accounts"),
        get(`/accounting/receivables?asOf=${t}`),
      ]);
    const bal = (code) =>
      bs.assets.find((a) => a.code === code)?.balanceCents ?? 0;
    const known = accounts.accounts.filter((a) => a.status === "ACTIVE");
    const shared = known.some((a) => a.sharedLedgerAccount);
    const cash = shared
      ? bal("1000")
      : known.reduce((s, a) => s + (a.balanceCents ?? 0), 0);
    const count = (n, more_) => `${n}${more_ ? "+" : ""}`;
    const todo = [
      [
        count(claims.claims.length, claims.hasMore),
        "payments to check",
        "claims",
      ],
      [
        count(apps.items.length, apps.nextCursor),
        "applications to decide",
        "applications",
      ],
      [
        count(unverified.borrowers.length, unverified.hasMore),
        "borrowers to identify",
        "borrowers",
      ],
    ];
    const lent = [
      ["Principal lent out", bal("1100"), "p"],
      ["Interest recorded, not paid", bal("1110"), "i"],
      ["Fees not paid", bal("1120"), "f"],
    ];
    return [
      title("Today", h("p", { class: "hint" }, `${date(t)}, Tarawa`)),
      h(
        "ul",
        { class: "todo" },
        todo.map(([n, label, to]) =>
          h(
            "li",
            { class: n === "0" ? "none" : null },
            h(
              "a",
              { href: `#${to}` },
              h("strong", {}, n),
              h("span", {}, label),
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "two" },
        section(
          "Where the money is",
          facts([
            ["In your accounts", money(cash)],
            ...lent.map(([k, c]) => [k, money(c)]),
            ["Total", money(cash + lent.reduce((s, x) => s + x[1], 0)), true],
          ]),
          h(
            "p",
            { class: "hint" },
            "Interest is recorded when a payment is made, so interest that is still building up is not counted here.",
          ),
        ),
        section(
          `This month so far`,
          facts([
            ["Income", money(inc.totalIncomeCents)],
            ["Costs", money(inc.totalExpenseCents)],
            [
              inc.netCents < 0 ? "Loss" : "Profit",
              money(Math.abs(inc.netCents)),
              true,
            ],
          ]),
          h(
            "p",
            { class: "hint" },
            `From ${date(inc.from)} to ${date(inc.to)}.`,
          ),
        ),
      ),
      !(control.reconciled && bs.balanced) &&
        note(
          "bad",
          h(
            "p",
            {},
            "The books do not agree with the loan records. Stop recording new items and get this checked.",
          ),
          h("p", {}, link("reports", "Open reports")),
        ),
      control.reconciled &&
        bs.balanced &&
        h(
          "p",
          { class: "ok" },
          "The books balance and agree with the loan records.",
        ),
    ];
  },

  async claims() {
    const [{ claims, hasMore }, fixing, accounts] = await Promise.all([
      get("/payment-claims"),
      get("/payment-claims?status=CORRECTION_REQUESTED"),
      accountsActive(),
    ]);
    return [
      title("Payments to check"),
      h(
        "p",
        {},
        "Borrowers reported these. None of them has changed a balance yet.",
      ),
      claims.length
        ? claims.map((c) => claimCard(c, accounts))
        : h("p", { class: "empty" }, "Nothing is waiting."),
      hasMore &&
        h(
          "p",
          { class: "hint" },
          "Showing the oldest 100. The rest appear as you work through these.",
        ),
      fixing.claims.length > 0 &&
        section(
          "Waiting for the borrower to correct",
          table(
            "Corrections",
            [
              ["Borrower", (c) => c.borrowerName],
              ["Amount", (c) => money(c.amountCents), "num"],
              ["Loan", (c) => link(`loan-${c.loanId}`, c.loanId)],
            ],
            fixing.claims,
          ),
        ),
    ];
  },

  async applications() {
    const { items } = await get("/applications?limit=50");
    const cols = [
      ["Borrower", (a) => link(`application-${a.id}`, a.borrowerName)],
      ["Amount", (a) => money(a.requestedCents), "num"],
      ["Submitted", (a) => date(a.submittedAt?.slice(0, 10))],
      ["Status", (a) => status(a.status)],
    ];
    const waiting = items.filter((a) =>
      ["SUBMITTED", "UNDER_REVIEW"].includes(a.status),
    );
    const rest = items.filter(
      (a) => !waiting.includes(a) && a.status !== "DRAFT",
    );
    return [
      title("Applications"),
      section(
        "To decide",
        table("To decide", cols, waiting, "No applications are waiting."),
      ),
      rest.length > 0 && section("Decided", table("Decided", cols, rest)),
    ];
  },

  async application(id) {
    const a = await get(`/applications/${id}`);
    const { borrowers } = await get(
      `/borrowers?search=${encodeURIComponent(a.borrowerPublicId)}`,
    );
    const who = borrowers.find((x) => x.publicId === a.borrowerPublicId);
    const waiting = ["SUBMITTED", "UNDER_REVIEW"].includes(a.status);
    return [
      title(`Application from ${a.borrowerName}`),
      facts([
        ["Amount asked for", money(a.requestedCents), true],
        ["Status", status(a.status)],
        ["Submitted", stamp(a.submittedAt)],
        who && [
          "Identity",
          [
            status(who.verificationStatus),
            " ",
            link(`borrower-${who.publicId}`, "Open borrower"),
          ],
        ],
        who && ["Date of birth", date(who.dateOfBirth)],
      ]),
      who?.verificationStatus === "UNVERIFIED" &&
        waiting &&
        note(
          "wait",
          h("p", {}, "Check this person's identity before you can approve."),
        ),
      a.loanId &&
        h(
          "div",
          { class: "actions" },
          link(`loan-${a.loanId}`, "Open the loan", "button"),
        ),
      waiting &&
        section(
          "Approve",
          h(
            "p",
            {},
            "This opens a loan up to the amount you enter. No money moves, and the borrower still has to accept an agreement.",
          ),
          form({
            id: "approve",
            fields: [
              {
                name: "approvedCents",
                label: "Approve up to",
                type: "money",
                value: plainMoney(a.requestedCents),
                hint: "Not more than they asked for",
              },
              REASON("Why you are approving"),
            ],
            submit: "Approve application",
            onsubmit: async (v, key) => {
              const r = await post(
                `/applications/${id}/approve`,
                { ...v, expectedVersion: a.version },
                key,
              );
              toast("Application approved");
              go(`loan-${r.loanId}`);
            },
          }),
          h(
            "p",
            { class: "hint" },
            "Declining is not available yet. Leave the application here, or ask the borrower to withdraw it.",
          ),
        ),
    ];
  },

  async loans() {
    const { items, nextCursor } = await get("/loans?limit=50");
    return [
      title("Loans"),
      h(
        "div",
        { class: "actions" },
        link("applications", "Applications", "button plain"),
      ),
      table(
        "Loans",
        [
          ["Borrower", (l) => link(`loan-${l.id}`, l.borrowerName)],
          ["Approved up to", (l) => money(l.approvedCapCents), "num"],
          ["Paid out", (l) => words(l.fundingStatus)],
          ["Status", (l) => loanWords(l)],
        ],
        items,
        "No loans yet. They start from an approved application.",
      ),
      nextCursor && h("p", { class: "hint" }, "Showing the newest 50 loans."),
    ];
  },

  async loan(id) {
    const loan = await get(`/loans/${id}`);
    const [q, sch, act, history, accounts] = await Promise.all([
      loan.lifecycleStatus === "ACTIVE" ? get(`/loans/${id}/quote`) : null,
      get(`/loans/${id}/schedule`),
      get(`/loans/${id}/activity`),
      get(`/loans/${id}/status-history`),
      accountsActive(),
    ]);
    const buttons = loanActions(loan, act, sch, accounts);
    const last = act.payments.find((p) => p.status === "VERIFIED");
    return [
      title(loan.borrowerName, h("p", { class: "hint" }, `Loan ${loan.id}`)),
      q && owed(q),
      loan.lifecycleStatus === "AWAITING_FUNDING" &&
        !loan.pendingTranches &&
        note(
          "wait",
          h("p", {}, "The borrower has accepted. Next, plan the transfer."),
        ),
      loan.lifecycleStatus === "PENDING_AGREEMENT" &&
        loan.agreement &&
        note(
          "wait",
          h(
            "p",
            {},
            "Waiting for the borrower to read and accept the agreement.",
          ),
        ),
      loan.pendingTranches > 0 &&
        note(
          "wait",
          h("p", {}, "A planned transfer has not been recorded as sent yet."),
        ),
      sch?.overdueCount > 0 &&
        note(
          "bad",
          h(
            "p",
            {},
            `${sch.overdueCount} repayment(s) overdue, ${money(sch.overdueCents)} of principal.`,
          ),
        ),
      sch?.stale &&
        note(
          "wait",
          h(
            "p",
            {},
            "More money was sent after this schedule was made. Replace the schedule.",
          ),
        ),
      facts([
        ["Status", loanWords(loan)],
        ["Approved up to", money(loan.approvedCapCents)],
        ["Sent to borrower", money(loan.disbursedCents)],
        loan.balances.excessCreditCents > 0 && [
          "Held for borrower",
          money(loan.balances.excessCreditCents),
        ],
        [
          "Borrower",
          link(`borrower-${loan.borrowerPublicId}`, loan.borrowerPublicId),
        ],
        loan.agreement && [
          "Agreement",
          link(
            `agreement-${loan.agreement.id}`,
            loan.agreement.status === "PRESENTED"
              ? "Not accepted yet"
              : words(loan.agreement.status),
          ),
        ],
      ]),
      buttons.length > 0 &&
        h(
          "div",
          { class: "actions" },
          buttons.slice(0, 2),
          buttons.length > 2 &&
            more(
              "More actions",
              h("div", { class: "actions" }, buttons.slice(2)),
            ),
        ),
      sch && section("Repayment schedule", scheduleTable(sch)),
      section(
        "Payments received",
        paymentsTable(act.payments, [
          "",
          (p) =>
            p === last && loan.lifecycleStatus === "ACTIVE"
              ? opener(
                  "Reverse",
                  () =>
                    ask(
                      "Reverse this payment",
                      [
                        "Use this if the money bounced or was recorded by mistake. The balance goes back up. Both entries stay in the books.",
                      ],
                      {
                        id: "reverse",
                        fields: [REASON()],
                        submit: "Reverse payment",
                        onsubmit: (v, key) =>
                          post(`/payments/${p.id}/reverse`, v, key),
                      },
                      "Payment reversed",
                    ),
                  "plain small",
                )
              : "–",
        ]),
      ),
      act.tranches.length > 0 &&
        section(
          "Transfers to the borrower",
          table(
            "Transfers",
            [
              ["Date", (t) => date(t.transferDate)],
              [
                "Amount",
                (t) => money(t.disbursedCents || t.approvedCents),
                "num",
              ],
              ["Reference", (t) => t.reference ?? "–"],
              ["Status", (t) => status(t.status)],
            ],
            act.tranches,
          ),
        ),
      history.length > 0 &&
        section(
          "Status changes",
          table(
            "Status changes",
            [
              ["When", (e) => stamp(e.created_at)],
              ["Changed to", (e) => words(e.to_status)],
              ["Reason", (e) => e.reason],
            ],
            history,
          ),
        ),
    ];
  },

  async agreement(id) {
    const a = await get(`/agreements/${id}`);
    return [
      title("Loan agreement"),
      note(
        a.status === "ACCEPTED" ? "good" : "wait",
        h(
          "p",
          {},
          a.status === "ACCEPTED"
            ? `Accepted by the borrower on ${stamp(a.acceptedAt)}.`
            : a.status === "PRESENTED"
              ? "Not accepted yet."
              : "Replaced by a newer version.",
        ),
      ),
      termsView(a),
      h(
        "div",
        { class: "actions" },
        h(
          "button",
          { type: "button", class: "plain", onclick: () => print() },
          "Print or save as PDF",
        ),
        link(`loan-${a.loanId}`, "Back to the loan", "button plain"),
      ),
    ];
  },

  receipt: receiptView,

  async borrowers() {
    const list = h("div", { id: "borrower-list" });
    const draw = async (search) => {
      const { borrowers, hasMore } = await get(
        `/borrowers${search ? `?search=${encodeURIComponent(search)}` : ""}`,
      );
      list.replaceChildren(
        table(
          "Borrowers",
          [
            ["Name", (b) => link(`borrower-${b.publicId}`, b.fullName)],
            ["Number", (b) => b.publicId],
            [
              "Identity",
              (b) => [
                status(b.verificationStatus),
                b.possibleDuplicate &&
                  h("p", { class: "hint" }, "Possible duplicate"),
              ],
            ],
          ],
          borrowers,
          search ? "No borrower matches that." : "Nobody has registered yet.",
        ),
        hasMore
          ? h("p", { class: "hint" }, "Showing 100. Search to narrow the list.")
          : "",
      );
    };
    await draw("");
    let timer;
    return [
      title("Borrowers"),
      h(
        "div",
        { class: "field" },
        h("label", { for: "search" }, "Search by name or number"),
        h("input", {
          id: "search",
          type: "search",
          maxlength: 80,
          oninput: (e) => {
            clearTimeout(timer);
            const v = e.target.value.trim();
            timer = setTimeout(
              () => draw(v).catch(() => toast("Search needs a connection")),
              350,
            );
          },
        }),
      ),
      list,
    ];
  },

  async borrower(publicId) {
    const { borrowers } = await get(
      `/borrowers?search=${encodeURIComponent(publicId)}`,
    );
    const b = borrowers.find((x) => x.publicId === publicId);
    if (!b)
      return [
        title("Not found"),
        h("p", {}, "There is no borrower with that number."),
      ];
    const loans = (await get("/loans?limit=50")).items.filter(
      (l) => l.borrowerPublicId === publicId,
    );
    const set = (to, heading, line, submit, cls) =>
      opener(
        heading,
        () =>
          ask(
            heading,
            [line],
            {
              id: "identity",
              fields: [
                REASON(to === "VERIFIED" ? "What did you check?" : "Reason"),
              ],
              submit,
              onsubmit: (v, key) =>
                post(
                  `/borrowers/${b.id}/verification`,
                  { ...v, status: to, expectedVersion: b.version },
                  key,
                ),
            },
            "Saved",
          ),
        cls,
      );
    return [
      title(b.fullName),
      b.possibleDuplicate &&
        note(
          "bad",
          h(
            "p",
            {},
            "Another profile has the same name and date of birth. Make sure this is not the same person registered twice.",
          ),
        ),
      facts([
        ["Number", b.publicId],
        ["Identity", status(b.verificationStatus)],
        ["Date of birth", date(b.dateOfBirth)],
        ["Mobile", b.phone],
        ["Registered", date(b.createdAt.slice(0, 10))],
      ]),
      h(
        "div",
        { class: "actions" },
        b.verificationStatus !== "VERIFIED" &&
          set(
            "VERIFIED",
            "Mark identity as checked",
            "Do this only after seeing original ID and matching the name and date of birth. It allows loans to be approved. Do not type ID numbers in the box.",
            "Identity checked",
            null,
          ),
        b.verificationStatus !== "RESTRICTED" &&
          set(
            "RESTRICTED",
            "Restrict",
            "They can still sign in and see their loan, but cannot be approved for a new one or upload files.",
            "Restrict borrower",
            "plain",
          ),
        b.verificationStatus !== "UNVERIFIED" &&
          set(
            "UNVERIFIED",
            "Identity needs checking again",
            "No new loan can be approved until you check again.",
            "Save",
            "plain",
          ),
      ),
      section(
        "Loans",
        table(
          "Loans",
          [
            ["Loan", (l) => link(`loan-${l.id}`, l.id)],
            ["Approved up to", (l) => money(l.approvedCapCents), "num"],
            ["Status", (l) => loanWords(l)],
          ],
          loans,
          "No loans.",
        ),
      ),
    ];
  },

  async money() {
    const { accounts } = await get("/financial-accounts");
    return [
      title("Money"),
      moneyNav("money"),
      section(
        "Your accounts",
        table(
          "Accounts",
          [
            ["Account", (a) => a.label],
            ["Type", (a) => words(a.accountType)],
            [
              "Balance in the books",
              (a) =>
                a.balanceCents === null
                  ? "Shared, see reports"
                  : money(a.balanceCents),
              "num",
            ],
            ["Status", (a) => status(a.status)],
          ],
          accounts,
          "Add the bank or wallet accounts you use.",
        ),
      ),
      more(
        "Add an account",
        form({
          id: "account-new",
          fields: [
            {
              name: "label",
              label: "Name",
              maxlength: 60,
              hint: "Borrowers see this when they report a payment",
            },
            {
              name: "accountType",
              label: "Type",
              options: [
                ["BANK", "Bank"],
                ["MOBILE", "Mobile wallet"],
                ["CASH", "Cash"],
              ],
            },
            {
              name: "maskedIdentifier",
              label: "Last digits",
              optional: true,
              maxlength: 24,
              hint: "For example ****1234. Never the full number.",
            },
          ],
          submit: "Add account",
          onsubmit: async (v, key) => {
            await post("/financial-accounts", v, key);
            toast("Account added");
            reload();
          },
        }),
      ),
      note(
        "wait",
        h(
          "p",
          {},
          "Matching against bank statements works in the system but does not have a screen yet.",
        ),
      ),
    ];
  },

  async entries() {
    const [{ entries, hasMore }, { expenseCategories }, accounts] =
      await Promise.all([
        get("/business/entries"),
        get("/business/categories"),
        accountsActive(),
      ]);
    const uploadOnce = uploader();
    const f = form({
      id: "entry",
      fields: [
        {
          name: "kind",
          label: "What is it?",
          options: Object.entries(KIND),
          value: "EXPENSE",
        },
        { name: "amountCents", label: "Amount", type: "money" },
        {
          name: "entryDate",
          label: "Date",
          type: "date",
          max: today(),
          value: today(),
        },
        {
          name: "accountId",
          label: "Account",
          options: accountOptions(accounts),
        },
        {
          name: "categoryCode",
          label: "Type of cost",
          options: expenseCategories.map((c) => [c.code, c.name]),
        },
        { name: "description", label: "Description", maxlength: 200 },
        {
          name: "payee",
          label: "Paid to or from",
          optional: true,
          maxlength: 100,
        },
        { name: "evidence", label: "Receipt", optional: true, ...FILE },
      ],
      submit: "Record",
      onsubmit: async ({ evidence, ...v }, key) => {
        if (v.kind !== "EXPENSE") delete v.categoryCode;
        await post(
          "/business/entries",
          { ...v, evidenceId: await uploadOnce(evidence, key) },
          key,
        );
        toast("Recorded");
        reload();
      },
    });
    const kind = f.elements.kind;
    const cat = f.elements.categoryCode.closest(".field");
    kind.addEventListener(
      "change",
      () => (cat.hidden = kind.value !== "EXPENSE"),
    );
    return [
      title("Income and costs"),
      moneyNav("entries"),
      accounts.length
        ? more("Record something", f)
        : note("wait", h("p", {}, "Add an account first, under Accounts.")),
      table(
        "Entries",
        [
          ["Date", (e) => date(e.entryDate)],
          [
            "What",
            (e) => [
              e.description,
              h(
                "p",
                { class: "hint" },
                e.kind === "EXPENSE" ? e.category.name : KIND[e.kind],
              ),
            ],
          ],
          ["Amount", (e) => money(e.amountCents), "num"],
          [
            "Status",
            (e) =>
              e.status === "REVERSED"
                ? status("REVERSED")
                : opener(
                    "Reverse",
                    () =>
                      ask(
                        "Reverse this entry",
                        [
                          "The original stays in the books and an opposite entry cancels it.",
                        ],
                        {
                          id: "entry-reverse",
                          fields: [REASON()],
                          submit: "Reverse entry",
                          onsubmit: (v, key) =>
                            post(`/business/entries/${e.id}/reversal`, v, key),
                        },
                        "Entry reversed",
                      ),
                    "plain small",
                  ),
          ],
        ],
        entries,
        "Nothing recorded yet.",
      ),
      hasMore &&
        h(
          "p",
          { class: "hint" },
          "Showing the newest 50. Download the full list from Reports.",
        ),
    ];
  },

  async reports() {
    const t = today();
    const from = `${t.slice(0, 4)}-01-01`;
    const [bs, inc, ctl] = await Promise.all([
      get(`/accounting/balance-sheet?asOf=${t}`),
      get(`/accounting/income-statement?from=${from}&to=${t}`),
      get(`/accounting/receivables?asOf=${t}`),
    ]);
    return [
      title(
        "Reports",
        h(
          "p",
          { class: "hint" },
          `${date(from)} to ${date(t)}. Not reviewed by an accountant.`,
        ),
      ),
      moneyNav("reports"),
      h(
        "div",
        { class: "two" },
        section(
          "Profit and loss",
          facts([
            ...accountRows(inc.income),
            ["Total income", money(inc.totalIncomeCents), true],
            ...accountRows(inc.expenses),
            ["Total costs", money(inc.totalExpenseCents), true],
            [
              inc.netCents < 0 ? "Loss" : "Profit",
              money(Math.abs(inc.netCents)),
              true,
            ],
          ]),
          exportButtons(
            `/exports/income-statement?from=${from}&to=${t}`,
            "profit-and-loss",
          ),
        ),
        section(
          "What the business owns and owes",
          facts([
            ...accountRows(bs.assets),
            ["Total owned", money(bs.totalAssetsCents), true],
            ...accountRows(bs.liabilities),
            ["Total owed", money(bs.totalLiabilitiesCents), true],
            ...accountRows(bs.equity),
            ["Profit kept so far", money(bs.cumulativeEarningsCents)],
            [
              "Your share",
              money(bs.totalEquityCents + bs.cumulativeEarningsCents),
              true,
            ],
          ]),
          exportButtons(`/exports/trial-balance?asOf=${t}`, "trial-balance"),
        ),
      ),
      section(
        "Checks",
        facts([
          ["Books balance", bs.balanced ? "Yes" : "No"],
          ["Loan records match the books", ctl.reconciled ? "Yes" : "No"],
        ]),
        table(
          "Loans",
          [
            ["Loan", (l) => link(`loan-${l.loanId}`, l.loanId)],
            ["Principal", (l) => money(l.principalCents), "num"],
            ["Interest", (l) => money(l.interestCents), "num"],
            ["Fees", (l) => money(l.feesCents), "num"],
          ],
          ctl.loans,
          "Nothing is owing.",
        ),
      ),
      section(
        "Income and costs list",
        exportButtons(
          `/exports/business-entries?from=${from}&to=${t}`,
          "income-and-costs",
        ),
      ),
    ];
  },

  async months() {
    const [{ periods }, { years }] = await Promise.all([
      get("/periods"),
      get("/year-end"),
    ]);
    // months are locked in order, and only once they are over
    const next = periods.findLast(
      (p) => !p.locked && p.month < today().slice(0, 7),
    );
    const lock = (p) =>
      opener(
        "Lock",
        () =>
          ask(
            `Lock ${month(p.month)}`,
            [
              "Nothing can be recorded with a date in a locked month. You can unlock it later with a reason.",
            ],
            {
              id: "lock",
              fields: [],
              submit: "Lock month",
              onsubmit: (_v, key) => post(`/periods/${p.month}/lock`, {}, key),
            },
            "Month locked",
          ),
        "plain small",
      );
    const unlock = (p) =>
      opener(
        "Unlock",
        () =>
          ask(
            `Unlock ${month(p.month)}`,
            ["The month's figures can change again."],
            {
              id: "unlock",
              fields: [REASON()],
              submit: "Unlock month",
              onsubmit: (v, key) => post(`/periods/${p.month}/unlock`, v, key),
            },
            "Month unlocked",
          ),
        "plain small",
      );
    return [
      title("Month end"),
      moneyNav("months"),
      table(
        "Months",
        [
          ["Month", (p) => month(p.month)],
          ["Entries", (p) => String(p.journalCount), "num"],
          [
            "Status",
            (p) => (p.locked ? `Locked ${stamp(p.lockedAt)}` : "Open"),
          ],
          ["", (p) => (p.locked ? unlock(p) : p === next ? lock(p) : "–")],
        ],
        periods,
        "No entries yet.",
      ),
      years.length > 0 &&
        section(
          "Years",
          table(
            "Years",
            [
              ["Year", (y) => String(y.year)],
              [
                "Status",
                (y) => (y.closed ? `Closed ${stamp(y.closedAt)}` : "Open"),
              ],
              [
                "Profit moved",
                (y) => (y.netCents === null ? "–" : money(y.netCents)),
                "num",
              ],
            ],
            years,
          ),
          h(
            "p",
            { class: "hint" },
            "Closing a year is final and has no screen yet. Have an accountant agree the figures first.",
          ),
        ),
    ];
  },

  async security() {
    return [
      title("Security"),
      await sessionsPanel(),
      section(
        "Audit record",
        h(
          "p",
          {},
          "Every decision and money entry is written to a linked record. This checks that no entry has been changed or removed.",
        ),
        h(
          "div",
          { class: "actions" },
          actionButton(
            "Check the audit record",
            async () => {
              const r = await get("/admin/audit/verify");
              document
                .getElementById("audit-answer")
                .replaceChildren(
                  note(
                    r.ok ? "good" : "bad",
                    h(
                      "p",
                      {},
                      r.ok
                        ? "The record is complete. No changes were found."
                        : "The record has been changed or is incomplete. Stop and get this investigated.",
                    ),
                  ),
                );
            },
            "plain",
          ),
        ),
        h("div", { id: "audit-answer" }),
      ),
    ];
  },
};

void newKey;
