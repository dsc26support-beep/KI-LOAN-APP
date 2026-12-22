/*
 * Browser walk through the real app against the local demo server (npm run demo, then npm run e2e). Needs Playwright with Chromium.
 * Checks every screen for both roles at phone and desktop width: no script errors, no sideways scroll, one heading, accessible
 * names/contrast (axe), then runs the money paths end to end. Uses only the fake data the demo server made.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const axePath = require.resolve("axe-core/axe.min.js");
const root = fileURLToPath(new URL("../..", import.meta.url));
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const URL_ = process.env.APP_URL ?? "http://localhost:8787";
const creds = JSON.parse(
  readFileSync(join(root, ".demo/sign-in.json"), "utf8"),
);
const text = () =>
  JSON.parse(readFileSync(join(root, ".demo/last-text.json"), "utf8"));
const { totpAt } = await import("../../apps/api/src/totp.ts");

let failed = 0;
let passed = 0;
const check = (ok, what, extra = "") => {
  if (ok) passed++;
  else {
    failed++;
    console.log(`FAIL  ${what} ${extra}`);
  }
};
const png = join(root, ".demo/receipt.png");
writeFileSync(
  png,
  Buffer.concat([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
    Buffer.from(String(Date.now())),
  ]),
);

const browser = await chromium.launch();
async function open(width = 360) {
  const ctx = await browser.newContext({
    viewport: { width, height: width < 600 ? 740 : 900 },
    hasTouch: width < 600,
  });
  const page = await ctx.newPage();
  page.problems = [];
  page.on("pageerror", (e) => page.problems.push(e.message));
  page.on("console", (m) => {
    // a 4xx the test expects is logged by the browser itself; script errors are not
    if (m.type() === "error" && !/Failed to load resource/.test(m.text()))
      page.problems.push(m.text());
  });
  await page.goto(URL_);
  await page.waitForSelector("h1");
  return page;
}
const settle = async (page) => {
  await page.waitForFunction(
    () =>
      !document.querySelector("#main").hasAttribute("aria-busy") &&
      document.querySelector("#main h1"),
  );
};
async function visit(page, hash, label) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await page.waitForTimeout(50);
  await settle(page);
  await inspect(page, label ?? hash);
}
async function inspect(page, label) {
  const w = page.viewportSize().width;
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  check(over <= 0, `${label}@${w} scrolls sideways`, `${over}px`);
  check((await page.locator("h1").count()) === 1, `${label}@${w} one h1`);
  const h1 = await page.locator("h1").textContent();
  check(!/could not|Not found/.test(h1), `${label}@${w} loaded`, h1);
  check(
    !/undefined|NaN|\[object/.test(await page.locator("#main").innerText()),
    `${label}@${w} has no broken values`,
  );
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("button,.button,input,select,#nav a,summary")]
      .filter((e) => e.offsetParent && e.type !== "checkbox")
      .filter((e) => e.getBoundingClientRect().height < 43.5)
      .map((e) => e.textContent || e.id),
  );
  check(!small.length, `${label}@${w} touch targets`, small.join("|"));
  await page.evaluate(readFileSync(axePath, "utf8")).catch(async () => {
    await page.addScriptTag({ path: axePath });
  });
  const bad = await page.evaluate(async () => {
    const r = await window.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
    });
    return r.violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3)}`,
    );
  });
  check(!bad.length, `${label}@${w} axe`, bad.join("; "));
  if (shots)
    await page.screenshot({
      path: join(shots, `${label.replace(/\W+/g, "_")}-${w}.png`),
      fullPage: true,
    });
}
const sendAndWait = async (page, form) => {
  await page.click(`#${form} button[type=submit]`);
  await page.waitForTimeout(200);
};
async function borrower(page, i) {
  const b = creds.borrowers[i];
  await page.fill("#signin-phone", b.phone);
  await page.fill("#signin-password", b.password);
  await sendAndWait(page, "signin");
  await page.waitForSelector("#signin-code-code");
  await page.fill("#signin-code-code", text().code);
  await sendAndWait(page, "signin-code");
  await page.waitForSelector("body[data-role=BORROWER]");
  await settle(page);
}
let lastStep = 0;
async function totp() {
  // each code works once, so wait for a new 30-second step when needed
  while (Math.floor(Date.now() / 30000) <= lastStep)
    await new Promise((r) => setTimeout(r, 500));
  lastStep = Math.floor(Date.now() / 30000);
  return totpAt(creds.owner.totpSecret, Date.now() / 1000);
}
async function owner(page) {
  await visit(page, "owner", "owner-signin");
  await page.fill("#owner-identifier", creds.owner.email);
  await page.fill("#owner-password", creds.owner.password);
  await page.fill("#owner-totp", await totp());
  await sendAndWait(page, "owner");
  await page.waitForSelector("body[data-role=OWNER]");
  await settle(page);
}
const main = (page) => page.locator("#main").innerText();

/* ---------------------------------------------------- signed out */
const p = await open();
await inspect(p, "signin");
await visit(p, "register");
await visit(p, "reset");
await visit(p, "signin");
await sendAndWait(p, "signin");
check(
  (await p.locator("#signin-phone-e").textContent()) !== "",
  "empty sign-in explains what is missing",
);
check(
  await p.evaluate(() => document.activeElement.id === "signin-phone"),
  "focus moves to the first mistake",
);

/* ---------------------------------------------------- borrower with a loan */
await borrower(p, 0);
await inspect(p, "b-home");
await visit(p, "loans", "b-loan");
await visit(p, "account", "b-account");
await visit(p, "pay", "b-pay");
await p.fill("#pay-amountCents", "12.345");
await sendAndWait(p, "pay");
check(
  /amount like/.test(await p.locator("#pay-amountCents-e").textContent()),
  "refuses fractions of a cent",
);
await p.fill("#pay-amountCents", "120.50");
await sendAndWait(p, "pay");
check(
  /Choose account/.test(await p.locator("#pay-accountId-e").textContent()),
  "the account paid into is never assumed",
);
await p.selectOption("#pay-accountId", { label: "Demo mobile wallet" });
await p.fill("#pay-provider", "Demo wallet");
await p.fill("#pay-reference", `E2E-${Date.now()}`);
await p.setInputFiles("#pay-evidence", png);
await sendAndWait(p, "pay");
await p.waitForFunction(() => location.hash.startsWith("#loan-"));
await settle(p);
check(/\$120\.50/.test(await main(p)), "reported payment is listed");
const receipt = await p
  .locator('a[href^="#receipt-"]')
  .first()
  .getAttribute("href");
await visit(p, receipt.slice(1), "b-receipt");
const agreement = await p.evaluate(async () => {
  const r = await fetch("/api/v1/loans").then((x) => x.json());
  const l = await fetch(`/api/v1/loans/${r.data.items[0].id}`).then((x) =>
    x.json(),
  );
  return l.data.agreement.id;
});
await visit(p, `agreement-${agreement}`, "b-agreement");
// another person's page must not open, and an address that is not a screen must not break anything
await p.evaluate(() => (location.hash = "loan-LN-someoneelse"));
await p.waitForTimeout(400);
check(/Not found/.test(await main(p)), "someone else's loan is not shown");

/* ---------------------------------------------------- offline */
await p.evaluate(() => navigator.serviceWorker.ready.then(() => 1));
await visit(p, "home", "b-home-again");
await p.context().setOffline(true);
await p.waitForTimeout(200);
check(await p.locator("#offline").isVisible(), "offline banner shows");
await p.reload();
await p.waitForSelector("h1");
check(
  /offline/i.test(await p.locator("h1").textContent()),
  "app shell opens offline",
);
check(!/\$/.test(await main(p)), "no balance is shown from a cache");
const cached = await p.evaluate(async () => {
  const out = [];
  for (const k of await caches.keys())
    for (const r of await (await caches.open(k)).keys())
      out.push(new URL(r.url).pathname);
  return out;
});
check(
  cached.length > 5 && !cached.some((u) => u.startsWith("/api")),
  "offline cache holds only app files",
  cached.join(),
);
await p.context().setOffline(false);
await p.reload();
await settle(p);
check(p.problems.length === 0, "borrower: no script errors", p.problems.join());

/* ---------------------------------------------------- correcting a payment, accepting an agreement, applying */
const p2 = await open(400);
await borrower(p2, 1);
await inspect(p2, "b2-home-overdue");
await p2.click('a[href^="#pay-"]');
await settle(p2);
await inspect(p2, "b2-correct");
check(
  (await p2.locator("#pay-accountId option:checked").textContent()) ===
    "Demo mobile wallet",
  "a correction keeps the account from the first report",
);
await p2.setInputFiles("#pay-evidence", png);
await sendAndWait(p2, "pay");
await p2.waitForFunction(() => location.hash.startsWith("#loan-"));
await settle(p2);
check(/Sent again/.test(await main(p2)), "corrected report replaces the old");
check(p2.problems.length === 0, "borrower 2: no errors", p2.problems.join());

const p3 = await open();
await borrower(p3, 3);
await inspect(p3, "b4-home-approved");
await p3.click('a[href^="#loan-"]');
await settle(p3);
await p3.click('a[href^="#agreement-"]');
await settle(p3);
await p3.waitForSelector("#accept-read");
await inspect(p3, "b4-agreement");
await sendAndWait(p3, "accept");
check(
  /Tick/.test(await p3.locator("#accept-read-e").textContent()),
  "cannot accept without confirming the agreement was read",
);
await p3.check("#accept-read");
await sendAndWait(p3, "accept");
await p3.waitForSelector("#accept-code-code");
await p3.fill("#accept-code-code", text().code);
await sendAndWait(p3, "accept-code");
await p3.waitForFunction(() =>
  /You accepted this agreement/.test(document.querySelector("#main").innerText),
);
check(p3.problems.length === 0, "borrower 4: no errors", p3.problems.join());

const p4 = await open();
await borrower(p4, 2);
await inspect(p4, "b3-home-closed");
await visit(p4, "apply", "b3-apply");
await p4.fill("#apply-requestedCents", "450");
await p4.waitForTimeout(900);
await visit(p4, "home", "b3-home-draft");
check(/unfinished application/.test(await main(p4)), "draft survives leaving");
await p4.reload();
await settle(p4);
await visit(p4, "apply", "b3-apply-2");
check(
  (await p4.inputValue("#apply-requestedCents")) === "450",
  "draft is restored after reload",
);
await p4.fill("#apply-requestedCents", "99999");
await sendAndWait(p4, "apply");
check(
  /Choose an amount/.test(
    await p4.locator("#apply-requestedCents-e").textContent(),
  ),
  "amount outside the limits is explained",
);
await p4.fill("#apply-requestedCents", "450");
await sendAndWait(p4, "apply");
await p4.waitForFunction(() => location.hash.startsWith("#application-"));
await settle(p4);
await inspect(p4, "b3-application");
await p4.click("text=Submit application");
await p4.waitForFunction(() =>
  /The lender has your application/.test(
    document.querySelector("#main").innerText,
  ),
);
await p4.click("text=Sign out");
await p4.waitForSelector("body[data-role=none]");
check(
  await p4.evaluate(
    () =>
      new Promise((ok) => {
        const r = indexedDB.open("loan-drafts", 1);
        r.onsuccess = () => {
          const q = r.result.transaction("keys").objectStore("keys").count();
          q.onsuccess = () => ok(q.result === 0);
        };
      }),
  ),
  "sign-out removes the draft key",
);
check(p4.problems.length === 0, "borrower 3: no errors", p4.problems.join());

/* ---------------------------------------------------- owner */
const o = await open(1280);
await owner(o);
const screens = [
  "home",
  "claims",
  "applications",
  "loans",
  "borrowers",
  "money",
  "entries",
  "reports",
  "months",
  "security",
];
for (const s of screens) await visit(o, s, `o-${s}`);
const hrefs = async (sel) =>
  o
    .locator(sel)
    .evaluateAll((a) => [
      ...new Set(a.map((x) => x.getAttribute("href").slice(1))),
    ]);
await visit(o, "loans", "o-loans");
const loans = await hrefs('#main a[href^="#loan-"]');
for (const [i, l] of loans.entries()) await visit(o, l, `o-loan${i}`);
await visit(o, "applications", "o-applications");
const apps = await hrefs('#main a[href^="#application-"]');
for (const [i, a] of apps.entries()) await visit(o, a, `o-application${i}`);
await visit(o, "borrowers", "o-borrowers");
const people = await hrefs('#main a[href^="#borrower-"]');
await visit(o, people[0], "o-borrower");

// verify the payment reported above
await visit(o, "claims", "o-claims");
check(
  !/Waiting for the borrower to correct/.test(await main(o)),
  "a corrected report leaves the waiting list",
);
const before = await o.locator("article.card").count();
await o.locator("article.card button", { hasText: "Verify" }).first().click();
await o.waitForSelector("#verify-method");
if (shots) await o.screenshot({ path: join(shots, "o-verify-dialog.png") });
await sendAndWait(o, "verify");
await o.waitForFunction(
  (n) => document.querySelectorAll("article.card").length === n - 1,
  before,
);
check(true, "payment verified");
const dl = o.waitForEvent("download");
await o.click("text=Download receipt");
check((await (await dl).createReadStream()) !== null, "receipt downloads");

// identity check, then approve
await visit(o, "borrowers", "o-borrowers");
await o.fill("#search", "Anna");
await o.waitForFunction(
  () => document.querySelectorAll("#borrower-list tbody tr").length === 1,
);
await o.click('#borrower-list a[href^="#borrower-"]');
await settle(o);
await o.click("text=Mark identity as checked");
await o.fill("#identity-reason", "Demo ID seen in person");
await sendAndWait(o, "identity");
await o.waitForFunction(() =>
  /Identity\s*✓?\s*Verified/.test(document.querySelector("#main").innerText),
);
await visit(o, apps[0], "o-app-approve");
if (await o.locator("#approve-reason").count()) {
  await o.fill("#approve-reason", "Demo approval after discussion");
  await sendAndWait(o, "approve");
  await o.waitForFunction(() => location.hash.startsWith("#loan-"));
  await settle(o);
  await inspect(o, "o-loan-new");
  await o.click("text=Create the agreement");
  await o.waitForFunction(() =>
    /Waiting for the borrower to read/.test(
      document.querySelector("#main").innerText,
    ),
  );
  check(true, "agreement created");
}
// fund the loan whose agreement was accepted above
await visit(o, "loans", "o-loans");
await o.click('#main tr:has-text("Karea") a[href^="#loan-"]');
await settle(o);
await o.click("text=Plan a transfer");
await o.waitForSelector("#tranche-approvedCents");
await sendAndWait(o, "tranche");
await o.waitForSelector("text=/Record the .* transfer/");
await o.click("text=/Record the .* transfer/");
await o.selectOption("#fund-sourceAccountId", { label: "Demo bank account" });
await o.fill("#fund-provider", "Demo bank");
await o.fill("#fund-reference", `E2E-OUT-${Date.now()}`);
await o.setInputFiles("#fund-evidence", png);
await sendAndWait(o, "fund");
await o.waitForFunction(() =>
  /To pay off everything today/.test(document.querySelector("#main").innerText),
);
check(true, "loan funded");
await inspect(o, "o-loan-funded");

// a cost, a report download and the audit check
await visit(o, "entries", "o-entries");
await o.click("text=Record something");
await o.fill("#entry-amountCents", "18.75");
await o.selectOption("#entry-accountId", { label: "Demo mobile wallet" });
await o.fill("#entry-description", "E2E stationery");
await sendAndWait(o, "entry");
await o.waitForSelector("text=E2E stationery");
await visit(o, "reports", "o-reports");
for (const kind of ["CSV", "PDF"]) {
  const d = o.waitForEvent("download");
  await o.click(`text=Download ${kind} >> nth=0`);
  check(
    (await d).suggestedFilename().endsWith(kind.toLowerCase()),
    `${kind} export downloads`,
  );
}
await visit(o, "security", "o-security");
await o.click("text=Check the audit record");
await o.waitForSelector("text=The record is complete");
await visit(o, "home", "o-home");
check(/books balance/.test(await main(o)), "books balance after everything");

// an old sign-in must be asked again before money moves
if (process.env.STEP_UP) {
  await visit(o, "months", "o-months");
  await o.waitForTimeout(301_000);
  await o
    .locator("button", { hasText: /^Lock$/ })
    .first()
    .click();
  await sendAndWait(o, "lock");
  await o.waitForSelector("#stepup-totp");
  await o.fill("#stepup-password", creds.owner.password);
  await o.fill("#stepup-totp", await totp());
  await sendAndWait(o, "stepup");
  await o.waitForSelector("button:text-is('Unlock')");
  check(true, "step-up then the action completes");
}
check(o.problems.length === 0, "owner: no script errors", o.problems.join());

// the lender's screens on a phone
await o.setViewportSize({ width: 360, height: 740 });
for (const s of screens) await visit(o, s, `o-${s}`);
await visit(o, loans[0], "o-loan0");
await o.emulateMedia({ colorScheme: "dark" });
await visit(o, "home", "o-home-dark");
await visit(o, loans[0], "o-loan0-dark");

await browser.close();
console.log(`${passed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
