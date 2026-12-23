/*
 * LOCAL ONLY. Runs the real app and API on http://localhost:8787 with fake data in memory, so the screens can be clicked through.
 *   npm run demo         start (new fake data and new one-time passwords every time)
 *   npm run demo:code    print the lender's current authenticator code
 * Text messages are not sent: codes are printed here. Listens on 127.0.0.1 only and is never deployed.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../apps/api/src/app";
import { memoryObjectStore } from "../apps/api/src/attachments";
import {
  applyMigrations,
  openSqliteFile,
} from "../apps/api/src/node/sqliteFile";
import { totpAt } from "../apps/api/src/totp";
import { seedDemo } from "./demo-seed";

const root = fileURLToPath(new URL("..", import.meta.url));
// gitignored; DEMO_DIR lets two demos run side by side
const dir = join(root, process.env.DEMO_DIR ?? ".demo");
const credFile = join(dir, "sign-in.json");

if (process.argv[2] === "code") {
  const c = JSON.parse(readFileSync(credFile, "utf8"));
  console.log(await totpAt(c.owner.totpSecret, Date.now() / 1000));
  process.exit(0);
}

const port = Number(process.env.PORT ?? 8787);
const origin = `http://localhost:${port}`;
const web = join(root, "apps/web/public");
const pepper = randomBytes(32).toString("hex");
const keyring = {
  activeKeyId: "demo",
  keys: { demo: randomBytes(32).toString("hex") },
};
const db = openSqliteFile(":memory:", { create: true });
await applyMigrations(db, join(root, "migrations"));
const files = {
  store: memoryObjectStore(),
  scanner: { scan: async () => "CLEAN" as const },
};
const people = await seedDemo({ db, pepper, keyring, files });

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { mode: 0o700 });
writeFileSync(credFile, JSON.stringify(people, null, 2), { mode: 0o600 });
const codeFile = join(dir, "last-text.json");

const app = createApp({
  appOrigin: origin,
  auth: {
    db,
    pepper,
    keyring,
    now: () => new Date().toISOString(),
    sms: {
      async sendAuthCode(to, code) {
        writeFileSync(codeFile, JSON.stringify({ to, code }), { mode: 0o600 });
        console.log(`[pretend text to ${to}] code ${code}`);
      },
    },
  },
  files,
  env: { appEnv: "demo", liveLendingEnabled: false },
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
/** The same headers Cloudflare will add, read from the same file, so the browser policy is exercised here too. */
const pageHeaders = Object.fromEntries(
  readFileSync(join(web, "_headers"), "utf8")
    .split("\n")
    .filter((l) => /^\s+\S+:/.test(l))
    .map(
      (l) =>
        [
          l.slice(0, l.indexOf(":")).trim(),
          l.slice(l.indexOf(":") + 1).trim(),
        ] as const,
    )
    .filter(([k]) => k !== "Strict-Transport-Security"),
);

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname.startsWith("/api/")) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (v && k !== "host" && k !== "connection") headers.set(k, String(v));
      const r = await app(
        new Request(url, {
          method: req.method,
          headers,
          body: ["GET", "HEAD"].includes(req.method!)
            ? undefined
            : Buffer.concat(chunks),
        }),
      );
      res.writeHead(r.status, [...r.headers].flat());
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    const name =
      url.pathname === "/"
        ? "index.html"
        : normalize(url.pathname).replace(/^[/\\]+/, "");
    const type = TYPES[extname(name)];
    if (!type || name.startsWith("..") || name.includes("_headers"))
      throw new Error("not found");
    const body = readFileSync(join(web, name));
    res.writeHead(200, { ...pageHeaders, "Content-Type": type });
    res.end(body);
  } catch {
    if (!res.headersSent) res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`\nDemo running at ${origin} (fake data, this computer only)\n`);
  console.log(
    `Lender     ${people.owner.email}   ${people.owner.password}   code: npm run demo:code`,
  );
  for (const b of people.borrowers)
    console.log(
      `Borrower   ${b.phone}   ${b.password}   ${b.name}: ${b.shows}`,
    );
  console.log("");
});
