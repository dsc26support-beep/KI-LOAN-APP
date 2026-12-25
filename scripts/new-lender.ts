/*
 * Prepares a separate copy of the app for one lender: own address, own database, own keys. See docs/new-lender.md.
 *   npm run lender -- dry-run | prepare | owner | finish
 *
 * It works only on this computer, in .lenders/<id>/ (gitignored). It never signs in to or changes anything on Cloudflare: it prints
 * the commands for a person to run. Rules it enforces:
 *  - keys are made here and never printed; the lender's one-time secrets appear only in the lender's own terminal;
 *  - the Worker and database are always called loans-<id>, so no other Worker in the account can be named by mistake;
 *  - APP_ENV is production and LIVE_LENDING_ENABLED is false, always;
 *  - `finish` refuses a database holding anything but the lender's sign-in: no products, rates, fees, people or loans.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { decryptField } from "../apps/api/src/encryption";
import { type OperatorIo, runOperator } from "../apps/api/src/node/operatorCli";
import {
  type FileDb,
  applyMigrations,
  openSqliteFile,
} from "../apps/api/src/node/sqliteFile";
import { totpAt } from "../apps/api/src/totp";
import { exportForD1 } from "./d1-export";
import { terminalIo } from "./terminal-io";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIGRATIONS = join(ROOT, "migrations");
const NO_DATABASE = "PUT_DATABASE_ID_HERE";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const USAGE = `Usage: npm run lender -- <command> --id <short-name> [options]

  dry-run   go through every step for a made-up lender, then delete it  (--address <https address>)
  prepare   make the settings, keys and empty database                  (--address <https address> --yes)
  owner     create the lender's sign-in; the lender must be present     (--email <lender's email> --yes)
  finish    record the database id, check everything, write import.sql  (--database-id <id> --yes)

Nothing here contacts Cloudflare. The full guide is docs/new-lender.md.`;

/** A reason to stop that is safe to show. */
class Refused extends Error {}

export type LenderIo = Omit<OperatorIo, "migrationsDir" | "openDb"> & {
  /** runs the installed wrangler; only the dry run uses it, and only with --local or --dry-run */
  wrangler(args: string[]): { ok: boolean; output: string };
};

interface Config {
  name: string;
  vars: Record<string, string>;
  d1_databases: {
    binding: string;
    database_name: string;
    database_id: string;
    migrations_dir: string;
  }[];
  [k: string]: unknown;
}
interface Secrets {
  SESSION_PEPPER: string;
  ENCRYPTION_KEY_ID: string;
  ENCRYPTION_KEY: string;
}

const workerName = (id: string) => `loans-${id}`;
const slash = (p: string) => p.replace(/\\/g, "/");
const save = (file: string, text: string) =>
  writeFileSync(file, text, { mode: 0o600 });
const files = (dir: string) => ({
  config: join(dir, "wrangler.jsonc"),
  secrets: join(dir, "secrets.json"),
  database: join(dir, "database.sqlite"),
  importSql: join(dir, "import.sql"),
});

/** Settings files are plain JSON below a few whole-line comments. */
function readJsonc<T>(file: string): T {
  try {
    return JSON.parse(
      readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""),
    ) as T;
  } catch {
    throw new Refused(`cannot read ${file}`);
  }
}

export function checkId(id: string | undefined): string {
  if (!id || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id) || id.length > 30)
    throw new Refused(
      "--id must be a short name of small letters, digits and single dashes, for example tarawa-example",
    );
  return id;
}

export function checkAddress(raw: string | undefined, id: string): URL {
  let u: URL;
  try {
    u = new URL(raw ?? "");
  } catch {
    throw new Refused(
      "--address must be a full address starting with https://",
    );
  }
  if (u.protocol !== "https:" || raw !== u.origin || u.port)
    throw new Refused(
      "--address must be https:// and a name only, in small letters, with nothing after it (not even a /)",
    );
  if (!u.hostname.includes(".") || /^[\d.]+$/.test(u.hostname))
    throw new Refused("--address must be a real web name");
  if (
    u.hostname.endsWith("workers.dev") &&
    !(
      u.hostname.startsWith(`${workerName(id)}.`) &&
      u.hostname.split(".").length === 4
    )
  )
    throw new Refused(
      `a workers.dev address for this lender must be https://${workerName(id)}.<your account name>.workers.dev`,
    );
  return u;
}

function makeConfig(dir: string, id: string, address: URL): string {
  const to = (p: string) => slash(relative(dir, join(ROOT, p)));
  const free = address.hostname.endsWith(".workers.dev");
  const config: Config = {
    name: workerName(id),
    main: to("apps/api/src/index.ts"),
    compatibility_date: readJsonc<{ compatibility_date: string }>(
      join(ROOT, "wrangler.jsonc"),
    ).compatibility_date,
    assets: {
      directory: to("apps/web/public"),
      run_worker_first: ["/api/*"],
    },
    workers_dev: free,
    preview_urls: false,
    ...(free
      ? {}
      : { routes: [{ pattern: address.hostname, custom_domain: true }] }),
    triggers: { crons: ["17 14 * * *"] },
    vars: {
      APP_ENV: "production",
      APP_ORIGIN: address.origin,
      LIVE_LENDING_ENABLED: "false",
    },
    d1_databases: [
      {
        binding: "DB",
        database_name: workerName(id),
        database_id: NO_DATABASE,
        migrations_dir: to("migrations"),
      },
    ],
  };
  return `// Settings for one lender's copy, made by \`npm run lender\`. No passwords or keys belong in this file.
// LIVE_LENDING_ENABLED stays false. Keep a private backup of this file: later updates need it.
${JSON.stringify(config, null, 2)}
`;
}

/** Every other copy known on this computer: the demo settings in the repository and the other lenders. */
function otherCopies(base: string, id: string) {
  const root = readJsonc<Config & { env: Record<string, Config> }>(
    join(ROOT, "wrangler.jsonc"),
  );
  const all: Config[] = [root, ...Object.values(root.env)];
  if (existsSync(base))
    for (const d of readdirSync(base)) {
      const f = files(join(base, d)).config;
      if (d !== id && !d.startsWith(".") && existsSync(f))
        all.push(readJsonc<Config>(f));
    }
  return all;
}

function checkConfig(base: string, id: string, config: Config) {
  const db = config.d1_databases?.[0];
  if (
    config.name !== workerName(id) ||
    config.d1_databases?.length !== 1 ||
    db?.binding !== "DB" ||
    db.database_name !== workerName(id)
  )
    throw new Refused(
      `the settings must name only the Worker and database ${workerName(id)}`,
    );
  if (config.env !== undefined)
    throw new Refused(
      "a lender's settings must not contain other environments",
    );
  if (config.vars?.LIVE_LENDING_ENABLED !== "false")
    throw new Refused("LIVE_LENDING_ENABLED must be false in a new copy");
  if (config.vars.APP_ENV !== "production")
    throw new Refused("APP_ENV must be production in a lender's copy");
  checkAddress(config.vars.APP_ORIGIN, id);
  for (const o of otherCopies(base, id)) {
    if (o.vars?.APP_ORIGIN === config.vars.APP_ORIGIN)
      throw new Refused("another copy already uses this address");
    if (
      db.database_id !== NO_DATABASE &&
      o.d1_databases?.some((d) => d.database_id === db.database_id)
    )
      throw new Refused("another copy already uses this database");
  }
}

function readSecrets(file: string): Secrets {
  const s = readJsonc<Secrets>(file);
  if (
    !/^[0-9a-f]{64}$/.test(s.SESSION_PEPPER ?? "") ||
    !/^[0-9a-f]{64}$/.test(s.ENCRYPTION_KEY ?? "") ||
    !s.ENCRYPTION_KEY_ID
  )
    throw new Refused("secrets.json is incomplete; start again with prepare");
  return s;
}

// what the migrations themselves put in, and what creating the lender's sign-in adds
const MAY_HAVE_ROWS = new Set([
  "chart_accounts",
  "operator_migrations",
  "users",
  "mfa_credentials",
  "recovery_codes",
  "audit_events",
  "rate_limits",
]);

/** Only the confirmed lender sign-in may be there, and these keys must be the ones that open it. */
async function checkDatabase(db: FileDb, secrets: Secrets) {
  const tables = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const { name } of tables)
    if (
      !MAY_HAVE_ROWS.has(name) &&
      (await db.first(`SELECT 1 AS x FROM "${name}" LIMIT 1`))
    )
      throw new Refused(
        `the database is not empty: ${name} has rows. A new copy must start without products, rates, fees, people or loans`,
      );
  const users = await db.all<{
    id: string;
    role: string;
    secret: string | null;
    enabled_at: string | null;
  }>(
    "SELECT u.id AS id, u.role AS role, m.secret_encrypted AS secret, m.enabled_at AS enabled_at FROM users u LEFT JOIN mfa_credentials m ON m.user_id = u.id",
  );
  const [owner] = users;
  if (users.length !== 1 || owner?.role !== "OWNER" || !owner.enabled_at)
    throw new Refused(
      "the lender's sign-in is not finished; run the owner step first",
    );
  await decryptField(
    {
      activeKeyId: secrets.ENCRYPTION_KEY_ID,
      keys: { [secrets.ENCRYPTION_KEY_ID]: secrets.ENCRYPTION_KEY },
    },
    owner.secret ?? "",
    `mfa:${owner.id}`,
  ).catch(() => {
    throw new Refused(
      "secrets.json does not belong to this database; start again with prepare",
    );
  });
}

async function prepare(base: string, dir: string, id: string, address: URL) {
  if (existsSync(dir))
    throw new Refused(
      `${slash(relative(ROOT, dir))} already exists. Its keys may be the only ones that open that lender's database, so nothing was changed`,
    );
  const text = makeConfig(dir, id, address);
  checkConfig(base, id, JSON.parse(text.slice(text.indexOf("{"))) as Config);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = files(dir);
  save(f.config, text);
  const secrets: Secrets = {
    SESSION_PEPPER: randomBytes(32).toString("hex"),
    ENCRYPTION_KEY_ID: `${id}-1`,
    ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  };
  save(f.secrets, `${JSON.stringify(secrets, null, 2)}\n`);
  save(f.database, "");
  const db = openSqliteFile(f.database);
  try {
    return (await applyMigrations(db, MIGRATIONS)).length;
  } finally {
    db.close();
  }
}

/** The two existing, tested operator steps, with this lender's keys. Prompts and one-time secrets go to `io` only. */
async function owner(dir: string, email: string, io: LenderIo) {
  const f = files(dir);
  const env = { ...readSecrets(f.secrets) };
  const op: OperatorIo = {
    ...io,
    openDb: (p, o) => openSqliteFile(p, o),
    migrationsDir: MIGRATIONS,
  };
  const args = ["--sqlite", f.database, "--identifier", email, "--yes"];
  for (const cmd of ["bootstrap-owner", "confirm-owner"]) {
    const code = await runOperator([cmd, ...args], env, op);
    if (code !== 0)
      throw new Refused(
        "the lender's sign-in was not finished. Unless it already exists, run the owner step again: it starts over with a new authenticator secret",
      );
  }
}

async function finish(
  base: string,
  dir: string,
  id: string,
  databaseId: string,
) {
  if (!UUID.test(databaseId))
    throw new Refused(
      "--database-id must be the id that `wrangler d1 create` showed",
    );
  const f = files(dir);
  const config = readJsonc<Config>(f.config);
  const now = config.d1_databases?.[0]?.database_id;
  if (now !== NO_DATABASE && now !== databaseId)
    throw new Refused(
      "these settings already have a different database id; nothing was changed",
    );
  if (config.d1_databases?.[0]) config.d1_databases[0].database_id = databaseId;
  checkConfig(base, id, config);
  const db = openSqliteFile(f.database);
  try {
    await checkDatabase(db, readSecrets(f.secrets));
    const migrations = (
      await db.all<{ name: string }>(
        "SELECT name FROM operator_migrations ORDER BY name",
      )
    ).map((r) => r.name);
    const r = await exportForD1(db, migrations);
    save(f.importSql, r.sql);
    save(
      f.config,
      readFileSync(f.config, "utf8").replace(NO_DATABASE, databaseId),
    );
    return r;
  } finally {
    db.close();
  }
}

/** The Cloudflare commands, in one place so that the dry run rehearses exactly what is printed. */
const cloudflare = (dir: string, id: string) => {
  const at = (p: string) => slash(relative(ROOT, p));
  const f = files(dir);
  return {
    create: ["d1", "create", workerName(id), "--location", "oc"],
    load: [
      ...["d1", "execute", "DB", "--config", at(f.config)],
      ...["--remote", "--file", at(f.importSql)],
    ],
    deploy: [
      ...["deploy", "--config", at(f.config)],
      ...["--secrets-file", at(f.secrets)],
    ],
  };
};
const show = (args: string[]) => `npx wrangler ${args.join(" ")}`;

async function dryRun(base: string, id: string, address: URL, io: LenderIo) {
  // inside the same folder as real copies, because the settings point to the app's files by relative path
  const dir = join(base, `.dry-run-${randomBytes(4).toString("hex")}`);
  const real = join(base, id);
  const ours = (cmd: string) => `npm run lender -- ${cmd}`;
  const c = cloudflare(real, id);
  const rehearse = cloudflare(dir, id);
  let n = 0;
  const step = (title: string, command: string | null, by: string) => {
    io.out("");
    io.out(`Step ${++n} of 9: ${title}`);
    io.out(`  Who:     ${by}`);
    if (command) io.out(`  Command: ${command}`);
  };
  const result = (text: string) => io.out(`  Dry run: ${text}`);
  const wrangler = (args: string[]) => {
    const r = io.wrangler(args);
    if (!r.ok) throw new Refused(`wrangler stopped:\n${r.output}`);
    return r.output;
  };

  io.out(`DRY RUN for a made-up lender "${id}" at ${address.origin}`);
  io.out("Nothing is created on Cloudflare. Everything made here is deleted.");
  try {
    step(
      "make the settings, keys and empty database",
      ours(`prepare --id ${id} --address ${address.origin} --yes`),
      "you",
    );
    const migrations = await prepare(base, dir, id, address);
    result(
      `done. Worker and database "${workerName(id)}", new keys (not shown), ${migrations} database updates applied`,
    );

    step(
      "create the lender's sign-in",
      ours(`owner --id ${id} --email <lender's email> --yes`),
      "the lender, at your computer",
    );
    const passphrase = randomBytes(18).toString("base64url");
    let secret = "";
    let codes = 0;
    await owner(dir, "lender@example.test", {
      ...io,
      stdoutIsTty: true, // this screen is thrown away, not printed
      out: (l) => {
        secret = /^Secret: ([A-Z2-7]+)$/.exec(l)?.[1] ?? secret;
        if (/^\s+\d+\. /.test(l)) codes++;
      },
      readSecret: async () => passphrase,
      readLine: async () => totpAt(secret, Date.parse(io.now()) / 1000),
    });
    result(
      `done with a made-up person. Passphrase set, authenticator confirmed, ${codes} recovery codes made (not shown)`,
    );

    step("create the database on Cloudflare", show(c.create), "you, by hand");
    const databaseId = [8, 4, 4, 4, 12]
      .map((len) =>
        Array.from({ length: len }, () => randomInt(16).toString(16)).join(""),
      )
      .join("-");
    result("NOT run. A made-up database id is used below");

    step(
      "record the database id and check everything",
      ours(`finish --id ${id} --database-id <id from step 3> --yes`),
      "you",
    );
    const r = await finish(base, dir, id, databaseId);
    result(
      `done. Lending is off; no products, rates, fees, people or loans; import.sql has ${r.tables} tables`,
    );

    step(
      "store the keys and settings in two safe private places",
      null,
      "you, by hand",
    );
    result(
      `nothing to do. The files would be secrets.json and wrangler.jsonc in ${slash(relative(ROOT, real))}`,
    );

    step(
      "load the database, once, while it is empty",
      show(c.load),
      "you, by hand",
    );
    const local = [
      ...rehearse.load.filter((a) => a !== "--remote"),
      ...["--local", "--persist-to", slash(relative(ROOT, join(dir, "d1")))],
      "--yes",
    ];
    wrangler(local);
    result("NOT run on Cloudflare. Loaded into a throwaway database here");

    step("put the app online", show(c.deploy), "you, by hand");
    wrangler([...rehearse.deploy, "--dry-run"]);
    result("NOT run on Cloudflare. The app builds with these settings");

    step(
      "open the address, sign in and fill in Settings > Your business",
      null,
      "the lender",
    );
    result(`nothing to do. The address would be ${address.origin}`);

    step(
      "delete secrets.json, import.sql and database.sqlite from this computer",
      null,
      "you, by hand",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  result("done. The made-up lender's folder was deleted");
  io.out("");
  io.out("Dry run finished: all 9 steps shown, nothing left behind.");
}

const VALUES: Record<string, string[]> = {
  "dry-run": ["--id", "--address"],
  prepare: ["--id", "--address"],
  owner: ["--id", "--email"],
  finish: ["--id", "--database-id"],
};

export async function runLender(
  argv: string[],
  io: LenderIo,
  base = join(ROOT, ".lenders"),
): Promise<number> {
  try {
    const [cmd = "", ...rest] = argv;
    if (cmd === "--help" || cmd === "-h") {
      io.out(USAGE);
      return 0;
    }
    const allowed = VALUES[cmd];
    if (!allowed) throw new Refused(`unknown or missing command\n\n${USAGE}`);
    const flags = new Map<string, string>();
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--yes" && cmd !== "dry-run") flags.set(a, "");
      else if (allowed.includes(a) && rest[i + 1]?.startsWith("--") === false)
        flags.set(a, rest[++i]!);
      // the text itself is not repeated: it could be a secret typed by mistake
      else throw new Refused(`option ${i + 1} is not understood\n\n${USAGE}`);
    }
    const id = checkId(flags.get("--id"));
    const dir = join(base, id);
    const address = () => checkAddress(flags.get("--address"), id);
    if (cmd === "dry-run") {
      await dryRun(base, id, address(), io);
      return 0;
    }
    if (!flags.has("--yes"))
      throw new Refused(
        `${cmd} writes files on this computer: add --yes to go ahead (nothing was changed)`,
      );
    if (cmd !== "prepare" && !existsSync(files(dir).database))
      throw new Refused("run prepare for this lender first");
    const c = cloudflare(dir, id);
    const at = slash(relative(ROOT, dir));
    if (cmd === "prepare") {
      await prepare(base, dir, id, address());
      io.out(`Prepared ${at}. Keys made, not shown.`);
      io.out(
        `Next, with the lender present: npm run lender -- owner --id ${id} --email <lender's email> --yes`,
      );
    } else if (cmd === "owner") {
      const email = flags.get("--email");
      if (!email) throw new Refused("--email <lender's email> is required");
      await owner(dir, email, io);
      io.out(
        "When the lender has written down the recovery codes, clear this window.",
      );
      io.out(`Next, create the database: ${show(c.create)}`);
      io.out(
        `Then: npm run lender -- finish --id ${id} --database-id <the id it shows> --yes`,
      );
    } else {
      await finish(base, dir, id, flags.get("--database-id") ?? "");
      io.out("All checks passed. Lending is off and the database is empty.");
      io.out(
        `Next, store ${at}/secrets.json and ${at}/wrangler.jsonc in two safe private places.`,
      );
      io.out("Then, in this order. Both change your Cloudflare account:");
      io.out(`  1. ${show(c.load)}`);
      io.out(`  2. ${show(c.deploy)}`);
      io.out("Then follow docs/new-lender.md from step 8.");
    }
    return 0;
  } catch (e) {
    io.err(
      e instanceof Refused
        ? `Stopped: ${e.message}`
        : "Stopped: unexpected failure (details withheld so no secret can leak).",
    );
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const wranglerJs = join(
    dirname(fileURLToPath(import.meta.resolve("wrangler/package.json"))),
    "bin/wrangler.js",
  );
  process.exitCode = await runLender(process.argv.slice(2), {
    ...terminalIo,
    wrangler(args) {
      // belt and braces: this script must never be able to change anything on Cloudflare
      if (!args.includes("--local") && !args.includes("--dry-run"))
        throw new Error("only --local or --dry-run");
      const r = spawnSync(process.execPath, [wranglerJs, ...args], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      });
      return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` };
    },
  });
}
