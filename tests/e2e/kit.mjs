/* Shared by the browser walks: opens the app, signs people in and checks each screen. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const axePath = require.resolve("axe-core/axe.min.js");
export const root = fileURLToPath(new URL("../..", import.meta.url));
export const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
export const URL_ = process.env.APP_URL ?? "http://localhost:8787";
export const creds = JSON.parse(
  readFileSync(
    join(root, `${process.env.DEMO_DIR ?? ".demo"}/sign-in.json`),
    "utf8",
  ),
);
export const text = () =>
  JSON.parse(
    readFileSync(
      join(root, `${process.env.DEMO_DIR ?? ".demo"}/last-text.json`),
      "utf8",
    ),
  );
const { totpAt } = await import("../../apps/api/src/totp.ts");

let failed = 0;
let passed = 0;
export const check = (ok, what, extra = "") => {
  if (ok) passed++;
  else {
    failed++;
    console.log(`FAIL  ${what} ${extra}`);
  }
};
export const png = join(root, `${process.env.DEMO_DIR ?? ".demo"}/receipt.png`);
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

export const browser = await chromium.launch();
export async function open(width = 360) {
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
export const settle = async (page) => {
  await page.waitForFunction(
    () =>
      !document.querySelector("#main").hasAttribute("aria-busy") &&
      document.querySelector("#main h1"),
  );
};
export async function visit(page, hash, label) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await page.waitForTimeout(50);
  await settle(page);
  await inspect(page, label ?? hash);
}
export async function inspect(page, label) {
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
export const sendAndWait = async (page, form) => {
  await page.click(`#${form} button[type=submit]`);
  await page.waitForTimeout(200);
};
export async function borrower(page, i) {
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
export async function totp() {
  // each code works once, so wait for a new 30-second step when needed
  while (Math.floor(Date.now() / 30000) <= lastStep)
    await new Promise((r) => setTimeout(r, 500));
  lastStep = Math.floor(Date.now() / 30000);
  return totpAt(creds.owner.totpSecret, Date.now() / 1000);
}
export async function owner(page) {
  await visit(page, "owner", "owner-signin");
  await page.fill("#owner-identifier", creds.owner.email);
  await page.fill("#owner-password", creds.owner.password);
  await page.fill("#owner-totp", await totp());
  await sendAndWait(page, "owner");
  await page.waitForSelector("body[data-role=OWNER]");
  await settle(page);
}
export const main = (page) => page.locator("#main").innerText();

/** Prints the result and ends the process. */
export async function finish() {
  await browser.close();
  console.log(`${passed} checks passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
