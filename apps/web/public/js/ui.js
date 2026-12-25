import { ApiError, newKey } from "./api.js";
import { t } from "./lang.js";
import { signedCents } from "./statement.js";

/* Small DOM helpers. Text always goes in as text nodes, never as HTML, so server or user text cannot become markup. */

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  add(el, kids);
  return el;
}
function add(el, kids) {
  for (const k of kids.flat(9))
    if (k !== null && k !== undefined && k !== false)
      el.append(k instanceof Node ? k : String(k));
}

/* ------------------------------------------------------------ money and dates */

/** Integer cents to text. No floating point. */
export function money(cents) {
  const n = Math.abs(cents);
  const whole = String(Math.trunc(n / 100)).replace(/\B(?=(\d{3})+$)/g, ",");
  return `${cents < 0 ? "−" : ""}$${whole}.${String(n % 100).padStart(2, "0")}`;
}
/** "1,250.5" to 125050; null when it is not a plain amount with at most 2 decimals. */
export function parseMoney(text) {
  const m = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.(\d{1,2}))?$/.exec(
    String(text).trim(),
  );
  if (!m) return null;
  return (
    Number(m[1].replace(/,/g, "")) * 100 + Number((m[2] ?? "0").padEnd(2, "0"))
  );
}
export const plainMoney = (cents) =>
  `${cents < 0 ? "-" : ""}${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export function date(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "–";
}
/** A UTC timestamp shown as Tarawa time. */
export function stamp(iso) {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "–";
  const l = new Date(t + 432e5).toISOString();
  return `${date(l.slice(0, 10))}, ${l.slice(11, 16)}`;
}
export const month = (m) =>
  `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/* ------------------------------------------------------------ status words */

const STATUS = {
  DRAFT: ["Draft, not submitted", "quiet"],
  SUBMITTED: ["Waiting for review", "wait"],
  UNDER_REVIEW: ["Under review", "wait"],
  APPROVED: ["Approved", "good"],
  DECLINED: ["Declined", "bad"],
  WITHDRAWN: ["Withdrawn", "quiet"],
  CORRECTION_REQUESTED: ["Correction needed", "bad"],
  REJECTED: ["Not accepted", "bad"],
  VERIFIED: ["Verified", "good"],
  UNVERIFIED: ["Identity not checked", "wait"],
  RESTRICTED: ["Restricted", "bad"],
  REVERSED: ["Reversed", "bad"],
  PENDING: ["Waiting to be verified", "wait"],
  FAILED: ["Failed", "bad"],
  ACTIVE: ["Active", "good"],
  CLOSED: ["Closed", "quiet"],
  POSTED: ["Recorded", "good"],
  PAID: ["Paid", "good"],
  NOT_DUE: ["Not due yet", "quiet"],
  DUE: ["Due today", "wait"],
  IN_GRACE: ["Due, in grace period", "wait"],
  OVERDUE: ["Overdue", "bad"],
  PRESENTED: ["Waiting for you to accept", "wait"],
  ACCEPTED: ["Accepted", "good"],
  SUPERSEDED: ["Replaced", "quiet"],
  DEFAULT_DECLARED: ["Default declared", "bad"],
  RECOVERY: ["In recovery", "bad"],
  WRITTEN_OFF: ["Written off", "bad"],
  WRITTEN_OFF_NOT_RELEASED: ["Written off, still owed", "bad"],
  DEBT_RELEASED: ["Debt released", "quiet"],
  SETTLED: ["Settled", "good"],
  FUNDED: ["Fully paid out", "good"],
  PARTIALLY_FUNDED: ["Partly paid out", "wait"],
  UNFUNDED: ["Not paid out yet", "quiet"],
  NOT_FUNDED: ["Not paid out yet", "quiet"],
};
export const words = (code) =>
  (STATUS[code] && t(STATUS[code][0])) ??
  String(code ?? "–")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
/** Status is always written out; the colour only repeats it. */
export const status = (code, text) =>
  h(
    "span",
    { class: `status ${STATUS[code]?.[1] ?? "quiet"}` },
    text ?? words(code),
  );

/* ------------------------------------------------------------ layout pieces */

export const title = (text, ...after) => [
  h("h1", { tabindex: "-1" }, text),
  ...after,
];
export const section = (heading, ...kids) =>
  h("section", {}, heading && h("h2", {}, heading), ...kids);
/** Label/value rows. `rows` = [label, value, emphasise?] */
export const facts = (rows) =>
  h(
    "dl",
    { class: "facts" },
    rows
      .filter(Boolean)
      .map(([k, v, strong]) =>
        h(
          "div",
          { class: strong ? "total" : null },
          h("dt", {}, k),
          h("dd", {}, v),
        ),
      ),
  );
/** Rows that become cards on a phone. `cols` = [heading, cell, "num"?] */
export function table(caption, cols, rows, empty) {
  if (!rows.length)
    return h("p", { class: "empty" }, empty ?? t("Nothing here yet."));
  return h(
    "table",
    { class: "rows" },
    h("caption", { class: "sr" }, caption),
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        cols.map((c) => h("th", { scope: "col", class: c[2] }, c[0])),
      ),
    ),
    h(
      "tbody",
      {},
      rows.map((r) =>
        h(
          "tr",
          {},
          cols.map((c) =>
            h("td", { "data-l": c[0], class: c[2] }, h("span", {}, c[1](r))),
          ),
        ),
      ),
    ),
  );
}
export const link = (hash, text, cls) =>
  h("a", { href: `#${hash}`, class: cls }, text);
export const note = (kind, ...kids) =>
  h(
    "div",
    { class: `note ${kind}`, role: kind === "bad" ? "alert" : "status" },
    ...kids,
  );
export const more = (summary, ...kids) =>
  h(
    "details",
    {},
    h("summary", {}, summary),
    h("div", { class: "inside" }, ...kids),
  );

/* ------------------------------------------------------------ messages */

const PLAIN = {
  RELEASE_GATE_CLOSED:
    "Lending is switched off here, so this cannot be done. Nothing was changed.",
  BORROWER_NOT_VERIFIED:
    "Check this person's identity first, under Borrowers. Nothing was changed.",
  SMS_UNAVAILABLE:
    "Text messages are not switched on here, so codes cannot be sent. Please contact the lender.",
  UNAVAILABLE: "This part of the service is not switched on here yet.",
  STALE_VERSION:
    "This changed while you had it open. Reload the page and try again.",
  CONFLICT:
    "This changed while you had it open. Reload the page and try again.",
  EVIDENCE_NOT_CLEAN:
    "The file is stored but has not passed the security check yet, so it cannot be used as proof.",
};
export const errorText = (e) =>
  e instanceof ApiError
    ? t(PLAIN[e.code] ?? e.message)
    : t("Something went wrong on this page. Reload it and try again.");

let toastTimer;
export function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 6000);
}

/* ------------------------------------------------------------ dialogs */

export function dialog(heading, body, { onclose } = {}) {
  const d = h(
    "dialog",
    { "aria-labelledby": "dialog-title" },
    h("h2", { id: "dialog-title" }, heading),
    body,
  );
  d.addEventListener("close", () => {
    d.remove();
    onclose?.(d.returnValue);
  });
  document.body.append(d);
  d.showModal();
  return d;
}
/** Asks before anything that cannot simply be undone. Resolves true only when the person presses the confirming button. */
export const confirmBox = (heading, lines, yes) =>
  new Promise((resolve) => {
    const d = dialog(
      heading,
      h(
        "div",
        {},
        lines.map((l) => (l instanceof Node ? l : h("p", {}, l))),
        h(
          "div",
          { class: "actions" },
          h("button", { type: "button", onclick: () => d.close("yes") }, yes),
          h(
            "button",
            { type: "button", class: "plain", onclick: () => d.close("no") },
            t("Go back"),
          ),
        ),
      ),
      { onclose: (v) => resolve(v === "yes") },
    );
  });

/* ------------------------------------------------------------ forms */

/** Money accounts for a list. With more than one, nothing is preselected: a wrong account must never be the default. */
export const accountOptions = (accounts) => [
  ...(accounts.length > 1 ? [["", t("Choose an account")]] : []),
  ...accounts.map((a) => [a.id, a.label]),
];

/** The server's "min 10 characters" in words. */
const tooShort = (v) => {
  const n = /^(?:min|at least) (\d+) characters$/.exec(v)?.[1];
  return n && t("Write at least {n} characters", { n });
};

let formSeq = 0;

/**
 * fields: { name, label, type, hint, value, options, optional, ...attrs }
 *   type "money" gives integer cents above zero, "balance" gives cents that may be zero or negative, "file" gives a File, "check" a boolean; others give trimmed text.
 * `extra` is anything else to show above the buttons.
 * onsubmit(values, key): `key` stays the same until the server gives a definite answer, so pressing the button again after a
 * dropped connection can never do the thing twice.
 */
export function form({
  fields,
  submit,
  onsubmit,
  secondary,
  oninput,
  id,
  extra,
}) {
  const fid = id ?? `f${++formSeq}`;
  let key = newKey();
  const summary = h("div", {
    class: "note bad",
    role: "alert",
    hidden: true,
    tabindex: "-1",
  });
  const inputs = {};
  const errs = {};
  const rows = fields.map((f) => {
    const iid = `${fid}-${f.name}`;
    const {
      name,
      label,
      type = "text",
      hint,
      value,
      options,
      optional,
      ...rest
    } = f;
    const common = {
      id: iid,
      name,
      "aria-describedby": `${hint ? `${iid}-h ` : ""}${iid}-e`,
      ...rest,
    };
    let el;
    if (options)
      el = h(
        "select",
        common,
        options.map(([v, t]) =>
          h("option", { value: v, selected: v === value }, t),
        ),
      );
    else if (type === "textarea")
      el = h("textarea", { rows: 3, maxlength: 500, ...common, value });
    else if (type === "money" || type === "balance")
      el = h("input", {
        type: "text",
        // phone number pads often have no minus sign
        inputmode: type === "money" ? "decimal" : null,
        autocomplete: "off",
        ...common,
        value,
      });
    else if (type === "check") el = h("input", { type: "checkbox", ...common });
    else el = h("input", { type, ...common, value });
    inputs[name] = el;
    const err = (errs[name] = h("p", { class: "err", id: `${iid}-e` }));
    const lab = h(
      "label",
      { for: iid },
      label,
      optional && h("span", { class: "opt" }, t(" (optional)")),
    );
    const help = hint && h("p", { class: "hint", id: `${iid}-h` }, hint);
    if (type === "check")
      return h("div", { class: "field check" }, el, lab, err);
    return h(
      "div",
      { class: "field" },
      lab,
      help,
      type === "money" || type === "balance"
        ? h(
            "div",
            { class: "money" },
            h("span", { "aria-hidden": "true" }, "AUD $"),
            el,
          )
        : el,
      err,
    );
  });

  const read = () => {
    const out = {};
    const bad = {};
    for (const f of fields) {
      const el = inputs[f.name];
      if (f.type === "check") {
        out[f.name] = el.checked;
        if (!el.checked && !f.optional)
          bad[f.name] = t("Tick this box to continue");
        continue;
      }
      if (f.type === "file") {
        const file = el.files[0];
        if (file) {
          const pdf = !f.accept || f.accept.includes("pdf");
          out[f.name] = file;
          if (
            ![
              "image/png",
              "image/jpeg",
              "image/webp",
              pdf && "application/pdf",
            ].includes(file.type)
          )
            bad[f.name] = pdf
              ? t("Choose a photo (PNG, JPEG, WebP) or a PDF")
              : "Choose a picture (PNG, JPEG or WebP)";
          else if (file.size > 5 * 1024 * 1024)
            bad[f.name] = t("That file is larger than 5 MB");
        } else if (!f.optional) bad[f.name] = t("Choose a file");
        continue;
      }
      const v = f.type === "password" ? el.value : el.value.trim();
      if (!v) {
        if (!f.optional)
          bad[f.name] = t(f.options ? "Choose {field}" : "Enter {field}", {
            field: f.label.charAt(0).toLowerCase() + f.label.slice(1),
          });
        continue;
      }
      if (f.type === "money") {
        const c = parseMoney(v);
        if (c === null || c <= 0)
          bad[f.name] = t("Enter an amount like 250 or 250.50");
        else out[f.name] = c;
      } else if (f.type === "balance") {
        const c = signedCents(v);
        if (c === null) bad[f.name] = "Enter an amount like 250.50 or -20";
        else out[f.name] = c;
      } else if (f.minlength && v.length < f.minlength)
        bad[f.name] = t("Write at least {n} characters", { n: f.minlength });
      else out[f.name] = v;
    }
    return { out, bad };
  };
  const show = (bad, message) => {
    let first;
    for (const f of fields) {
      const m = bad[f.name];
      errs[f.name].textContent = m ?? "";
      if (m) {
        inputs[f.name].setAttribute("aria-invalid", "true");
        first ??= inputs[f.name];
      } else inputs[f.name].removeAttribute("aria-invalid");
    }
    summary.textContent = message ?? "";
    summary.hidden = !message;
    if (first) first.focus();
    else if (message) summary.focus();
  };

  const btn = h("button", { type: "submit" }, submit);
  const el = h(
    "form",
    { novalidate: true, id: fid },
    summary,
    rows,
    extra,
    h("div", { class: "actions" }, btn, secondary),
  );
  el.addEventListener("input", () => oninput?.(read().out));
  el.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (btn.disabled) return;
    const { out, bad } = read();
    if (Object.keys(bad).length) return show(bad);
    show({});
    btn.disabled = true;
    btn.textContent = t("Working…");
    try {
      await onsubmit(out, key);
      key = newKey();
    } catch (e) {
      if (e.code !== "UNCONFIRMED") key = newKey();
      if (!(e instanceof ApiError)) console.error(e);
      const known = {};
      for (const [k, v] of Object.entries(e.fields ?? {}))
        if (inputs[k])
          known[k] = /^(invalid|required|weak|future)$/.test(v)
            ? t(e.message)
            : tooShort(v) || t(v);
      show(known, errorText(e));
    } finally {
      btn.disabled = false;
      btn.textContent = submit;
    }
  });
  /** Carries on from the same form drawn in another language, also with a sending that was never confirmed. */
  el.takeOver = (old) => {
    key = old.pendingKey();
    for (const f of old.elements) {
      const mine = f.name && inputs[f.name];
      if (!mine) continue;
      if (f.type === "checkbox") mine.checked = f.checked;
      else if (f.type === "file") mine.files = f.files;
      else mine.value = f.value;
    }
    el.dispatchEvent(new Event("input"));
  };
  el.pendingKey = () => key;
  el.fill = (values) => {
    for (const [k, v] of Object.entries(values))
      if (inputs[k]) inputs[k].value = v;
  };
  return el;
}

/** A button that runs one action, with the same "press again safely" behaviour as a form. */
export function actionButton(text, run, cls) {
  let key = newKey();
  const b = h("button", { type: "button", class: cls }, text);
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await run(key);
      key = newKey();
    } catch (e) {
      if (e.code !== "UNCONFIRMED") key = newKey();
      if (!(e instanceof ApiError)) console.error(e);
      dialog(
        t("That did not go through"),
        h(
          "form",
          { method: "dialog" },
          h("p", { role: "alert" }, errorText(e)),
          h("div", { class: "actions" }, h("button", {}, t("OK"))),
        ),
      );
    } finally {
      b.disabled = false;
    }
  });
  return b;
}
