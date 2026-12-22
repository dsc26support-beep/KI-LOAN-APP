import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import type { AuthDeps, SmsPort } from "../src/auth";
import { createApp } from "../src/app";
import type { Db } from "../src/db";
import { hashPassword } from "../src/crypto";
import { prunePasswordResets } from "../src/passwordReset";
import { createSession } from "../src/sessions";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const KEYRING = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const OLD_PW = "old-fake-password-1";
const NEW_PW = "brand-new-fake-pass-2";

let clock = T0;
const now = () => new Date(clock).toISOString();
let sent: { phone: string; code: string }[] = [];
const sms: SmsPort = {
  async sendAuthCode(phone, code) {
    sent.push({ phone, code });
  },
};
let seq = 0;
const newPhone = () => `+68666${String(++seq).padStart(5, "0")}`;
type App = (r: Request) => Promise<Response>;

function mk(db: Db, withSms = true): App {
  const deps: AuthDeps = {
    db,
    sms: withSms ? sms : null,
    pepper: PEPPER,
    keyring: KEYRING,
    now,
  };
  return createApp({ appOrigin: ORIGIN, auth: deps });
}
async function post(
  app: App,
  path: string,
  body: unknown,
  ip = "198.51.100.7",
  cookie?: string,
) {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    "content-type": "application/json",
    "cf-connecting-ip": ip,
  };
  if (cookie) headers.cookie = cookie;
  const res = await app(
    new Request(`https://api.example.test/api/v1${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  const j = (await res.json()) as {
    data?: Record<string, string | boolean>;
    error?: { code: string };
  };
  return {
    status: res.status,
    data: j.data,
    error: j.error,
    headers: res.headers,
  };
}
async function me(app: App, cookie: string) {
  const res = await app(
    new Request("https://api.example.test/api/v1/auth/me", {
      headers: { origin: ORIGIN, cookie },
    }),
  );
  return res.status;
}
async function addUser(
  db: Db,
  role: "BORROWER" | "OWNER",
  phone: string,
  status = "ACTIVE",
) {
  const id = `usr${++seq}x${Math.random().toString(36).slice(2, 10)}`;
  await db.run(
    "INSERT INTO users(id,role,identifier,password_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    [id, role, phone, await hashPassword(OLD_PW), status, now(), now()],
  );
  return id;
}
const count = async (db: Db, sql: string, p: (string | number)[] = []) =>
  (await db.all(sql, p)).length;

describe("borrower password reset", () => {
  let db: ReturnType<typeof memoryDb>;
  let app: App;
  beforeEach(() => {
    clock = T0;
    sent = [];
    db = memoryDb();
    app = mk(db);
  });

  it("start -> SMS code -> verify sets the new password, revokes every session and signs nobody in", async () => {
    const phone = newPhone();
    const uid = await addUser(db, "BORROWER", phone);
    const s1 = await createSession(db, {
      userId: uid,
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    const s2 = await createSession(db, {
      userId: uid,
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    expect(await me(app, `__Host-session=${s1.token}`)).toBe(200);

    const s = await post(app, "/auth/reset/start", { phone });
    expect(s.status).toBe(200);
    expect(Object.keys(s.data!).sort()).toEqual(["expiresAt", "resetId"]);
    expect(sent).toEqual([{ phone, code: expect.stringMatching(/^\d{6}$/) }]);

    const v = await post(app, "/auth/reset/verify", {
      resetId: s.data!.resetId,
      code: sent[0]!.code,
      newPassword: NEW_PW,
    });
    expect([v.status, v.data]).toEqual([200, { reset: true }]);
    expect(v.headers.get("set-cookie")).toBeNull();
    expect(await me(app, `__Host-session=${s1.token}`)).toBe(401);
    expect(await me(app, `__Host-session=${s2.token}`)).toBe(401);

    // old password no longer works; new one does (full password + SMS flow)
    clock += 61_000;
    const before = sent.length;
    // login answers with a decoy challenge for a wrong password (anti-enumeration): the proof is that no SMS is sent
    await post(app, "/auth/login", { phone, password: OLD_PW });
    expect(sent.length).toBe(before);
    clock += 61_000;
    const l = await post(app, "/auth/login", { phone, password: NEW_PW });
    expect(l.status).toBe(200);
    const login = sent[sent.length - 1]!;
    const ok = await post(app, "/auth/otp/verify", {
      challengeId: l.data!.challengeId,
      code: login.code,
    });
    expect(ok.status).toBe(200);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("unknown number, owner and disabled borrower are indistinguishable from a real borrower and can never verify", async () => {
    const owner = newPhone();
    const off = newPhone();
    await addUser(db, "OWNER", owner);
    await addUser(db, "BORROWER", off, "DISABLED");
    const real = newPhone();
    await addUser(db, "BORROWER", real);
    const ids: string[] = [];
    for (const [i, p] of [real, newPhone(), owner, off].entries()) {
      clock = T0 + i * 61_000;
      const r = await post(app, "/auth/reset/start", { phone: p });
      expect(r.status).toBe(200);
      expect(Object.keys(r.data!).sort()).toEqual(["expiresAt", "resetId"]);
      ids.push(r.data!.resetId as string);
    }
    expect(sent).toHaveLength(1); // only the real borrower is texted
    for (const id of ids.slice(1)) {
      const bad = await post(app, "/auth/reset/verify", {
        resetId: id,
        code: "123456",
        newPassword: NEW_PW,
      });
      expect([bad.status, bad.error?.code]).toEqual([422, "INVALID_CODE"]);
    }
    // the owner's password is untouched
    const o = await db.first<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE identifier = ?",
      [owner],
    );
    expect(o!.password_hash.length).toBeGreaterThan(10);
    const wrong = await post(app, "/auth/reset/verify", {
      resetId: ids[0],
      code: sent[0]!.code === "000000" ? "111111" : "000000",
      newPassword: NEW_PW,
    });
    expect([wrong.status, wrong.error?.code]).toEqual([422, "INVALID_CODE"]);
  });

  it("codes are single-use, expire after 5 minutes and lock after 5 wrong tries; a weak password costs no attempt", async () => {
    const phone = newPhone();
    await addUser(db, "BORROWER", phone);
    const a = await post(app, "/auth/reset/start", { phone });
    const code = sent[0]!.code;
    const wrongCode = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) {
      const weak = await post(app, "/auth/reset/verify", {
        resetId: a.data!.resetId,
        code,
        newPassword: "short",
      });
      expect(weak.error?.code).toBe("WEAK_PASSWORD");
    }
    for (let i = 0; i < 5; i++)
      expect(
        (
          await post(app, "/auth/reset/verify", {
            resetId: a.data!.resetId,
            code: wrongCode,
            newPassword: NEW_PW,
          })
        ).error?.code,
      ).toBe("INVALID_CODE");
    // locked: even the right code fails now
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: a.data!.resetId,
          code,
          newPassword: NEW_PW,
        })
      ).error?.code,
    ).toBe("INVALID_CODE");

    clock += 61_000;
    const b = await post(app, "/auth/reset/start", { phone });
    const code2 = sent[1]!.code;
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: b.data!.resetId,
          code: code2,
          newPassword: NEW_PW,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: b.data!.resetId,
          code: code2,
          newPassword: "another-fake-pass-3",
        })
      ).error?.code,
    ).toBe("INVALID_CODE");

    clock += 61_000;
    const c = await post(app, "/auth/reset/start", { phone });
    clock += 301_000;
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: c.data!.resetId,
          code: sent[2]!.code,
          newPassword: NEW_PW,
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: "nope",
          code: "123456",
          newPassword: NEW_PW,
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
  });

  it("a successful reset voids any other outstanding code for the same account", async () => {
    const phone = newPhone();
    await addUser(db, "BORROWER", phone);
    const a = await post(app, "/auth/reset/start", { phone });
    clock += 61_000;
    const b = await post(app, "/auth/reset/start", { phone });
    expect(
      (
        await post(app, "/auth/reset/verify", {
          resetId: b.data!.resetId,
          code: sent[1]!.code,
          newPassword: NEW_PW,
        })
      ).status,
    ).toBe(200);
    const late = await post(app, "/auth/reset/verify", {
      resetId: a.data!.resetId,
      code: sent[0]!.code,
      newPassword: "attacker-chosen-pass-9",
    });
    expect(late.error?.code).toBe("INVALID_CODE");
  });

  it("validates the phone, needs an SMS provider and enforces rate limits", async () => {
    expect(
      (await post(app, "/auth/reset/start", { phone: "12345" })).error?.code,
    ).toBe("VALIDATION");
    const r = await post(mk(db, false), "/auth/reset/start", {
      phone: newPhone(),
    });
    expect([r.status, r.error?.code]).toEqual([503, "SMS_UNAVAILABLE"]);
    expect(await count(db, "SELECT id FROM password_resets")).toBe(0);

    const phone = newPhone();
    await addUser(db, "BORROWER", phone);
    expect((await post(app, "/auth/reset/start", { phone })).status).toBe(200);
    expect((await post(app, "/auth/reset/start", { phone })).error?.code).toBe(
      "RATE_LIMITED",
    ); // within the minute
    // the limit is the same for numbers without an account
    const ghost = newPhone();
    expect(
      (await post(app, "/auth/reset/start", { phone: ghost })).status,
    ).toBe(200);
    expect(
      (await post(app, "/auth/reset/start", { phone: ghost })).error?.code,
    ).toBe("RATE_LIMITED");
    expect(sent).toHaveLength(1);
  });

  it("two simultaneous verifications change the password once; nothing personal is stored or audited", async () => {
    const phone = newPhone();
    await addUser(db, "BORROWER", phone);
    const s = await post(app, "/auth/reset/start", { phone });
    const body = {
      resetId: s.data!.resetId,
      code: sent[0]!.code,
      newPassword: NEW_PW,
    };
    const rs = await Promise.all([
      post(app, "/auth/reset/verify", body),
      post(app, "/auth/reset/verify", body),
    ]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    const audit = JSON.stringify(await db.all("SELECT * FROM audit_events"));
    for (const secret of [phone, NEW_PW, OLD_PW])
      expect(audit).not.toContain(secret);
    expect(audit).toContain("auth.reset_completed");
    expect(
      JSON.stringify(await db.all("SELECT * FROM password_resets")),
    ).not.toContain(phone);
  });

  it("consumed requests are final and can be pruned", async () => {
    const phone = newPhone();
    await addUser(db, "BORROWER", phone);
    const s = await post(app, "/auth/reset/start", { phone });
    await post(app, "/auth/reset/verify", {
      resetId: s.data!.resetId,
      code: sent[0]!.code,
      newPassword: NEW_PW,
    });
    await expect(
      db.run("UPDATE password_resets SET consumed_at = NULL"),
    ).rejects.toThrow(/final/);
    expect(
      await prunePasswordResets(
        { db },
        new Date(clock + 3 * 86_400_000).toISOString(),
      ),
    ).toBe(1);
  });
});

describe("password reset on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("reset a password, revoke the session, and keep a ghost number indistinguishable", async () => {
    clock = T0;
    sent = [];
    const app = mk(ctx.db);
    const phone = newPhone();
    const uid = await addUser(ctx.db, "BORROWER", phone);
    const sess = await createSession(ctx.db, {
      userId: uid,
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    const s = await post(app, "/auth/reset/start", { phone });
    const v = await post(app, "/auth/reset/verify", {
      resetId: s.data!.resetId,
      code: sent[0]!.code,
      newPassword: NEW_PW,
    });
    expect(v.data).toEqual({ reset: true });
    expect(await me(app, `__Host-session=${sess.token}`)).toBe(401);
    clock += 61_000;
    const ghost = await post(app, "/auth/reset/start", { phone: newPhone() });
    expect(ghost.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
  }, 120_000);
});
