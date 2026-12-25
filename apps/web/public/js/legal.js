import { ApiError, get, post, today } from "./api.js";
import { go, reload } from "./app.js";
import { settingsNav } from "./business.js";
import { FILE } from "./kit.js";
import { costExample, termRows } from "./products.js";
import { blockedWords, reminderWords } from "./terms.js";
import {
  confirmBox,
  date,
  facts,
  form,
  h,
  link,
  more,
  note,
  section,
  stamp,
  status,
  table,
  title,
  toast,
} from "./ui.js";

/* Legal check: who checked the rates and fees, until when, and whether the public holidays are complete. Records only. */

const DOCUMENT = {
  ...FILE,
  maxMb: 25,
};

/** The fingerprint is worked out on this device. The document itself is never sent. */
async function fingerprint(file) {
  const d = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const checkStatus = (t) =>
  t.state === "APPROVED"
    ? t.endsSoon
      ? status("PENDING", "Approved, ends soon")
      : status("APPROVED")
    : t.state === "REJECTED"
      ? status("REJECTED", "Not approved")
      : t.state === "EXPIRED"
        ? status("OVERDUE", "Run out")
        : status("PENDING", "Not checked");

const listStatus = (y) =>
  y.state === "CONFIRMED"
    ? status("VERIFIED", "Confirmed")
    : y.state === "CHANGED"
      ? status("PENDING", "Changed, confirm again")
      : y.needed
        ? status("PENDING", "Not confirmed")
        : status("DRAFT", "Not needed yet");

const practiceNote = () =>
  note(
    "wait",
    h(
      "p",
      {},
      "This is a practice copy with made-up loans. You can try these pages, but nothing here changes what borrowers can do.",
    ),
  );

const MOST = 4;

/** For the Today page: dates that will stop new lending, or already have. Nothing at all when there is nothing to do. */
export function reminderNote({ practice, reminders }) {
  if (!reminders.length) return null;
  const left = reminders.length - MOST;
  return note(
    !practice && reminders.some((r) => r.stopped) ? "bad" : "wait",
    h("h2", {}, "Needs your attention"),
    h(
      "ul",
      {},
      reminders.slice(0, MOST).map((r) => {
        const [what, meaning] = reminderWords(r, date);
        return h(
          "li",
          {},
          h("strong", {}, what),
          " ",
          meaning,
          " ",
          r.kind === "HOLIDAYS"
            ? link("legal", `Confirm ${r.year}`)
            : link(`check-${r.versionId}`, `Record a check of ${r.name}`),
        );
      }),
    ),
    left > 0 && h("p", {}, link("legal", `See ${left} more`)),
    practice &&
      h("p", {}, "This is a practice copy, so nothing is really stopped."),
  );
}

export async function legalView() {
  const { practice, liveLending, terms, years } = await get("/legal");
  const wanted = years.filter((y) => y.needed);
  const newest = terms.filter((t) => t.newest);
  return [
    title("Legal check"),
    settingsNav("legal"),
    h(
      "p",
      {},
      "Real lending needs all three of these. The app only keeps the record; it cannot tell whether your rates and fees are legal.",
    ),
    practice && practiceNote(),
    facts([
      [
        "Rates and fees checked",
        newest.some((t) => t.state === "APPROVED")
          ? newest.every((t) => t.state === "APPROVED")
            ? status("VERIFIED", "Yes")
            : status("PENDING", "Some loan products")
          : status("PENDING", "Not yet"),
      ],
      [
        "Public holidays confirmed",
        wanted.every((y) => y.state === "CONFIRMED")
          ? status("VERIFIED", "Yes")
          : status("PENDING", "Not yet"),
      ],
      [
        "Real lending switched on",
        liveLending ? status("VERIFIED", "Yes") : status("DRAFT", "No"),
      ],
    ]),
    h(
      "p",
      { class: "hint" },
      "The switch for real lending is not in the app, so it cannot be pressed by mistake. It is set where the app is hosted.",
    ),
    section(
      "Rates and fees",
      table(
        "Legal checks",
        [
          ["Loan product", (t) => link(`check-${t.id}`, t.name)],
          [
            "Terms",
            (t) =>
              t.newest
                ? `Version ${t.termsVersion}`
                : `Version ${t.termsVersion}, still used by earlier loans`,
          ],
          ["Legal check", checkStatus],
          [
            "Good until",
            (t) =>
              t.state === "APPROVED" || t.state === "EXPIRED"
                ? date(t.expiryDate)
                : "–",
          ],
        ],
        terms,
        "No loan products yet. Add one first.",
      ),
    ),
    ...years.map(yearSection),
    h(
      "div",
      { class: "actions" },
      link("holidays", "Add a holiday", "button plain"),
    ),
  ];
}

function yearSection(y) {
  const n = y.holidays.length;
  return section(
    `Public holidays ${y.year}`,
    h("p", {}, listStatus(y)),
    y.state === "CONFIRMED" &&
      h(
        "p",
        { class: "hint" },
        `Confirmed ${stamp(y.confirmedAt)}. From: ${y.source}`,
      ),
    y.state === "CHANGED" &&
      h(
        "p",
        {},
        "A holiday was added after you confirmed this list, so it must be confirmed again.",
      ),
    !y.needed &&
      y.state !== "CONFIRMED" &&
      h("p", { class: "hint" }, `Needed from 1 December ${y.year - 1}.`),
    table(
      `Public holidays ${y.year}`,
      [
        ["Date", (x) => date(x.date)],
        ["Name", (x) => x.name],
      ],
      y.holidays,
      `No holidays entered for ${y.year}. Add them all, then confirm the list here.`,
    ),
    n > 0 &&
      y.state !== "CONFIRMED" &&
      form({
        id: `confirm-${y.year}`,
        fields: [
          {
            name: "source",
            label: "Where the list comes from",
            minlength: 5,
            maxlength: 200,
            hint: "For example: the government's notice of public holidays, and its date",
          },
          {
            name: "all",
            label: `The list above is complete for ${y.year}`,
            type: "check",
          },
        ],
        submit: `Confirm ${y.year}`,
        onsubmit: async (v, key) => {
          await post(
            "/holidays/confirm",
            { year: y.year, count: n, source: v.source },
            key,
          );
          toast(`Holidays of ${y.year} confirmed`);
          reload();
        },
      }),
  );
}

export async function checkView(id) {
  const t = await get(`/legal/${id}`);
  const others = blockedWords(t.blockedBy);
  return [
    title(t.name),
    t.practice && practiceNote(),
    facts([
      ["Legal check", checkStatus(t)],
      t.state === "APPROVED" && ["Good until", date(t.expiryDate)],
      ["Terms", `Version ${t.termsVersion}`],
      ...termRows(t),
    ]),
    h("p", { class: "hint" }, costExample(t, t.minCents)),
    !t.newest &&
      note(
        "wait",
        h(
          "p",
          {},
          "These are earlier terms. New applications use the newest ones, which need their own check.",
        ),
      ),
    others.length > 0 &&
      note(
        "wait",
        h("p", {}, "Still in the way of real lending on these terms:"),
        h(
          "ul",
          {},
          others.map((x) => h("li", {}, x)),
        ),
      ),
    h(
      "div",
      { class: "actions" },
      link(`product-${t.productId}`, "Open the loan product", "button plain"),
      link("legal", "Back to legal check", "button plain"),
    ),
    section("Record a legal check", reviewForm(t)),
    t.reviews.length > 0 &&
      section("Checks on record", t.reviews.map(reviewCard)),
  ];
}

const reviewCard = (r, i) =>
  h(
    "div",
    { class: "card" },
    facts([
      [
        "Result",
        r.decision === "APPROVED"
          ? status("APPROVED")
          : status("REJECTED", "Not approved"),
      ],
      ["Counts now", i === 0 ? "Yes, the newest" : "No, replaced"],
      [
        "Checked by",
        r.reviewerRole ? `${r.reviewer}, ${r.reviewerRole}` : r.reviewer,
      ],
      ["Law of", r.jurisdiction],
      ["Checked on", date(r.reviewDate)],
      r.decision === "APPROVED" && ["Good until", date(r.expiryDate)],
      r.notes && ["Notes", h("span", { class: "lines" }, r.notes)],
      ["Document", r.evidenceName ?? "–"],
      ["Recorded", stamp(r.recordedAt)],
    ]),
    more(
      "Is a file this document?",
      h(
        "p",
        {},
        "Choose a file to see whether it is exactly the one that was recorded. It stays on this device.",
      ),
      form({
        id: `same-${i + 1}`,
        fields: [{ name: "file", label: "File", ...DOCUMENT }],
        submit: "Compare",
        onsubmit: async (v) => {
          if ((await fingerprint(v.file)) !== r.evidenceSha256) {
            const m = "This is a different file, or it was changed";
            throw new ApiError(422, "VALIDATION", m, { file: m });
          }
          toast("Yes, this is exactly the recorded document");
        },
      }),
      h("p", { class: "hint" }, "Fingerprint (SHA-256)"),
      h("p", { class: "code" }, r.evidenceSha256),
    ),
  );

function reviewForm(t) {
  return form({
    id: "check",
    fields: [
      {
        name: "decision",
        label: "Result",
        options: [
          ["", "Choose the result"],
          ["APPROVED", "Approved: these terms may be used"],
          ["REJECTED", "Not approved, or approval taken back"],
        ],
      },
      {
        name: "reviewer",
        label: "Who checked",
        minlength: 3,
        maxlength: 100,
        hint: "Full name of the lawyer or other qualified person",
      },
      {
        name: "reviewerRole",
        label: "Their job and where they work",
        minlength: 3,
        maxlength: 150,
      },
      {
        name: "jurisdiction",
        label: "Country whose law was checked",
        value: "Kiribati",
        maxlength: 60,
      },
      {
        name: "reviewDate",
        label: "Date of the check",
        type: "date",
        max: today(),
      },
      {
        name: "expiryDate",
        label: "Good until",
        type: "date",
        optional: true,
        hint: "Needed when approved: the last day the reviewer stands by it, at most 2 years after the check",
      },
      {
        name: "file",
        label: "Signed document",
        ...DOCUMENT,
        hint: "Photo or PDF, up to 25 MB. It is not sent or stored: the app keeps only its name and a fingerprint that proves which file it was. Keep the document safe yourself",
      },
      {
        name: "notes",
        label: "Notes",
        type: "textarea",
        maxlength: 500,
        optional: true,
        hint: "For example: conditions the reviewer set",
      },
      {
        name: "independent",
        label:
          "A qualified person, not me, checked the terms shown on this page",
        type: "check",
      },
    ],
    submit: "Record this check",
    onsubmit: async ({ file, ...v }, key) => {
      const yes = v.decision === "APPROVED";
      if (yes && !v.expiryDate) {
        const m = "Enter the last day this approval is good for";
        throw new ApiError(422, "VALIDATION", m, { expiryDate: m });
      }
      const evidenceSha256 = await fingerprint(file);
      const sure = await confirmBox(
        yes ? "Record this approval?" : "Record that this is not approved?",
        [
          facts([
            ["Loan product", `${t.name}, version ${t.termsVersion}`],
            ["Checked by", v.reviewer],
            ["Checked on", date(v.reviewDate)],
            yes && ["Good until", date(v.expiryDate)],
          ]),
          t.practice
            ? "This is a practice copy, so borrowers see no difference."
            : yes
              ? t.offered && t.newest
                ? "This loan is already on offer, so borrowers can apply as soon as nothing else is in the way."
                : "Borrowers see the loan only after you offer it."
              : "Applications, new money and new charges on these terms stop at once. Payments can still be recorded.",
          "A record cannot be changed or removed. You can add a newer one.",
        ],
        yes ? "Record approval" : "Record it",
      );
      if (!sure) return;
      await post(
        `/legal/${t.id}/reviews`,
        {
          ...v,
          evidenceName: file.name.slice(0, 200),
          evidenceSha256,
          termsSha256: t.termsSha256,
        },
        key,
      );
      toast("Recorded");
      go(`check-${t.id}`);
    },
  });
}
