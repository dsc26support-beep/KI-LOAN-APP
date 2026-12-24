/*
 * Builds the static preview in .demo/preview from a FRESH local demo (npm run demo, then npm run preview:build).
 * It opens every screen as three sample people and records what the API answered. Needs Playwright with Chromium.
 */
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const { totpAt } = await import("../apps/api/src/totp.ts");
const root = fileURLToPath(new URL("..", import.meta.url));
const web = join(root, "apps/web/public");
const out = join(root, ".demo/preview");
const base = process.env.APP_URL ?? "http://localhost:8787";
const creds = JSON.parse(
  readFileSync(join(root, ".demo/sign-in.json"), "utf8"),
);

const rows = [];
const browser = await chromium.launch();
async function record(who, signIn) {
  const page = await (await browser.newContext()).newPage();
  const seen = new Map();
  let on = false;
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (
      !on ||
      r.request().method() !== "GET" ||
      !u.pathname.startsWith("/api/v1/") ||
      r.status() !== 200
    )
      return;
    const path = u.pathname.slice(7) + u.search;
    if (seen.has(path) || !(r.headers()["content-type"] ?? "").includes("json"))
      return;
    seen.set(path, null);
    const j = await r.json();
    if (j.data?.csrfToken) j.data.csrfToken = "preview";
    seen.set(path, { who, path, serverTime: j.meta.serverTime, data: j.data });
  });
  await page.goto(base);
  await page.waitForSelector("h1");
  await signIn(page);
  await page.waitForSelector("body:not([data-role=none])");
  await page.waitForLoadState("networkidle"); // let earlier answers finish before the reload
  on = true;
  await page.reload();
  const todo = ["home", "account", "accounts", "apply", "pay"];
  const done = new Set();
  if (who === "lender") todo.push("business", "security");
  while (todo.length) {
    const hash = todo.shift();
    if (done.has(hash)) continue;
    done.add(hash);
    await page.evaluate((h) => (location.hash = h), hash);
    await page.waitForTimeout(80);
    await page.waitForFunction(
      () =>
        !document.querySelector("#main").hasAttribute("aria-busy") &&
        document.querySelector("#main h1"),
    );
    todo.push(
      ...(await page
        .locator('a[href^="#"]')
        .evaluateAll((a) =>
          a
            .map((x) => x.getAttribute("href").slice(1))
            .filter((x) => x && x !== "main"),
        )),
    );
  }
  rows.push(...[...seen.values()].filter(Boolean));
  console.log(`${who}: ${done.size} screens, ${seen.size} answers`);
}
const borrower = (i) => async (page) => {
  const b = creds.borrowers[i];
  await page.fill("#signin-phone", b.phone);
  await page.fill("#signin-password", b.password);
  await page.click("#signin button[type=submit]");
  await page.waitForSelector("#signin-code-code");
  await page.fill(
    "#signin-code-code",
    JSON.parse(readFileSync(join(root, ".demo/last-text.json"), "utf8")).code,
  );
  await page.click("#signin-code button[type=submit]");
};
await record("repaying", borrower(0));
await record("offered", borrower(3));
await record("lender", async (page) => {
  await page.goto(`${base}/#owner`);
  await page.waitForSelector("#owner-totp");
  await page.fill("#owner-identifier", creds.owner.email);
  await page.fill("#owner-password", creds.owner.password);
  await page.fill(
    "#owner-totp",
    await totpAt(creds.owner.totpSecret, Date.now() / 1000),
  );
  await page.click("#owner button[type=submit]");
});
await browser.close();

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(web, "js"), join(out, "js"), { recursive: true });
rmSync(join(out, "js/main.js"));
cpSync(join(web, "app.css"), join(out, "app.css"));
cpSync(join(root, "scripts/preview/preview.js"), join(out, "preview.js"));
writeFileSync(
  join(out, "recording.json"),
  `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`,
);

const about =
  "A clickable preview of a small lender's loan app for phones, with sample people and money. Switch between a borrower who is repaying, a borrower with an agreement to accept, and the lender. Shows balances, repayment schedule, receipts, payment checks, loans, reports and month end. Nothing is saved.";
const html = readFileSync(join(web, "index.html"), "utf8")
  .replace(
    "<title>Loans</title>",
    `<title>Kiribati Loans preview</title>\n    <meta name="claude:search" content="${about}" />`,
  )
  .replace(/\s*<link rel="(manifest|icon|apple-touch-icon)"[^>]*>/g, "")
  .replace('href="/app.css"', 'href="app.css"')
  .replace(/<script type="module"[^>]*><\/script>/, "")
  .replace(
    "</head>",
    `  <style>
      #preview { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 10px max(16px, env(safe-area-inset-right)) 10px max(16px, env(safe-area-inset-left)); background: #ffc72c; color: #06222a; }
      #preview p { margin: 0; font-size: 0.9375rem; }
      #views { display: flex; flex-wrap: wrap; gap: 6px; }
      #views button { min-height: 44px; padding: 6px 12px; font-size: 0.9375rem; color: #06222a; background: none; border: 2px solid #06222a; }
      #views button[aria-pressed="true"] { color: #fff; background: #06222a; }
      #top { padding-top: 0; }
    </style>
  </head>`,
  )
  .replace(
    '<header id="top">',
    `<div id="preview" role="region" aria-label="Preview controls">
      <div id="views" role="group" aria-label="See the app as"></div>
      <p>Sample people and money. Nothing is saved.</p>
    </div>
    <header id="top">`,
  )
  .replace(
    "</body>",
    `  <script>
      document.getElementById("skip").addEventListener("click", (e) => {
        e.preventDefault();
        document.querySelector("#main h1")?.focus();
      });
    </script>
    <script type="module" src="preview.js"></script>
  </body>`,
  );
writeFileSync(join(out, "index.html"), html);
console.log(`written to ${out}`);
