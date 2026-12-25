import { pageLanguage, t } from "./lang.js";

/*
 * The messages a lender may put in their own words. Only friendly text is here. Amounts, warnings, payment safety and agreements
 * are not, so they always say what the app does. The server keeps the same list of keys (wording.ts) and refuses any other.
 * `standard: null` means nothing is shown until the lender writes something.
 */
export const SLOTS = [
  {
    key: "welcome",
    label: "Welcome on the sign-in page",
    standard: null,
    where: "Anybody can see this, also without signing in.",
  },
  {
    key: "greeting",
    label: "Greeting on the borrower's home page",
    standard: "Mauri",
    where: "The borrower's first name comes after it.",
  },
  {
    key: "noLoan",
    label: "When a borrower has no loan",
    standard: "You have no loan at the moment.",
  },
  {
    key: "identity",
    label: "How to get their identity checked",
    standard: null,
    where:
      "For example what to bring, and where. Shown until you have checked them.",
  },
  {
    key: "overdue",
    label: "Help when a repayment is late",
    standard: "If you cannot pay, contact the lender and talk about it.",
    where: "The amount that is late is always shown before this.",
  },
  {
    key: "thanks",
    label: "After a borrower reports a payment",
    standard: "Sent. The lender will check it.",
  },
];

/** `words` is what the server sent: { welcomeEn, welcomeGil, … }, with only the ones the lender has written. */
export function own(words, key, language = pageLanguage()) {
  const { standard } = SLOTS.find((s) => s.key === key);
  const en = words?.[`${key}En`];
  const gil = words?.[`${key}Gil`];
  if (language !== "gil") return en ?? standard ?? "";
  return gil ?? (standard ? t(standard, null, "gil") : (en ?? ""));
}
