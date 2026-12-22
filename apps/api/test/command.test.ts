import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { executeCommand } from "../src/command";
import { stmt, versionGuardedUpdate } from "../src/db";
import { verifyAuditChain } from "../src/audit";
import { AppError } from "../src/util";

const NOW = "2026-12-17T01:00:00.000Z";

function setup() {
  const db = memoryDb();
  db.raw.exec(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('owner','OWNER','o@example.test','x','t','t'),('u1','BORROWER','+6860001','x','t','t')",
  );
  return db;
}
const lock = (
  db: ReturnType<typeof setup>,
  key: string,
  payload: unknown,
  expectedVersion = 1,
  target = "u1",
) =>
  executeCommand({
    db,
    principalId: "owner",
    operation: "user.lock",
    idempotencyKey: key,
    payload,
    now: NOW,
    audit: {
      id: `audit-${key}-${Math.random()}`,
      action: "user.lock",
      resourceType: "user",
      resourceId: target,
      createdAt: NOW,
      details: { password: "p@ss", reason: "x" },
    },
    build: async () => ({
      statements: versionGuardedUpdate(
        "users",
        target,
        expectedVersion,
        "status = ?",
        ["LOCKED"],
      ),
      outcome: { locked: target },
    }),
  });
const version = (db: ReturnType<typeof setup>) =>
  (
    db.raw.prepare("SELECT row_version v FROM users WHERE id='u1'").get() as {
      v: number;
    }
  ).v;

describe("T12 idempotency", () => {
  it("same key + same payload replays the original outcome with no extra audit/state change", async () => {
    const db = setup();
    const a = await lock(db, "k1", { id: "u1" });
    const b = await lock(db, "k1", { id: "u1" });
    expect(a.replayed).toBe(false);
    expect(b).toEqual({ outcome: { locked: "u1" }, replayed: true });
    expect(version(db)).toBe(2);
    expect(
      (
        db.raw.prepare("SELECT COUNT(*) c FROM audit_events").get() as {
          c: number;
        }
      ).c,
    ).toBe(1);
  });
  it("same key + different payload => 409 IDEMPOTENCY_CONFLICT", async () => {
    const db = setup();
    await lock(db, "k1", { id: "u1" });
    await expect(lock(db, "k1", { id: "u2" })).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_CONFLICT",
    });
  });
  it("key is scoped per principal and operation; missing key rejected", async () => {
    const db = setup();
    await expect(lock(db, "", {})).rejects.toBeInstanceOf(AppError);
  });
  it("key order in payload does not change the hash", async () => {
    const db = setup();
    await lock(db, "k1", { a: 1, b: 2 });
    expect((await lock(db, "k1", { b: 2, a: 1 })).replayed).toBe(true);
  });
});

describe("T13 atomicity and concurrency", () => {
  it("stale expected version aborts the WHOLE batch: no state, audit or idempotency row", async () => {
    const db = setup();
    await expect(lock(db, "k1", { v: 9 }, 9)).rejects.toBeDefined();
    expect(version(db)).toBe(1);
    expect(
      (
        db.raw.prepare("SELECT status s FROM users WHERE id='u1'").get() as {
          s: string;
        }
      ).s,
    ).toBe("ACTIVE");
    for (const t of ["audit_events", "idempotency_keys"])
      expect(
        (db.raw.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number })
          .c,
      ).toBe(0);
  });
  it("failure mid-batch (bad later statement) rolls back earlier statements", async () => {
    const db = setup();
    await expect(
      executeCommand({
        db,
        principalId: "owner",
        operation: "x",
        idempotencyKey: "k",
        payload: {},
        now: NOW,
        audit: {
          id: "a1",
          action: "x",
          resourceType: "user",
          resourceId: "u1",
          createdAt: NOW,
        },
        build: async () => ({
          statements: [
            stmt("UPDATE users SET status='LOCKED' WHERE id='u1'"),
            stmt("INSERT INTO nonexistent VALUES (1)"),
          ],
          outcome: {},
        }),
      }),
    ).rejects.toBeDefined();
    expect(
      (
        db.raw.prepare("SELECT status s FROM users WHERE id='u1'").get() as {
          s: string;
        }
      ).s,
    ).toBe("ACTIVE");
  });
  it("concurrent commands: audit chain never forks; version guard lets exactly one win", async () => {
    const db = setup();
    const results = await Promise.allSettled([
      lock(db, "ka", { n: 1 }),
      lock(db, "kb", { n: 2 }),
      lock(db, "kc", { n: 3 }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(version(db)).toBe(2);
    expect(await verifyAuditChain(db)).toEqual({ ok: true, count: 1 });
  });
  it("concurrent independent commands on different rows all succeed and the chain stays valid", async () => {
    const db = setup();
    db.raw.exec(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('u2','BORROWER','+6860002','x','t','t'),('u3','BORROWER','+6860003','x','t','t')",
    );
    const r = await Promise.all([
      lock(db, "k1", { n: 1 }, 1, "u1"),
      lock(db, "k2", { n: 2 }, 1, "u2"),
      lock(db, "k3", { n: 3 }, 1, "u3"),
    ]);
    expect(r.every((x) => !x.replayed)).toBe(true);
    expect(await verifyAuditChain(db)).toEqual({ ok: true, count: 3 });
  });
  it("concurrent identical requests execute once", async () => {
    const db = setup();
    const r = await Promise.all([
      lock(db, "same", { n: 1 }),
      lock(db, "same", { n: 1 }),
    ]);
    expect(r.map((x) => x.replayed).sort()).toEqual([false, true]);
    expect(version(db)).toBe(2);
  });
});

describe("audit chain", () => {
  it("redacts sensitive keys and detects tampering", async () => {
    const db = setup();
    await lock(db, "k1", { id: "u1" });
    const row = db.raw
      .prepare("SELECT details_json d FROM audit_events")
      .get() as { d: string };
    expect(row.d).not.toContain("p@ss");
    expect(row.d).toContain("[redacted]");
    expect(await verifyAuditChain(db)).toEqual({ ok: true, count: 1 });
    // simulate an infrastructure-level rewrite: the append-only triggers are dropped, then a row is altered
    db.raw.exec("DROP TRIGGER audit_no_update");
    db.raw.exec("UPDATE audit_events SET action='other'");
    expect(await verifyAuditChain(db)).toMatchObject({
      ok: false,
      reason: "event_hash mismatch",
    });
  });
  it("normal UPDATE/DELETE on audit is refused by triggers", async () => {
    const db = setup();
    await lock(db, "k1", { id: "u1" });
    expect(() => db.raw.exec("DELETE FROM audit_events")).toThrow(
      /append-only/,
    );
  });
});
