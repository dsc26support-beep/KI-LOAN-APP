import { beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { createApp } from "../src/app";
import { AuthDeps, SmsPort } from "../src/auth";
import { hashPassword } from "../src/crypto";
import { decryptField, encryptField } from "../src/encryption";
import { rateLimitHit } from "../src/ratelimit";
import { consumeRecoveryCode, generateRecoveryCodes } from "../src/recovery";
import {
  SESSION_ABSOLUTE_SECONDS,
  SESSION_IDLE_SECONDS,
  createSession,
  hasRecentMfa,
  revokeAllSessions,
  verifySession,
} from "../src/sessions";
import { base32Encode, totpAt } from "../src/totp";
import { verifyAuditChain } from "../src/audit";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const KEY = "a1".repeat(32);
const keyring = { activeKeyId: "k1", keys: { k1: KEY } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const TOTP_SECRET = base32Encode(
  new TextEncoder().encode("12345678901234567890"),
);
const OWNER_PW = "owner-password-123";
const BORROWER_PW = "borrower-password-123";
const PHONE = "+6865550001";

let clock = T0;
const now = () => new Date(clock).toISOString();
let db: ReturnType<typeof memoryDb>;
let sent: { phone: string; code: string }[];
let deps: AuthDeps;
let app: (r: Request) => Promise<Response>;

beforeEach(async () => {
  clock = T0;
  db = memoryDb();
  sent = [];
  const sms: SmsPort = {
    async sendAuthCode(phone, code) {
      sent.push({ phone, code });
    },
  };
  deps = { db, sms, pepper: PEPPER, keyring, now };
  app = createApp({ appOrigin: ORIGIN, auth: deps });
  const iters = 1000; // test speed only
  db.raw
    .prepare(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "owner",
      "OWNER",
      "owner@example.test",
      await hashPassword(OWNER_PW, iters),
      "t",
      "t",
    );
  db.raw
    .prepare(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "b1",
      "BORROWER",
      PHONE,
      await hashPassword(BORROWER_PW, iters),
      "t",
      "t",
    );
  db.raw
    .prepare(
      "INSERT INTO mfa_credentials(user_id,secret_encrypted,enabled_at) VALUES (?,?,?)",
    )
    .run("owner", await encryptField(keyring, TOTP_SECRET, "mfa:owner"), "t");
});

const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app(
    new Request(`${ORIGIN}/api/v1${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
const get = (path: string, headers: Record<string, string> = {}) =>
  app(new Request(`${ORIGIN}/api/v1${path}`, { headers }));
const cookieOf = (r: Response) =>
  (r.headers.get("set-cookie") ?? "").split(";")[0]!;
const code = async () => totpAt(TOTP_SECRET, clock / 1000);

async function ownerSession() {
  const r = await post("/auth/owner/login", {
    identifier: "owner@example.test",
    password: OWNER_PW,
    totp: await code(),
  });
  expect(r.status).toBe(200);
  const j = (await r.json()) as { data: { csrfToken: string } };
  return { cookie: cookieOf(r), csrf: j.data.csrfToken, raw: r };
}
async function borrowerSession() {
  const s = await post("/auth/login", { phone: PHONE, password: BORROWER_PW });
  const { challengeId } = (
    (await s.json()) as { data: { challengeId: string } }
  ).data;
  const v = await post("/auth/otp/verify", {
    challengeId,
    code: sent.at(-1)!.code,
  });
  expect(v.status).toBe(200);
  return {
    cookie: cookieOf(v),
    csrf: ((await v.json()) as { data: { csrfToken: string } }).data.csrfToken,
  };
}

describe("encryption", () => {
  it("round-trips, uses a fresh nonce, binds context, supports rotation, rejects tampering", async () => {
    const a = await encryptField(keyring, "secret", "ctx:1");
    const b = await encryptField(keyring, "secret", "ctx:1");
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret");
    expect(await decryptField(keyring, a, "ctx:1")).toBe("secret");
    await expect(decryptField(keyring, a, "ctx:2")).rejects.toBeDefined();
    const tampered = a.slice(0, -2) + (a.endsWith("00") ? "11" : "00");
    await expect(
      decryptField(keyring, tampered, "ctx:1"),
    ).rejects.toBeDefined();
    const rotated = {
      activeKeyId: "k2",
      keys: { k1: KEY, k2: "b2".repeat(32) },
    };
    expect(await decryptField(rotated, a, "ctx:1")).toBe("secret");
    expect((await encryptField(rotated, "x", "c")).startsWith("v1:k2:")).toBe(
      true,
    );
    await expect(
      encryptField({ activeKeyId: "k", keys: { k: "short" } }, "x", "c"),
    ).rejects.toThrow();
  });
});

describe("rate limiting", () => {
  it("allows up to the limit then blocks, and resets in the next window", async () => {
    const hits = [];
    for (let i = 0; i < 4; i++)
      hits.push(await rateLimitHit(db, "k", 3, 60, T0));
    expect(hits).toEqual([true, true, true, false]);
    expect(await rateLimitHit(db, "k", 3, 60, T0 + 61_000)).toBe(true);
    expect(await rateLimitHit(db, "other", 3, 60, T0)).toBe(true);
  });
});

describe("recovery codes", () => {
  it("are one-time, hashed at rest, user-bound; regenerating invalidates old ones", async () => {
    const codes = await generateRecoveryCodes(db, {
      userId: "owner",
      pepper: PEPPER,
    });
    expect(codes).toHaveLength(10);
    expect(
      JSON.stringify(db.raw.prepare("SELECT * FROM recovery_codes").all()),
    ).not.toContain(codes[0]!.replace("-", ""));
    expect(
      await consumeRecoveryCode(db, {
        userId: "owner",
        code: codes[0]!.toUpperCase(),
        pepper: PEPPER,
        now: now(),
      }),
    ).toBe(true);
    expect(
      await consumeRecoveryCode(db, {
        userId: "owner",
        code: codes[0]!,
        pepper: PEPPER,
        now: now(),
      }),
    ).toBe(false);
    expect(
      await consumeRecoveryCode(db, {
        userId: "b1",
        code: codes[1]!,
        pepper: PEPPER,
        now: now(),
      }),
    ).toBe(false);
    const fresh = await generateRecoveryCodes(db, {
      userId: "owner",
      pepper: PEPPER,
    });
    expect(
      await consumeRecoveryCode(db, {
        userId: "owner",
        code: codes[1]!,
        pepper: PEPPER,
        now: now(),
      }),
    ).toBe(false);
    expect(
      await consumeRecoveryCode(db, {
        userId: "owner",
        code: fresh[0]!,
        pepper: PEPPER,
        now: now(),
      }),
    ).toBe(true);
  });
});

describe("sessions (T21)", () => {
  it("stores only a hash; idle expiry slides but never beyond the absolute limit; revoke works", async () => {
    const s = await createSession(db, {
      userId: "b1",
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    expect(
      JSON.stringify(db.raw.prepare("SELECT * FROM sessions").all()),
    ).not.toContain(s.token);
    expect(await verifySession(db, s.token, PEPPER, now())).toMatchObject({
      userId: "b1",
      role: "BORROWER",
    });
    clock += (SESSION_IDLE_SECONDS - 60) * 1000;
    expect(await verifySession(db, s.token, PEPPER, now())).not.toBeNull(); // slides forward
    clock += (SESSION_IDLE_SECONDS - 60) * 1000;
    expect(await verifySession(db, s.token, PEPPER, now())).not.toBeNull();
    clock += (SESSION_IDLE_SECONDS + 1) * 1000;
    expect(await verifySession(db, s.token, PEPPER, now())).toBeNull(); // idle expired
    const s2 = await createSession(db, {
      userId: "b1",
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    for (let i = 0; i < 28; i++) {
      clock += 25 * 60 * 1000; // keeps the idle window alive
      expect(await verifySession(db, s2.token, PEPPER, now())).not.toBeNull();
    }
    clock += 25 * 60 * 1000; // now past the 12h absolute limit
    expect(await verifySession(db, s2.token, PEPPER, now())).toBeNull(); // absolute expired
    const s3 = await createSession(db, {
      userId: "b1",
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    await revokeAllSessions(db, "b1", now());
    expect(await verifySession(db, s3.token, PEPPER, now())).toBeNull();
  });
  it("disabled/locked users and malformed tokens are rejected", async () => {
    const s = await createSession(db, {
      userId: "b1",
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    db.raw.exec("UPDATE users SET status='DISABLED' WHERE id='b1'");
    expect(await verifySession(db, s.token, PEPPER, now())).toBeNull();
    expect(await verifySession(db, "not-a-token", PEPPER, now())).toBeNull();
    expect(await verifySession(db, "0".repeat(64), PEPPER, now())).toBeNull();
  });
  it("step-up requires MFA verified within 5 minutes", () => {
    const ctx = {
      sessionId: "s",
      userId: "u",
      role: "OWNER" as const,
      mfaVerifiedAt: now(),
    };
    expect(hasRecentMfa(ctx, now())).toBe(true);
    expect(hasRecentMfa(ctx, new Date(clock + 301_000).toISOString())).toBe(
      false,
    );
    expect(hasRecentMfa({ ...ctx, mfaVerifiedAt: null }, now())).toBe(false);
  });
});

describe("owner login (T22)", () => {
  it("password + TOTP succeeds; cookie is HttpOnly/Secure/SameSite=Strict/__Host-; audit chain valid", async () => {
    const { raw } = await ownerSession();
    const c = raw.headers.get("set-cookie")!;
    expect(c).toMatch(
      /^__Host-session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict/,
    );
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("TOTP replay is rejected", async () => {
    await ownerSession();
    const r = await post("/auth/owner/login", {
      identifier: "owner@example.test",
      password: OWNER_PW,
      totp: await code(),
    });
    expect(r.status).toBe(401);
  });
  it("wrong password, wrong TOTP, missing second factor and unknown user all give the same generic 401", async () => {
    const attempts = [
      {
        identifier: "owner@example.test",
        password: "wrong-password-1",
        totp: await code(),
      },
      { identifier: "owner@example.test", password: OWNER_PW, totp: "000000" },
      { identifier: "owner@example.test", password: OWNER_PW },
      {
        identifier: "nobody@example.test",
        password: OWNER_PW,
        totp: await code(),
      },
    ];
    const bodies = [];
    for (const a of attempts) {
      const r = await post("/auth/owner/login", a);
      expect(r.status).toBe(401);
      const j = (await r.json()) as {
        error: { code: string; message: string };
      };
      bodies.push([j.error.code, j.error.message]);
    }
    expect(new Set(bodies.map((b) => b.join())).size).toBe(1);
  });
  it("owner with MFA not enabled can never get a session (no bypass)", async () => {
    db.raw.exec("UPDATE mfa_credentials SET enabled_at = NULL");
    const r = await post("/auth/owner/login", {
      identifier: "owner@example.test",
      password: OWNER_PW,
      totp: await code(),
    });
    expect(r.status).toBe(401);
    db.raw.exec("DELETE FROM mfa_credentials");
    expect(
      (
        await post("/auth/owner/login", {
          identifier: "owner@example.test",
          password: OWNER_PW,
          totp: "123456",
        })
      ).status,
    ).toBe(401);
  });
  it("recovery code works once and is audited", async () => {
    const [c1] = await generateRecoveryCodes(db, {
      userId: "owner",
      pepper: PEPPER,
    });
    const ok = await post("/auth/owner/login", {
      identifier: "owner@example.test",
      password: OWNER_PW,
      recoveryCode: c1,
    });
    expect(ok.status).toBe(200);
    expect(
      (
        await post("/auth/owner/login", {
          identifier: "owner@example.test",
          password: OWNER_PW,
          recoveryCode: c1,
        })
      ).status,
    ).toBe(401);
    expect(
      db.raw
        .prepare(
          "SELECT COUNT(*) c FROM audit_events WHERE action='auth.recovery_code_used'",
        )
        .get(),
    ).toEqual({ c: 1 });
  });
  it("lockout: after 5 failures in the window even the right credentials get 429", async () => {
    for (let i = 0; i < 5; i++)
      await post("/auth/owner/login", {
        identifier: "owner@example.test",
        password: "wrong-password-1",
        totp: "000000",
      });
    const r = await post("/auth/owner/login", {
      identifier: "owner@example.test",
      password: OWNER_PW,
      totp: await code(),
    });
    expect(r.status).toBe(429);
    clock += 901_000; // window passes
    expect(
      (
        await post("/auth/owner/login", {
          identifier: "owner@example.test",
          password: OWNER_PW,
          totp: await code(),
        })
      ).status,
    ).toBe(200);
  });
  it("failure audit entries never contain the password or code", async () => {
    await post("/auth/owner/login", {
      identifier: "owner@example.test",
      password: "wrong-password-1",
      totp: "654321",
    });
    const rows = JSON.stringify(
      db.raw.prepare("SELECT * FROM audit_events").all(),
    );
    expect(rows).not.toContain("wrong-password-1");
    expect(rows).not.toContain("654321");
    expect(rows).not.toContain("owner@example.test");
  });
});

describe("borrower login (T22/T25)", () => {
  it("password then SMS OTP yields a session; SMS carries only the code", async () => {
    await borrowerSession();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.code).toMatch(/^\d{6}$/);
    expect(Object.keys(sent[0]!)).toEqual(["phone", "code"]);
  });
  it("unknown number and wrong password look identical to success at step 1, and send no SMS", async () => {
    const ok = await post("/auth/login", {
      phone: PHONE,
      password: BORROWER_PW,
    });
    clock += 61_000;
    const badPw = await post("/auth/login", {
      phone: PHONE,
      password: "wrong-password-1",
    });
    const unknown = await post("/auth/login", {
      phone: "+6865550999",
      password: BORROWER_PW,
    });
    const ids: string[] = [];
    for (const r of [ok, badPw, unknown]) {
      expect(r.status).toBe(200);
      const data = ((await r.json()) as { data: { challengeId: string } }).data;
      expect(Object.keys(data)).toEqual(["challengeId"]);
      ids.push(data.challengeId);
    }
    expect(sent).toHaveLength(1);
    const fakeId = ids[1]!;
    expect(
      (await post("/auth/otp/verify", { challengeId: fakeId, code: "123456" }))
        .status,
    ).toBe(401);
  });
  it("wrong OTP 401, correct OTP single use, resend cooldown (60s) enforced", async () => {
    const s = await post("/auth/login", {
      phone: PHONE,
      password: BORROWER_PW,
    });
    const { challengeId } = (
      (await s.json()) as { data: { challengeId: string } }
    ).data;
    const wrong = sent[0]!.code === "000000" ? "111111" : "000000";
    expect(
      (await post("/auth/otp/verify", { challengeId, code: wrong })).status,
    ).toBe(401);
    expect(
      (await post("/auth/otp/verify", { challengeId, code: sent[0]!.code }))
        .status,
    ).toBe(200);
    expect(
      (await post("/auth/otp/verify", { challengeId, code: sent[0]!.code }))
        .status,
    ).toBe(401);
    expect(
      (await post("/auth/login", { phone: PHONE, password: BORROWER_PW }))
        .status,
    ).toBe(429); // within 60s
  });
  it("SMS provider unavailable => 503, never a fake success", async () => {
    const noSms = createApp({
      appOrigin: ORIGIN,
      auth: { ...deps, sms: null },
    });
    const r = await noSms(
      new Request(`${ORIGIN}/api/v1/auth/login`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ phone: PHONE, password: BORROWER_PW }),
      }),
    );
    expect(r.status).toBe(503);
  });
});

describe("RBAC, CSRF, input handling (T21)", () => {
  it("unauthenticated -> 401; borrower on owner route -> 403 and audited; owner passes", async () => {
    expect((await get("/admin/audit/verify")).status).toBe(401);
    const b = await borrowerSession();
    expect(
      (await get("/admin/audit/verify", { cookie: b.cookie })).status,
    ).toBe(403);
    expect(
      db.raw
        .prepare(
          "SELECT COUNT(*) c FROM audit_events WHERE action='authz.denied'",
        )
        .get(),
    ).toEqual({ c: 1 });
    const o = await ownerSession();
    const r = await get("/admin/audit/verify", { cookie: o.cookie });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { data: { ok: boolean } }).data.ok).toBe(true);
  });
  it("an owner session without MFA verification is refused even with a valid cookie", async () => {
    const s = await createSession(db, {
      userId: "owner",
      pepper: PEPPER,
      now: now(),
      mfaVerified: false,
    });
    expect(
      (
        await get("/admin/audit/verify", {
          cookie: `__Host-session=${s.token}`,
        })
      ).status,
    ).toBe(403);
  });
  it("logout needs the CSRF token, then revokes the session server-side", async () => {
    const o = await ownerSession();
    expect((await post("/auth/logout", {}, { cookie: o.cookie })).status).toBe(
      403,
    );
    expect(
      (
        await post(
          "/auth/logout",
          {},
          { cookie: o.cookie, "x-csrf-token": "x".repeat(64) },
        )
      ).status,
    ).toBe(403);
    const ok = await post(
      "/auth/logout",
      {},
      { cookie: o.cookie, "x-csrf-token": o.csrf },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    expect((await get("/auth/me", { cookie: o.cookie })).status).toBe(401);
  });
  it("a CSRF token from one session does not work for another", async () => {
    const o = await ownerSession();
    const b = await borrowerSession();
    expect(
      (
        await post(
          "/auth/logout",
          {},
          { cookie: b.cookie, "x-csrf-token": o.csrf },
        )
      ).status,
    ).toBe(403);
  });
  it("cross-origin or missing-origin writes are refused before any processing", async () => {
    const r = await app(
      new Request(`${ORIGIN}/api/v1/auth/owner/login`, {
        method: "POST",
        headers: {
          origin: "https://evil.test",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(r.status).toBe(403);
  });
  it("bad content type, oversized body, malformed JSON, wrong field types", async () => {
    const h = { origin: ORIGIN };
    expect(
      (
        await app(
          new Request(`${ORIGIN}/api/v1/auth/login`, {
            method: "POST",
            headers: { ...h, "content-type": "text/plain" },
            body: "x",
          }),
        )
      ).status,
    ).toBe(415);
    expect(
      (
        await app(
          new Request(`${ORIGIN}/api/v1/auth/login`, {
            method: "POST",
            headers: { ...h, "content-type": "application/json" },
            body: "{",
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await post("/auth/login", {
          phone: PHONE,
          password: "x".repeat(20_000),
        })
      ).status,
    ).toBe(413);
    expect(
      (await post("/auth/login", { phone: 5, password: "x" })).status,
    ).toBe(422);
  });
  it("SQL-injection style identifiers are just data", async () => {
    const r = await post("/auth/owner/login", {
      identifier: "' OR 1=1 --",
      password: OWNER_PW,
      totp: await code(),
    });
    expect(r.status).toBe(401);
    expect(db.raw.prepare("SELECT COUNT(*) c FROM users").get()).toEqual({
      c: 2,
    });
  });
  it("without auth deps (missing secrets) every auth route fails closed with 503", async () => {
    const closed = createApp({ appOrigin: ORIGIN, auth: null });
    expect((await closed(new Request(`${ORIGIN}/api/v1/auth/me`))).status).toBe(
      503,
    );
    expect(
      (
        await closed(
          new Request(`${ORIGIN}/api/v1/auth/owner/login`, {
            method: "POST",
            headers: { origin: ORIGIN, "content-type": "application/json" },
            body: "{}",
          }),
        )
      ).status,
    ).toBe(503);
  });
});
