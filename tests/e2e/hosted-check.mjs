/*
 * Checks a hosted demo copy after a deploy: APP_URL=https://... npm run hosted:check
 * Signs in as the lender with .hosted/sign-in.json, opens every lender screen, and confirms what must be switched off is off.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const { totpAt } = await import("../../apps/api/src/totp.ts");
const root = fileURLToPath(new URL("../..", import.meta.url));
const url = process.env.APP_URL;
const { owner } = JSON.parse(
  readFileSync(join(root, ".hosted/sign-in.json"), "utf8"),
);
let failed = 0;
const check = (ok, what, extra = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what} ${ok ? "" : extra}`);
};
const proxy = process.env.HTTPS_PROXY;
const browser = await chromium.launch(
  proxy && url.startsWith("https") ? { proxy: { server: proxy } } : {},
);
const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));

const first = await page.goto(url);
const csp = first.headers()["content-security-policy"] ?? "";
check(
  /default-src 'none'/.test(csp) && !/unsafe/.test(csp),
  "page security policy is sent",
  csp,
);
check(
  /noindex/.test(first.headers()["x-robots-tag"] ?? ""),
  "search engines are told to stay out",
);
await page.waitForSelector("h1");
const api = (path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const r = await fetch(`/api/v1${p}`, i);
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    [path, init],
  );
check((await api("/loans")).status === 401, "no data without signing in");
const sms = await api("/auth/register/start", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    phone: "+68600000099",
    password: "not a real one 1",
    fullName: "Hosted Check",
    dateOfBirth: "1990-01-01",
  }),
});
check(sms.status === 503, "text messages are off", JSON.stringify(sms));

await page.evaluate(() => (location.hash = "owner"));
await page.waitForSelector("#owner-totp");
await page.fill("#owner-identifier", owner.email);
await page.fill("#owner-password", owner.password);
await page.fill(
  "#owner-totp",
  await totpAt(owner.totpSecret, Date.now() / 1000),
);
const t = Date.now();
await page.click("#owner button[type=submit]");
await page.waitForSelector(
  "body[data-role=OWNER], #owner .note.bad:not([hidden])",
);
check(
  await page.evaluate(() => document.body.dataset.role === "OWNER"),
  `lender can sign in (${Date.now() - t} ms)`,
  await page.locator("#main").innerText(),
);
for (const s of [
  "claims",
  "applications",
  "loans",
  "borrowers",
  "money",
  "entries",
  "reports",
  "months",
  "accounts",
  "statements",
  "holidays",
  "year-2026",
  "business",
  "wording",
  "products",
  "product-demo-p",
  "security",
  "home",
]) {
  await page.evaluate((h) => (location.hash = h), s);
  await page.waitForTimeout(150);
  await page.waitForFunction(
    () =>
      !document.querySelector("#main").hasAttribute("aria-busy") &&
      document.querySelector("#main h1"),
  );
  const h1 = await page.locator("h1").textContent();
  check(!/could not|Not found/.test(h1), `screen ${s}`, h1);
}
check(
  /books balance/.test(await page.locator("#main").innerText()),
  "books balance",
);
await page.evaluate(() => (location.hash = "security"));
// started and then cancelled: finishing would change the owner's real sign-in
await page.click("text=Set up a new authenticator");
await page.fill("#authenticator-password", owner.password);
await page.click("#authenticator button[type=submit]");
await page.waitForSelector("dialog svg.qr");
check(true, "a new authenticator can be started (not finished)");
await page.click("dialog >> text=Cancel");
await page.click("text=Check the audit record");
await page.waitForSelector("text=The record is complete");
check(true, "audit record is complete");
check(problems.length === 0, "no script errors", problems.join());
await page.click("text=Sign out");
await page.waitForSelector("body[data-role=none]");
check((await api("/loans")).status === 401, "signed out");
await browser.close();
process.exit(failed ? 1 : 0);
