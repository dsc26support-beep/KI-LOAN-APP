import { ApiError, get, post } from "./api.js";
import { go, reload } from "./app.js";
import { settingsNav } from "./business.js";
import { opener } from "./kit.js";
import {
  MAX_START,
  MAX_STEPS,
  bandsOf,
  blockedWords,
  interestFor,
  parsePercent,
  percent,
  rateLines,
  stepProblems,
  stepsOf,
} from "./terms.js";
import {
  actionButton,
  confirmBox,
  facts,
  form,
  h,
  link,
  money,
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

/* Loan products: the lender's pages, and the same terms in words for borrowers. */

const fee = (p, type) => p.fees.find((f) => f.feeType === type)?.amountCents;

const feeText = (p, type) => {
  const c = fee(p, type);
  return c ? money(c) : "None";
};

/** The terms as label and value rows, the same for the lender and the borrower. */
export function termRows(p) {
  const [admin, late] = [fee(p, "ADMIN"), fee(p, "LATE_PAYMENT")];
  return [
    ["Amount", `${money(p.minCents)} to ${money(p.maxCents)}`],
    ["Interest", h("span", { class: "lines" }, rateLines(p.bands).join("\n"))],
    ["Admin fee", admin ? money(admin) : "None"],
    [
      "Late fee",
      late
        ? `${money(late)} for a repayment more than ${p.graceDays} ${p.graceDays === 1 ? "day" : "days"} late`
        : "None",
    ],
  ];
}
export const costExample = (p, cents) =>
  `For example: if all of ${money(cents)} is owing for 4 fortnights, the interest is ${money(interestFor(cents, p.bands, 4))}. Paying some back sooner makes it less.`;

const offered = (p) =>
  p.status === "ACTIVE"
    ? p.allowed
      ? status("ACTIVE", "Offered")
      : status("PENDING", "Waiting")
    : status("CLOSED", p.status === "DRAFT" ? "Not offered yet" : "Stopped");

const blocked = (p) =>
  !p.allowed &&
  note(
    "wait",
    h("p", {}, "Borrowers cannot apply for this now:"),
    h(
      "ul",
      {},
      blockedWords(p.blockedBy).map((t) => h("li", {}, t)),
    ),
    h("p", {}, link(`check-${p.versionId}`, "Record a legal check")),
  );

export async function productsView() {
  const { products } = await get("/products");
  return [
    title("Loan products"),
    settingsNav("products"),
    h(
      "p",
      {},
      "The kinds of loan you offer, with their limits, interest and fees. A change is only for new applications.",
    ),
    table(
      "Loan products",
      [
        ["Name", (p) => link(`product-${p.id}`, p.name)],
        ["Amount", (p) => `${money(p.minCents)} to ${money(p.maxCents)}`],
        ["First rate", (p) => percent(p.bands[0]?.rateBps ?? 0), "num"],
        ["Status", offered],
      ],
      products,
      "No loan products yet. Borrowers cannot apply until you add one and offer it.",
    ),
    h(
      "div",
      { class: "actions" },
      link("product", "Add a loan product", "button"),
    ),
  ];
}

export async function productView(id) {
  if (!id)
    return [
      title("New loan product"),
      h(
        "p",
        {},
        "Borrowers do not see it until you offer it, which is a separate step.",
      ),
      productForm(null),
    ];
  const p = await get(`/products/${id}`);
  const on = p.status === "ACTIVE";
  const say = (path, message) => async (key) => {
    await post(
      `/products/${p.id}/${path}`,
      { expectedVersion: p.version },
      key,
    );
    toast(message);
    reload();
  };
  const stop = say("stop", "Stopped. Borrowers can no longer apply for it.");
  return [
    title(p.name),
    facts([["Status", offered(p)], ...termRows(p)]),
    h("p", { class: "hint" }, costExample(p, p.minCents)),
    blocked(p),
    h(
      "div",
      { class: "actions" },
      !on &&
        p.allowed &&
        actionButton(
          "Offer to borrowers",
          say("offer", "Offered. Borrowers can apply for it now."),
        ),
      on &&
        actionButton(
          "Stop offering",
          async (key) => {
            if (
              await confirmBox(
                "Stop offering this loan?",
                [
                  "Nobody can start or send a new application for it. Applications already sent and loans already made are not changed.",
                  "You can offer it again later.",
                ],
                "Stop offering",
              )
            )
              await stop(key);
          },
          "plain",
        ),
      link("products", "Back to loan products", "button plain"),
    ),
    section("Change", productForm(p)),
    more(
      "Earlier terms",
      table(
        "Terms over time",
        [
          ["From", (v) => stamp(v.since)],
          ["Amount", (v) => `${money(v.minCents)} to ${money(v.maxCents)}`],
          [
            "Interest",
            (v) => h("span", { class: "lines" }, rateLines(v.bands).join("\n")),
          ],
          ["Admin fee", (v) => feeText(v, "ADMIN"), "num"],
          ["Late fee", (v) => feeText(v, "LATE_PAYMENT"), "num"],
          ["Grace days", (v) => String(v.graceDays), "num"],
          ["Applications sent", (v) => String(v.applications), "num"],
        ],
        p.history,
      ),
    ),
  ];
}

/** The rates as a list of steps the lender can add to. Keeps what is typed, even when it cannot be read yet. */
function rateEditor(start) {
  let steps = start.map((s) => ({
    ...s,
    text: s.bps === null ? "" : String(s.bps / 100),
  }));
  let tried = false;
  const list = h("div", { class: "parts" });
  const focus = (what, i) =>
    list.querySelector(`#rate-${what}-${i + 1}`)?.focus();
  const add = opener("Add another rate", () => {
    const last = steps.at(-1);
    steps.push({ start: (last.start ?? 0) + 2, bps: null, text: "" });
    draw();
    focus("bps", steps.length - 1);
  });

  function check() {
    const problems = stepProblems(steps);
    problems.forEach((p, i) => {
      for (const what of ["start", "bps"]) {
        const el = list.querySelector(`#rate-${what}-${i + 1}`);
        const m = (tried && p[what]) || "";
        list.querySelector(`#rate-${what}-e-${i + 1}`).textContent = m;
        if (m) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      }
    });
    return problems;
  }
  function draw() {
    list.replaceChildren(
      ...steps.map((s, i) => {
        const n = i + 1;
        const box = (what, label, attrs) =>
          h(
            "div",
            {},
            h("label", { for: `rate-${what}-${n}` }, label),
            h("input", {
              id: `rate-${what}-${n}`,
              "aria-describedby": `rate-${what}-e-${n}`,
              autocomplete: "off",
              ...attrs,
            }),
            h("p", { class: "err", id: `rate-${what}-e-${n}` }),
          );
        return h(
          "fieldset",
          {},
          h("legend", {}, `Interest rate ${n}`),
          box("start", "Starts in fortnight", {
            type: "number",
            min: 1,
            max: MAX_START,
            value: s.start ?? "",
            readonly: i === 0,
            oninput: (e) => {
              s.start = e.target.value === "" ? null : Number(e.target.value);
              check();
            },
          }),
          box("bps", "Percent each fortnight", {
            type: "text",
            inputmode: "decimal",
            value: s.text,
            oninput: (e) => {
              s.text = e.target.value;
              s.bps = parsePercent(s.text);
              check();
            },
          }),
          i > 0 &&
            h(
              "button",
              {
                type: "button",
                class: "plain small",
                "aria-label": `Remove interest rate ${n}`,
                onclick: () => {
                  steps = steps.filter((x) => x !== s);
                  draw();
                  focus("bps", Math.min(i, steps.length - 1));
                },
              },
              "Remove",
            ),
        );
      }),
    );
    add.hidden = steps.length >= MAX_STEPS;
    check();
  }
  draw();
  return {
    el: h(
      "div",
      { class: "field" },
      h("p", { class: "label" }, "Interest"),
      h(
        "p",
        { class: "hint" },
        "Counted from the day the money is sent. The last rate goes on until the loan is paid back.",
      ),
      list,
      h("div", { class: "actions" }, add),
    ),
    /** The rates, or an error with the first wrong box in focus. */
    read() {
      tried = true;
      const problems = check();
      const bad = problems.findIndex((p) => p.start || p.bps);
      if (bad >= 0) {
        setTimeout(() => focus(problems[bad].start ? "start" : "bps", bad));
        throw new ApiError(422, "VALIDATION", "Check the interest rates.");
      }
      return bandsOf(steps);
    },
  };
}

function productForm(p) {
  const cents = (v) => (v ? plainMoney(v) : "");
  const rates = rateEditor(
    p?.bands.length ? stepsOf(p.bands) : [{ start: 1, bps: null }],
  );
  return form({
    id: "product",
    fields: [
      {
        name: "name",
        label: "Name",
        value: p?.name ?? "",
        minlength: 3,
        maxlength: 60,
        hint: "Borrowers see this when they apply",
      },
      {
        name: "minCents",
        label: "Smallest loan",
        type: "money",
        value: cents(p?.minCents),
      },
      {
        name: "maxCents",
        label: "Largest loan",
        type: "money",
        value: cents(p?.maxCents),
      },
      {
        name: "adminFeeCents",
        label: "Admin fee",
        type: "money",
        value: cents(p && fee(p, "ADMIN")),
        optional: true,
        hint: "Not added by itself. You charge it on a loan when it is due",
      },
      {
        name: "lateFeeCents",
        label: "Late fee",
        type: "money",
        value: cents(p && fee(p, "LATE_PAYMENT")),
        optional: true,
        hint: "At most once for each missed repayment",
      },
      {
        name: "graceDays",
        label: "Days of grace",
        type: "number",
        min: 0,
        max: 30,
        value: String(p?.graceDays ?? 3),
        hint: "Days after a due date before a late fee can be charged",
      },
    ],
    extra: rates.el,
    submit: p ? "Save changes" : "Add loan product",
    onsubmit: async (v, key) => {
      const bands = rates.read();
      if (v.maxCents < v.minCents) {
        const m = "The largest loan cannot be less than the smallest";
        throw new ApiError(422, "VALIDATION", m, { maxCents: m });
      }
      const terms = {
        ...v,
        graceDays: Number(v.graceDays),
        fees: [
          v.adminFeeCents && {
            feeType: "ADMIN",
            amountCents: v.adminFeeCents,
          },
          v.lateFeeCents && {
            feeType: "LATE_PAYMENT",
            amountCents: v.lateFeeCents,
          },
        ].filter(Boolean),
        bands,
      };
      const sure = await confirmBox(
        p ? "Save these terms?" : "Add this loan product?",
        [
          facts(termRows(terms)),
          h("p", { class: "hint" }, costExample(terms, terms.minCents)),
          p &&
            "Only new applications get these terms. Loans and applications already sent keep the terms they have. Applications not sent yet must be started again.",
          p?.status === "ACTIVE" &&
            p.needsReview &&
            "Borrowers cannot apply for this loan again until the new terms have been legally checked.",
        ].filter(Boolean),
        p ? "Save changes" : "Add it",
      );
      if (!sure) return;
      const { fees: _, ...send } = terms;
      const body = {
        ...send,
        bands: bands.map(({ startFortnight, rateBps }) => ({
          startFortnight,
          rateBps,
        })),
      };
      if (p) {
        await post(
          `/products/${p.id}/change`,
          { ...body, expectedVersion: p.version },
          key,
        );
        toast("Saved");
        reload();
      } else {
        const r = await post("/products", body, key);
        toast("Added. Borrowers do not see it until you offer it.");
        go(`product-${r.productId}`);
      }
    },
  });
}
