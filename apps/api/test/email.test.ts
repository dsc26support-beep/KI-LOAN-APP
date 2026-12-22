import { beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  EMAIL_TEMPLATES,
  type EmailConfig,
  type EmailPort,
  buildEmailPort,
} from "../src/email";
import { buildAuthDeps } from "../src/index";

const KEY = "fake-email-api-key-0123456789";
const FROM = "no-reply@lender.example";
const OK_TO = "borrower@example.test";
const T0 = Date.parse("2026-12-17T01:00:00.000Z");

let clock = T0;
const now = () => new Date(clock).toISOString();
type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let handler: () => Promise<Response> | Response = () =>
  new Response("{}", { status: 200 });
const fakeFetch = (async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  return handler();
}) as unknown as typeof fetch;

const base: EmailConfig = {
  provider: "resend",
  apiKey: KEY,
  from: FROM,
  appEnv: "production",
};
const mk = (over: EmailConfig = {}, db = memoryDb()): EmailPort | null =>
  buildEmailPort({ ...base, ...over }, { db, now, fetch: fakeFetch });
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

beforeEach(() => {
  clock = T0;
  calls = [];
  handler = () => new Response("{}", { status: 200 });
});

describe("configuration fails closed", () => {
  it("is null unless provider, key and sender are all valid", () => {
    expect(mk()).not.toBeNull();
    expect(mk({ provider: undefined })).toBeNull();
    expect(mk({ provider: "mailgun" })).toBeNull();
    expect(mk({ apiKey: undefined })).toBeNull();
    expect(mk({ apiKey: "short" })).toBeNull();
    expect(mk({ apiKey: "has space in it 0123456789" })).toBeNull();
    expect(mk({ from: undefined })).toBeNull();
    expect(mk({ from: "not-an-address" })).toBeNull();
    expect(mk({ from: "a@b.example\r\nbcc: x@y.example" })).toBeNull();
    expect(mk({ dailyCap: 0 })).toBeNull();
    expect(mk({ dailyCap: "abc" })).toBeNull();
  });
  it("outside production an explicit test allowlist is required", () => {
    expect(mk({ appEnv: "staging" })).toBeNull();
    expect(mk({ appEnv: undefined })).toBeNull();
    expect(mk({ appEnv: "staging", testAllowlist: OK_TO })).not.toBeNull();
    expect(mk({ appEnv: "staging", testAllowlist: "bad" })).toBeNull();
  });
});

describe("sending", () => {
  it("posts a fixed template to the fixed host with the key only in the auth header", async () => {
    const r = await outcome(mk()!.sendNotice(OK_TO, "PASSWORD_CHANGED"));
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      from: FROM,
      to: [OK_TO],
      subject: EMAIL_TEMPLATES.PASSWORD_CHANGED.subject,
      text: EMAIL_TEMPLATES.PASSWORD_CHANGED.text,
    });
    expect(String(calls[0]!.init.body)).not.toContain(KEY);
  });
  it("rejects unknown kinds and malformed or injected recipients without calling the provider", async () => {
    const p = mk()!;
    const bad = [
      "x",
      "a@b.example, c@d.example",
      "a@b.example\r\nbcc: c@d.example",
      "<a@b.example>",
      "",
    ];
    for (const to of bad) {
      expect((await outcome(p.sendNotice(to, "SIGN_IN_ALERT"))).ok).toBe(false);
    }
    for (const kind of ["", "__proto__", "toString", "FREE_TEXT"]) {
      expect((await outcome(p.sendNotice(OK_TO, kind as never))).ok).toBe(
        false,
      );
    }
    expect(calls).toHaveLength(0);
  });
  it("outside production only allowlisted recipients (case-insensitive) are contacted", async () => {
    const p = mk({ appEnv: "staging", testAllowlist: OK_TO })!;
    expect(
      (await outcome(p.sendNotice("Borrower@Example.test", "SIGN_IN_ALERT")))
        .ok,
    ).toBe(true);
    expect(
      (await outcome(p.sendNotice("other@example.test", "SIGN_IN_ALERT"))).ok,
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it("enforces the global daily cap, which resets the next UTC day", async () => {
    const p = mk({ dailyCap: 2 })!;
    expect((await outcome(p.sendNotice(OK_TO, "SIGN_IN_ALERT"))).ok).toBe(true);
    expect((await outcome(p.sendNotice(OK_TO, "SIGN_IN_ALERT"))).ok).toBe(true);
    expect((await outcome(p.sendNotice(OK_TO, "SIGN_IN_ALERT"))).ok).toBe(
      false,
    );
    expect(calls).toHaveLength(2);
    clock += 25 * 3600_000;
    expect((await outcome(p.sendNotice(OK_TO, "SIGN_IN_ALERT"))).ok).toBe(true);
  });
});

describe("failures are uniform and leak nothing", () => {
  const assertGeneric = (r: Awaited<ReturnType<typeof outcome>>) => {
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(503);
    expect(r.code).toBe("EMAIL_UNAVAILABLE");
    expect(r.message).not.toContain(OK_TO);
    expect(r.message).not.toContain(KEY);
  };
  it("provider error, network failure and a secret-echoing body all give the same generic 503, with no retry", async () => {
    const p = mk()!;
    handler = () =>
      new Response(`bad key ${KEY} for ${OK_TO}`, { status: 401 });
    assertGeneric(await outcome(p.sendNotice(OK_TO, "PASSWORD_CHANGED")));
    handler = () => {
      throw new Error(`connect failed ${KEY} ${OK_TO}`);
    };
    assertGeneric(await outcome(p.sendNotice(OK_TO, "PASSWORD_CHANGED")));
    expect(calls).toHaveLength(2); // one attempt each
  });
  it("passes a timeout signal", async () => {
    await mk()!.sendNotice(OK_TO, "PASSWORD_CHANGED");
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("Worker wiring (buildAuthDeps)", () => {
  const env = {
    DB: {} as never,
    SESSION_PEPPER: "p".repeat(40),
    ENCRYPTION_KEY_ID: "k1",
    ENCRYPTION_KEY: "a1".repeat(32),
  };
  it("email stays null by default and only appears with a complete, safe configuration", () => {
    expect(buildAuthDeps(env)!.email).toBeNull();
    const sec = {
      EMAIL_PROVIDER: "resend",
      EMAIL_API_KEY: KEY,
      EMAIL_FROM: FROM,
    };
    expect(
      buildAuthDeps({ ...env, ...sec, APP_ENV: "staging" })!.email,
    ).toBeNull();
    expect(
      buildAuthDeps({
        ...env,
        ...sec,
        APP_ENV: "staging",
        EMAIL_TEST_ALLOWLIST: OK_TO,
      })!.email,
    ).not.toBeNull();
    expect(
      buildAuthDeps({ ...env, ...sec, APP_ENV: "production" })!.email,
    ).not.toBeNull();
  });
});
