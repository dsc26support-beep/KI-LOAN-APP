import { download, get, today, upload } from "./api.js";
import { reload } from "./app.js";
import { actionButton, dialog, form, h, link, toast } from "./ui.js";

/* Pieces shared by the lender's screens. */

export const REASON = (label = "Reason", min = 10) => ({
  name: "reason",
  label,
  type: "textarea",
  minlength: min,
  hint: "Kept in the audit record",
});
export const FILE = {
  type: "file",
  accept: "image/png,image/jpeg,image/webp,application/pdf",
  hint: "PNG, JPEG, WebP or PDF, up to 5 MB",
};
export const accountsActive = async () =>
  (await get("/financial-accounts")).accounts.filter(
    (a) => a.status === "ACTIVE",
  );
export const monthStart = () => `${today().slice(0, 7)}-01`;

/** Uploads once per chosen file, so repeating a form after a lost connection does not store it twice. */
export function uploader() {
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
export function ask(heading, lines, spec, done) {
  const d = dialog(
    heading,
    h(
      "div",
      {},
      lines.filter(Boolean).map((l) => (l instanceof Node ? l : h("p", {}, l))),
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
  return d;
}
export const opener = (text, fn, cls = "plain") =>
  h("button", { type: "button", class: cls, onclick: fn }, text);

export const moneyNav = (here) =>
  h(
    "nav",
    { class: "tabs", "aria-label": "Money" },
    [
      ["money", "Accounts"],
      ["entries", "Income and costs"],
      ["statements", "Bank statements"],
      ["reports", "Reports"],
      ["months", "Month end"],
    ].map(([k, t]) => {
      const a = link(k, t);
      if (k === here) a.setAttribute("aria-current", "page");
      return a;
    }),
  );

export const exportButtons = (path, name) =>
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
