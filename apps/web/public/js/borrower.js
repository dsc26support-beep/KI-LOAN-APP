import { get, post, session, today, upload } from "./api.js";
import { go, reload } from "./app.js";
import { business, contactSlot, payInstructions } from "./business.js";
import { loadDraft, purgeDrafts, saveDraft } from "./drafts.js";
import { costExample, termRows } from "./products.js";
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
  more,
  note,
  parseMoney,
  plainMoney,
  section,
  stamp,
  status,
  table,
  title,
  toast,
  words,
} from "./ui.js";

const OPEN_APPS = ["DRAFT", "SUBMITTED", "UNDER_REVIEW", "INFO_REQUESTED"];

/** The quote is only available while a loan is active; anything else means "no figure to show", not an error. */
const quoteOf = async (loan) =>
  loan.lifecycleStatus === "ACTIVE" ? get(`/loans/${loan.id}/quote`) : null;
const currentLoan = async () => {
  const { items } = await get("/loans");
  return { items, loan: items.find((l) => l.closureStatus === "OPEN") ?? null };
};

export const loanWords = (l) =>
  l.closureStatus !== "OPEN"
    ? words(l.closureStatus)
    : l.lifecycleStatus === "PENDING_AGREEMENT"
      ? "Agreement not accepted yet"
      : l.lifecycleStatus === "AWAITING_FUNDING"
        ? "Accepted, money not sent yet"
        : words(
            l.creditStatus === "CURRENT" ? l.lifecycleStatus : l.creditStatus,
          );

/** Principal, interest and fees in one stacked bar with every figure written out. */
export const owed = (q) => {
  const total = Math.max(q.totalPayoffCents, 1);
  const parts = [
    ["Loan still to repay", q.principalCents, "p"],
    ["Interest to today", q.interestDueCents, "i"],
    ["Fees", q.feesDueCents, "f"],
  ].filter(([, c]) => c > 0);
  const bar = h("div", { class: "bar", "aria-hidden": "true" });
  for (const [, c, cls] of parts) {
    const s = h("span", { class: cls });
    s.style.width = `${(c / total) * 100}%`;
    bar.append(s);
  }
  return h(
    "div",
    { class: "owed" },
    h(
      "p",
      { class: "figure" },
      h("span", {}, "To pay off everything today"),
      h("strong", {}, money(q.totalPayoffCents)),
    ),
    bar,
    h(
      "dl",
      {},
      parts.map(([k, c, cls]) =>
        h("div", {}, h("dt", { class: cls }, k), h("dd", {}, money(c))),
      ),
    ),
    h(
      "p",
      { class: "hint" },
      `As at ${date(q.asOf)}. ${q.accrualFrozen ? "Interest is paused while lending is switched off." : "Interest is worked out each day, so this figure changes daily."}`,
    ),
  );
};

export const scheduleTable = (s) =>
  table(
    "Repayment schedule",
    [
      ["Due", (r) => date(r.dueDate)],
      ["Principal due", (r) => money(r.plannedPrincipalCents), "num"],
      ["Left to pay", (r) => money(r.remainingCents), "num"],
      ["Status", (r) => status(r.status)],
    ],
    s.instalments,
  );

export const paymentsTable = (items, extra) =>
  table(
    "Verified payments",
    [
      ["Received", (p) => date(p.receivedDate)],
      ["Amount", (p) => money(p.amountCents), "num"],
      ["Status", (p) => status(p.status)],
      ["Receipt", (p) => link(`receipt-${p.id}`, p.receiptNo)],
      ...(extra ? [extra] : []),
    ],
    items,
    "No verified payments yet.",
  );

export async function receiptView(id) {
  const [r, b] = await Promise.all([
    get(`/payments/${id}/receipt`),
    business(),
  ]);
  return [
    title(`Receipt ${r.receiptNo}`),
    h(
      "p",
      { class: "figure" },
      h("span", {}, "Payment received"),
      h("strong", {}, money(r.amountCents)),
    ),
    facts([
      b.version > 0 && ["Lender", b.name],
      ["Date received", date(r.receivedDate)],
      ["Paid through", r.provider],
      ["Reference", r.referenceMasked],
      ["Loan", link(`loan-${r.loanId}`, r.loanId)],
    ]),
    section(
      "How the payment was used",
      facts([
        ["Interest", money(r.split.interestCents)],
        ["Loan principal", money(r.split.principalCents)],
        ["Fees", money(r.split.feeCents)],
        r.split.excessCents > 0 && [
          "Paid over, held for you",
          money(r.split.excessCents),
        ],
        ["Total", money(r.amountCents), true],
      ]),
      h(
        "p",
        { class: "hint" },
        "Payments cover interest first, then the loan, then fees.",
      ),
    ),
    section(
      "Balance",
      facts([
        ["Loan principal before", money(r.previous.principalCents)],
        ["Loan principal after", money(r.current.principalCents), true],
        r.current.interestDueCents > 0 && [
          "Interest still owing",
          money(r.current.interestDueCents),
        ],
        r.current.feesDueCents > 0 && [
          "Fees still owing",
          money(r.current.feesDueCents),
        ],
      ]),
    ),
    h(
      "p",
      { class: "hint" },
      "This receipt shows the payment as it was recorded. If the payment is reversed later, your loan page shows that.",
    ),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "plain", onclick: () => print() },
        "Print or save as PDF",
      ),
    ),
  ];
}

/** Frozen agreement terms in plain words. The same view serves the owner. */
export function termsView(a) {
  const t = a.terms;
  const from = t.lender;
  const unit =
    { FORTNIGHT: "fortnight", WEEK: "week", MONTH: "month" }[t.durationUnit] ??
    "period";
  return [
    facts([
      from && ["Lender", from.name],
      from?.address && [
        "Lender's address",
        h("span", { class: "lines" }, from.address),
      ],
      from?.phone && ["Lender's phone", from.phone],
      ["Most you can borrow", money(t.approvedCapCents), true],
      ["Days of grace after a due date", String(t.graceDays)],
      ["First repayment", t.firstInstalment],
    ]),
    section(
      "Interest",
      table(
        "Interest rates",
        [
          [
            "When",
            (b) =>
              b.endFortnight
                ? `Fortnight ${b.startFortnight} to ${b.endFortnight}`
                : `From fortnight ${b.startFortnight}`,
          ],
          ["Rate each fortnight", (b) => `${b.rateBps / 100}%`, "num"],
        ],
        t.ratePlan.bands,
      ),
      h(
        "p",
        {},
        "Interest is charged only on what you still owe, day by day, from the date each transfer reaches you. Interest is never charged on interest.",
      ),
    ),
    section(
      "Fees",
      t.fees.length
        ? table(
            "Fees",
            [
              ["Fee", (f) => words(f.feeType)],
              ["Amount", (f) => money(f.amountCents), "num"],
            ],
            t.fees,
          )
        : h("p", {}, "This agreement has no fees."),
    ),
    section(
      "How your payments are used",
      h("p", {}, `In this order: ${t.allocationOrder}.`),
    ),
    more(
      "Full record of this agreement",
      h(
        "p",
        { class: "hint" },
        `Agreement ${a.id}, version ${a.version}. Repayments are counted per ${unit}. The fingerprint below proves the terms have not changed.`,
      ),
      h("p", { class: "code" }, a.sha256),
      h("pre", {}, JSON.stringify(t, null, 2)),
    ),
  ];
}

const CORRECT = {
  amount: "the amount",
  transferDate: "the date",
  provider: "how you paid",
  account: "the account you paid into",
  reference: "the reference",
  evidence: "the receipt photo",
  senderName: "the sender's name",
};

const claimsTable = (claims) =>
  table(
    "Payments you reported",
    [
      ["Paid on", (c) => date(c.transferDate)],
      ["Amount", (c) => money(c.amountCents), "num"],
      ["Reference", (c) => c.reference],
      [
        "Status",
        (c) => [
          status(c.status, c.successorClaimId ? "Sent again" : null),
          c.reason &&
            !c.successorClaimId &&
            h("p", { class: "hint" }, c.reason),
          c.awaitingBorrower &&
            link(
              `pay-${c.id}`,
              `Fix ${(c.correctionFields ?? []).map((f) => CORRECT[f] ?? f).join(", ")}`,
            ),
        ],
      ],
    ],
    claims,
    "You have not reported any payments.",
  );

export const borrowerViews = {
  async home() {
    const [me, apps, { loan }] = await Promise.all([
      get("/profile"),
      get("/applications"),
      currentLoan(),
    ]);
    const app = apps.items.find((a) => OPEN_APPS.includes(a.status));
    const local = await loadDraft(session.userId);
    const out = [title(`Mauri, ${me.fullName.split(" ")[0]}`)];
    if (loan) {
      const [q, sch, claims] = await Promise.all([
        quoteOf(loan),
        get(`/loans/${loan.id}/schedule`),
        get(`/loans/${loan.id}/claims`),
      ]);
      const waiting = claims.filter((c) => c.status === "SUBMITTED");
      const fix = claims.filter((c) => c.awaitingBorrower);
      if (loan.lifecycleStatus === "PENDING_AGREEMENT")
        out.push(
          note(
            "wait",
            h(
              "p",
              {},
              `Your application was approved for up to ${money(loan.approvedCapCents)}. Read the agreement before you decide. You do not have to accept it.`,
            ),
          ),
          h(
            "div",
            { class: "actions" },
            link(`loan-${loan.id}`, "Open my loan", "button"),
          ),
        );
      if (loan.lifecycleStatus === "AWAITING_FUNDING")
        out.push(
          note(
            "wait",
            h(
              "p",
              {},
              "You have accepted the agreement. No interest is charged until the money has been sent to you.",
            ),
          ),
        );
      for (const c of fix)
        out.push(
          note(
            "bad",
            h(
              "p",
              {},
              `The lender could not confirm your ${money(c.amountCents)} payment: ${c.reason}`,
            ),
            h("p", {}, link(`pay-${c.id}`, "Correct it")),
          ),
        );
      if (sch?.overdueCount)
        out.push(
          note(
            "bad",
            h(
              "p",
              {},
              `${money(sch.overdueCents)} of your repayments is overdue. If you cannot pay, contact the lender and talk about it.`,
            ),
          ),
        );
      if (q) out.push(owed(q));
      if (sch?.nextDue)
        out.push(
          facts([
            [
              sch.nextDue.dueDate < today()
                ? "Oldest unpaid repayment, due"
                : "Next repayment",
              date(sch.nextDue.dueDate),
            ],
            [
              sch.nextDue.dueDate < today()
                ? "Principal left to pay on it"
                : "Principal due then",
              money(sch.nextDue.remainingCents),
              true,
            ],
          ]),
          sch.nextDue.dueDate >= today() &&
            h("p", { class: "hint" }, "Interest to that date is added on top."),
        );
      if (waiting.length)
        out.push(
          note(
            "wait",
            h(
              "p",
              {},
              `${money(waiting.reduce((s, c) => s + c.amountCents, 0))} you reported is waiting for the lender to check. It is not taken off your balance until then.`,
            ),
          ),
        );
      if (q)
        out.push(
          h(
            "div",
            { class: "actions" },
            link("pay", "Report a payment", "button"),
            link(`loan-${loan.id}`, "Loan details", "button plain"),
          ),
        );
      return out;
    }
    if (app)
      out.push(
        section(
          "Your application",
          facts([
            ["Amount asked for", money(app.requestedCents), true],
            ["Status", status(app.status)],
          ]),
          h(
            "div",
            { class: "actions" },
            link(
              `application-${app.id}`,
              app.status === "DRAFT" ? "Finish and submit" : "View application",
              "button",
            ),
          ),
        ),
      );
    else
      out.push(
        h("p", { class: "lead" }, "You have no loan at the moment."),
        me.verificationStatus === "UNVERIFIED" &&
          note(
            "wait",
            h(
              "p",
              {},
              "The lender still needs to check your identity. You can apply now, but nothing can be approved until that is done.",
            ),
          ),
        local &&
          note(
            "wait",
            h(
              "p",
              {},
              `You have an unfinished application on this device, saved ${stamp(new Date(local.savedAt).toISOString())}. It has not been sent.`,
            ),
          ),
        me.verificationStatus === "RESTRICTED"
          ? note(
              "bad",
              h(
                "p",
                {},
                "Your account cannot be used to apply. Please contact the lender.",
              ),
            )
          : h(
              "div",
              { class: "actions" },
              link(
                "apply",
                local ? "Continue my application" : "Apply for a loan",
                "button",
              ),
            ),
      );
    const past = apps.items.filter((a) => !OPEN_APPS.includes(a.status));
    if (past.length)
      out.push(
        section(
          "Earlier applications",
          table(
            "Earlier applications",
            [
              [
                "Date",
                (a) =>
                  link(`application-${a.id}`, date(a.createdAt.slice(0, 10))),
              ],
              ["Amount", (a) => money(a.requestedCents), "num"],
              ["Status", (a) => status(a.status)],
            ],
            past,
          ),
        ),
      );
    return out;
  },

  async apply() {
    const products = await get("/product-versions");
    if (!products.length)
      return [
        title("Apply for a loan"),
        note(
          "wait",
          h(
            "p",
            {},
            "No loans are open for applications right now. Please check again later or contact the lender.",
          ),
        ),
      ];
    const local = await loadDraft(session.userId);
    const draftId = local?.id ?? crypto.randomUUID();
    const chosen =
      products.find((p) => p.id === local?.productVersionId) ?? products[0];
    const saved = h(
      "p",
      { class: "hint", role: "status" },
      local
        ? `Draft on this device from ${stamp(new Date(local.savedAt).toISOString())}. Not sent.`
        : "",
    );
    let timer;
    const terms = h("div", { class: "note" });
    const drawTerms = (id, cents) => {
      const p = products.find((x) => x.id === id);
      const fits = cents >= p.minCents && cents <= p.maxCents;
      terms.replaceChildren(
        h("h2", {}, p.name),
        facts(termRows(p)),
        h("p", { class: "hint" }, costExample(p, fits ? cents : p.minCents)),
      );
    };
    drawTerms(chosen.id, parseMoney(local?.amount ?? ""));
    const f = form({
      id: "apply",
      fields: [
        {
          name: "productVersionId",
          label: "Loan type",
          options: products.map((p) => [
            p.id,
            `${p.name}: ${money(p.minCents)} to ${money(p.maxCents)}`,
          ]),
          value: chosen.id,
        },
        {
          name: "requestedCents",
          label: "How much do you want to borrow?",
          type: "money",
          value: local?.amount ?? "",
        },
      ],
      submit: "Save and review",
      secondary: h(
        "button",
        {
          type: "button",
          class: "plain",
          onclick: async () => {
            await purgeDrafts();
            go("home");
          },
        },
        "Discard",
      ),
      extra: terms,
      oninput: () => {
        drawTerms(
          f.elements.productVersionId.value,
          parseMoney(f.elements.requestedCents.value),
        );
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const ok = await saveDraft(session.userId, {
            id: draftId,
            productVersionId: f.elements.productVersionId.value,
            amount: f.elements.requestedCents.value,
          });
          saved.textContent = ok
            ? "Saved on this device only. Not sent to the lender."
            : "This device cannot keep a draft, so finish in one go.";
        }, 400);
      },
      onsubmit: async (v, key) => {
        const p = products.find((x) => x.id === v.productVersionId);
        if (v.requestedCents < p.minCents || v.requestedCents > p.maxCents) {
          const { ApiError } = await import("./api.js");
          const m = `Choose an amount from ${money(p.minCents)} to ${money(p.maxCents)}`;
          throw new ApiError(422, "VALIDATION", m, { requestedCents: m });
        }
        // the id covers the content, so an edited draft never collides with one already sent
        const r = await post(
          "/applications",
          {
            ...v,
            clientDraftId: `${draftId}.${v.requestedCents}.${p.id.slice(-8)}`,
          },
          key,
        );
        clearTimeout(timer);
        await purgeDrafts();
        go(`application-${r.applicationId}`);
      },
    });
    return [
      title("Apply for a loan"),
      h(
        "p",
        {},
        "Ask only for what you need. Nothing is sent for a decision until you submit it on the next page.",
      ),
      f,
      saved,
    ];
  },

  async application(id) {
    const a = await get(`/applications/${id}`);
    const act = (path, message) => async (key) => {
      await post(
        `/applications/${id}/${path}`,
        { expectedVersion: a.version },
        key,
      );
      toast(message);
      reload();
    };
    const open = OPEN_APPS.includes(a.status);
    const stale = a.status === "DRAFT" && a.product && !a.product.current;
    return [
      title("Your application"),
      facts([
        ["Amount asked for", money(a.requestedCents), true],
        a.product && ["Loan type", a.product.name],
        ["Status", status(a.status)],
        ["Started", stamp(a.createdAt)],
        a.submittedAt && ["Submitted", stamp(a.submittedAt)],
      ]),
      stale &&
        note(
          "wait",
          h(
            "p",
            {},
            "The lender has changed this loan type or stopped offering it, so this application cannot be sent. Withdraw it and start a new one.",
          ),
        ),
      a.product &&
        section(
          "Terms",
          facts(termRows(a.product)),
          h("p", { class: "hint" }, costExample(a.product, a.requestedCents)),
        ),
      a.status === "DRAFT" &&
        !stale &&
        h(
          "p",
          {},
          "Check the amount, then submit. The lender will review it and may approve less than you asked for, or decline.",
        ),
      a.status === "SUBMITTED" &&
        h(
          "p",
          {},
          "The lender has your application. There is nothing more to do for now.",
        ),
      a.status === "REJECTED" &&
        h(
          "p",
          {},
          "The lender decided not to offer a loan this time. You can ask them why, and you can apply again.",
        ),
      h(
        "div",
        { class: "actions" },
        a.status === "DRAFT" &&
          !stale &&
          actionButton(
            "Submit application",
            act("submit", "Application submitted"),
          ),
        a.loanId && link(`loan-${a.loanId}`, "Open my loan", "button"),
        open &&
          actionButton(
            "Withdraw",
            async (key) => {
              if (
                await confirmBox(
                  "Withdraw this application?",
                  [
                    "It will be closed and the lender will not review it. You can apply again later.",
                  ],
                  "Withdraw application",
                )
              )
                await act("withdraw", "Application withdrawn")(key);
            },
            "plain",
          ),
      ),
    ];
  },

  async loans() {
    const { items, loan } = await currentLoan();
    if (items.length === 1 && loan) return borrowerViews.loan(loan.id);
    return [
      title("My loans"),
      table(
        "Loans",
        [
          ["Loan", (l) => link(`loan-${l.id}`, l.id)],
          ["Approved up to", (l) => money(l.approvedCapCents), "num"],
          ["Status", (l) => loanWords(l)],
        ],
        items,
        "You do not have a loan yet.",
      ),
    ];
  },

  async loan(id) {
    const loan = await get(`/loans/${id}`);
    const [q, sch, act, claims] = await Promise.all([
      quoteOf(loan),
      get(`/loans/${id}/schedule`),
      get(`/loans/${id}/activity`),
      get(`/loans/${id}/claims`),
    ]);
    const sent = act.tranches.filter((t) => t.status !== "FAILED");
    return [
      title("My loan"),
      q && owed(q),
      facts([
        ["Status", loanWords(loan)],
        ["Approved up to", money(loan.approvedCapCents)],
        ["Sent to you so far", money(loan.disbursedCents)],
        loan.balances.excessCreditCents > 0 && [
          "Paid over, held for you",
          money(loan.balances.excessCreditCents),
        ],
        loan.agreement && [
          "Agreement",
          link(`agreement-${loan.agreement.id}`, words(loan.agreement.status)),
        ],
      ]),
      !loan.agreement &&
        note("wait", h("p", {}, "The lender is preparing your agreement.")),
      loan.lifecycleStatus === "ACTIVE" &&
        h(
          "div",
          { class: "actions" },
          link("pay", "Report a payment", "button"),
        ),
      loan.lifecycleStatus === "ACTIVE" &&
        section(
          "Repayment schedule",
          sch
            ? scheduleTable(sch)
            : h("p", {}, "The lender has not set a schedule yet."),
          sch &&
            h(
              "p",
              { class: "hint" },
              "These amounts are the loan itself. Interest to each date is added on top.",
            ),
        ),
      section("Payments received", paymentsTable(act.payments)),
      claims.length > 0 &&
        section("Payments you reported", claimsTable(claims)),
      sent.length > 0 &&
        section(
          "Money sent to you",
          table(
            "Money sent to you",
            [
              ["Date", (t) => date(t.transferDate)],
              [
                "Amount",
                (t) => money(t.disbursedCents || t.approvedCents),
                "num",
              ],
              ["Through", (t) => t.provider ?? "–"],
              ["Status", (t) => status(t.status)],
            ],
            sent,
          ),
        ),
      q &&
        more(
          "What would I owe on another day?",
          form({
            id: "quote",
            fields: [
              { name: "date", label: "Date", type: "date", min: today() },
            ],
            submit: "Work it out",
            onsubmit: async (v) => {
              const other = await get(
                `/loans/${id}/quote?date=${encodeURIComponent(v.date)}`,
              );
              document
                .getElementById("quote-answer")
                .replaceChildren(
                  owed(other),
                  h(
                    "p",
                    { class: "hint" },
                    "An estimate. It assumes you make no other payment before then.",
                  ),
                );
            },
          }),
          h("div", { id: "quote-answer", role: "status" }),
        ),
    ];
  },

  async agreement(id) {
    const a = await get(`/agreements/${id}`);
    return [
      title("Loan agreement"),
      a.status === "ACCEPTED"
        ? note(
            "good",
            h(
              "p",
              {},
              `You accepted this agreement on ${stamp(a.acceptedAt)}.`,
            ),
          )
        : a.status === "PRESENTED"
          ? note(
              "wait",
              h(
                "p",
                {},
                "Read all of this before you accept. Ask the lender about anything that is not clear. There is no deadline on this page.",
              ),
            )
          : note(
              "wait",
              h("p", {}, "This version was replaced by a newer one."),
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
      ),
      a.status === "PRESENTED" &&
        section(
          "Accept",
          form({
            id: "accept",
            fields: [
              {
                name: "read",
                label:
                  "I have read the whole agreement and I want to accept it",
                type: "check",
              },
            ],
            submit: "Send me a code to sign",
            onsubmit: async () => {
              const { challengeId } = await post(
                `/agreements/${id}/acceptance/start`,
                {},
                crypto.randomUUID(),
              );
              const d = dialog(
                "Sign with your code",
                h(
                  "div",
                  {},
                  h(
                    "p",
                    {},
                    "We sent a code to your registered number. Entering it here is your signature on this agreement.",
                  ),
                  form({
                    id: "accept-code",
                    fields: [
                      {
                        name: "code",
                        label: "Code from the text message",
                        inputmode: "numeric",
                        maxlength: 6,
                        autocomplete: "one-time-code",
                      },
                    ],
                    submit: "Sign and accept",
                    secondary: h(
                      "button",
                      {
                        type: "button",
                        class: "plain",
                        onclick: () => d.close(),
                      },
                      "Not now",
                    ),
                    onsubmit: async (v, key) => {
                      await post(
                        `/agreements/${id}/accept`,
                        { challengeId, code: v.code },
                        key,
                      );
                      d.close();
                      toast("Agreement accepted");
                      reload();
                    },
                  }),
                ),
              );
            },
          }),
        ),
    ];
  },

  receipt: receiptView,

  async pay(priorId) {
    const { loan } = await currentLoan();
    if (!loan || loan.lifecycleStatus !== "ACTIVE")
      return [
        title("Report a payment"),
        h("p", { class: "empty" }, "You have no active loan to pay."),
      ];
    const [{ accounts }, claims, b] = await Promise.all([
      get("/payment-accounts"),
      get(`/loans/${loan.id}/claims`),
      business(),
    ]);
    if (!accounts.length)
      return [
        title("Report a payment"),
        note(
          "wait",
          h(
            "p",
            {},
            "The lender has not set up an account for payments yet. Do not send money. Contact the lender.",
          ),
        ),
        contactSlot(),
      ];
    const prior = priorId
      ? claims.find((c) => c.id === priorId && c.awaitingBorrower)
      : null;
    let sent = null; // the uploaded file, so a retry does not upload it twice
    return [
      title(prior ? "Correct your payment" : "Report a payment"),
      prior
        ? note(
            "bad",
            h(
              "p",
              {},
              `The lender asked you to fix ${(prior.correctionFields ?? []).map((f) => CORRECT[f] ?? f).join(", ")}: ${prior.reason}`,
            ),
            h(
              "p",
              {},
              "Do not send the money again. Only correct the details.",
            ),
          )
        : h(
            "p",
            {},
            "First send the money through your bank or mobile wallet. Then tell us about it here. This page does not move any money.",
          ),
      !prior && payInstructions(b),
      form({
        id: "pay",
        fields: [
          {
            name: "amountCents",
            label: "Amount you paid",
            type: "money",
            value: prior ? plainMoney(prior.amountCents) : "",
          },
          {
            name: "transferDate",
            label: "Date you paid",
            type: "date",
            max: today(),
            value: prior?.transferDate ?? today(),
          },
          {
            name: "accountId",
            label: "Account you paid into",
            options: accountOptions(accounts),
            value: prior?.accountId,
          },
          {
            name: "provider",
            label: "How you paid",
            hint: "Your bank or wallet, for example the name of the app",
            maxlength: 64,
            value: prior?.provider ?? "",
          },
          {
            name: "reference",
            label: "Transaction reference",
            hint: "The number on your receipt",
            maxlength: 128,
            value: prior?.reference ?? "",
          },
          {
            name: "senderName",
            label: "Name on the sending account",
            optional: true,
            maxlength: 128,
            hint: "Only if somebody else paid for you",
          },
          {
            name: "evidence",
            label: "Photo or PDF of the receipt",
            type: "file",
            accept: "image/png,image/jpeg,image/webp,application/pdf",
            hint: "Up to 5 MB",
          },
        ],
        submit: "Send to the lender",
        onsubmit: async ({ evidence, ...v }, key) => {
          const tag = `${evidence.name}|${evidence.size}|${evidence.lastModified}`;
          if (sent?.tag !== tag) {
            const u = await upload("/evidence", evidence, `${key}-file`);
            sent = { tag, id: u.attachmentId };
          }
          await post(
            `/loans/${loan.id}/payment-claims`,
            {
              ...v,
              evidenceId: sent.id,
              ...(prior ? { priorClaimId: prior.id } : {}),
            },
            key,
          );
          toast("Sent. The lender will check it.");
          go(`loan-${loan.id}`);
        },
      }),
    ];
  },

  async account() {
    const me = await get("/profile");
    return [
      title("Account"),
      facts([
        ["Name", me.fullName],
        ["Borrower number", me.publicId],
        ["Mobile", me.phoneMasked],
        [
          "Identity",
          status(
            me.verificationStatus,
            me.verificationStatus === "VERIFIED" ? "Checked" : null,
          ),
        ],
      ]),
      h(
        "p",
        { class: "hint" },
        "To correct your name or date of birth, contact the lender.",
      ),
      contactSlot(),
      more(
        "Change my mobile number",
        form({
          id: "phone",
          fields: [
            {
              name: "newPhone",
              label: "New mobile number",
              type: "tel",
              hint: "Start with +686",
            },
            {
              name: "currentPassword",
              label: "Your password",
              type: "password",
              autocomplete: "current-password",
            },
          ],
          submit: "Send a code to the new number",
          onsubmit: async (v) => {
            const { changeId } = await post("/auth/phone/start", v);
            const d = dialog(
              "Confirm the new number",
              form({
                id: "phone-code",
                fields: [
                  {
                    name: "code",
                    label: "Code from the text message",
                    inputmode: "numeric",
                    maxlength: 6,
                    autocomplete: "one-time-code",
                  },
                ],
                submit: "Change number",
                secondary: h(
                  "button",
                  { type: "button", class: "plain", onclick: () => d.close() },
                  "Cancel",
                ),
                onsubmit: async (c) => {
                  await post("/auth/phone/verify", { changeId, code: c.code });
                  d.close();
                  toast("Number changed. Other devices were signed out.");
                  reload();
                },
              }),
            );
          },
        }),
      ),
      await sessionsPanel(),
    ];
  },
};

void parseMoney;
