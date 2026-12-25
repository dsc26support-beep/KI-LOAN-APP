import { download, get, post, today } from "./api.js";
import { go, reload } from "./app.js";
import { authenticatorPanel } from "./authenticator.js";
import { bookViews } from "./books.js";
import { businessView, settingsNav } from "./business.js";
import {
  loanWords,
  owed,
  paymentsTable,
  receiptView,
  scheduleTable,
  termsView,
} from "./borrower.js";
import {
  FILE,
  REASON,
  accountsActive,
  ask,
  exportButtons,
  monthStart,
  moneyNav,
  opener,
  uploader,
} from "./kit.js";
import { checkView, legalView, reminderNote } from "./legal.js";
import { productView, productsView, termRows } from "./products.js";
import { changeDialog, evenDialog } from "./schedule.js";
import { sessionsPanel } from "./sessions.js";
import {
  accountOptions,
  actionButton,
  confirmBox,
  date,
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

const METHOD = {
  name: "method",
  label: "How you checked the money arrived",
  options: [
    ["BANK_STATEMENT", "I saw it on the bank statement"],
    ["MOBILE_RECEIPT_AND_FUNDS_CHECK", "I saw it in the mobile wallet"],
    ["OWNER_ENTRY_WITH_EVIDENCE", "I have other proof (attach it)"],
  ],
};
/* ------------------------------------------------------------ claims */

const rejectClaim = (c) =>
  ask(
    "Reject this payment report",
    ["Use this when the money did not arrive. The borrower sees your reason."],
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
      c.status === "SUBMITTED" && opener("Reject", () => rejectClaim(c)),
    ),
  );
}

/* ------------------------------------------------------------ loan actions */

function loanActions(loan, act, sch, accounts, q, fees) {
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
  const inDefault = ["DEFAULT_DECLARED", "RECOVERY"].includes(
    loan.creditStatus,
  );
  const versioned = (path, v, key) =>
    post(`/loans/${id}/${path}`, { ...v, expectedVersion: loan.version }, key);
  const transferFields = (amount, dateName, dateLabel, account, cents) => [
    {
      name: "amountCents",
      label: amount,
      type: "money",
      value: cents ? plainMoney(cents) : undefined,
    },
    {
      name: dateName,
      label: dateLabel,
      type: "date",
      max: today(),
      value: today(),
    },
    { name: "accountId", label: account, options: accountOptions(accounts) },
    { name: "provider", label: "Sent through", maxlength: 64 },
    { name: "reference", label: "Transfer reference", maxlength: 128 },
    { name: "evidence", label: "Proof of transfer", ...FILE },
  ];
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
      sch &&
        loan.balances.principalCents > 0 &&
        actionButton(
          "Change dates or amounts",
          () => changeDialog(loan, sch),
          "plain",
        ),
      loan.balances.principalCents > 0 &&
        opener(sch ? "Replace the schedule" : "Set a repayment schedule", () =>
          evenDialog(loan),
        ),
      sch &&
        opener("Remove the schedule", () =>
          ask(
            "Remove the repayment schedule",
            [
              "The loan then has no repayment dates, so nothing on it can be overdue. What the borrower owes does not change.",
            ],
            {
              id: "unschedule",
              fields: [REASON()],
              submit: "Remove schedule",
              onsubmit: (v, key) =>
                post(`/loans/${id}/schedule/cancel`, v, key),
            },
            "Schedule removed",
          ),
        ),
      loan.balances.excessCreditCents > 0 &&
        opener("Pay back money held", () =>
          ask(
            "Pay back money held for the borrower",
            [
              `You hold ${money(loan.balances.excessCreditCents)} that the borrower paid over what they owed. Send it first, then record it here.`,
            ],
            {
              id: "refund",
              fields: transferFields(
                "Amount sent back",
                "transferDate",
                "Date sent",
                "Sent from",
                loan.balances.excessCreditCents,
              ),
              submit: "Record refund",
              onsubmit: async ({ evidence, ...v }, key) =>
                post(
                  `/loans/${id}/excess-refunds`,
                  { ...v, evidenceId: await uploadOnce(evidence, key) },
                  key,
                ),
            },
            "Refund recorded",
          ),
        ),
      !inDefault &&
        fees.length > 0 &&
        opener("Charge a fee", () =>
          ask(
            "Charge a fee",
            [
              "Only fees written in the borrower's agreement can be charged, at the amount written there. Each can be charged once a day.",
            ],
            {
              id: "fee",
              fields: [
                {
                  name: "feeType",
                  label: "Fee",
                  options: fees.map((x) => [
                    x.feeType,
                    `${words(x.feeType)}, ${money(x.amountCents)}`,
                  ]),
                },
                REASON(),
              ],
              submit: "Charge fee",
              onsubmit: (v, key) =>
                post(`/loans/${id}/fees`, { ...v, periodKey: today() }, key),
            },
            "Fee charged",
          ),
        ),
      q?.feesDueCents > 0 &&
        opener("Cancel unpaid fees", () =>
          ask(
            "Cancel unpaid fees",
            [
              `${money(q.feesDueCents)} of fees is unpaid. The borrower will not owe what you cancel.`,
            ],
            {
              id: "waive",
              fields: [
                {
                  name: "amountCents",
                  label: "Amount to cancel",
                  type: "money",
                  value: plainMoney(q.feesDueCents),
                },
                REASON(),
              ],
              submit: "Cancel fees",
              onsubmit: (v, key) => post(`/loans/${id}/fee-waivers`, v, key),
            },
            "Fees cancelled",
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
      !inDefault &&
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
                {
                  ...REASON(),
                  hint: "Kept in the audit record. For another reason, write at least 20 characters.",
                },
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
    // a write-off covers what the books hold; interest still building up was never recorded, so it is not part of it
    const { principalCents, interestDueCents, feesDueCents } = loan.balances;
    const total = principalCents + interestDueCents + feesDueCents;
    const lost = q.totalPayoffCents - total;
    if (inDefault)
      b.push(
        loan.creditStatus === "DEFAULT_DECLARED" &&
          opener("Start recovery", () =>
            ask(
              "Start recovery",
              [
                "Records that you are now collecting this debt. It does not change what is owed. This step cannot be undone.",
              ],
              {
                id: "recovery",
                fields: [REASON()],
                submit: "Start recovery",
                onsubmit: (v, key) => versioned("recovery/start", v, key),
              },
              "Recovery started",
            ),
          ),
        loan.creditStatus === "DEFAULT_DECLARED" &&
          opener("Withdraw the default", () =>
            ask(
              "Withdraw the default",
              [
                "Use this when the borrower has caught up or you agreed a way forward. The loan goes back to normal.",
              ],
              {
                id: "undefault",
                fields: [REASON()],
                submit: "Withdraw default",
                onsubmit: (v, key) => versioned("default/revoke", v, key),
              },
              "Default withdrawn",
            ),
          ),
        opener("Write off", () =>
          ask(
            "Write off this loan",
            [
              `${money(total)} becomes a loss in your books today. The borrower still owes it, and you can record money that comes in later.`,
              lost > 0 &&
                `${money(lost)} of interest has built up but was never recorded in your books. It is left out, so you cannot record collecting it afterwards.`,
              note(
                "bad",
                h(
                  "p",
                  {},
                  "This cannot be undone. Decide every payment report and pay back any money held first.",
                ),
              ),
            ],
            {
              id: "writeoff",
              fields: [
                REASON(),
                {
                  name: "sure",
                  type: "check",
                  label: `I want to write off ${money(total)}`,
                },
              ],
              submit: "Write off",
              onsubmit: ({ reason }, key) =>
                versioned("write-off", { reason }, key),
            },
            "Loan written off",
          ),
        ),
      );
  }
  if (loan.closureStatus === "WRITTEN_OFF_NOT_RELEASED") {
    const left_ = loan.writtenOff.remainingCents;
    b.push(
      opener(
        "Record money recovered",
        () =>
          ask(
            "Record money recovered",
            [
              `${money(left_)} of the written-off amount has not come back. Money recovered counts as income.`,
            ],
            {
              id: "recovered",
              fields: transferFields(
                "Amount received",
                "receivedDate",
                "Date received",
                "Received in",
              ),
              submit: "Record recovery",
              onsubmit: async ({ evidence, ...v }, key) =>
                post(
                  `/loans/${id}/recoveries`,
                  { ...v, evidenceId: await uploadOnce(evidence, key) },
                  key,
                ),
            },
            "Recovery recorded",
          ),
        null,
      ),
      opener("Release the debt", () =>
        ask(
          "Release the borrower from this debt",
          [
            `The borrower will no longer owe the ${money(left_)} that is left, and may apply for a loan again.`,
            note("bad", h("p", {}, "This is final and cannot be undone.")),
          ],
          {
            id: "release",
            fields: [
              REASON(),
              {
                name: "sure",
                type: "check",
                label: `I give up my claim to ${money(left_)}`,
              },
            ],
            submit: "Release the debt",
            onsubmit: ({ reason }, key) =>
              versioned("debt-release", { reason }, key),
          },
          "Debt released",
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

const accountRows = (rows) =>
  rows
    .filter((r) => r.debitCents || r.creditCents)
    .map((r) => [r.name, money(r.balanceCents)]);

export const ownerViews = {
  ...bookViews,

  async home() {
    const t = today();
    const [bs, inc, claims, apps, unverified, accounts, control, legal] =
      await Promise.all([
        get(`/accounting/balance-sheet?asOf=${t}`),
        get(`/accounting/income-statement?from=${monthStart()}&to=${t}`),
        get("/payment-claims"),
        get("/applications?status=SUBMITTED&limit=50"),
        get("/borrowers?status=UNVERIFIED"),
        get("/financial-accounts"),
        get(`/accounting/receivables?asOf=${t}`),
        get("/legal-reminders"),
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
      reminderNote(legal),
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
              [
                "",
                (c) => opener("Reject", () => rejectClaim(c), "plain small"),
              ],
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
        a.product && ["Loan type", a.product.name],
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
      a.product &&
        more(
          "Terms this was asked for under",
          !a.product.current &&
            h(
              "p",
              {},
              "You have changed or stopped this loan type since. This application keeps the terms below.",
            ),
          facts(termRows(a.product)),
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
        ),
      waiting &&
        section(
          "Decline",
          h(
            "p",
            {},
            "The borrower sees that it was not accepted, but not your reason. They can apply again.",
          ),
          h(
            "div",
            { class: "actions" },
            opener("Decline application", () =>
              ask(
                "Decline this application",
                [
                  "This cannot be undone. Tell the borrower why yourself: the app does not send them a message.",
                ],
                {
                  id: "decline",
                  fields: [REASON("Why you are declining")],
                  submit: "Decline application",
                  onsubmit: (v, key) =>
                    post(
                      `/applications/${id}/decline`,
                      { ...v, expectedVersion: a.version },
                      key,
                    ),
                },
                "Application declined",
              ),
            ),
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
        link("holidays", "Holidays", "button plain"),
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

  async holidays() {
    const { holidays } = await get("/holidays");
    return [
      title("Holidays"),
      h(
        "p",
        {},
        "Repayments that fall on a weekend or one of these days move to a working day. This only affects schedules you make from now on.",
      ),
      form({
        id: "holiday",
        fields: [
          { name: "date", label: "Date", type: "date" },
          { name: "name", label: "Name", maxlength: 100 },
        ],
        submit: "Add holiday",
        onsubmit: async (v, key) => {
          if (
            !(await confirmBox(
              "Add this holiday?",
              [
                `${date(v.date)}: ${v.name}`,
                "A holiday cannot be changed or removed once it is added, so check the date.",
              ],
              "Add it",
            ))
          )
            return;
          await post("/holidays", v, key);
          toast(
            "Holiday added. Confirm the list for that year under Settings, Legal check.",
          );
          reload();
        },
      }),
      table(
        "Holidays",
        [
          ["Date", (x) => date(x.date)],
          ["Name", (x) => x.name],
        ],
        holidays,
        "No holidays entered yet.",
      ),
      h(
        "div",
        { class: "actions" },
        link("loans", "Back to loans", "button plain"),
      ),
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
    // late fees have their own action, tied to each missed repayment
    const fees =
      loan.lifecycleStatus === "ACTIVE" && loan.agreement
        ? (
            (await get(`/agreements/${loan.agreement.id}`)).terms.fees ?? []
          ).filter((x) => x.feeType !== "LATE_PAYMENT")
        : [];
    const buttons = loanActions(loan, act, sch, accounts, q, fees);
    const wo = loan.writtenOff;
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
      wo &&
        section(
          "Written off",
          facts([
            ["Loan", money(wo.principalCents)],
            ["Interest", money(wo.interestCents)],
            wo.feeCents > 0 && ["Fees", money(wo.feeCents)],
            ["Recovered since", money(wo.recoveredCents)],
            [
              loan.closureStatus === "DEBT_RELEASED"
                ? "Released, no longer owed"
                : "Still owed",
              money(wo.remainingCents),
              true,
            ],
          ]),
          wo.recoveries.length > 0 &&
            table(
              "Money recovered",
              [
                ["Date", (r) => date(r.receivedDate)],
                ["Amount", (r) => money(r.amountCents), "num"],
              ],
              wo.recoveries,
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
    const rename = (a) =>
      ask(
        `Rename ${a.label}`,
        ["Borrowers see this name when they report a payment."],
        {
          id: "account-rename",
          fields: [
            { name: "label", label: "Name", maxlength: 60, value: a.label },
            {
              name: "maskedIdentifier",
              label: "Last digits",
              optional: true,
              maxlength: 24,
              hint: "For example ****1234. Leave empty to keep it as it is.",
            },
          ],
          submit: "Save",
          onsubmit: (v, key) => post(`/financial-accounts/${a.id}`, v, key),
        },
        "Saved",
      );
    const shut = (a) =>
      ask(
        `Close ${a.label}`,
        [
          "Only works when its balance is zero and every bank statement for it is finished. A closed account cannot be opened again. Its history stays.",
        ],
        {
          id: "account-close",
          fields: [REASON()],
          submit: "Close account",
          onsubmit: (v, key) =>
            post(`/financial-accounts/${a.id}/close`, v, key),
        },
        "Account closed",
      );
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
            [
              "",
              (a) =>
                a.status === "ACTIVE"
                  ? [
                      opener("Rename", () => rename(a), "plain small"),
                      " ",
                      opener("Close", () => shut(a), "plain small"),
                    ]
                  : "–",
            ],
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
              ["Year", (y) => link(`year-${y.year}`, String(y.year))],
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
            "Open a year to see its result and close it once every month is locked.",
          ),
        ),
    ];
  },

  business: businessView,
  products: productsView,
  product: productView,
  legal: legalView,
  check: checkView,

  async security() {
    return [
      title("Security"),
      settingsNav("security"),
      await authenticatorPanel(),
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
