import { beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import { createApp } from "../src/app";
import { AuthDeps, SmsPort } from "../src/auth";
import { hashPassword } from "../src/crypto";
import { encryptField } from "../src/encryption";
import { SESSION_IDLE_SECONDS } from "../src/sessions";
import { base32Encode, totpAt } from "../src/totp";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const keyring = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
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
  const deps: AuthDeps = { db, sms, pepper: PEPPER, keyring, now };
  app = createApp({ appOrigin: ORIGIN, auth: deps });
  const ins =
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)";
  db.raw
    .prepare(ins)
    .run(
      "owner",
      "OWNER",
      "owner@example.test",
      await hashPassword(OWNER_PW, 1000),
      "t",
      "t",
    );
  db.raw
    .prepare(ins)
    .run(
      "b1",
      "BORROWER",
      PHONE,
      await hashPassword(BORROWER_PW, 1000),
      "t",
      "t",
    );
  db.raw
    .prepare(
      "INSERT INTO mfa_credentials(user_id,secret_encrypted,enabled_at) VALUES (?,?,?)",
    )
    .run("owner", await encryptField(keyring, TOTP_SECRET, "mfa:owner"), "t");
});

const call = (
  method: string,
  path: string,
  s?: { cookie: string; csrf?: string },
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  app(
    new Request(`${ORIGIN}/api/v1${path}`, {
      method,
      headers: {
        ...(method === "GET" ? {} : { origin: ORIGIN }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(s ? { cookie: s.cookie } : {}),
        ...(s?.csrf && method !== "GET" ? { "x-csrf-token": s.csrf } : {}),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
const cookieOf = (r: Response) =>
  (r.headers.get("set-cookie") ?? "").split(";")[0]!;

interface S {
  cookie: string;
  csrf: string;
}
async function ownerLogin(): Promise<S> {
  clock += 31_000; // each owner login needs a fresh single-use TOTP step
  const r = await call("POST", "/auth/owner/login", undefined, {
    identifier: "owner@example.test",
    password: OWNER_PW,
    totp: await totpAt(TOTP_SECRET, clock / 1000),
  });
  expect(r.status).toBe(200);
  return {
    cookie: cookieOf(r),
    csrf: ((await r.json()) as { data: { csrfToken: string } }).data.csrfToken,
  };
}
async function borrowerLogin(): Promise<S> {
  const s = await call("POST", "/auth/login", undefined, {
    phone: PHONE,
    password: BORROWER_PW,
  });
  const { challengeId } = (
    (await s.json()) as { data: { challengeId: string } }
  ).data;
  const v = await call("POST", "/auth/otp/verify", undefined, {
    challengeId,
    code: sent.at(-1)!.code,
  });
  expect(v.status).toBe(200);
  return {
    cookie: cookieOf(v),
    csrf: ((await v.json()) as { data: { csrfToken: string } }).data.csrfToken,
  };
}
type Listed = {
  id: string;
  current: boolean;
  createdAt: string;
  deviceLabel: string | null;
};
const list = async (s: S) => {
  const r = await call("GET", "/auth/sessions", s);
  expect(r.status).toBe(200);
  return ((await r.json()) as { data: { sessions: Listed[] } }).data.sessions;
};
const alive = async (s: S) => (await call("GET", "/auth/me", s)).status === 200;
const auditActions = () =>
  (
    db.raw
      .prepare(
        "SELECT action FROM audit_events WHERE action LIKE 'auth.%sessions%' OR action = 'auth.session_revoked'",
      )
      .all() as { action: string }[]
  ).map((r) => r.action);

describe("listing", () => {
  it("shows only the caller's live sessions, marks the current one, and exposes no token or hash", async () => {
    const o1 = await ownerLogin();
    clock += 1000;
    const o2 = await ownerLogin();
    const b = await borrowerLogin();
    const rows = await list(o1);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.current)).toHaveLength(1);
    expect(rows[0]!.createdAt > rows[1]!.createdAt).toBe(true); // newest first
    const raw = await (await call("GET", "/auth/sessions", o2)).text();
    expect(raw).not.toMatch(/token|hash|mfa|cookie|csrf/i);
    expect(raw).not.toContain(o1.cookie.split("=")[1]);
    const mine = await list(b);
    expect(mine).toHaveLength(1);
    const ownerIds = rows.map((r) => r.id);
    expect(ownerIds).not.toContain(mine[0]!.id);
  });
  it("omits revoked and expired sessions", async () => {
    const o1 = await ownerLogin();
    const o2 = await ownerLogin();
    const id1 = (await list(o2)).find((r) => !r.current)!.id;
    expect(
      (await call("POST", "/auth/sessions/revoke", o2, { sessionId: id1 }))
        .status,
    ).toBe(200);
    expect(await list(o2)).toHaveLength(1);
    clock += (SESSION_IDLE_SECONDS + 60) * 1000;
    expect((await call("GET", "/auth/sessions", o2)).status).toBe(401);
    expect(await alive(o1)).toBe(false);
  });
});

describe("revoking", () => {
  it("revokes another of my sessions; it stops working, mine keeps working, and it is audited", async () => {
    const o1 = await ownerLogin();
    const o2 = await ownerLogin();
    const other = (await list(o1)).find((r) => !r.current)!;
    const r = await call("POST", "/auth/sessions/revoke", o1, {
      sessionId: other.id,
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { data: unknown }).data).toEqual({
      revoked: true,
      signedOut: false,
    });
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await alive(o1)).toBe(true);
    expect(await alive(o2)).toBe(false);
    expect(auditActions()).toEqual(["auth.session_revoked"]);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("revoking the current session signs out and clears the cookie", async () => {
    const o = await ownerLogin();
    const me = (await list(o))[0]!;
    const r = await call("POST", "/auth/sessions/revoke", o, {
      sessionId: me.id,
    });
    expect(r.status).toBe(200);
    expect(
      ((await r.json()) as { data: { signedOut: boolean } }).data.signedOut,
    ).toBe(true);
    expect(r.headers.get("set-cookie")).toMatch(/Max-Age=0/i);
    expect(await alive(o)).toBe(false);
  });
  it("cannot touch anyone else's session: another user's, unknown and already-revoked ids all answer identically", async () => {
    const o = await ownerLogin();
    const b = await borrowerLogin();
    const ownerSessionId = (await list(o))[0]!.id;
    const answers: string[] = [];
    for (const sessionId of [ownerSessionId, "nope", "0".repeat(24)]) {
      const r = await call("POST", "/auth/sessions/revoke", b, { sessionId });
      expect(r.status).toBe(404);
      const j = (await r.json()) as { error: Record<string, unknown> };
      delete j.error.requestId;
      answers.push(JSON.stringify(j));
    }
    expect(new Set(answers).size).toBe(1);
    expect(await alive(o)).toBe(true); // owner session untouched
    expect(auditActions()).toEqual([]);
    // already revoked: same 404 again
    const o2 = await ownerLogin();
    const old = (await list(o2)).find((r) => !r.current)!.id;
    await call("POST", "/auth/sessions/revoke", o2, { sessionId: old });
    const again = await call("POST", "/auth/sessions/revoke", o2, {
      sessionId: old,
    });
    expect(again.status).toBe(404);
  });
  it("sign out everywhere else keeps only the current session and audits the count", async () => {
    const o1 = await ownerLogin();
    const o2 = await ownerLogin();
    const o3 = await ownerLogin();
    const b = await borrowerLogin();
    const r = await call("POST", "/auth/sessions/revoke-others", o2, {});
    expect(r.status).toBe(200);
    expect(
      ((await r.json()) as { data: { revoked: number } }).data.revoked,
    ).toBe(2);
    expect(await alive(o1)).toBe(false);
    expect(await alive(o3)).toBe(false);
    expect(await alive(o2)).toBe(true);
    expect(await alive(b)).toBe(true); // another user is unaffected
    expect(auditActions()).toEqual(["auth.other_sessions_revoked"]);
    // nothing left to revoke: 0, and no further audit row
    const r2 = await call("POST", "/auth/sessions/revoke-others", o2, {});
    expect(
      ((await r2.json()) as { data: { revoked: number } }).data.revoked,
    ).toBe(0);
    expect(auditActions()).toHaveLength(1);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("a bad body is a validation error and changes nothing", async () => {
    const o = await ownerLogin();
    for (const body of [
      {},
      { sessionId: "" },
      { sessionId: 5 },
      { sessionId: "x".repeat(65) },
    ]) {
      const r = await call("POST", "/auth/sessions/revoke", o, body);
      expect(r.status).toBe(422);
    }
    expect(await alive(o)).toBe(true);
  });
});

describe("access control", () => {
  it("needs a session; writes also need CSRF and the allowed origin; other methods are 404", async () => {
    const o = await ownerLogin();
    const id = (await list(o))[0]!.id;
    expect((await call("GET", "/auth/sessions")).status).toBe(401);
    expect(
      (
        await call("POST", "/auth/sessions/revoke", undefined, {
          sessionId: id,
        })
      ).status,
    ).toBe(401);
    expect(
      (await call("POST", "/auth/sessions/revoke-others", undefined, {}))
        .status,
    ).toBe(401);
    const noCsrf = { cookie: o.cookie };
    expect(
      (await call("POST", "/auth/sessions/revoke", noCsrf, { sessionId: id }))
        .status,
    ).toBe(403);
    expect(
      (await call("POST", "/auth/sessions/revoke-others", noCsrf, {})).status,
    ).toBe(403);
    const badOrigin = await call(
      "POST",
      "/auth/sessions/revoke",
      o,
      { sessionId: id },
      {
        origin: "https://evil.example",
      },
    );
    expect(badOrigin.status).toBe(403);
    expect((await call("GET", "/auth/sessions/revoke", o)).status).toBe(404);
    expect((await call("DELETE", "/auth/sessions", o)).status).toBe(404);
    expect(await alive(o)).toBe(true);
  });
  it("fails closed (503) when auth is not configured", async () => {
    const closed = createApp({ appOrigin: ORIGIN, auth: null });
    const r = await closed(new Request(`${ORIGIN}/api/v1/auth/sessions`));
    expect(r.status).toBe(503);
  });
});
