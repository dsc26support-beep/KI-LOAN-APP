import { beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { createApp } from "../src/app";
import type { SmsPort } from "../src/auth";
import { buildAuthDeps } from "../src/index";
import { type SmsConfig, buildSmsPort } from "../src/sms";

const SID = "AC" + "a1".repeat(16); // obviously fake
const TOKEN = "fake-auth-token-0123456789";
const FROM = "+68675550000";
const OK_PHONE = "+68675550101";
const T0 = Date.parse("2026-12-17T01:00:00.000Z");

let clock = T0;
const now = () => new Date(clock).toISOString();
type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let handler: () => Promise<Response> | Response = () =>
  new Response("{}", { status: 201 });
const fakeFetch = (async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  return handler();
}) as unknown as typeof fetch;

const base: SmsConfig = {
  provider: "twilio",
  accountSid: SID,
  authToken: TOKEN,
  from: FROM,
  appEnv: "production",
};
const mk = (over: SmsConfig = {}, db = memoryDb()): SmsPort | null =>
  buildSmsPort({ ...base, ...over }, { db, now, fetch: fakeFetch });
const send = (p: SmsPort | null, phone = OK_PHONE, code = "123456") =>
  p!.sendAuthCode(phone, code);
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => ({ ok: true as const }),
    (e: { status?: number; code?: string; message?: string }) => ({
      ok: false as const,
      status: e.status,
      code: e.code,
      message: String(e.message),
    }),
  );
const form = (c: Call) => new URLSearchParams(String(c.init.body));

describe("SMS adapter: configuration fails closed", () => {
  it("is off unless provider, credentials, sender and environment rules are all valid", () => {
    expect(mk()).not.toBeNull();
    const bad: SmsConfig[] = [
      { provider: undefined },
      { provider: "other" },
      { accountSid: "ACshort" },
      { accountSid: undefined },
      { authToken: "short" },
      { authToken: undefined },
      { from: undefined },
      { from: "not a sender!!" },
      { dailyCap: "0" },
      { dailyCap: "abc" },
      { allowedPrefixes: "686" },
      { testAllowlist: "12345" },
    ];
    for (const o of bad)
      expect(mk(o), JSON.stringify(Object.keys(o))).toBeNull();
  });

  it("outside production a real send needs an explicit test allowlist; production does not", () => {
    for (const env of ["demo", "staging", "development", undefined])
      expect(mk({ appEnv: env })).toBeNull();
    expect(mk({ appEnv: "staging", testAllowlist: OK_PHONE })).not.toBeNull();
    expect(mk({ appEnv: "production" })).not.toBeNull();
  });

  it("accepts an E.164 sender, a messaging-service SID or an alphanumeric sender id", () => {
    for (const from of ["+68675550000", "MG" + "b2".repeat(16), "LoanApp"])
      expect(mk({ from })).not.toBeNull();
  });
});

describe("SMS adapter: requests", () => {
  beforeEach(() => {
    clock = T0;
    calls = [];
    handler = () => new Response("{}", { status: 201 });
  });

  it("makes exactly one authenticated, form-encoded call to the fixed Twilio host with only the code in the text", async () => {
    await send(mk(), OK_PHONE, "482913");
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`,
    );
    expect(c.init.method).toBe("POST");
    const h = c.init.headers as Record<string, string>;
    expect(atob(h.authorization!.replace("Basic ", ""))).toBe(
      `${SID}:${TOKEN}`,
    );
    expect(h["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect((c.init.signal as AbortSignal).aborted).toBe(false);
    const f = form(c);
    expect(f.get("To")).toBe(OK_PHONE);
    expect(f.get("From")).toBe(FROM);
    expect(f.get("MessagingServiceSid")).toBeNull();
    expect(f.get("Body")).toBe(
      "Your verification code is 482913. It expires in 5 minutes. Do not share it with anyone.",
    );
    expect([...f.keys()].sort()).toEqual(["Body", "From", "To"]);
  });

  it("uses MessagingServiceSid when the sender is a messaging service", async () => {
    const mg = "MG" + "b2".repeat(16);
    await send(mk({ from: mg }));
    const f = form(calls[0]!);
    expect(f.get("MessagingServiceSid")).toBe(mg);
    expect(f.get("From")).toBeNull();
  });

  it("refuses malformed phone numbers and non-numeric codes without calling the provider", async () => {
    const p = mk();
    for (const [phone, code] of [
      ["12345", "123456"],
      [OK_PHONE, "12ab56"],
      [OK_PHONE, "123"],
      [OK_PHONE, "Hello there, free money"],
      [OK_PHONE, "123456\nTo=+1"],
    ] as const)
      expect(await outcome(p!.sendAuthCode(phone, code))).toMatchObject({
        ok: false,
        status: 503,
      });
    expect(calls).toHaveLength(0);
  });
});

describe("SMS adapter: abuse and cost guards", () => {
  beforeEach(() => {
    clock = T0;
    calls = [];
    handler = () => new Response("{}", { status: 201 });
  });

  it("outside production only allow-listed numbers can be texted", async () => {
    const p = mk({
      appEnv: "staging",
      testAllowlist: `${OK_PHONE}, +68675550102`,
    });
    await send(p, OK_PHONE);
    await send(p, "+68675550102");
    expect(await outcome(send(p, "+68675559999"))).toMatchObject({
      ok: false,
      status: 503,
      code: "SMS_UNAVAILABLE",
    });
    expect(calls).toHaveLength(2);
  });

  it("the optional prefix allowlist blocks other destinations", async () => {
    const p = mk({ allowedPrefixes: "+686,+61" });
    await send(p, OK_PHONE);
    await send(p, "+61412345678");
    expect((await outcome(send(p, "+14155550123"))).ok).toBe(false);
    expect((await outcome(send(p, "+447911123456"))).ok).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("a global daily cap stops runaway sending and resets the next UTC day", async () => {
    const p = mk({ dailyCap: "3" });
    for (let i = 0; i < 3; i++) await send(p, `+6867555010${i}`);
    expect(await outcome(send(p, "+68675550109"))).toMatchObject({
      ok: false,
      status: 503,
    });
    expect(calls).toHaveLength(3);
    clock += 24 * 3600_000;
    await send(p, "+68675550109");
    expect(calls).toHaveLength(4);
  });

  it("blocked sends do not use up the cap", async () => {
    const p = mk({ dailyCap: "1", allowedPrefixes: "+686" });
    for (let i = 0; i < 5; i++) await outcome(send(p, "+14155550123"));
    await send(p, OK_PHONE);
    expect(calls).toHaveLength(1);
  });
});

describe("SMS adapter: failures", () => {
  beforeEach(() => {
    clock = T0;
    calls = [];
  });

  it("every failure is one generic 503 that leaks no phone, code, credential or provider output, with no retry", async () => {
    const failures: (() => Promise<Response> | Response)[] = [
      () =>
        new Response(`{"message":"bad number ${OK_PHONE} ${TOKEN}"}`, {
          status: 400,
        }),
      () => new Response("unauthorized", { status: 401 }),
      () => new Response("down", { status: 503 }),
      () => {
        throw new Error(`boom ${OK_PHONE} 654321 ${SID} ${TOKEN}`);
      },
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    ];
    for (const f of failures) {
      calls = [];
      handler = f;
      const r = await outcome(send(mk(), OK_PHONE, "654321"));
      expect(r).toMatchObject({
        ok: false,
        status: 503,
        code: "SMS_UNAVAILABLE",
      });
      const text = JSON.stringify(r);
      for (const secret of [
        OK_PHONE,
        "654321",
        SID,
        TOKEN,
        "bad number",
        "unauthorized",
      ])
        expect(text).not.toContain(secret);
      expect(calls).toHaveLength(1); // never retried: a retry could text a user twice
    }
  });
});

describe("SMS adapter inside the real flows", () => {
  const PW = "a-long-fake-password-1";
  const mkApp = (db: ReturnType<typeof memoryDb>, port: SmsPort | null) =>
    createApp({
      appOrigin: "https://app.example.test",
      auth: {
        db,
        sms: port,
        pepper: "p".repeat(40),
        keyring: { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } },
        now,
      },
    });
  const post = async (
    app: (r: Request) => Promise<Response>,
    path: string,
    body: unknown,
  ) => {
    const res = await app(
      new Request(`https://api.example.test/api/v1${path}`, {
        method: "POST",
        headers: {
          origin: "https://app.example.test",
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.7",
        },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        data?: Record<string, string>;
        error?: { code: string };
      },
    };
  };
  beforeEach(() => {
    clock = T0;
    calls = [];
    handler = () => new Response("{}", { status: 201 });
  });

  it("registration sends the code through the provider and verifies with it", async () => {
    const db = memoryDb();
    const app = mkApp(db, mk({}, db));
    const s = await post(app, "/auth/register/start", {
      phone: OK_PHONE,
      password: PW,
      fullName: "Fake Person",
      dateOfBirth: "1990-05-06",
    });
    expect(s.status).toBe(200);
    expect(calls).toHaveLength(1);
    const code = /code is (\d{6})/.exec(form(calls[0]!).get("Body")!)![1];
    const v = await post(app, "/auth/register/verify", {
      registrationId: s.body.data!.registrationId,
      code,
    });
    expect(v.status).toBe(200);
  });

  it("a provider outage gives 503 (not 500) on registration, sign-in and leaves nothing half-created", async () => {
    const db = memoryDb();
    const app = mkApp(db, mk({}, db));
    const s = await post(app, "/auth/register/start", {
      phone: OK_PHONE,
      password: PW,
      fullName: "Fake Person",
      dateOfBirth: "1990-05-06",
    });
    const code = /code is (\d{6})/.exec(form(calls[0]!).get("Body")!)![1];
    await post(app, "/auth/register/verify", {
      registrationId: s.body.data!.registrationId,
      code,
    });

    handler = () => new Response("down", { status: 503 });
    clock += 61_000;
    const reg = await post(app, "/auth/register/start", {
      phone: "+68675550202",
      password: PW,
      fullName: "Other Person",
      dateOfBirth: "1990-05-06",
    });
    expect([reg.status, reg.body.error?.code]).toEqual([
      503,
      "SMS_UNAVAILABLE",
    ]);
    expect(
      (
        await db.all(
          "SELECT id FROM registrations WHERE decoy = 0 AND consumed_at IS NULL",
        )
      ).length,
    ).toBe(0);
    clock += 61_000;
    const login = await post(app, "/auth/login", {
      phone: OK_PHONE,
      password: PW,
    });
    expect([login.status, login.body.error?.code]).toEqual([
      503,
      "SMS_UNAVAILABLE",
    ]);
  });

  it("without a provider every SMS route is a 503 (nothing pretends to send)", async () => {
    const db = memoryDb();
    const app = mkApp(db, mk({ provider: undefined }, db));
    const r = await post(app, "/auth/reset/start", { phone: OK_PHONE });
    expect([r.status, r.body.error?.code]).toEqual([503, "SMS_UNAVAILABLE"]);
    expect(calls).toHaveLength(0);
  });
});

describe("Worker wiring (buildAuthDeps)", () => {
  const env = {
    DB: {} as never,
    SESSION_PEPPER: "p".repeat(40),
    ENCRYPTION_KEY_ID: "k1",
    ENCRYPTION_KEY: "a1".repeat(32),
  };
  it("SMS stays null by default and only appears with a complete, safe configuration", () => {
    expect(buildAuthDeps(env)!.sms).toBeNull();
    const sec = {
      SMS_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: SID,
      TWILIO_AUTH_TOKEN: TOKEN,
      SMS_FROM: FROM,
    };
    expect(
      buildAuthDeps({ ...env, ...sec, APP_ENV: "staging" })!.sms,
    ).toBeNull(); // no test allowlist
    expect(
      buildAuthDeps({
        ...env,
        ...sec,
        APP_ENV: "staging",
        SMS_TEST_ALLOWLIST: OK_PHONE,
      })!.sms,
    ).not.toBeNull();
    expect(
      buildAuthDeps({ ...env, ...sec, APP_ENV: "production" })!.sms,
    ).not.toBeNull();
    expect(
      buildAuthDeps({
        ...env,
        ...sec,
        APP_ENV: "production",
        TWILIO_AUTH_TOKEN: "x",
      })!.sms,
    ).toBeNull();
  });
});
