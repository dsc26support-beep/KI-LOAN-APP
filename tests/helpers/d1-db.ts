import { readFileSync, readdirSync } from "node:fs";
import { Miniflare } from "miniflare";
import { d1Adapter, type D1DatabaseLike, type Db } from "../../apps/api/src/db";

/** Split a migration file into statements. Trigger bodies contain ';', so a trigger ends at a line that is exactly END;. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("--")) continue;
    if (/^CREATE TRIGGER/i.test(t)) inTrigger = true;
    cur.push(line);
    if (inTrigger ? /(^|\s)END;$/i.test(t) : t.endsWith(";")) {
      out.push(cur.join("\n"));
      cur = [];
      inTrigger = false;
    }
  }
  if (cur.length) throw new Error("unterminated SQL statement");
  return out;
}

export async function realD1(): Promise<{
  db: Db;
  raw: D1DatabaseLike & { prepare(sql: string): any };
  dispose: () => Promise<void>;
}> {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: { DB: "test-db" },
  });
  const d1 = (await mf.getD1Database("DB")) as unknown as D1DatabaseLike & {
    prepare(sql: string): any;
  };
  const dir = new URL("../../migrations/", import.meta.url);
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    for (const s of splitSql(readFileSync(new URL(f, dir), "utf8")))
      await (d1 as any).prepare(s).run();
  }
  return { db: d1Adapter(d1), raw: d1, dispose: () => mf.dispose() };
}
