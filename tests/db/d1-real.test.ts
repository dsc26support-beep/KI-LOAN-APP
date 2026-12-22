import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../helpers/d1-db";
import { executeCommand } from "../../apps/api/src/command";
import { stmt, versionGuardedUpdate, type Db } from "../../apps/api/src/db";
import { verifyAuditChain } from "../../apps/api/src/audit";

// Runs the production d1Adapter against Miniflare's real D1 implementation (workerd).
let ctx: Awaited<ReturnType<typeof realD1>>;
let db: Db;
const NOW = "2026-12-17T01:00:00.000Z";

beforeAll(async () => {
  ctx = await realD1();
  db = ctx.db;
  await db.run(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('owner','OWNER','o@example.test','x','t','t')",
  );
  for (const n of [1, 2, 3])
    await db.run(
      `INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('u${n}','BORROWER','+686000${n}','x','t','t')`,
    );
}, 60_000);
afterAll(async () => ctx?.dispose());

const lock = (key: string, target: string, expected = 1) =>
  executeCommand({
    db,
    principalId: "owner",
    operation: "user.lock",
    idempotencyKey: key,
    payload: { target, expected },
    now: NOW,
    audit: {
      id: `a-${key}`,
      action: "user.lock",
      resourceType: "user",
      resourceId: target,
      createdAt: NOW,
    },
    build: async () => ({
      statements: versionGuardedUpdate(
        "users",
        target,
        expected,
        "status = ?",
        ["LOCKED"],
      ),
      outcome: { target },
    }),
  });
const count = async (t: string) =>
  (await db.first<{ c: number }>(`SELECT COUNT(*) c FROM ${t}`))!.c;

describe("real D1 (miniflare) semantics", () => {
  it("migrations apply and seed nothing", async () => {
    expect(await count("products")).toBe(0);
    // 0004 seeds 5 chart accounts, 0007 adds 2 (fees); no fee amounts, rates, products or users are ever seeded
    expect(await count("chart_accounts")).toBe(18); // 0010 adds 2 (bad debt expense / recoveries); 0014 adds 8 (equity + expense categories); 0020 adds 1 (retained earnings)
    expect(await count("year_end_closes")).toBe(0); // no close is ever seeded
    expect(await count("business_entries")).toBe(0); // no capital, drawing or expense is ever seeded
    expect(await count("fee_definitions")).toBe(0);
  });
  it("triggers and CHECKs are enforced (unbalanced journal cannot post)", async () => {
    await db.run(
      "INSERT INTO chart_accounts(id,code,name,type,normal_side) VALUES ('c1','9000','Cash','ASSET','DEBIT'),('c2','9100','Rec','ASSET','DEBIT')",
    );
    await db.run(
      "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('j1','T','1','D','2026-12-17','t','d')",
    );
    await db.run(
      "INSERT INTO journal_lines(id,journal_id,account_id,debit_cents,credit_cents) VALUES ('l1','j1','c1',100,0)",
    );
    await db.run(
      "INSERT INTO journal_lines(id,journal_id,account_id,debit_cents,credit_cents) VALUES ('l2','j1','c2',0,99)",
    );
    await expect(
      db.run("UPDATE journals SET status='POSTED' WHERE id='j1'"),
    ).rejects.toThrow(/unbalanced/);
    await expect(db.run("DELETE FROM journal_lines")).rejects.toThrow(
      /immutable/,
    );
  });
  it("version guard: stale version aborts the whole D1 batch (no state, audit or idempotency row)", async () => {
    await expect(lock("stale", "u1", 99)).rejects.toBeDefined();
    expect(
      (await db.first<{ s: string }>(
        "SELECT status s FROM users WHERE id='u1'",
      ))!.s,
    ).toBe("ACTIVE");
    expect(await count("audit_events")).toBe(0);
    expect(await count("idempotency_keys")).toBe(0);
  });
  it("correct version commits; identical retry replays with no extra rows", async () => {
    const a = await lock("k1", "u1");
    const b = await lock("k1", "u1");
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    expect(await count("audit_events")).toBe(1);
    expect(
      (await db.first<{ v: number }>(
        "SELECT row_version v FROM users WHERE id='u1'",
      ))!.v,
    ).toBe(2);
  });
  it("concurrent commands on different rows: chain never forks", async () => {
    await Promise.all([lock("c2", "u2"), lock("c3", "u3")]);
    expect(await verifyAuditChain(db)).toEqual({ ok: true, count: 3 });
  });
  it("concurrent commands on the same row: exactly one wins", async () => {
    await db.run(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('u4','BORROWER','+6860004','x','t','t')",
    );
    const r = await Promise.allSettled([
      lock("r1", "u4"),
      lock("r2", "u4"),
      lock("r3", "u4"),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(
      (await db.first<{ v: number }>(
        "SELECT row_version v FROM users WHERE id='u4'",
      ))!.v,
    ).toBe(2);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("mid-batch failure rolls back earlier statements", async () => {
    await expect(
      db.batch([
        stmt("UPDATE users SET status='DISABLED' WHERE id='u1'"),
        stmt("INSERT INTO no_such_table VALUES (1)"),
      ]),
    ).rejects.toBeDefined();
    expect(
      (await db.first<{ s: string }>(
        "SELECT status s FROM users WHERE id='u1'",
      ))!.s,
    ).toBe("LOCKED");
  });
});
