import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";
import worker from "../src/index";
import {
  pruneChallenges,
  pruneSessions,
  runMaintenance,
} from "../src/maintenance";

const NOW = "2026-12-17T01:00:00.000Z";
const OLD = "2026-10-01T00:00:00.000Z"; // well past every retention period
const RECENT = "2026-12-16T00:00:00.000Z";
const FUTURE = "2026-12-18T00:00:00.000Z";
const ids = async (db: Db, sql: string) =>
  (await db.all<{ id: string }>(sql)).map((r) => r.id).sort();

async function seed(db: Db) {
  await db.run(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('u1','BORROWER','+68670000001','x',?,?)",
    [OLD, OLD],
  );
  const reg = (id: string, exp: string) =>
    db.run(
      "INSERT INTO registrations(id,phone,password_hash,full_name,date_of_birth,code_hash,decoy,expires_at,created_at) VALUES (?,'p','h','n','1990-01-01','c',0,?,?)",
      [id, exp, OLD],
    );
  await reg("reg-old", OLD);
  await reg("reg-live", FUTURE);
  const rst = (id: string, exp: string) =>
    db.run(
      "INSERT INTO password_resets(id,user_id,code_hash,decoy,expires_at,created_at) VALUES (?,NULL,'c',1,?,?)",
      [id, exp, OLD],
    );
  await rst("rst-old", OLD);
  await rst("rst-live", FUTURE);
  const t = Math.floor(Date.parse(NOW) / 1000);
  await db.run(
    "INSERT INTO rate_limits(key,window_start,count) VALUES ('old',?,3),('live',?,3)",
    [t - 3 * 86_400, t - 60],
  );
  const ch = (
    id: string,
    purpose: string,
    exp: string,
    consumed: string | null,
  ) =>
    db.run(
      "INSERT INTO auth_challenges(id,user_id,purpose,code_hash,agreement_hash,expires_at,consumed_at,created_at) VALUES (?,'u1',?,'c',?,?,?,?)",
      [
        id,
        purpose,
        purpose === "AGREEMENT_ACCEPT" ? "h" : null,
        exp,
        consumed,
        OLD,
      ],
    );
  await ch("ch-old-login", "LOGIN", OLD, null);
  await ch("ch-old-consumed", "LOGIN", FUTURE, OLD);
  await ch("ch-live", "LOGIN", FUTURE, null);
  await ch("ch-recent-expired", "LOGIN", "2026-12-16T12:00:00.000Z", null); // expired, but inside the 24h retention
  await ch("ch-agreement-old", "AGREEMENT_ACCEPT", OLD, OLD); // acceptance evidence is never pruned
  const ses = (id: string, abs: string, revoked: string | null, exp = abs) =>
    db.run(
      "INSERT INTO sessions(id,user_id,token_hash,created_at,last_seen_at,expires_at,absolute_expires_at,revoked_at) VALUES (?,'u1',?,?,?,?,?,?)",
      [id, `th-${id}`, OLD, OLD, exp, abs, revoked],
    );
  await ses("s-old-expired", OLD, null);
  await ses("s-old-revoked", FUTURE, OLD);
  await ses("s-live", FUTURE, null);
  await ses("s-recently-revoked", FUTURE, RECENT);
  await ses("s-recently-expired", RECENT, null);
}

describe("scheduled maintenance", () => {
  it("deletes only rows that are dead past retention, keeps everything live or evidential, and audits counts only", async () => {
    const db = memoryDb();
    await seed(db);
    const r = await runMaintenance({ db }, NOW);
    expect(r).toEqual({
      registrations: 1,
      resetRequests: 1,
      phoneChanges: 0,
      authenticatorReplacements: 0,
      rateLimits: 1,
      challenges: 2,
      sessions: 2,
    });
    expect(await ids(db, "SELECT id FROM registrations")).toEqual(["reg-live"]);
    expect(await ids(db, "SELECT id FROM password_resets")).toEqual([
      "rst-live",
    ]);
    expect(
      (await db.all<{ key: string }>("SELECT key FROM rate_limits")).map(
        (x) => x.key,
      ),
    ).toEqual(["live"]);
    expect(await ids(db, "SELECT id FROM auth_challenges")).toEqual([
      "ch-agreement-old",
      "ch-live",
      "ch-recent-expired",
    ]);
    expect(await ids(db, "SELECT id FROM sessions")).toEqual([
      "s-live",
      "s-recently-expired",
      "s-recently-revoked",
    ]);

    const rows = await db.all<{
      action: string;
      resource_type: string;
      details_json: string;
    }>("SELECT action, resource_type, details_json FROM audit_events");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe("system.maintenance_pruned");
    expect(JSON.parse(rows[0]!.details_json)).toEqual(r);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("is idempotent: a second run deletes nothing and writes no audit event", async () => {
    const db = memoryDb();
    await seed(db);
    await runMaintenance({ db }, NOW);
    const again = await runMaintenance({ db }, NOW);
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
    expect(
      await ids(db, "SELECT CAST(seq AS TEXT) AS id FROM audit_events"),
    ).toHaveLength(1);
  });

  it("never touches audit events or an unrelated user record", async () => {
    const db = memoryDb();
    await seed(db);
    await runMaintenance({ db }, "2030-01-01T00:00:00.000Z"); // far future: everything expirable is expired
    expect(await ids(db, "SELECT id FROM users")).toEqual(["u1"]);
    expect(await db.all("SELECT seq FROM audit_events")).toHaveLength(1);
    // AGREEMENT_ACCEPT challenges survive even then
    expect(await ids(db, "SELECT id FROM auth_challenges")).toEqual([
      "ch-agreement-old",
    ]);
  });

  it("retention boundaries are respected", async () => {
    const db = memoryDb();
    await seed(db);
    expect(await pruneChallenges(db, NOW, 10 * 365 * 86_400)).toBe(0); // ten years: nothing is that old
    expect(await pruneSessions(db, NOW, 10 * 365 * 86_400)).toBe(0);
  });
});

describe("scheduled handler on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("runs the maintenance against the DB binding, and does nothing (no throw) without one", async () => {
    await expect(worker.scheduled({}, {})).resolves.toBeUndefined();
    await ctx.db.run(
      "INSERT INTO registrations(id,phone,password_hash,full_name,date_of_birth,code_hash,decoy,expires_at,created_at) VALUES ('r1','p','h','n','1990-01-01','c',0,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')",
    );
    await worker.scheduled({}, { DB: ctx.raw });
    expect(await ctx.db.all("SELECT id FROM registrations")).toHaveLength(0);
    expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
  }, 120_000);
});
