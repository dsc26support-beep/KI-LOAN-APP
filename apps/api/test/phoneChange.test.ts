import { beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import { createApp } from "../src/app";
import { AuthDeps, SmsPort } from "../src/auth";
import { hashPassword } from "../src/crypto";
import { runMaintenance } from "../src/maintenance";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const keyring = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const PW = "borrower-password-123";
const OLD = "+6865550001";
const OTHER = "+6865550002"; // a second, real account
const NEW = "+6865550003";
const FREE2 = "+6865550004";

let clock = T0;
const now = () => new Date(clock).toISOString();
let db: ReturnType<typeof memoryDb>;
let sent: { phone: string; code: string }[];
let app: (r: Request) => Promise<Response>;
let deps: AuthDeps;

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
  const hash = await hashPassword(PW, 1000);
  const u =
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)";
  const bo =
    "INSERT INTO borrowers(id,public_id,user_id,full_name,date_of_birth,phone_normalized,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)";
  for (const [id, phone] of [
    ["b1", OLD],
    ["b2", OTHER],
  ] as const) {
    db.raw.prepare(u).run(id, "BORROWER", phone, hash, "t", "t");
    db.raw
      .prepare(bo)
      .run(
        `bor-${id}`,
        `pub-${id}`,
        id,
        "Test Person",
        "1990-01-01",
        phone,
        "t",
        "t",
      );
  }
  db.raw.prepare(u).run("owner", "OWNER", "owner@example.test", hash, "t", "t");
});

const call = (
  method: string,
  path: string,
  s?: { cookie: string; csrf?: string },
  body?: unknown,
) =>
  app(
    new Request(`${ORIGIN}/api/v1${path}`, {
      method,
      headers: {
        ...(method === "GET" ? {} : { origin: ORIGIN }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(s ? { cookie: s.cookie } : {}),
        ...(s?.csrf && method !== "GET" ? { "x-csrf-token": s.csrf } : {}),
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
async function login(phone = OLD): Promise<S> {
  clock += 61_000; // per-number SMS cooldown
  const s = await call("POST", "/auth/login", undefined, {
    phone,
    password: PW,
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
const alive = async (s: S) => (await call("GET", "/auth/me", s)).status === 200;
const start = (s: S, newPhone = NEW, currentPassword = PW) =>
  call("POST", "/auth/phone/start", s, { currentPassword, newPhone });
const verify = (s: S, changeId: string, code: string) =>
  call("POST", "/auth/phone/verify", s, { changeId, code });
const startOk = async (s: S, newPhone = NEW) => {
  const r = await start(s, newPhone);
  expect(r.status).toBe(200);
  return ((await r.json()) as { data: { changeId: string; expiresAt: string } })
    .data;
};
const errCode = async (r: Response) =>
  ((await r.json()) as { error: { code: string } }).error.code;
const identifier = (id: string) =>
  (
    db.raw.prepare("SELECT identifier FROM users WHERE id = ?").get(id) as {
      identifier: string;
    }
  ).identifier;
const profilePhone = (id: string) =>
  (
    db.raw
      .prepare("SELECT phone_normalized p FROM borrowers WHERE user_id = ?")
      .get(id) as { p: string }
  ).p;

describe("changing the number", () => {
  it("proves the NEW number, moves login + profile together, keeps this session, revokes the others, and leaves no number in audit or pending rows", async () => {
    const a = await login();
    const other = await login();
    const { changeId } = await startOk(a);
    expect(sent.at(-1)!.phone).toBe(NEW); // the code goes to the new number only
    expect(identifier("b1")).toBe(OLD); // nothing changes until verified
    const r = await verify(a, changeId, sent.at(-1)!.code);
    expect(r.status).toBe(200);
    expect(identifier("b1")).toBe(NEW);
    expect(profilePhone("b1")).toBe(NEW);
    expect(await alive(a)).toBe(true);
    expect(await alive(other)).toBe(false);
    const pending = db.raw
      .prepare("SELECT new_phone, consumed_at FROM phone_changes")
      .all() as { new_phone: string; consumed_at: string | null }[];
    expect(pending).toHaveLength(1);
    expect(pending[0]!.new_phone).toBe("");
    expect(pending[0]!.consumed_at).not.toBeNull();
    const audit = JSON.stringify(
      db.raw.prepare("SELECT * FROM audit_events").all(),
    );
    expect(audit).not.toContain(NEW.slice(1));
    expect(audit).not.toContain(OLD.slice(1));
    expect(audit).toContain("auth.phone_changed");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
  it("the old number stops working for sign-in and the new one works", async () => {
    const a = await login();
    const { changeId } = await startOk(a);
    await verify(a, changeId, sent.at(-1)!.code);
    clock += 61_000;
    const before = sent.length;
    const oldTry = await call("POST", "/auth/login", undefined, {
      phone: OLD,
      password: PW,
    });
    expect(oldTry.status).toBe(200); // decoy challenge, as for any unknown number
    expect(sent.length).toBe(before); // no SMS to the old number
    const fresh = await login(NEW);
    expect(await alive(fresh)).toBe(true);
  });
  it("voids password-reset codes that were issued for the old number", async () => {
    const a = await login();
    db.raw
      .prepare(
        "INSERT INTO password_resets(id,user_id,code_hash,decoy,expires_at,created_at) VALUES ('pr1','b1','x',0,?,?)",
      )
      .run(new Date(clock + 300_000).toISOString(), now());
    const { changeId } = await startOk(a);
    await verify(a, changeId, sent.at(-1)!.code);
    const row = db.raw
      .prepare("SELECT consumed_at FROM password_resets WHERE id = 'pr1'")
      .get() as { consumed_at: string | null };
    expect(row.consumed_at).not.toBeNull();
  });
});

describe("start step", () => {
  it("needs the current password; a wrong one sends nothing, stores nothing and is capped", async () => {
    const a = await login();
    const before = sent.length;
    const r = await start(a, NEW, "wrong-password-123");
    expect(r.status).toBe(403);
    expect(await errCode(r)).toBe("INVALID_CREDENTIALS");
    expect(sent.length).toBe(before);
    expect(db.raw.prepare("SELECT 1 FROM phone_changes").all()).toHaveLength(0);
    for (let i = 0; i < 4; i++) await start(a, NEW, "wrong-password-123");
    expect((await start(a, NEW)).status).toBe(429); // even the right password is throttled after 5 tries
  });
  it("validates the number and refuses the current one", async () => {
    const a = await login();
    expect((await start(a, "not-a-number")).status).toBe(422);
    const same = await start(a, OLD);
    expect(same.status).toBe(422);
    expect(sent.length).toBe(1); // only the login code
  });
  it("a number that already has an account looks identical, sends no SMS and can never verify", async () => {
    const a = await login();
    const real = await startOk(a, FREE2);
    clock += 1000;
    const before = sent.length;
    const taken = await startOk(a, OTHER);
    expect(Object.keys(taken).sort()).toEqual(Object.keys(real).sort());
    expect(sent.length).toBe(before); // nothing sent to the existing account's phone
    for (const code of ["000000", "123456", "999999"]) {
      const r = await verify(a, taken.changeId, code);
      expect(r.status).toBe(422);
    }
    expect(identifier("b1")).toBe(OLD);
    expect(identifier("b2")).toBe(OTHER);
  });
  it("a new request supersedes the previous one", async () => {
    const a = await login();
    const first = await startOk(a, NEW);
    const firstCode = sent.at(-1)!.code;
    clock += 61_000;
    const second = await startOk(a, FREE2);
    expect((await verify(a, first.changeId, firstCode)).status).toBe(422);
    expect((await verify(a, second.changeId, sent.at(-1)!.code)).status).toBe(
      200,
    );
    expect(identifier("b1")).toBe(FREE2);
  });
  it("is capped at 3 requests per hour per account", async () => {
    const a = await login();
    for (const p of [NEW, FREE2, "+6865550005"]) {
      await startOk(a, p);
      clock += 61_000;
    }
    expect((await start(a, "+6865550006")).status).toBe(429);
  });
  it("fails closed (503) when no SMS provider is configured", async () => {
    const a = await login();
    const noSms = createApp({
      appOrigin: ORIGIN,
      auth: { ...deps, sms: null },
    });
    const r = await noSms(
      new Request(`${ORIGIN}/api/v1/auth/phone/start`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: a.cookie,
          "x-csrf-token": a.csrf,
        },
        body: JSON.stringify({ currentPassword: PW, newPhone: NEW }),
      }),
    );
    expect(r.status).toBe(503);
  });
});

describe("verify step", () => {
  it("allows 5 attempts then locks the request even for the right code", async () => {
    const a = await login();
    const { changeId } = await startOk(a);
    const code = sent.at(-1)!.code;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      expect((await verify(a, changeId, wrong)).status).toBe(422);
    expect((await verify(a, changeId, code)).status).toBe(422);
    expect(identifier("b1")).toBe(OLD);
  });
  it("expires after 5 minutes and cannot be reused", async () => {
    const a = await login();
    const e = await startOk(a);
    const code = sent.at(-1)!.code;
    clock += 301_000;
    expect((await verify(a, e.changeId, code)).status).toBe(422);
    clock += 1000;
    const f = await startOk(a, FREE2);
    const c2 = sent.at(-1)!.code;
    expect((await verify(a, f.changeId, c2)).status).toBe(200);
    expect((await verify(a, f.changeId, c2)).status).toBe(422); // single use
  });
  it("another user's change id behaves like an unknown one and does not burn the owner's attempts", async () => {
    const a = await login();
    const b = await login(OTHER);
    const { changeId } = await startOk(a);
    const code = sent.at(-1)!.code;
    for (let i = 0; i < 6; i++)
      expect((await verify(b, changeId, code)).status).toBe(422);
    expect((await verify(b, "unknown-id", code)).status).toBe(422);
    expect(identifier("b1")).toBe(OLD);
    expect((await verify(a, changeId, code)).status).toBe(200);
  });
  it("if the number is registered by someone else meanwhile, nothing changes and no session is revoked", async () => {
    const a = await login();
    const other = await login();
    const { changeId } = await startOk(a);
    const code = sent.at(-1)!.code;
    db.raw
      .prepare(
        "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('late','BORROWER',?,'x','t','t')",
      )
      .run(NEW);
    const r = await verify(a, changeId, code);
    expect(r.status).toBe(422);
    expect(identifier("b1")).toBe(OLD);
    expect(profilePhone("b1")).toBe(OLD);
    expect(await alive(other)).toBe(true); // the whole batch rolled back
  });
});

describe("access control and housekeeping", () => {
  it("needs a borrower session, CSRF and the allowed origin", async () => {
    const a = await login();
    expect(
      (
        await call("POST", "/auth/phone/start", undefined, {
          currentPassword: PW,
          newPhone: NEW,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call("POST", "/auth/phone/verify", undefined, {
          changeId: "x",
          code: "1",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          "POST",
          "/auth/phone/start",
          { cookie: a.cookie },
          { currentPassword: PW, newPhone: NEW },
        )
      ).status,
    ).toBe(403);
    const evil = await app(
      new Request(`${ORIGIN}/api/v1/auth/phone/start`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
          cookie: a.cookie,
          "x-csrf-token": a.csrf,
        },
        body: JSON.stringify({ currentPassword: PW, newPhone: NEW }),
      }),
    );
    expect(evil.status).toBe(403);
    expect((await call("GET", "/auth/phone/start", a)).status).toBe(404);
    expect(db.raw.prepare("SELECT 1 FROM phone_changes").all()).toHaveLength(0);
  });
  it("an owner session is refused (owners have no phone login)", async () => {
    clock += 1000;
    const { createSession } = await import("../src/sessions");
    const s = await createSession(db, {
      userId: "owner",
      pepper: PEPPER,
      now: now(),
      mfaVerified: true,
    });
    const { csrfTokenFor } = await import("../src/sessions");
    const r = await call(
      "POST",
      "/auth/phone/start",
      {
        cookie: `__Host-session=${s.token}`,
        csrf: await csrfTokenFor(s.token, PEPPER),
      },
      { currentPassword: PW, newPhone: NEW },
    );
    expect(r.status).toBe(403);
    expect(sent).toHaveLength(0);
  });
  it("daily maintenance prunes dead requests (past retention) and keeps live ones", async () => {
    const ins =
      "INSERT INTO phone_changes(id,user_id,new_phone,code_hash,expires_at,created_at) VALUES (?,?,?,?,?,?)";
    db.raw
      .prepare(ins)
      .run(
        "old",
        "b1",
        "",
        "h",
        new Date(clock - 2 * 86_400_000).toISOString(),
        "t",
      );
    db.raw
      .prepare(ins)
      .run(
        "live",
        "b1",
        NEW,
        "h",
        new Date(clock + 300_000).toISOString(),
        "t",
      );
    const r = await runMaintenance({ db }, now());
    expect(r.phoneChanges).toBe(1);
    const left = db.raw.prepare("SELECT id FROM phone_changes").all() as {
      id: string;
    }[];
    expect(left.map((x) => x.id)).toEqual(["live"]);
  });
});
