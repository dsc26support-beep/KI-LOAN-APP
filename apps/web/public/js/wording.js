import { get, post } from "./api.js";
import { reload } from "./app.js";
import { refreshBusiness, settingsNav } from "./business.js";
import { t } from "./lang.js";
import { SLOTS } from "./own.js";
import { form, h, more, note, title, toast } from "./ui.js";

/** One box: the lender's words for one message in one language. */
function box(slot, language, words) {
  const kiribati = language === "gil";
  const name = `${slot.key}${kiribati ? "Gil" : "En"}`;
  const standard = slot.standard && t(slot.standard, null, language);
  const empty = standard
    ? `If empty: “${standard}”`
    : kiribati
      ? "If empty: your English words"
      : "If empty: nothing is shown";
  return {
    name,
    label: `${slot.label} (${kiribati ? "Kiribati" : "English"})`,
    type: "textarea",
    rows: 2,
    maxlength: 200,
    optional: true,
    value: words[name] ?? "",
    hint: [!kiribati && slot.where, empty].filter(Boolean).join(" "),
  };
}

/** Settings > Wording: the lender's own words, in English and Kiribati. */
export async function wordingView() {
  // always the newest, so an old tab cannot put back old words
  const b = await get("/business-profile");
  return [
    title("Wording"),
    settingsNav("wording"),
    h(
      "p",
      {},
      "Put these messages in your own words. Leave a box empty to use the standard words.",
    ),
    !b.kiribati &&
      note(
        "wait",
        h(
          "p",
          {},
          "Borrowers cannot choose Kiribati in this copy of the app until a fluent speaker has checked the standard translation. You can already write your own Kiribati words here.",
        ),
      ),
    more(
      "What cannot be changed",
      h(
        "p",
        {},
        "Loan agreements, amounts, interest and fees, warnings about late or wrong payments, and the advice on paying safely. They must always match what the app does and what was signed.",
      ),
      h(
        "p",
        {},
        "Phone numbers and account numbers go under Your business, where borrowers can see how long the payment instructions have been the same.",
      ),
    ),
    form({
      id: "wording",
      fields: SLOTS.flatMap((s) => [
        box(s, "en", b.words),
        box(s, "gil", b.words),
      ]),
      submit: "Save",
      onsubmit: async (v, key) => {
        await post(
          "/business-profile/wording",
          { ...v, expectedVersion: b.wordsVersion },
          key,
        );
        await refreshBusiness();
        toast("Saved. Borrowers see it the next time they open the app.");
        reload();
      },
    }),
  ];
}
