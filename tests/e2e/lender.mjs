/*
 * Browser walk through the lender's less common work, against its own fresh local demo (npm run demo, then npm run e2e:lender):
 * holidays, declining, fees, refunds, default to debt release, accounts, bank statements and year end. Fake data only.
 */
import { join } from "node:path";
import {
  borrower,
  check,
  creds,
  finish,
  inspect,
  main,
  open,
  owner,
  png,
  root,
  sendAndWait,
  totp,
  settle,
  shots,
  visit,
} from "./kit.mjs";

const o = await open(1280);
await owner(o);
o.setDefaultTimeout(8000);
process.on("uncaughtException", async (e) => {
  console.log(String(e.stack).slice(0, 600));
  console.log(await o.locator("dialog, #main").allInnerTexts());
  process.exit(1);
});

const seen = (re) =>
  o.waitForFunction(
    ([s, f]) =>
      new RegExp(s, f).test(document.querySelector("#main").innerText),
    [re.source, re.flags],
  );
/** Presses a loan action, opening "More actions" when it is in there. */
async function act(text) {
  const b = o.locator("#main button", { hasText: new RegExp(`^${text}$`) });
  if (!(await b.first().isVisible()))
    await o.click("summary:text('More actions')");
  await b.first().click();
}
/** Fills a dialog, looks at it, sends it and waits until it has closed. */
async function dialog(id, values = {}, { fails } = {}) {
  await o.waitForSelector(`#${id}`);
  for (const [k, v] of Object.entries(values)) {
    const f = o.locator(`#${id}-${k}`);
    if (v === true) await f.check();
    else if (v === png) await f.setInputFiles(png);
    else if ((await f.evaluate((e) => e.tagName)) === "SELECT")
      await f.selectOption(v);
    else await f.fill(v);
  }
  if (!fails) await inspect(o, `lx-${id}`);
  await sendAndWait(o, id);
  if (fails)
    return check(
      fails.test(await o.locator(`#${id}`).innerText()),
      `${id}: ${fails}`,
    );
  await o.waitForSelector(`#${id}`, { state: "detached" });
  await settle(o);
}
const openLoan = async (name) => {
  await visit(o, "loans", "lx-loans");
  await o.click(`#main tr:has-text("${name}") a[href^="#loan-"]`);
  await settle(o);
};
const why = "Demo reason written in full";

/* ---------------------------------------------------- holidays */
await visit(o, "holidays", "lx-holidays");
await o.fill("#holiday-date", "2027-01-01");
await o.fill("#holiday-name", "Sample holiday");
await sendAndWait(o, "holiday");
await o.click("dialog button:text('Add it')");
await seen(/1 Jan 2027/);
check(true, "holiday listed");

/* ---------------------------------------------------- declining */
await visit(o, "applications", "lx-applications");
await o.click('#main tr:has-text("Rui") a[href^="#application-"]');
await settle(o);
await inspect(o, "lx-application");
await o.click("button:text-is('Decline application')");
await dialog("decline", { reason: "short" }, { fails: /at least 10/ });
await dialog("decline", { reason: "Repayments are too high for now" });
await seen(/Not accepted/);
check(
  !(await o.locator("#approve").count()),
  "a declined application cannot be approved",
);
const rui = await open();
await borrower(rui, 4);
check(
  /Apply for a loan/.test(await main(rui)),
  "a declined borrower can apply again",
);
await rui.click('a[href^="#application-"]');
await settle(rui);
await inspect(rui, "lx-b-declined");
check(
  /decided not to offer/.test(await main(rui)),
  "the borrower sees the outcome",
);
check(
  !/too high/.test(await main(rui)),
  "the borrower does not see the private reason",
);
check(
  !rui.problems.length,
  "declined borrower: no errors",
  rui.problems.join(),
);

/* ---------------------------------------------------- the lender's own repayment dates and amounts */
const ahead = (n) =>
  new Date(Date.now() + 432e5 + n * 864e5).toISOString().slice(0, 10);
const nextDay = (from, weekday) => {
  let n = from;
  while (new Date(`${ahead(n)}T00:00:00Z`).getUTCDay() !== weekday) n++;
  return ahead(n);
};
const plan = () => o.locator("#plan").innerText();
const parts = () => o.locator("#plan fieldset").count();
const saved = () =>
  o.locator("#main table:has-text('Principal due') tbody tr").allInnerTexts();

await openLoan("Ioane");
await act("Change dates or amounts");
await o.waitForSelector("#plan");
await sendAndWait(o, "plan");
check(
  /already passed/.test(await plan()) &&
    /Check the marked boxes/.test(await plan()),
  "missed dates have to be changed before saving",
);
check(
  await o.evaluate(() => document.activeElement.id === "plan-date-1"),
  "the first marked box is ready to type in",
);
await o.click("dialog >> text=Cancel");

await openLoan("Tebora");
const before = await saved();
await act("Replace the schedule");
await o.fill("#schedule-count", "3");
await o.fill("#schedule-firstNominalDate", nextDay(3, 1));
await o.click("text=Choose my own dates and amounts");
await o.waitForSelector("#plan");
check((await parts()) === 3, "starts from the numbers already typed");
check(/Adds up to/.test(await plan()), "and they add up");
await o.fill("#plan-date-1", nextDay(3, 0));
check(/is a Sunday/.test(await plan()), "a Sunday is pointed out");
await o.setViewportSize({ width: 360, height: 740 });
await inspect(o, "lx-plan-phone");
await o.setViewportSize({ width: 1280, height: 900 });
await o.click("dialog >> text=/^Move to Monday/");
check(!/is a Sunday/.test(await plan()), "one press moves it to Monday");
await o.fill("#plan-date-2", "2027-01-01");
check(
  /is Sample holiday/.test(await plan()),
  "a holiday the lender entered is named",
);
await o.fill("#plan-date-2", nextDay(40, 3));
await o.fill("#plan-amount-1", "100");
await o.fill("#plan-amount-2", "50.5");
await o.fill("#plan-amount-3", "5000");
check(/more than the/.test(await plan()), "too much is shown");
await o.fill("#plan-amount-3", "abc");
await o.click("dialog >> text=Add a repayment");
check(
  (await parts()) === 4 && (await o.inputValue("#plan-amount-3")) === "abc",
  "adding a row keeps what was typed",
);
await sendAndWait(o, "plan");
check(
  /Enter an amount like/.test(await plan()),
  "an unreadable amount is marked",
);
await o.click("[aria-label='Remove repayment 3']");
check((await parts()) === 3, "a row can be removed");
await o.fill("#plan-date-3", nextDay(75, 5));
await o.fill("#plan-amount-3", "1");
await sendAndWait(o, "plan");
check(
  /must add up to exactly/.test(await plan()),
  "a total that is short is refused",
);
check(/still to place/.test(await plan()), "what is missing is shown");
await o.click("dialog >> text=Put the difference on the last repayment");
check(/Adds up to/.test(await plan()), "one press completes the total");
await inspect(o, "lx-plan");
await sendAndWait(o, "plan");
await o.waitForSelector("#plan", { state: "detached" });
await settle(o);
const after = await saved();
check(
  after.length === 3 &&
    /\$100\.00/.test(after[0]) &&
    /\$50\.50/.test(after[1]) &&
    after.join() !== before.join(),
  "the loan shows the new schedule",
  after.join(" / "),
);
await inspect(o, "lx-plan-saved");

// change one amount later: the plan opens with what is in use
await act("Change dates or amounts");
await o.waitForSelector("#plan");
check(
  (await parts()) === 3 && (await o.inputValue("#plan-amount-2")) === "50.50",
  "changing it starts from the schedule in use",
);
await o.click("dialog >> text=Cancel");

const teb = await open(360);
await borrower(teb, 0);
await teb.click('a[href^="#loan-"]');
await settle(teb);
await inspect(teb, "lx-b-plan");
check(/\$50\.50/.test(await main(teb)), "the borrower sees the new schedule");
check(!teb.problems.length, "borrower: no script errors", teb.problems.join());

/* ---------------------------------------------------- holding and paying back an overpayment */
await openLoan("Tebora");
await act("Record a payment");
await dialog("payment", {
  amountCents: "1500",
  accountId: { label: "Demo bank account" },
  provider: "Demo bank",
  reference: `LX-OVER-${Date.now()}`,
  method: "BANK_STATEMENT",
});
await seen(/Held for borrower/);
await act("Pay back money held");
await dialog("refund", {
  accountId: { label: "Demo bank account" },
  provider: "Demo bank",
  reference: `LX-BACK-${Date.now()}`,
  evidence: png,
});
check(!/Held for borrower/.test(await main(o)), "refund clears the money held");
await act("Remove the schedule");
await dialog("unschedule", { reason: why });
check(!/Repayment schedule/.test(await main(o)), "schedule removed");

/* ---------------------------------------------------- fees, default, write-off, recovery, release */
await openLoan("Ioane");
await act("Charge a fee");
await dialog("fee", { reason: why });
await seen(/Fees\s+\$10\.00/);
await act("Cancel unpaid fees");
await dialog("waive", { amountCents: "4", reason: why });
await seen(/Fees\s+\$6\.00/);
check(true, "fee charged and partly cancelled");
await act("Declare a default");
await dialog(
  "default",
  { basis: "OWNER_DETERMINATION", reason: "not long enough" },
  { fails: /at least 20/ },
);
await dialog("default", { basis: "OVERDUE_INSTALMENT", reason: why });
await seen(/Default declared/);
await inspect(o, "lx-loan-default");
await act("Withdraw the default");
await dialog("undefault", { reason: why });
check(
  await o.locator("button:text-is('Declare a default')").count(),
  "default withdrawn",
);
await act("Declare a default");
await dialog("default", { basis: "OVERDUE_INSTALMENT", reason: why });
await act("Start recovery");
await dialog("recovery", { reason: why });
await seen(/In recovery/);
await act("Write off");
await dialog(
  "writeoff",
  { reason: why, sure: true },
  { fails: /payment claim is still unresolved/ },
);
await o.click("dialog button:text('Cancel')");
// the borrower never answered the correction request, so close it
await visit(o, "claims", "lx-claims");
await o.click("tr:has-text('Ioane') button:text('Reject')");
await dialog("reject", { reason: "No answer to the correction request" });
await openLoan("Ioane");
await act("Write off");
const warning = await o.locator("dialog").innerText();
const promised = warning.match(/(\$[\d.,]+) becomes a loss/)[1];
check(/of interest has built up/.test(warning), "unrecorded interest is named");
await dialog("writeoff", { reason: why, sure: true });
await seen(/Still owed/);
check(
  (await main(o)).match(/Still owed\s+(\S+)/)[1] === promised,
  "the amount written off is the amount the lender agreed to",
  promised,
);
await inspect(o, "lx-loan-writtenoff");
await act("Record money recovered");
await dialog("recovered", {
  amountCents: "50",
  accountId: { label: "Demo bank account" },
  provider: "Demo bank",
  reference: `LX-REC-${Date.now()}`,
  evidence: png,
});
await seen(/Recovered since\s+\$50\.00/);
check(true, "recovery recorded");
await act("Release the debt");
await dialog("release", { reason: why, sure: true });
await seen(/Released, no longer owed/);
await inspect(o, "lx-loan-released");
check(
  !(await o.locator("button:text('Release the debt')").count()),
  "release is final",
);

/* ---------------------------------------------------- accounts */
await visit(o, "money", "lx-money");
await o.click("summary:text('Add an account')");
await o.fill("#account-new-label", "Spare wallet");
await o.selectOption("#account-new-accountType", "MOBILE");
await sendAndWait(o, "account-new");
await seen(/Spare wallet/);
await o.click("tr:has-text('Spare wallet') button:text('Rename')");
await dialog("account-rename", { label: "Old wallet" });
await seen(/Old wallet/);
await o.click("tr:has-text('Demo bank') button:text('Close')");
await dialog("account-close", { reason: why }, { fails: /zero|balance/i });
await o.click("dialog button:text('Cancel')");
await o.click("tr:has-text('Old wallet') button:text('Close')");
await dialog("account-close", { reason: why });
check(
  /Closed/.test(await o.locator("tr:has-text('Old wallet')").innerText()),
  "account renamed and closed",
);

/* ---------------------------------------------------- bank statements */
await visit(o, "statements", "lx-statements");
await o.click('#main a[href^="#statement-"]');
await settle(o);
await inspect(o, "lx-statement");
check(
  /1 of 7 lines/.test(await main(o)),
  "the sample statement has one line to match",
);
await o.click("button:text-is('Match')");
await dialog("book", { kind: "EXPENSE" });
await seen(/Every line is matched/);
await o.click("text=Mark as finished");
await seen(/Finished/);
await inspect(o, "lx-statement-finished");
const dl = o.waitForEvent("download");
await o.click("text=Download CSV");
check(
  (await dl).suggestedFilename() === "bank-statement.csv",
  "statement downloads",
);
await o.click("text=Open it again");
await dialog("reopen", { reason: why });
await o.click("tr:has-text('Shop') button:text('Undo match')");
await dialog("unmatch", { reason: why });
await o.click("button:text-is('Match')");
await o.click("text=It is already in my books");
await dialog("match");
await seen(/Every line is matched/);
await o.click("text=Mark as finished");
await seen(/Finished/);
check(true, "undo, match by hand and finish again");

await visit(o, "statements", "lx-statements");
await o.click("summary:text('Add a statement')");
await o.selectOption("#import-accountId", { label: "Demo mobile wallet" });
await o.waitForFunction(
  () => document.querySelector("#import-openingCents").value,
);
const [start, opening] = await o.evaluate(() =>
  ["periodStart", "openingCents"].map(
    (k) => document.querySelector(`#import-${k}`).value,
  ),
);
check(
  opening === "1460.50",
  "the next statement starts at the last balance",
  opening,
);
const day = (ago) =>
  new Date(Date.now() + 432e5 - ago * 864e5).toISOString().slice(0, 10);
check(start === day(9), "and on the next day", start);
await o.fill("#import-periodEnd", day(0));
await o.fill(
  "#import-lines",
  `${day(5)}, Received, 350.00\n${day(0)}, Wallet charge, -1,50`,
);
await o.fill("#import-closingCents", "1809.50");
await sendAndWait(o, "import");
check(
  /Line 2/.test(await o.locator("#import-lines-e").innerText()),
  "an unclear line is named",
);
await o.fill(
  "#import-lines",
  `${day(5)}, Received, 350.00\n${day(0)}, Wallet charge, -1.50`,
);
await sendAndWait(o, "import");
check(
  /\$1,809\.00/.test(await o.locator("#import-closingCents-e").innerText()),
  "a wrong total is explained",
);
await inspect(o, "lx-import");
await o.fill("#import-closingCents", "1809.00");
await sendAndWait(o, "import");
await o.waitForSelector("dialog button:text-is('Import')");
if (shots) await o.screenshot({ path: join(shots, "lx-import-confirm.png") });
await o.click("dialog button:text-is('Import')");
await o.waitForFunction(() => location.hash.startsWith("#statement-"));
await settle(o);
await o.click("text=Match automatically");
await seen(/1 of 2 lines/);
check(true, "import and automatic matching");
await inspect(o, "lx-statement-new");
const statement = await o.evaluate(() => location.hash.slice(1));

/* ---------------------------------------------------- year end */
await visit(o, "months", "lx-months");
await o.click('#main a[href^="#year-"]');
await settle(o);
await inspect(o, "lx-year");
const year = await o.evaluate(() => location.hash.slice(6));
check(
  /Not ready to close yet/.test(await main(o)),
  "an unfinished year cannot be closed",
);
check(!(await o.locator("#year-close").count()), "and offers no button");
// this year is not over, so show the ready screen from an altered answer and catch the request instead of sending it
let closed = null;
await o.route(`**/api/v1/year-end/${year}`, async (r) => {
  const res = await r.fetch();
  const j = await res.json();
  j.data.checks = {
    yearFinished: true,
    earlierYearsNotClosed: [],
    monthsNotLocked: [],
    trialBalanced: true,
    canClose: true,
  };
  await r.fulfill({ response: res, json: j });
});
await o.route(`**/api/v1/year-end/${year}/close`, async (r) => {
  closed = r.request().method();
  await r.fulfill({ json: { data: {}, meta: {} } });
});
await visit(o, "months", "lx-months");
await visit(o, `year-${year}`, "lx-year-ready");
await sendAndWait(o, "year-close");
check(closed === null, "a year cannot be closed without the tick");
await o.check("#year-close-agreed");
await sendAndWait(o, "year-close");
check(closed === "POST", "closing sends the request");
await o.unrouteAll();

/* ---------------------------------------------------- the lender's own name, logo and colour */
await o.click("#user >> text=Settings");
await settle(o);
await inspect(o, "lx-business");
const barColour = (page) =>
  page.evaluate(
    () => getComputedStyle(document.getElementById("top")).backgroundColor,
  );
const standard = await barColour(o);
await o.fill("#business-name", "Te Mwane Lending");
await o.fill("#business-colour", "#ffd84d"); // far too light for white words
check(
  /Te Mwane Lending/.test(await o.locator(".sample").innerText()),
  "the sample follows what is typed",
);
check((await barColour(o)) === standard, "nothing changes before saving");
await o.setInputFiles("#business-logo", join(root, "tests/e2e/kit.mjs"));
await sendAndWait(o, "business");
check(
  /Choose a picture/.test(await o.locator("#business-logo-e").textContent()),
  "a file that is not a picture is refused",
);
await o.setInputFiles(
  "#business-logo",
  join(root, "apps/web/public/icon-512.png"),
);
await o.waitForSelector(".sample img[src^='blob:']");
await inspect(o, "lx-business-filled");
await o.fill("#business-payHow", "Sample Bank, account ending 7777");
await sendAndWait(o, "business");
await o.waitForSelector("dialog >> text=Change how borrowers pay you?");
await inspect(o, "lx-business-confirm");
await o.click("dialog >> text=Go back");
await o.waitForSelector("dialog", { state: "detached" });
check((await barColour(o)) === standard, "going back saves nothing");
await sendAndWait(o, "business");
await o.click("dialog >> text=Yes, change it");
await o.waitForSelector("#brand-name:text-is('Te Mwane Lending')");
await settle(o);
await o.waitForFunction(
  () => document.querySelector("#brand img")?.naturalWidth === 256,
);
check((await barColour(o)) !== standard, "the top bar has the new colour");
check(
  /· Te Mwane Lending$/.test(await o.title()),
  "the window title has the name",
  await o.title(),
);
await inspect(o, "lx-business-saved");
// a second page still open on the old details cannot save over them
await o.route("**/api/v1/business-profile", async (r) => {
  if (r.request().method() !== "GET") return r.continue();
  const res = await r.fetch();
  const j = await res.json();
  j.data.version--;
  await r.fulfill({ response: res, json: j });
});
await visit(o, "home", "lx-home-own-look");
await visit(o, "business", "lx-business-old");
await sendAndWait(o, "business");
await o.waitForSelector("#business .note.bad:not([hidden])");
check(
  /changed while you had it open/.test(
    await o.locator("#business .note.bad").innerText(),
  ),
  "old details cannot overwrite newer ones",
);
await o.unrouteAll();

const own = await open(360);
await own.waitForSelector("#brand-name:text-is('Te Mwane Lending')");
await own.waitForSelector("text=Contact Te Mwane Lending");
await inspect(own, "lx-signin-own-look");
check(
  !/7777/.test(await main(own)),
  "payment instructions are not shown before signing in",
);
check(
  !own.problems.length,
  "signed out: no script errors",
  own.problems.join(),
);
// the borrower from above is still signed in; signing in again would need a second text within a minute
await teb.reload();
await settle(teb);
await visit(teb, "pay", "lx-pay-own-look");
check(
  /account ending 7777/.test(await main(teb)),
  "the borrower sees how to pay",
);
await visit(teb, "account", "lx-account-own-look");
await teb.emulateMedia({ colorScheme: "dark" });
await visit(teb, "pay", "lx-pay-own-look-dark");
check(!teb.problems.length, "own look: no script errors", teb.problems.join());
const icon = await own.evaluate(async () => {
  const link = document.querySelector("link[rel=manifest]").href;
  return (await fetch(link)).json();
});
check(
  icon.name === "Te Mwane Lending" && /logo/.test(icon.icons[0].src),
  "a home screen copy carries the name and logo",
);

/* ---------------------------------------------------- loan products */
await visit(o, "products", "lx-products");
check(/Sample short loan/.test(await main(o)), "the product in use is listed");
await o.click("text=Add a loan product");
await o.waitForSelector("#product");
await settle(o);
await inspect(o, "lx-product-new");
await sendAndWait(o, "product");
check(
  /Enter name/.test(await o.locator("#product-name-e").textContent()),
  "an empty product is refused",
);
await o.fill("#product-name", "School fees loan");
await o.fill("#product-minCents", "50");
await o.fill("#product-maxCents", "20");
await o.fill("#product-adminFeeCents", "5");
await o.fill("#rate-bps-1", "abc");
await sendAndWait(o, "product");
check(
  /Enter a rate like/.test(await o.locator("#rate-bps-e-1").textContent()),
  "a rate that is not a number is explained",
);
await o.fill("#rate-bps-1", "4");
await o.click("text=Add another rate");
await o.fill("#rate-bps-2", "2.5");
await inspect(o, "lx-product-rates");
await sendAndWait(o, "product");
check(
  /cannot be less/.test(await o.locator("#product-maxCents-e").textContent()),
  "limits the wrong way round are explained",
);
await o.fill("#product-maxCents", "400");
await sendAndWait(o, "product");
await o.waitForSelector("dialog >> text=Add it");
await inspect(o, "lx-product-confirm");
check(
  /owing for 4 fortnights, the interest is \$6\.50/.test(
    await o.locator("dialog").innerText(),
  ),
  "the example cost is right",
  await o.locator("dialog").innerText(),
);
await o.click("dialog >> text=Add it");
await o.waitForFunction(() => location.hash.startsWith("#product-"));
await o.waitForSelector("text=Offer to borrowers");
await settle(o);
await inspect(o, "lx-product-draft");
const productHash = await o.evaluate(() => location.hash.slice(1));
await visit(teb, "apply", "lx-apply-before");
check(
  !/School fees loan/.test(await main(teb)),
  "a product that is not offered is hidden from borrowers",
);
await o.click("text=Offer to borrowers");
await o.waitForSelector("text=Stop offering");
await settle(o);
await visit(teb, "home");
await visit(teb, "apply", "lx-apply-two");
const second = await teb
  .locator("#apply-productVersionId option", { hasText: "School fees loan" })
  .getAttribute("value");
await teb.selectOption("#apply-productVersionId", second);
await teb.fill("#apply-requestedCents", "100");
check(
  /4% each fortnight/.test(await main(teb)) &&
    /\$100\.00 is owing for 4 fortnights, the interest is \$13\.00/.test(
      await main(teb),
    ),
  "the terms follow the chosen loan type and amount",
  await main(teb),
);
await sendAndWait(teb, "apply");
await teb.waitForFunction(() => location.hash.startsWith("#application-"));
await settle(teb);

// new terms: the draft on the old ones cannot be sent any more
await o.fill("#rate-bps-1", "3");
await sendAndWait(o, "product");
await o.waitForSelector("dialog >> text=Save changes");
await inspect(o, "lx-product-change");
await o.click("dialog >> text=Save changes");
await o.waitForFunction(() =>
  /3% each fortnight/.test(document.querySelector("#main .facts").innerText),
);
await settle(o);
await o.click("text=Earlier terms");
check(
  (await o.locator("details table tbody tr").count()) === 2,
  "the earlier terms are kept",
);
await inspect(o, "lx-product-changed");
await teb.reload();
await settle(teb);
await inspect(teb, "lx-application-old-terms");
check(
  /has changed this loan type/.test(await main(teb)) &&
    /4% each fortnight/.test(await main(teb)) &&
    !(await teb.locator("text=Submit application").count()),
  "an unsent application on old terms says so and cannot be sent",
  await main(teb),
);
await o.click("button:text-is('Stop offering')");
await o.waitForSelector("dialog");
await o.click("dialog button:text-is('Stop offering')");
await o.waitForSelector("text=Offer to borrowers");
await settle(o);

/* ---------------------------------------------------- legal check */
await visit(o, "legal", "lx-legal");
check(
  /practice copy/.test(await main(o)) && /switched on\s+No/.test(await main(o)),
  "the legal page says this is a practice copy and real lending is off",
  await main(o),
);
await sendAndWait(o, "confirm-2027");
check(
  /Tick this box/.test(await o.locator("#confirm-2027-all-e").textContent()),
  "holidays are not confirmed without the tick",
);
await o.fill("#confirm-2027-source", "Sample government notice");
await o.check("#confirm-2027-all");
await sendAndWait(o, "confirm-2027");
await o.waitForSelector("#confirm-2027", { state: "detached" });
await settle(o);
await inspect(o, "lx-legal-confirmed");
check(
  /From: Sample government notice/.test(await main(o)),
  "the confirmed list says where it came from",
);
await o.click("#main td a:text-is('School fees loan')");
await o.waitForSelector("#check");
await settle(o);
await inspect(o, "lx-check");
const checkHash = await o.evaluate(() => location.hash.slice(1));
await o.selectOption("#check-decision", "APPROVED");
await o.fill("#check-reviewer", "Fake Reviewer");
await o.fill("#check-reviewerRole", "Lawyer, Sample Law Office");
await o.fill("#check-reviewDate", ahead(-3));
await o.setInputFiles("#check-file", png);
await o.fill("#check-notes", "Sample condition");
await sendAndWait(o, "check");
check(
  /Tick this box/.test(await o.locator("#check-independent-e").textContent()),
  "the lender must say that somebody else checked",
);
await o.check("#check-independent");
await sendAndWait(o, "check");
check(
  /last day/.test(await o.locator("#check-expiryDate-e").textContent()),
  "an approval needs a last day",
);
await o.fill("#check-expiryDate", ahead(1000));
await sendAndWait(o, "check");
await o.click("dialog button:text-is('Record approval')");
await o.waitForFunction(() =>
  /2 years/.test(document.querySelector("#check-expiryDate-e").textContent),
);
check(true, "a last day too far away is refused");
await o.fill("#check-expiryDate", ahead(300));
const sentBodies = [];
o.on("request", (r) => {
  if (/\/reviews$/.test(r.url())) sentBodies.push(r.postData());
});
await sendAndWait(o, "check");
await o.waitForSelector("dialog >> text=Record approval");
await inspect(o, "lx-check-confirm");
await o.click("dialog button:text-is('Record approval')");
await o.waitForSelector("text=Checks on record");
await settle(o);
await inspect(o, "lx-check-recorded");
check(
  /Fake Reviewer, Lawyer, Sample Law Office/.test(await main(o)) &&
    /Yes, the newest/.test(await main(o)),
  "the check is on record",
);
check(
  sentBodies.length === 1 &&
    /"evidenceSha256":"[0-9a-f]{64}"/.test(sentBodies[0]) &&
    sentBodies[0].length < 2000,
  "only the name and fingerprint of the document are sent",
);
await o.click("summary:text('Is a file this document?')");
await o.setInputFiles("#same-1-file", {
  name: "other.png",
  mimeType: "image/png",
  buffer: Buffer.from("not the same"),
});
await sendAndWait(o, "same-1");
check(
  /different file/.test(await o.locator("#same-1-file-e").textContent()),
  "another file is recognised as different",
);
await o.setInputFiles("#same-1-file", png);
await sendAndWait(o, "same-1");
await o.waitForSelector("#toast:has-text('exactly the recorded')");
check(true, "the same file is recognised");

// a newer refusal takes the place of the approval; both stay
await o.selectOption("#check-decision", "REJECTED");
await o.fill("#check-reviewer", "Fake Reviewer");
await o.fill("#check-reviewerRole", "Lawyer, Sample Law Office");
await o.fill("#check-reviewDate", ahead(-1));
await o.setInputFiles("#check-file", png);
await o.check("#check-independent");
await sendAndWait(o, "check");
await o.click("dialog button:text-is('Record it')");
await o.waitForFunction(() =>
  /No, replaced/.test(document.querySelector("#main").innerText),
);
await settle(o);
check(
  (await o.locator("#main .card").count()) === 2,
  "a refusal replaces the approval and both stay on record",
);

/* ---------------------------------------------------- the same screens on a phone */
await o.setViewportSize({ width: 360, height: 740 });
for (const s of [
  "business",
  "products",
  "product",
  productHash,
  "legal",
  checkHash,
  "holidays",
  "statements",
  statement,
  `year-${year}`,
  "money",
  "months",
])
  await visit(o, s, `lx-${s.replace(/-.*/, "")}`);
await openLoan("Ioane");
await inspect(o, "lx-loan-released");
check(!o.problems.length, "lender: no script errors", o.problems.join());
await visit(o, "home", "lx-home");
check(/books balance/.test(await main(o)), "books balance after everything");

/* ---------------------------------------------------- reminders on Today */
const year0 = Number(ahead(0).slice(0, 4));
check(
  new RegExp(`holidays of ${year0} are not confirmed`).test(await main(o)) &&
    /practice copy, so nothing is really stopped/.test(await main(o)),
  "Today asks for the holidays of this year, and says a practice copy is not stopped",
  await main(o),
);
await o.click(`#main .note a:text-is('Confirm ${year0}')`);
await o.waitForSelector("h1:text-is('Legal check')");
check(true, "the reminder leads to the page that fixes it");
// a real copy with every kind of reminder: only the answer is changed, nothing is stored
const real = (reminders) => (r) =>
  r.fulfill({ json: { data: { practice: false, reminders }, meta: {} } });
const reminder = (n, stopped) => ({
  kind: "CHECK",
  versionId: "demo-p",
  name: `Sample loan ${n}`,
  newest: n !== 2,
  stopped,
  date: ahead(stopped ? -1 : 20),
});
await o.route(
  "**/api/v1/legal-reminders",
  real([
    {
      kind: "HOLIDAYS",
      year: String(year0),
      changed: true,
      stopped: true,
      date: `${year0 - 1}-12-01`,
    },
    ...[1, 2, 3, 4].map((n) => reminder(n, n < 3)),
  ]),
);
await visit(o, "home", "lx-home-reminders");
check(
  (await o.locator("#main .note.bad li").count()) === 4 &&
    /ran out after/.test(await main(o)) &&
    /is good until/.test(await main(o)) &&
    /See 1 more/.test(await main(o)) &&
    !/practice copy/.test(await main(o)),
  "a real copy says what has stopped and what will stop",
  await main(o),
);
await o.unroute("**/api/v1/legal-reminders");
await o.route("**/api/v1/legal-reminders", real([]));
await visit(o, "legal");
await visit(o, "home");
check(
  !/Needs your attention/.test(await main(o)),
  "nothing is shown when there is nothing to do",
);
await o.unroute("**/api/v1/legal-reminders");

/* ---------------------------------------------------- a lost authenticator, on a phone (last: it ends the sign-in used above) */
const p = await open(360);
await visit(p, "owner", "lx-owner-signin");
await p.click("text=I cannot use my authenticator");
await p.fill("#owner-recovery-identifier", creds.owner.email);
await p.fill("#owner-recovery-password", creds.owner.password);
await p.fill("#owner-recovery-recoveryCode", creds.owner.recoveryCodes[0]);
await sendAndWait(p, "owner-recovery");
await p.waitForSelector("text=You signed in with a recovery code");
await settle(p);
await inspect(p, "lx-security-recovered");
check(/recovery codes\s+9/.test(await main(p)), "codes left are counted");

// an older sign-in is asked again first, and a recovery code is enough for that too
let asked = false;
await p.route("**/authenticator/start", (r) => {
  if (asked) return r.continue();
  asked = true;
  return r.fulfill({
    status: 403,
    json: { error: { code: "STEP_UP_REQUIRED", message: "" } },
  });
});
await p.click("text=Set up a new authenticator");
await p.fill("#authenticator-password", creds.owner.password);
await sendAndWait(p, "authenticator");
await p.waitForSelector("#stepup-totp");
await p.click("dialog >> text=I cannot use my authenticator");
await inspect(p, "lx-stepup-recovery");
await p.fill("#stepup-recovery-password", creds.owner.password);
await p.fill("#stepup-recovery-recoveryCode", creds.owner.recoveryCodes[1]);
await sendAndWait(p, "stepup-recovery");
await p.waitForSelector("#authenticator-code-totp");
await inspect(p, "lx-authenticator-add");
check(await p.locator("svg.qr").isVisible(), "a code to scan is shown");
const newSecret = (await p.locator(".key").innerText()).replace(/\s/g, "");
check(/^[A-Z2-7]{32}$/.test(newSecret), "the key can be typed instead");
const { totpAt } = await import("../../apps/api/src/totp.ts");
const newCode = () => totpAt(newSecret, Date.now() / 1000);
await p.fill(
  "#authenticator-code-totp",
  (await newCode()) === "000000" ? "000001" : "000000",
);
await sendAndWait(p, "authenticator-code");
await p.waitForSelector("text=That code is not right");
await p.fill("#authenticator-code-totp", await newCode());
await sendAndWait(p, "authenticator-code");
await p.waitForSelector(".codes li");
await inspect(p, "lx-authenticator-codes");
const newCodes = await p.locator(".codes li").allInnerTexts();
check(newCodes.length === 10, "ten new recovery codes");
for (let i = 0; i < 3; i++) {
  await p.keyboard.press("Escape");
  await p.waitForTimeout(100);
}
await p.context().setOffline(true);
await p.waitForTimeout(100);
await p.context().setOffline(false);
await p.waitForTimeout(500);
check(
  await p.locator(".codes").isVisible(),
  "Escape and a dropped connection do not lose the codes",
);
await sendAndWait(p, "authenticator-codes");
check(await p.locator(".codes").isVisible(), "the codes stay until ticked");
const lines = await p
  .locator(".codes li")
  .evaluateAll((l) => l.map((e) => e.getClientRects().length + e.offsetHeight));
check(Math.max(...lines) < 40, "each code is on one line", lines.join());
await p.emulateMedia({ media: "print" });
check(
  (await p.locator(".codes").isVisible()) &&
    !(await p.locator("#main").isVisible()),
  "printing gives the codes and not the page behind them",
);
if (shots) await p.screenshot({ path: join(shots, "lx-print.png") });
await p.emulateMedia({ media: "screen" });
await p.check("#authenticator-codes-saved");
await sendAndWait(p, "authenticator-codes");
await p.waitForSelector("dialog", { state: "detached" });
await settle(p);
await inspect(p, "lx-security-done");
const done = await main(p);
check(
  /recovery codes\s+10/.test(done) && !/You signed in with/.test(done),
  "the new state is shown",
);

// the other device is out; only the new authenticator signs in
await o.evaluate(() => (location.hash = "loans"));
await o.waitForSelector("body[data-role=none]");
check(true, "the other device was signed out");
await p.click("text=Sign out");
await p.waitForSelector("body[data-role=none]");
await visit(p, "owner", "lx-owner-again");
const tryCode = async (code) => {
  await p.fill("#owner-identifier", creds.owner.email);
  await p.fill("#owner-password", creds.owner.password);
  await p.fill("#owner-totp", code);
  await sendAndWait(p, "owner");
};
await tryCode(await totp());
await p.waitForSelector("text=Invalid credentials");
check(true, "the old authenticator no longer signs in");
const used = Math.floor(Date.now() / 30000);
while (Math.floor(Date.now() / 30000) <= used) await p.waitForTimeout(500);
await tryCode(await newCode());
await p.waitForSelector("body[data-role=OWNER]");
check(true, "the new authenticator signs in");
check(!p.problems.length, "phone: no script errors", p.problems.join());

await finish();
