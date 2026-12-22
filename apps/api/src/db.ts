export type Param = string | number | null;
export interface Stmt {
  sql: string;
  params: Param[];
}

/** Minimal async DB port. The D1 adapter and the test adapter both implement it; `batch` MUST be atomic. */
export interface Db {
  first<T = Record<string, unknown>>(
    sql: string,
    params?: Param[],
  ): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T[]>;
  run(sql: string, params?: Param[]): Promise<{ changes: number }>;
  batch(stmts: Stmt[]): Promise<void>;
}

export const stmt = (sql: string, ...params: Param[]): Stmt => ({
  sql,
  params,
});

/** Cloudflare D1 adapter. D1's batch() runs all statements in one transaction and rolls back on any failure. */
export function d1Adapter(d1: D1DatabaseLike): Db {
  const prep = (sql: string, p: Param[] = []) => d1.prepare(sql).bind(...p);
  return {
    async first<T>(sql: string, p?: Param[]) {
      return (await prep(sql, p).first<T>()) ?? null;
    },
    async all<T>(sql: string, p?: Param[]) {
      return (await prep(sql, p).all<T>()).results;
    },
    async run(sql, p) {
      const r = await prep(sql, p).run();
      return { changes: r.meta?.changes ?? 0 };
    },
    async batch(stmts) {
      await d1.batch(stmts.map((s) => prep(s.sql, s.params)));
    },
  };
}

/** Structural subset of Cloudflare's D1Database so this package needs no Workers types. */
export interface D1DatabaseLike {
  prepare(sql: string): {
    bind(...p: Param[]): {
      first<T>(): Promise<T | null>;
      all<T>(): Promise<{ results: T[] }>;
      run(): Promise<{ meta?: { changes?: number } }>;
    };
  };
  batch(stmts: unknown[]): Promise<unknown>;
}

/**
 * Optimistic-lock guard. Emit the two statements together: the UPDATE only matches the expected row_version, and if it
 * matched nothing the guard insert violates NOT NULL, aborting and rolling back the entire batch.
 * (Relies on SQLite changes() inside the batch transaction; must be re-verified on real D1.)
 */
export function versionGuardedUpdate(
  table: string,
  id: string,
  expectedVersion: number,
  setSql: string,
  setParams: Param[],
): Stmt[] {
  if (!/^[a-z_]+$/.test(table)) throw new Error("invalid table name");
  return [
    stmt(
      `UPDATE ${table} SET ${setSql}, row_version = row_version + 1 WHERE id = ? AND row_version = ?`,
      ...setParams,
      id,
      expectedVersion,
    ),
    stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
  ];
}
