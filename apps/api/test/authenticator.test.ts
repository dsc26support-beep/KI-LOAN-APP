import { afterEach, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { createApp } from "../src/app";
import { verifyAuditChain } from "../src/audit";
import type { AuthDeps } from "../src/auth";
import { bootstrapOwner, confirmOwnerEnrolment } from "../src/bootstrap";
import { hashPassword } from "../src/crypto";
import type { Db } from "../src/db";
import { runMaintenance } from "../src/maintenance";
import { recoverOwner } from "../src/ownerRecovery";
import { totpAt } from "../src/totp";

const ORIGIN = "https://app.example.test";
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const ID = "owner.fake@example.test";
const PW = "a-long-fake-owner-passphrase-1";
const PATH = "/auth/owner/authenticator";

interface S {
  cookie: string;
  csrf: string;
}
interface Answer {
  status: number;
  code?: string;
  data: any;
}

async function setUp(db: Db) {
  let clock = T0;
  const d: AuthDeps = {
    db,
    sms: null,
    pepper: "p".repeat(40),
    keyring: { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } },
    now: () => new Date(clock).toISOString(),
  };
  const app = createApp({ appOrigin: ORIGIN, auth: d });
  const b = await bootstrapOwner(d, { identifier: ID, password: PW });
  const { recoveryCodes } = await confirmOwnerEnrolment(d, {
    identifier: ID,
    password: PW,
    totp: await totpAt(b.totpSecret, clock / 1000),
    ip: "offline",
  });
  const call = async (
    method: string,
    path: string,
    s?: S | null,
    body?: unknown,
  ): Promise<Answer & { cookie: string }> => {
    const r = await app(
      new Request(`${ORIGIN}/api/v1${path}`, {
        method,
        headers: {
          ...(method === "GET"
            ? {}
            : { origin: ORIGIN, "content-type": "application/json" }),
          ...(s
            ? {
                cookie: s.cookie,
                ...(method === "GET" ? {} : { "x-csrf-token": s.csrf }),
              }
            : {}),
        },
        body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      }),
    );
    const j = (await r.json()) as any;
    return {
      status: r.status,
      code: j.error?.code,
      data: j.data,
      cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]!,
    };
  };
  const wait = (seconds: number) => (clock += seconds * 1000);
  const code = (secret: string) => totpAt(secret, clock / 1000);
  const login = (second: object) =>
    call("POST", "/auth/owner/login", null, {
      identifier: ID,
      password: PW,
      ...second,
    });
  const signIn = async (second: object): Promise<S> => {
    const r = await login(second);
    expect(r.status).toBe(200);
    return { cookie: r.cookie, csrf: r.data.csrfToken };
  };
  const start = (s: S | null, password = PW) =>
    call("POST", `${PATH}/start`, s, { password });
  const confirm = (s: S | null, totp: string) =>
    call("POST", `${PATH}/confirm`, s, { totp });
  return {
    d,
    userId: b.userId,
    secret: b.totpSecret,
    codes: recoveryCodes,
    call,
    wait,
    code,
    login,
    signIn,
    start,
    confirm,
  };
}
const alive = async (t: Awaited<ReturnType<typeof setUp>>, s: S) =>
  (await t.call("GET", "/auth/me", s)).status === 200;

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

describe.each(["SQLite", "real D1 (miniflare)"])(
  "replacing a lost authenticator on %s",
  (kind) => {
    it("signs in with a recovery code, moves to a new authenticator, and ends everything old", async () => {
      let db: Db;
      if (kind === "SQLite") db = memoryDb();
      else {
        const r = await realD1();
        db = r.db;
        dispose = r.dispose;
      }
      const t = await setUp(db);
      t.wait(60);
      const elsewhere = await t.signIn({ totp: await t.code(t.secret) });
      t.wait(60);
      const s = await t.signIn({ recoveryCode: t.codes[0] });
      const before = (await t.call("GET", PATH, s)).data;
      expect(before.recoveryCodesLeft).toBe(9);

      const started = await t.start(s);
      expect(started.status).toBe(200);
      const { secret, otpauthUri } = started.data;
      expect(secret).not.toBe(t.secret);
      expect(otpauthUri).toContain(`secret=${secret}`);
      // nothing has changed yet: the old authenticator still signs in, the new one does not
      expect((await t.login({ totp: await t.code(secret) })).status).toBe(401);
      expect((await t.login({ totp: await t.code(t.secret) })).status).toBe(
        200,
      );
      expect(await alive(t, elsewhere)).toBe(true);

      t.wait(60);
      const done = await t.confirm(s, await t.code(secret));
      expect(done.status).toBe(200);
      const fresh: string[] = done.data.recoveryCodes;
      expect(new Set(fresh).size).toBe(10);
      expect(fresh.some((c) => t.codes.includes(c))).toBe(false);

      expect(await alive(t, s)).toBe(true);
      expect(await alive(t, elsewhere)).toBe(false);
      // the code just used is spent
      expect((await t.login({ totp: await t.code(secret) })).status).toBe(401);
      t.wait(1000); // past the sign-in limit
      expect((await t.login({ totp: await t.code(t.secret) })).status).toBe(
        401,
      );
      expect((await t.login({ recoveryCode: t.codes[1] })).status).toBe(401);
      await t.signIn({ totp: await t.code(secret) });
      await t.signIn({ recoveryCode: fresh[0] });

      const after = (await t.call("GET", PATH, s)).data;
      expect(after.recoveryCodesLeft).toBe(9);
      expect(after.setUpAt > before.setUpAt).toBe(true);
      expect((await verifyAuditChain(db)).ok).toBe(true);
      const log = JSON.stringify(await db.all("SELECT * FROM audit_events"));
      expect(log).toContain("auth.authenticator_replaced");
      for (const x of [secret, t.secret, PW, ...fresh, ...t.codes])
        expect(log).not.toContain(x);
      expect(
        await db.all("SELECT user_id FROM authenticator_replacements"),
      ).toEqual([]);
    }, 30_000);
  },
);

describe("what replacing an authenticator refuses", () => {
  const ready = async () => {
    const db = memoryDb();
    const t = await setUp(db);
    t.wait(60);
    const s = await t.signIn({ totp: await t.code(t.secret) });
    return { ...t, db, s };
  };

  it("needs a sign-in, the CSRF token, a recent second factor and the password", async () => {
    const t = await ready();
    expect((await t.call("GET", PATH)).status).toBe(401);
    expect((await t.start(null)).status).toBe(401);
    expect((await t.start({ ...t.s, csrf: "x" })).code).toBe("CSRF");
    expect((await t.confirm({ ...t.s, csrf: "x" }, "123456")).code).toBe(
      "CSRF",
    );
    const wrong = await t.start(t.s, "not-the-password-at-all");
    expect([wrong.status, wrong.code]).toEqual([403, "INVALID_CREDENTIALS"]);
    t.wait(6 * 60);
    expect((await t.start(t.s)).code).toBe("STEP_UP_REQUIRED");
    expect(
      t.db.raw.prepare("SELECT 1 FROM authenticator_replacements").all(),
    ).toEqual([]);
  });

  it("is not for borrowers", async () => {
    const t = await ready();
    t.db.raw
      .prepare(
        "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('b1','BORROWER','+6865550001',?,'t','t')",
      )
      .run(await hashPassword(PW, 1000));
    t.db.raw.prepare("UPDATE sessions SET user_id = 'b1'").run();
    expect((await t.call("GET", PATH, t.s)).status).toBe(403);
    expect((await t.start(t.s)).status).toBe(403);
    expect((await t.confirm(t.s, "123456")).status).toBe(403);
  });

  it("limits password guesses", async () => {
    const t = await ready();
    for (let i = 0; i < 5; i++)
      expect((await t.start(t.s, `wrong-password-${i}`)).status).toBe(403);
    expect((await t.start(t.s)).status).toBe(429);
  });

  it("allows five wrong codes, then only a new start works, and the old authenticator is untouched", async () => {
    const t = await ready();
    const { secret } = (await t.start(t.s)).data;
    const right = await t.code(secret);
    const wrong = right === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++)
      expect((await t.confirm(t.s, wrong)).code).toBe("INVALID_CODE");
    expect((await t.confirm(t.s, right)).code).toBe("REPLACEMENT_EXPIRED");
    t.wait(60);
    await t.signIn({ totp: await t.code(t.secret) });
    await t.signIn({ recoveryCode: t.codes[0] });

    const again = (await t.start(t.s)).data;
    expect((await t.confirm(t.s, await t.code(again.secret))).status).toBe(200);
  });

  it("expires after ten minutes, works only from the session that started it, and only once", async () => {
    const t = await ready();
    const first = (await t.start(t.s)).data;
    t.wait(10 * 60);
    expect((await t.confirm(t.s, await t.code(first.secret))).code).toBe(
      "REPLACEMENT_EXPIRED",
    );
    const s = await t.signIn({ totp: await t.code(t.secret) });
    const { secret } = (await t.start(s)).data;
    expect((await t.confirm(t.s, await t.code(secret))).code).toBe(
      "REPLACEMENT_EXPIRED",
    );
    const code = await t.code(secret);
    const both = await Promise.all([t.confirm(s, code), t.confirm(s, code)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (await t.call("GET", PATH, s)).data.recoveryCodesLeft,
      "one set of codes",
    ).toBe(10);
  });

  it("only the newest start counts", async () => {
    const t = await ready();
    const first = (await t.start(t.s)).data;
    const second = (await t.start(t.s)).data;
    expect((await t.confirm(t.s, await t.code(first.secret))).code).toBe(
      "INVALID_CODE",
    );
    expect((await t.confirm(t.s, await t.code(second.secret))).status).toBe(
      200,
    );
  });

  it("stores the waiting secret encrypted; housekeeping and offline recovery remove it", async () => {
    const t = await ready();
    const { secret } = (await t.start(t.s)).data;
    const rows = () =>
      t.db.raw.prepare("SELECT * FROM authenticator_replacements").all();
    expect(JSON.stringify(rows())).not.toContain(secret);
    expect(
      (await runMaintenance({ db: t.db }, t.d.now())).authenticatorReplacements,
    ).toBe(0);
    t.wait(11 * 60);
    expect(
      (await runMaintenance({ db: t.db }, t.d.now())).authenticatorReplacements,
    ).toBe(1);
    const s = await t.signIn({ totp: await t.code(t.secret) });
    await t.start(s);
    expect(rows()).toHaveLength(1);
    await recoverOwner(t.d, {
      identifier: ID,
      newPassword: "another-fake-passphrase-22",
    });
    expect(rows()).toHaveLength(0);
  });
});
