import type { AuthDeps } from "../auth";
import { bootstrapOwner, confirmOwnerEnrolment } from "../bootstrap";
import { recoverOwner } from "../ownerRecovery";
import { AppError } from "../util";
import { type FileDb, applyMigrations } from "./sqliteFile";

/*
 * Operator CLI (Node only, run by whoever controls the database and the Worker secrets). It is a thin wrapper over the existing,
 * tested library calls (bootstrapOwner, confirmOwnerEnrolment, recoverOwner): it adds NO authentication logic and is NOT reachable
 * over HTTP.
 *
 * Rules enforced here:
 *  - secrets are never accepted on the command line (argv shows up in process lists and shell history); passwords come from a
 *    hidden prompt or stdin, the pepper/keyring from the environment;
 *  - one-time secrets (TOTP secret, recovery codes) are printed only to an interactive terminal unless --allow-non-tty;
 *  - every write needs --yes; recovery additionally needs the identifier typed again (--confirm-identifier);
 *  - errors print a code and a short message, never a password, secret, SQL or stack trace.
 * Backend: a LOCAL SQLite file (what `wrangler dev` uses as its local D1). A remote Cloudflare D1 backend is NOT built.
 */

export interface OperatorIo {
  out(line: string): void;
  err(line: string): void;
  stdoutIsTty: boolean;
  readSecret(prompt: string): Promise<string>;
  readLine(prompt: string): Promise<string>;
  now(): string;
  openDb(path: string, o: { create: boolean }): FileDb;
  migrationsDir: string;
}

const USAGE = `Usage: operator <command> --sqlite <file> [options]

Commands
  migrate           apply pending migrations to a local SQLite database   (--create to make a new file; needs --yes)
  owner-status      read-only summary of the owner account (no secrets)
  bootstrap-owner   create the single owner with a pending authenticator  (--identifier <email>; needs --yes)
  confirm-owner     confirm the authenticator and issue recovery codes   (--identifier <email>; needs --yes)
  recover-owner     offline recovery: new password + new authenticator   (--identifier <email> --confirm-identifier <email>; needs --yes)

Options
  --allow-non-tty   allow one-time secrets to be printed when stdout is not a terminal (they may end up in logs)

Passwords are read from a hidden prompt (or one line of stdin per prompt when not a terminal). They are never accepted as arguments.
Environment for the owner commands: SESSION_PEPPER, ENCRYPTION_KEY_ID, ENCRYPTION_KEY (the same values as the Worker uses).`;

const COMMANDS = new Set([
  "migrate",
  "owner-status",
  "bootstrap-owner",
  "confirm-owner",
  "recover-owner",
]);
const BOOL_FLAGS = new Set(["--yes", "--allow-non-tty", "--create"]);
const VALUE_FLAGS = new Set([
  "--sqlite",
  "--identifier",
  "--confirm-identifier",
]);

class UsageError extends Error {}

function parse(argv: string[]): { cmd: string; flags: Map<string, string> } {
  const [cmd, ...rest] = argv;
  if (!cmd || !COMMANDS.has(cmd))
    throw new UsageError("unknown or missing command");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (
      /pass|secret|token|key|code|totp/i.test(a) &&
      !VALUE_FLAGS.has(a) &&
      !BOOL_FLAGS.has(a)
    )
      throw new UsageError(
        "secrets are never accepted on the command line; they are read from a hidden prompt or the environment",
      );
    if (BOOL_FLAGS.has(a)) flags.set(a, "1");
    else if (VALUE_FLAGS.has(a)) {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--"))
        throw new UsageError(`${a} needs a value`);
      flags.set(a, v);
    } else throw new UsageError(`unknown option ${a}`);
  }
  return { cmd, flags };
}

function authDeps(
  env: Record<string, string | undefined>,
  db: FileDb,
  now: () => string,
): AuthDeps {
  const missing: string[] = [];
  if (!env.SESSION_PEPPER || env.SESSION_PEPPER.length < 32)
    missing.push("SESSION_PEPPER (>= 32 characters)");
  if (!env.ENCRYPTION_KEY_ID) missing.push("ENCRYPTION_KEY_ID");
  if (!env.ENCRYPTION_KEY || !/^[0-9a-f]{64}$/i.test(env.ENCRYPTION_KEY))
    missing.push("ENCRYPTION_KEY (64 hex characters)");
  if (missing.length)
    throw new UsageError(
      `missing or invalid environment: ${missing.join(", ")}`,
    );
  return {
    db,
    sms: null,
    pepper: env.SESSION_PEPPER!,
    keyring: {
      activeKeyId: env.ENCRYPTION_KEY_ID!,
      keys: { [env.ENCRYPTION_KEY_ID!]: env.ENCRYPTION_KEY! },
    },
    now,
  };
}

async function newPassword(io: OperatorIo, label: string): Promise<string> {
  const a = await io.readSecret(`${label}: `);
  const b = await io.readSecret(`${label} (again): `);
  if (a !== b)
    throw new UsageError("the two entries did not match; nothing was changed");
  return a;
}

export async function runOperator(
  argv: string[],
  env: Record<string, string | undefined>,
  io: OperatorIo,
): Promise<number> {
  let db: FileDb | undefined;
  try {
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
      io.out(USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    const { cmd, flags } = parse(argv);
    const path = flags.get("--sqlite");
    if (!path) throw new UsageError("--sqlite <file> is required");
    const writes = cmd !== "owner-status";
    if (writes && !flags.has("--yes"))
      throw new UsageError(
        `${cmd} changes the database: add --yes to confirm (nothing was changed)`,
      );
    const identifier = (flags.get("--identifier") ?? "").trim().toLowerCase();
    const needsId =
      cmd === "bootstrap-owner" ||
      cmd === "confirm-owner" ||
      cmd === "recover-owner";
    if (needsId && !identifier)
      throw new UsageError("--identifier <email> is required");
    if (
      cmd === "recover-owner" &&
      (flags.get("--confirm-identifier") ?? "").trim().toLowerCase() !==
        identifier
    )
      throw new UsageError(
        "--confirm-identifier must repeat the identifier exactly: recovery hands the account to whoever runs it",
      );
    const printsSecrets =
      cmd === "bootstrap-owner" ||
      cmd === "confirm-owner" ||
      cmd === "recover-owner";
    if (printsSecrets && !io.stdoutIsTty && !flags.has("--allow-non-tty"))
      throw new UsageError(
        "one-time secrets are only printed to an interactive terminal (or pass --allow-non-tty knowing logs may keep them)",
      );

    const create = cmd === "migrate" && flags.has("--create");
    try {
      db = io.openDb(path, { create });
    } catch {
      throw new UsageError(
        "cannot open that database file (check the path; only `migrate --create` makes a new file)",
      );
    }
    const now = io.now;

    if (cmd === "migrate") {
      const applied = await applyMigrations(db, io.migrationsDir, now);
      io.out(
        applied.length
          ? `Applied ${applied.length} migration(s):\n  ${applied.join("\n  ")}`
          : "Database is up to date.",
      );
      return 0;
    }

    if (cmd === "owner-status") {
      const owners = await db.all<{
        id: string;
        status: string;
        enabled_at: string | null;
        has_mfa: number;
      }>(
        "SELECT u.id AS id, u.status AS status, m.enabled_at AS enabled_at, (m.user_id IS NOT NULL) AS has_mfa FROM users u LEFT JOIN mfa_credentials m ON m.user_id = u.id WHERE u.role = 'OWNER'",
      );
      if (owners.length === 0) {
        io.out("owner: none (run bootstrap-owner)");
        return 0;
      }
      const o = owners[0]!;
      const codes = await db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
        [o.id],
      );
      const sess = await db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND absolute_expires_at > ?",
        [o.id, now()],
      );
      io.out(
        `owner: present (${owners.length} account${owners.length > 1 ? "s: UNEXPECTED, only one owner is allowed" : ""})`,
      );
      io.out(`account status: ${o.status}`);
      io.out(
        `authenticator: ${!o.has_mfa ? "none" : o.enabled_at ? "enabled" : "pending (run confirm-owner)"}`,
      );
      io.out(`unused recovery codes: ${codes?.n ?? 0}`);
      io.out(`live sessions: ${sess?.n ?? 0}`);
      return 0;
    }

    const d = authDeps(env, db, now);
    if (cmd === "bootstrap-owner" || cmd === "recover-owner") {
      const pw = await newPassword(
        io,
        cmd === "bootstrap-owner" ? "Owner passphrase" : "NEW owner passphrase",
      );
      const r =
        cmd === "bootstrap-owner"
          ? await bootstrapOwner(d, { identifier, password: pw })
          : await recoverOwner(d, { identifier, newPassword: pw });
      io.out(
        cmd === "bootstrap-owner"
          ? "Owner created. The authenticator is PENDING: it must be confirmed before the owner can sign in."
          : "Owner recovered. Old password, sessions, authenticator and recovery codes no longer work. The new authenticator is PENDING.",
      );
      io.out(
        "Add this to an authenticator app NOW. It is shown once and is not stored in plaintext anywhere.",
      );
      io.out(`Secret: ${r.totpSecret}`);
      io.out(`URI:    ${r.otpauthUri}`);
      io.out("Next: run confirm-owner with a current code from the app.");
      return 0;
    }

    // confirm-owner
    const pw = await io.readSecret("Owner passphrase: ");
    const totp = (await io.readLine("Current 6-digit code: ")).trim();
    const { recoveryCodes } = await confirmOwnerEnrolment(d, {
      identifier,
      password: pw,
      totp,
      ip: "offline",
    });
    io.out(
      "Authenticator confirmed. Recovery codes (each works once; store them OFFLINE, they cannot be shown again):",
    );
    recoveryCodes.forEach((c, i) =>
      io.out(`  ${String(i + 1).padStart(2, " ")}. ${c}`),
    );
    io.out(
      "The owner can now sign in with the password and a fresh authenticator code.",
    );
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`Error: ${e.message}`);
      io.err("Run with --help for usage.");
      return 2;
    }
    if (e instanceof AppError) {
      io.err(`Error [${e.code}]: ${e.message}`);
      return 1;
    }
    io.err(
      "Error: unexpected failure (details withheld so no secret can leak). Check the database path and that migrations are applied.",
    );
    return 1;
  } finally {
    db?.close();
  }
}
