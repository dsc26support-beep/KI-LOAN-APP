import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { AuthDeps, SmsPort } from "../src/auth";
import { createApp } from "../src/app";
import type { Db } from "../src/db";
import { pruneRegistrations } from "../src/registration";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const KEYRING = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const PW = "a-long-fake-password-1";

let clock = T0;
const now = () => new Date(clock).toISOString();
let sent: { phone: string; code: string }[] = [];
const sms: SmsPort = {
  async sendAuthCode(phone, code) {
    sent.push({ phone, code });
  },
};
let phoneSeq = 0;
const newPhone = () => `+68655${String(++phoneSeq).padStart(5, "0")}`;

function mk(db: Db, withSms = true) {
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
  app: (r: Request) => Promise<Response>,
  path: string,
  body: unknown,
  ip = "198.51.100.7",
) {
  const res = await app(
    new Request(`https://api.example.test/api/v1${path}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      body: JSON.stringify(body),
    }),
  );
  const j = (await res.json()) as {
    data?: Record<string, string | boolean>;
    error?: { code: string; fieldErrors?: Record<string, string> };
  };
  return {
    status: res.status,
    data: j.data,
    error: j.error,
    headers: res.headers,
  };
}
const startBody = (phone: string, over: Record<string, unknown> = {}) => ({
  phone,
  password: PW,
  fullName: "Fake Person",
  dateOfBirth: "1990-05-06",
  ...over,
});
const start = (
  app: (r: Request) => Promise<Response>,
  phone: string,
  over: Record<string, unknown> = {},
  ip?: string,
) => post(app, "/auth/register/start", startBody(phone, over), ip);
const count = async (db: Db, sql: string, p: (string | number)[] = []) =>
  (await db.all(sql, p)).length;

describe("borrower registration", () => {
  let db: ReturnType<typeof memoryDb>;
  let app: (r: Request) => Promise<Response>;
  beforeEach(() => {
    clock = T0;
    sent = [];
    db = memoryDb();
    app = mk(db);
  });

  it("start -> SMS code -> verify creates an UNVERIFIED borrower, no session; the person can then sign in normally", async () => {
    const phone = newPhone();
    const s = await start(app, phone);
    expect(s.status).toBe(200);
    expect(Object.keys(s.data!).sort()).toEqual([
      "expiresAt",
      "registrationId",
    ]);
    expect(sent).toEqual([{ phone, code: expect.stringMatching(/^\d{6}$/) }]);
    // nothing exists until the code is proven
    expect(await count(db, "SELECT id FROM users")).toBe(0);

    const v = await post(app, "/auth/register/verify", {
      registrationId: s.data!.registrationId,
      code: sent[0]!.code,
    });
    expect([v.status, v.data]).toEqual([200, { registered: true }]);
    expect(v.headers.get("set-cookie")).toBeNull(); // registration never signs anyone in
    const u = await db.first<{
      role: string;
      identifier: string;
      password_hash: string;
    }>("SELECT role, identifier, password_hash FROM users");
    expect(u).toMatchObject({ role: "BORROWER", identifier: phone });
    expect(u!.password_hash).not.toContain(PW);
    const b = await db.first<{
      full_name: string;
      date_of_birth: string;
      phone_normalized: string;
      verification_status: string;
      public_id: string;
    }>(
      "SELECT full_name, date_of_birth, phone_normalized, verification_status, public_id FROM borrowers",
    );
    expect(b).toMatchObject({
      full_name: "Fake Person",
      date_of_birth: "1990-05-06",
      phone_normalized: phone,
      verification_status: "UNVERIFIED",
    });
    expect(b!.public_id).toMatch(/^BRW-[0-9A-F]{10}$/);
    // pending personal data is wiped once consumed
    expect(
      await db.first(
        "SELECT phone, full_name, password_hash, date_of_birth FROM registrations",
      ),
    ).toEqual({
      phone: "",
      full_name: "",
      password_hash: "",
      date_of_birth: "0000-00-00",
    });

    // normal sign-in with the chosen password works (after the shared SMS cooldown)
    clock += 61_000;
    const l = await post(app, "/auth/login", { phone, password: PW });
    expect(l.status).toBe(200);
    expect(sent).toHaveLength(2);
    const ok = await post(app, "/auth/otp/verify", {
      challengeId: l.data!.challengeId,
      code: sent[1]!.code,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain("__Host-session=");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("an existing phone number is indistinguishable from a new one: same shape, no SMS, and the decoy can never verify", async () => {
    const phone = newPhone();
    const first = await start(app, phone);
    await post(app, "/auth/register/verify", {
      registrationId: first.data!.registrationId,
      code: sent[0]!.code,
    });
    sent = [];
    clock += 61_000;
    const again = await start(app, phone, {
      fullName: "Someone Else",
      password: "another-long-password",
    });
    expect(again.status).toBe(200);
    expect(Object.keys(again.data!).sort()).toEqual([
      "expiresAt",
      "registrationId",
    ]);
    expect(sent).toHaveLength(0); // nothing is texted to the existing account holder
    const bad = await post(app, "/auth/register/verify", {
      registrationId: again.data!.registrationId,
      code: "123456",
    });
    expect([bad.status, bad.error?.code]).toEqual([422, "INVALID_CODE"]);
    expect(await count(db, "SELECT id FROM users")).toBe(1);
    expect(await count(db, "SELECT id FROM borrowers")).toBe(1);
    // the same generic answer as a plain wrong code for a real pending registration
    const p2 = newPhone();
    const real = await start(app, p2);
    const wrong = await post(app, "/auth/register/verify", {
      registrationId: real.data!.registrationId,
      code: "000000" === sent[0]!.code ? "111111" : "000000",
    });
    expect([wrong.status, wrong.error?.code]).toEqual([
      bad.status,
      "INVALID_CODE",
    ]);
  });

  it("codes are single-use, expire after 5 minutes, and lock after 5 wrong tries", async () => {
    const p1 = newPhone();
    const a = await start(app, p1);
    const code = sent[0]!.code;
    const wrongCode = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      expect(
        (
          await post(app, "/auth/register/verify", {
            registrationId: a.data!.registrationId,
            code: wrongCode,
          })
        ).error?.code,
      ).toBe("INVALID_CODE");
    // locked: even the right code no longer works
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: a.data!.registrationId,
          code,
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
    expect(await count(db, "SELECT id FROM users")).toBe(0);

    clock += 61_000;
    const p2 = newPhone();
    const b = await start(app, p2);
    const code2 = sent[1]!.code;
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: b.data!.registrationId,
          code: code2,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: b.data!.registrationId,
          code: code2,
        })
      ).error?.code,
    ).toBe("INVALID_CODE"); // single use
    expect(await count(db, "SELECT id FROM users")).toBe(1);

    clock += 61_000;
    const p3 = newPhone();
    const c = await start(app, p3);
    clock += 301_000; // past the 5 minute lifetime
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: c.data!.registrationId,
          code: sent[2]!.code,
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: "no-such-id",
          code: "123456",
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
    expect(await count(db, "SELECT id FROM users")).toBe(1);
  });

  it("validates everything before storing or sending anything", async () => {
    const phone = newPhone();
    const cases: [Record<string, unknown>, number, string][] = [
      [{ phone: "12345" }, 422, "VALIDATION"],
      [{ phone: "+0123456789" }, 422, "VALIDATION"],
      [{ password: "short" }, 422, "WEAK_PASSWORD"],
      [{ password: "1234567890123" }, 422, "WEAK_PASSWORD"],
      [{ password: phone }, 422, "WEAK_PASSWORD"],
      [{ fullName: "A" }, 422, "VALIDATION"],
      [{ fullName: "Bad\u0000Name" }, 422, "VALIDATION"],
      [{ fullName: "<script>" }, 422, "VALIDATION"],
      [{ dateOfBirth: "1990-02-31" }, 422, "VALIDATION"],
      [{ dateOfBirth: "not-a-date" }, 422, "VALIDATION"],
      [{ dateOfBirth: "2999-01-01" }, 422, "VALIDATION"],
      [{ dateOfBirth: "1850-01-01" }, 422, "VALIDATION"],
      [{ dateOfBirth: "2009-12-18" }, 422, "UNDERAGE"], // turns 18 tomorrow (Tarawa date aside, UTC date is 2026-12-17)
    ];
    for (const [over, status, code] of cases) {
      const r = await start(app, phone, over);
      expect([JSON.stringify(over), r.status, r.error?.code]).toEqual([
        JSON.stringify(over),
        status,
        code,
      ]);
    }
    expect((await post(app, "/auth/register/start", { phone })).status).toBe(
      422,
    ); // missing fields
    expect(await count(db, "SELECT id FROM registrations")).toBe(0);
    expect(sent).toHaveLength(0);
    // exactly 18 today is allowed
    expect(
      (await start(app, phone, { dateOfBirth: "2008-12-17" })).status,
    ).toBe(200);
  });

  it("503 when no SMS provider is wired (and nothing is stored)", async () => {
    const r = await start(mk(db, false), newPhone());
    expect([r.status, r.error?.code]).toEqual([503, "SMS_UNAVAILABLE"]);
    expect(await count(db, "SELECT id FROM registrations")).toBe(0);
  });

  it("rate limits: one text per minute and 3 starts per hour per number, 10 per hour per IP", async () => {
    const phone = newPhone();
    expect((await start(app, phone)).status).toBe(200);
    expect((await start(app, phone)).error?.code).toBe("RATE_LIMITED"); // within the minute
    clock += 61_000;
    // the rejected attempt above still counted toward the hourly cap (3rd of 3)
    expect((await start(app, phone)).status).toBe(200);
    clock += 61_000;
    expect((await start(app, phone)).error?.code).toBe("RATE_LIMITED"); // 4th in the hour
    expect(sent).toHaveLength(2);
    // per IP
    clock = T0 + 2 * 3600_000;
    const ip = "203.0.113.9";
    let limited = 0;
    for (let i = 0; i < 12; i++)
      if ((await start(app, newPhone(), {}, ip)).error?.code === "RATE_LIMITED")
        limited++;
    expect(limited).toBe(2);
  });

  it("two simultaneous verifications with the right code create exactly one account", async () => {
    const phone = newPhone();
    const s = await start(app, phone);
    const body = {
      registrationId: s.data!.registrationId,
      code: sent[0]!.code,
    };
    const rs = await Promise.all([
      post(app, "/auth/register/verify", body),
      post(app, "/auth/register/verify", body),
    ]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await count(db, "SELECT id FROM users")).toBe(1);
    expect(await count(db, "SELECT id FROM borrowers")).toBe(1);
  });

  it("keeps personal data out of the audit log and SMS; prunes abandoned registrations", async () => {
    const phone = newPhone();
    const s = await start(app, phone, {
      fullName: "Unique Fakename",
      dateOfBirth: "1987-03-04",
    });
    await post(app, "/auth/register/verify", {
      registrationId: s.data!.registrationId,
      code: sent[0]!.code,
    });
    const audit = JSON.stringify(await db.all("SELECT * FROM audit_events"));
    for (const secret of [phone, "Unique Fakename", "1987-03-04", PW])
      expect(audit).not.toContain(secret);
    expect(audit).toContain("auth.register_completed");

    clock += 61_000;
    await start(app, newPhone()); // abandoned: never verified
    expect(await count(db, "SELECT id FROM registrations")).toBe(2);
    expect(
      await pruneRegistrations(
        { db },
        new Date(clock + 3 * 86_400_000).toISOString(),
      ),
    ).toBe(2);
    expect(await count(db, "SELECT id FROM registrations")).toBe(0);
    await expect(
      db.run("UPDATE registrations SET attempts = 0"),
    ).resolves.toBeDefined(); // table empty: nothing to protect
  });

  it("a consumed registration row can never be revived", async () => {
    const s = await start(app, newPhone());
    await post(app, "/auth/register/verify", {
      registrationId: s.data!.registrationId,
      code: sent[0]!.code,
    });
    await expect(
      db.run("UPDATE registrations SET consumed_at = NULL"),
    ).rejects.toThrow(/final/);
  });
});

describe("registration on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("register, then reject a second registration for the same number without revealing it", async () => {
    clock = T0;
    sent = [];
    const app = mk(ctx.db);
    const phone = newPhone();
    const s = await start(app, phone);
    expect(s.status).toBe(200);
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: s.data!.registrationId,
          code: sent[0]!.code,
        })
      ).data,
    ).toEqual({ registered: true });
    clock += 61_000;
    sent = [];
    const dup = await start(app, phone);
    expect(dup.status).toBe(200);
    expect(sent).toHaveLength(0);
    expect(
      (
        await post(app, "/auth/register/verify", {
          registrationId: dup.data!.registrationId,
          code: "123456",
        })
      ).error?.code,
    ).toBe("INVALID_CODE");
    expect(await count(ctx.db, "SELECT id FROM users")).toBe(1);
    expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
  }, 120_000);
});
