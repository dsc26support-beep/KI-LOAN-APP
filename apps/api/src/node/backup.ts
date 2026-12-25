import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { verifyAuditChain } from "../audit";
import { type FileDb, applyMigrations, openSqliteFile } from "./sqliteFile";

/*
 * Encrypted backups (Node only, never imported by the Worker, touches no network). See docs/backup-and-restore.md.
 *
 * A backup file holds, compressed and sealed with AES-256-GCM under the BACKUP_KEY:
 *   - SQL that rebuilds the whole database in an EMPTY one, and
 *   - a manifest: row count and fingerprint of every table, taken from the original, so a restore can be proved exact.
 *
 * Why not simply keep the file `wrangler d1 export` writes:
 *   - it is readable by anyone who finds it (names, phones, loans);
 *   - it leaves out SQLite's internal row numbers. The app relies on the row numbers of `payments` (a schedule counts only payments
 *     made after it), so our SQL writes them out;
 *   - a row larger than D1's 100 KB statement limit (a big logo) could not be loaded back. Our SQL writes such a value in pieces;
 *   - an export that was cut short looks like a good one. Here every table, index and trigger is compared with the migrations.
 */

const MAGIC = "KLBACKUP1";
/** D1 refuses a statement over 100,000 bytes; stay well under it. */
export const MAX_STATEMENT_BYTES = 90_000;
const PIECE_CHARS = 4_000; // at most 16 KB each, so a row with many long values still fits

/** Safe to show: messages never contain row data, SQL or keys. */
export class BackupError extends Error {}

export interface TableMark {
  rows: number;
  sha256: string;
}
export interface Manifest {
  createdAt: string;
  schemaSha256: string;
  migrations: string[];
  tables: Record<string, TableMark>;
}
export interface Report {
  manifest: Manifest;
  auditEvents: number;
  /** files the rows point to (receipts, payment proof); the files themselves are never in a database backup */
  filesNotIncluded: number;
  warnings: string[];
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MIGRATION_TABLES = ["d1_migrations", "operator_migrations"];

/** Same meaning, same text: comments and spacing may change on the way through D1. Quoted text is left alone. */
const tidy = (sql: string) =>
  sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\s+/g, (m) =>
      m[0] === "'" || m[0] === '"' ? m : " ",
    )
    .replace(/ +/g, " ")
    .trim()
    .replace(/;$/, "");

interface SchemaObject {
  type: string;
  name: string;
  sql: string;
}
const schemaOf = (db: FileDb) =>
  db.all<SchemaObject>(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY rowid",
  );

async function columnsOf(db: FileDb, table: string) {
  const cols = await db.all<{ name: string; type: string; pk: number }>(
    `PRAGMA table_info(${q(table)})`,
  );
  const pk = cols.filter((c) => c.pk > 0);
  // an INTEGER PRIMARY KEY is the row number itself; everywhere else it is hidden and must be written out
  const hiddenRowid = !(
    pk.length === 1 && pk[0]!.type.toUpperCase() === "INTEGER"
  );
  return { names: cols.map((c) => c.name), hiddenRowid };
}

/** Every row as SQL literals, in row-number order. quote() is exact for whole numbers, text and empty values. */
async function literalRows(db: FileDb, table: string) {
  const { names, hiddenRowid } = await columnsOf(db, table);
  const nul = names.map((c) => `instr(${q(c)}, char(0)) > 0`).join(" OR ");
  if (await db.first(`SELECT 1 AS x FROM ${q(table)} WHERE ${nul} LIMIT 1`))
    throw new BackupError(
      `table ${table} holds text that cannot be copied exactly`,
    );
  const rows = await db.all<Record<string, string>>(
    `SELECT CAST(rowid AS TEXT) AS r, ${names.map((c, i) => `quote(${q(c)}) AS c${i}`).join(", ")} FROM ${q(table)} ORDER BY rowid`,
  );
  return {
    names,
    hiddenRowid,
    rows: rows.map((r) => ({
      rowid: r.r!,
      values: names.map((_, i) => r[`c${i}`]!),
    })),
  };
}

const tablesOf = (objects: SchemaObject[]) =>
  objects.filter((o) => o.type === "table");

async function sequences(db: FileDb) {
  const has = await db.first(
    "SELECT 1 AS x FROM sqlite_master WHERE name = 'sqlite_sequence'",
  );
  return has
    ? db.all<{ name: string; seq: number }>(
        "SELECT name, seq FROM sqlite_sequence ORDER BY name",
      )
    : [];
}

export async function manifestOf(
  db: FileDb,
  createdAt: string,
): Promise<Manifest> {
  const objects = await schemaOf(db);
  const tables: Record<string, TableMark> = {};
  for (const t of tablesOf(objects)) {
    const { names, rows } = await literalRows(db, t.name);
    const h = createHash("sha256").update(JSON.stringify(names));
    for (const r of rows) h.update(`\n${JSON.stringify([r.rowid, r.values])}`);
    tables[t.name] = { rows: rows.length, sha256: h.digest("hex") };
  }
  const seq = await sequences(db);
  tables.sqlite_sequence = {
    rows: seq.length,
    sha256: sha(JSON.stringify(seq.map((s) => [s.name, s.seq]))),
  };
  const migrations: string[] = [];
  for (const t of MIGRATION_TABLES)
    if (tables[t])
      for (const r of await db.all<{ name: string }>(`SELECT name FROM ${t}`))
        if (!migrations.includes(r.name)) migrations.push(r.name);
  return {
    createdAt,
    schemaSha256: sha(
      JSON.stringify(
        objects
          .map((o) => [o.type, o.name, tidy(o.sql)])
          .sort((a, b) => (a.join(" ") < b.join(" ") ? -1 : 1)),
      ),
    ),
    migrations: migrations.sort(),
    tables,
  };
}

/** The differences between two manifests, in words that hold no row data. Empty means identical. */
export function differences(a: Manifest, b: Manifest): string[] {
  const out: string[] = [];
  if (a.schemaSha256 !== b.schemaSha256)
    out.push("the tables, indexes or rules are not the same");
  for (const t of new Set([
    ...Object.keys(a.tables),
    ...Object.keys(b.tables),
  ])) {
    const x = a.tables[t];
    const y = b.tables[t];
    if (!x || !y) out.push(`${t}: missing on one side`);
    else if (x.rows !== y.rows)
      out.push(`${t}: ${x.rows} rows, then ${y.rows}`);
    else if (x.sha256 !== y.sha256) out.push(`${t}: contents differ`);
  }
  return out;
}

/** SQL that rebuilds the database in an empty one: tables, rows, then indexes and triggers (which would refuse old rows). */
export async function restoreSql(db: FileDb): Promise<string> {
  const objects = await schemaOf(db);
  const out = ["PRAGMA defer_foreign_keys = ON;"];
  const push = (s: string) => {
    if (Buffer.byteLength(s) > MAX_STATEMENT_BYTES)
      throw new BackupError("a record is too large to be restored safely");
    out.push(s);
  };
  for (const t of tablesOf(objects)) push(`${t.sql};`);
  for (const t of tablesOf(objects)) {
    const { names, hiddenRowid, rows } = await literalRows(db, t.name);
    const cols = [...(hiddenRowid ? ["rowid"] : []), ...names.map(q)].join(",");
    for (const r of rows) {
      const later: string[] = [];
      const values = r.values.map((v, i) => {
        if (v[0] !== "'" || v.length <= PIECE_CHARS) return v;
        const chars = [...v.slice(1, -1).replace(/''/g, "'")];
        const pieces: string[] = [];
        for (let at = 0; at < chars.length; at += PIECE_CHARS)
          pieces.push(
            `'${chars
              .slice(at, at + PIECE_CHARS)
              .join("")
              .replace(/'/g, "''")}'`,
          );
        for (const p of pieces.slice(1))
          later.push(
            `UPDATE ${q(t.name)} SET ${q(names[i]!)} = ${q(names[i]!)} || ${p} WHERE rowid = ${r.rowid};`,
          );
        return pieces[0]!;
      });
      push(
        `INSERT INTO ${q(t.name)} (${cols}) VALUES (${[...(hiddenRowid ? [r.rowid] : []), ...values].join(",")});`,
      );
      later.forEach(push);
    }
  }
  const seq = await sequences(db);
  if (seq.length) {
    push("DELETE FROM sqlite_sequence;");
    for (const s of seq)
      push(
        `INSERT INTO sqlite_sequence(name, seq) VALUES ('${s.name.replace(/'/g, "''")}', ${s.seq});`,
      );
  }
  for (const o of objects) if (o.type !== "table") push(`${o.sql};`);
  return `${out.join("\n")}\n`;
}

/**
 * Loads SQL (an export or our own) into an empty database, all or nothing. Links between tables are checked afterwards by inspect():
 * D1 writes a table's rows before it creates the tables they point to, which SQLite refuses while it is checking links.
 */
export function loadSql(db: FileDb, sql: string): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN");
    db.exec(sql);
    db.exec("COMMIT");
  } catch {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw new BackupError(
      "the SQL could not be loaded: it is damaged, incomplete or not an export of this app",
    );
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/** Refuses a database that is damaged, incomplete or not this app's. Nothing is changed. */
export async function inspect(
  db: FileDb,
  migrationsDir: string,
  createdAt: string,
): Promise<Report> {
  const have = new Set((await schemaOf(db)).map((o) => o.name));
  for (const t of ["users", "loans", "payments", "journals", "audit_events"])
    if (!have.has(t))
      throw new BackupError(`not a complete copy of this app: no ${t} table`);
  const manifest = await manifestOf(db, createdAt);

  if (!manifest.migrations.length)
    throw new BackupError("the list of applied migrations is missing");
  // rebuild the schema from the same migrations: a copy that was cut short loses its indexes and triggers first
  const fresh = openSqliteFile(":memory:", { create: true });
  try {
    const known = await applyMigrations(fresh, migrationsDir, undefined, (n) =>
      manifest.migrations.includes(n),
    );
    const unknown = manifest.migrations.filter((m) => !known.includes(m));
    if (unknown.length)
      throw new BackupError(
        `made by a newer version of the app (${unknown.join(", ")}); use that version's code`,
      );
    const list = async (d: FileDb) =>
      new Map(
        (await schemaOf(d))
          .filter((o) => !MIGRATION_TABLES.includes(o.name))
          .map((o) => [o.name, tidy(o.sql)]),
      );
    const want = await list(fresh);
    const got = await list(db);
    const wrong = [...new Set([...want.keys(), ...got.keys()])].filter(
      (n) => want.get(n) !== got.get(n),
    );
    if (wrong.length)
      throw new BackupError(
        `the structure does not match the migrations: ${wrong.slice(0, 5).join(", ")}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ""}`,
      );
  } finally {
    fresh.close();
  }

  const ok = await db.first<{ integrity_check: string }>(
    "PRAGMA integrity_check",
  );
  if (ok?.integrity_check !== "ok")
    throw new BackupError("the database file is damaged");
  if ((await db.all("PRAGMA foreign_key_check")).length)
    throw new BackupError("some records point to records that are missing");
  const chain = await verifyAuditChain(db);
  if (!chain.ok)
    throw new BackupError(
      `the audit record does not add up at entry ${chain.atSeq}`,
    );
  if (
    await db.first(
      "SELECT 1 AS x FROM journals j LEFT JOIN journal_lines l ON l.journal_id = j.id WHERE j.status = 'POSTED' GROUP BY j.id HAVING COUNT(l.id) < 2 OR SUM(l.debit_cents) <> SUM(l.credit_cents) LIMIT 1",
    )
  )
    throw new BackupError("the books do not balance");

  const warnings: string[] = [];
  if (
    await db.first(
      "SELECT 1 AS x FROM payments a JOIN payments b ON b.loan_id = a.loan_id AND b.rowid > a.rowid AND b.posted_at < a.posted_at LIMIT 1",
    )
  )
    warnings.push(
      "payments of one loan are not in the order they were recorded; check its schedule after a restore",
    );
  const files = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM attachments WHERE scan_status <> 'INFECTED'",
  );
  return {
    manifest,
    auditEvents: chain.count,
    filesNotIncluded: files!.n,
    warnings,
  };
}

/* ---- the sealed file */

function keyBytes(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(hex))
    throw new BackupError("BACKUP_KEY must be 64 hex characters");
  return Buffer.from(hex, "hex");
}

export function sealBackup(
  key: string,
  payload: { manifest: Manifest; sql: string },
): Buffer {
  const iv = randomBytes(12);
  // readable without the key, and protected from change: only when it was made
  const head = Buffer.from(
    `${MAGIC}\n${JSON.stringify({ createdAt: payload.manifest.createdAt, iv: iv.toString("hex") })}\n`,
  );
  const c = createCipheriv("aes-256-gcm", keyBytes(key), iv);
  c.setAAD(head);
  const body = Buffer.concat([
    c.update(gzipSync(JSON.stringify(payload))),
    c.final(),
  ]);
  return Buffer.concat([head, body, c.getAuthTag()]);
}

export function unsealBackup(
  key: string,
  file: Buffer,
): { manifest: Manifest; sql: string } {
  const k = keyBytes(key);
  const first = file.indexOf(10);
  const second = file.indexOf(10, first + 1);
  if (
    file.subarray(0, Math.max(first, 0)).toString() !== MAGIC ||
    second < 0 ||
    file.length < second + 18
  )
    throw new BackupError("this is not a backup file made by this tool");
  try {
    const { iv } = JSON.parse(file.subarray(first + 1, second).toString());
    const d = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "hex"), {
      authTagLength: 16,
    });
    d.setAAD(file.subarray(0, second + 1));
    d.setAuthTag(file.subarray(file.length - 16));
    const plain = Buffer.concat([
      d.update(file.subarray(second + 1, file.length - 16)),
      d.final(),
    ]);
    return JSON.parse(gunzipSync(plain).toString("utf8"));
  } catch {
    throw new BackupError(
      "the backup cannot be opened: wrong BACKUP_KEY, or the file is damaged or was changed",
    );
  }
}

/** Rebuilds the backup in `db` (which must be empty) and proves the result equals the original. */
export async function restoreInto(
  db: FileDb,
  backup: { manifest: Manifest; sql: string },
  migrationsDir: string,
): Promise<Report> {
  if ((await schemaOf(db)).length)
    throw new BackupError("the target database is not empty");
  loadSql(db, backup.sql);
  const report = await inspect(db, migrationsDir, backup.manifest.createdAt);
  const diff = differences(backup.manifest, report.manifest);
  if (diff.length)
    throw new BackupError(
      `the restored copy is not identical: ${diff.join("; ")}`,
    );
  return report;
}

/** Checks a database, seals it, then opens the sealed bytes again and rebuilds them, so every backup is a tested one. */
export async function makeBackup(
  db: FileDb,
  key: string,
  migrationsDir: string,
  now: string,
): Promise<{ file: Buffer; report: Report }> {
  keyBytes(key);
  const report = await inspect(db, migrationsDir, now);
  const file = sealBackup(key, {
    manifest: report.manifest,
    sql: await restoreSql(db),
  });
  const trial = openSqliteFile(":memory:", { create: true });
  try {
    await restoreInto(trial, unsealBackup(key, file), migrationsDir);
  } finally {
    trial.close();
  }
  return { file, report };
}
