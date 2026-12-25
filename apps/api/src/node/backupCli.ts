import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  BackupError,
  type Report,
  differences,
  inspect,
  loadSql,
  makeBackup,
  restoreInto,
  unsealBackup,
} from "./backup";
import { type FileDb, openSqliteFile } from "./sqliteFile";

/*
 * Backup commands (see docs/backup-and-restore.md). Works on files on this computer only: it never contacts Cloudflare, so it cannot
 * overwrite a live database. The key comes from the environment (BACKUP_KEY), never from the command line. No existing file is ever
 * replaced, and no names, amounts, SQL or keys are printed.
 */

const USAGE = `Usage: npm run backup -- <command> [options]     (BACKUP_KEY must be set in the environment)

  seal     --sql <export.sql> --out <new file>   check, encrypt and test-restore an export   (or --sqlite <file> instead of --sql)
           --delete-sql                          then delete the readable export
  verify   --in <backup>                         open a backup and test-restore it in memory
  restore  --in <backup> --sqlite <new file>     rebuild it as a new local database file
  unseal   --in <backup> --sql <new file>        write READABLE SQL for loading into a NEW, EMPTY D1 database
  compare  --in <backup> --sql <export.sql>      prove that a restored database equals the backup   (or --sqlite <file>)`;

const OPTIONS: Record<string, string[]> = {
  seal: ["--sql", "--sqlite", "--out", "--delete-sql"],
  verify: ["--in"],
  restore: ["--in", "--sqlite"],
  unseal: ["--in", "--sql"],
  compare: ["--in", "--sql", "--sqlite"],
};

class UsageError extends Error {}

export interface BackupIo {
  out(line: string): void;
  err(line: string): void;
  now(): string;
  migrationsDir: string;
}

function parse(argv: string[]) {
  const [cmd = "", ...rest] = argv;
  const allowed = OPTIONS[cmd];
  if (!allowed) throw new UsageError("unknown or missing command");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    // the value is not repeated: it may be a key typed in the wrong place
    if (!allowed.includes(a))
      throw new UsageError(
        `unknown option for ${cmd} (the key is only read from BACKUP_KEY)`,
      );
    if (a === "--delete-sql") flags.set(a, "1");
    else {
      const v = rest[++i];
      if (!v || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      flags.set(a, v);
    }
  }
  const need = (f: string) => {
    const v = flags.get(f);
    if (!v) throw new UsageError(`${cmd} needs ${f}`);
    return v;
  };
  return { cmd, flags, need };
}

const write = (path: string, data: string | Buffer) =>
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });

function mustBeNew(path: string) {
  if (existsSync(path))
    throw new BackupError(
      "the output file already exists; nothing was changed. Choose a new name",
    );
}

function read(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new BackupError("the input file cannot be read; check the path");
  }
}

/** The database behind --sql or --sqlite. */
function source(flags: Map<string, string>): FileDb {
  const sql = flags.get("--sql");
  const file = flags.get("--sqlite");
  if (!sql === !file) throw new UsageError("give either --sql or --sqlite");
  if (file) {
    if (!existsSync(file))
      throw new BackupError("the input file cannot be read; check the path");
    return openSqliteFile(file);
  }
  const text = read(sql!).toString("utf8");
  const db = openSqliteFile(":memory:", { create: true });
  try {
    loadSql(db, text);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

function describe(io: BackupIo, r: Report) {
  const n = (t: string) => r.manifest.tables[t]?.rows ?? 0;
  io.out(`Backup made: ${r.manifest.createdAt}`);
  io.out(
    `Holds: ${n("borrowers")} borrowers, ${n("loans")} loans, ${n("payments")} payments, ${n("journals")} journal entries, ${r.auditEvents} audit entries`,
  );
  io.out(`Database version: ${r.manifest.migrations.at(-1)}`);
  if (r.filesNotIncluded)
    io.out(
      `WARNING: ${r.filesNotIncluded} uploaded file(s) are listed but are NOT in this backup; copy the file store separately`,
    );
  for (const w of r.warnings) io.out(`WARNING: ${w}`);
}

export async function runBackup(
  argv: string[],
  env: Record<string, string | undefined>,
  io: BackupIo,
): Promise<number> {
  let db: FileDb | undefined;
  try {
    if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
      io.out(USAGE);
      return argv.length ? 0 : 2;
    }
    const { cmd, flags, need } = parse(argv);
    const key = env.BACKUP_KEY ?? "";
    if (!/^[0-9a-f]{64}$/i.test(key))
      throw new UsageError("BACKUP_KEY is not set, or not 64 hex characters");
    if (key.toLowerCase() === env.ENCRYPTION_KEY?.toLowerCase())
      throw new UsageError("BACKUP_KEY must differ from ENCRYPTION_KEY");

    if (cmd === "seal") {
      const out = need("--out");
      const sql = flags.get("--sql");
      if (flags.has("--delete-sql") && !sql)
        throw new UsageError("--delete-sql goes with --sql");
      mustBeNew(out);
      db = source(flags);
      const { file, report } = await makeBackup(
        db,
        key,
        io.migrationsDir,
        io.now(),
      );
      write(out, file);
      if (!read(out).equals(file))
        throw new BackupError("the backup was not written correctly");
      describe(io, report);
      if (flags.has("--delete-sql")) rmSync(sql!);
      else if (sql)
        io.out(
          "WARNING: the readable export is still on this computer; delete it",
        );
      io.out("OK: encrypted, and a trial restore was identical");
      return 0;
    }

    const backup = unsealBackup(key, read(need("--in")));

    if (cmd === "compare") {
      db = source(flags);
      const r = await inspect(db, io.migrationsDir, backup.manifest.createdAt);
      const diff = differences(backup.manifest, r.manifest);
      if (diff.length) {
        io.err("NOT identical (backup, then the database):");
        for (const d of diff) io.err(`  ${d}`);
        return 1;
      }
      describe(io, r);
      io.out("OK: the database is identical to the backup");
      return 0;
    }

    const target =
      cmd === "restore"
        ? need("--sqlite")
        : cmd === "unseal"
          ? need("--sql")
          : undefined;
    if (target) mustBeNew(target);
    // always proved in memory first, so a bad backup never leaves a half-made file
    const trial = openSqliteFile(":memory:", { create: true });
    let report: Report;
    try {
      report = await restoreInto(trial, backup, io.migrationsDir);
    } finally {
      trial.close();
    }
    if (cmd === "restore") {
      write(target!, "");
      db = openSqliteFile(target!);
      report = await restoreInto(db, backup, io.migrationsDir);
    }
    if (cmd === "unseal") write(target!, backup.sql);
    describe(io, report);
    io.out(
      cmd === "unseal"
        ? "OK: SQL written. It is READABLE: load it into a NEW, EMPTY database, then delete it"
        : "OK: the restored copy is identical to the original",
    );
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`Error: ${e.message}`);
      io.err("Run with --help for usage.");
      return 2;
    }
    io.err(
      e instanceof BackupError
        ? `Error: ${e.message}`
        : "Error: unexpected failure (details withheld so no record can leak). Check the paths and the free disk space.",
    );
    return 1;
  } finally {
    db?.close();
  }
}
