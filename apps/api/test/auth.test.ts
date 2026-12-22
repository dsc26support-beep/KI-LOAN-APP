import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  acceptTotpStep,
  base32Decode,
  base32Encode,
  hotp,
  newTotpSecret,
  totpAt,
  verifyTotp,
} from "../src/totp";
import { OTP_MAX_ATTEMPTS, issueChallenge, verifyChallenge } from "../src/otp";
import { hashPassword, verifyPassword, constantTimeEqual } from "../src/crypto";
import { createApp } from "../src/app";

const handle = (r: Request, env: { APP_ORIGIN?: string }) =>
  createApp({ appOrigin: env.APP_ORIGIN, auth: null })(r);

const asciiSecret = new TextEncoder().encode("12345678901234567890");

describe("TOTP (T22)", () => {
  it("matches RFC 6238 SHA-1 vectors", async () => {
    const b32 = base32Encode(asciiSecret);
    expect(await totpAt(b32, 59, 8)).toBe("94287082");
    expect(await totpAt(b32, 1111111109, 8)).toBe("07081804");
    expect(await totpAt(b32, 20000000000, 8)).toBe("65353130");
  });
  it("RFC 4226 HOTP vector and base32 round trip", async () => {
    expect(await hotp(asciiSecret, 0)).toBe("755224");
    const s = newTotpSecret();
    expect(base32Encode(base32Decode(s))).toBe(s);
  });
  it("accepts +/-1 step, rejects outside window, rejects replay of an accepted step", async () => {
    const s = base32Encode(asciiSecret);
    const t = 1_000_000_000;
    const code = await totpAt(s, t);
    expect(await verifyTotp(s, code, t, 0)).toBe(Math.floor(t / 30));
    expect(await verifyTotp(s, code, t + 30, 0)).not.toBeNull();
    expect(await verifyTotp(s, code, t + 120, 0)).toBeNull();
    expect(await verifyTotp(s, code, t, Math.floor(t / 30))).toBeNull(); // replay
    expect(await verifyTotp(s, "12345", t, 0)).toBeNull();
  });
  it("step acceptance is atomic: second concurrent use of the same step fails", async () => {
    const db = memoryDb();
    db.raw.exec(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('o','OWNER','o@x.test','x','t','t')",
    );
    db.raw.exec(
      "INSERT INTO mfa_credentials(user_id,secret_encrypted) VALUES ('o','enc')",
    );
    expect(await acceptTotpStep(db, "o", 100)).toBe(true);
    expect(await acceptTotpStep(db, "o", 100)).toBe(false);
    expect(await acceptTotpStep(db, "o", 99)).toBe(false);
  });
});

describe("OTP challenges (T04/T22/T25)", () => {
  const pepper = "test-pepper-not-a-secret";
  const NOW = "2026-12-17T01:00:00.000Z";
  const later = (s: number) =>
    new Date(Date.parse(NOW) + s * 1000).toISOString();
  const setup = () => {
    const db = memoryDb();
    db.raw.exec(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('u1','BORROWER','+6860001','x','t','t'),('u2','BORROWER','+6860002','x','t','t')",
    );
    return db;
  };

  it("valid code works exactly once", async () => {
    const db = setup();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN",
      pepper,
      now: NOW,
    });
    const args = {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN" as const,
      code: c.code,
      pepper,
      now: later(10),
    };
    expect(await verifyChallenge(db, args)).toBe("OK");
    expect(await verifyChallenge(db, args)).toBe("INVALID");
  });
  it("code is never stored in plaintext", async () => {
    const db = setup();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN",
      pepper,
      now: NOW,
    });
    const row = db.raw.prepare("SELECT * FROM auth_challenges").get() as Record<
      string,
      string
    >;
    expect(JSON.stringify(row)).not.toContain(c.code);
  });
  it("expires after 5 minutes", async () => {
    const db = setup();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN",
      pepper,
      now: NOW,
    });
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u1",
        purpose: "LOGIN",
        code: c.code,
        pepper,
        now: later(301),
      }),
    ).toBe("INVALID");
  });
  it("locks after 5 wrong attempts even if the right code follows", async () => {
    const db = setup();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN",
      pepper,
      now: NOW,
    });
    const wrong = c.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++)
      expect(
        await verifyChallenge(db, {
          id: "c1",
          userId: "u1",
          purpose: "LOGIN",
          code: wrong,
          pepper,
          now: later(5),
        }),
      ).toBe("INVALID");
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u1",
        purpose: "LOGIN",
        code: c.code,
        pepper,
        now: later(6),
      }),
    ).toBe("INVALID");
  });
  it("is bound to user and purpose: a login code cannot be used for another user or for agreement acceptance", async () => {
    const db = setup();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "LOGIN",
      pepper,
      now: NOW,
    });
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u2",
        purpose: "LOGIN",
        code: c.code,
        pepper,
        now: later(1),
      }),
    ).toBe("INVALID");
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u1",
        purpose: "AGREEMENT_ACCEPT",
        agreementHash: "h",
        code: c.code,
        pepper,
        now: later(1),
      }),
    ).toBe("INVALID");
  });
  it("agreement challenge is bound to the exact agreement hash (version mismatch rejected)", async () => {
    const db = setup();
    await expect(
      issueChallenge(db, {
        id: "x",
        userId: "u1",
        purpose: "AGREEMENT_ACCEPT",
        pepper,
        now: NOW,
      }),
    ).rejects.toThrow();
    const c = await issueChallenge(db, {
      id: "c1",
      userId: "u1",
      purpose: "AGREEMENT_ACCEPT",
      agreementHash: "hash-v1",
      pepper,
      now: NOW,
    });
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u1",
        purpose: "AGREEMENT_ACCEPT",
        agreementHash: "hash-v2",
        code: c.code,
        pepper,
        now: later(1),
      }),
    ).toBe("INVALID");
    // the failed mismatch consumed an attempt but the correct hash still works within limits
    expect(
      await verifyChallenge(db, {
        id: "c1",
        userId: "u1",
        purpose: "AGREEMENT_ACCEPT",
        agreementHash: "hash-v1",
        code: c.code,
        pepper,
        now: later(2),
      }),
    ).toBe("OK");
  });
  it("unknown challenge id is generic INVALID", async () => {
    const db = setup();
    expect(
      await verifyChallenge(db, {
        id: "nope",
        userId: "u1",
        purpose: "LOGIN",
        code: "123456",
        pepper,
        now: NOW,
      }),
    ).toBe("INVALID");
  });
});

describe("passwords", () => {
  it("hash/verify round trip, salted, rejects wrong/short/garbage", async () => {
    const h1 = await hashPassword("correct horse battery", 1000);
    const h2 = await hashPassword("correct horse battery", 1000);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword("correct horse battery", h1)).toBe(true);
    expect(await verifyPassword("wrong horse battery", h1)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
    await expect(hashPassword("short", 1000)).rejects.toThrow();
    expect(constantTimeEqual("a", "ab")).toBe(false);
  });
});

describe("router (T21 subset)", () => {
  const env = { APP_ORIGIN: "https://app.example.test" };
  const req = (path: string, init?: RequestInit) =>
    new Request(`https://app.example.test${path}`, init);
  it("liveness exposes nothing sensitive and sets security headers", async () => {
    const r = await handle(req("/api/v1/health/live"), env);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    const j = (await r.json()) as {
      data: unknown;
      meta: { requestId: string };
    };
    expect(j.data).toEqual({ status: "ok" });
  });
  it("POST without/with wrong Origin is 403; unknown routes are 404 error envelopes", async () => {
    expect(
      (await handle(req("/api/v1/loans", { method: "POST" }), env)).status,
    ).toBe(403);
    expect(
      (
        await handle(
          req("/api/v1/loans", {
            method: "POST",
            headers: { origin: "https://evil.test" },
          }),
          env,
        )
      ).status,
    ).toBe(403);
    const r = await handle(
      req("/api/v1/does-not-exist", {
        method: "POST",
        headers: { origin: env.APP_ORIGIN },
      }),
      env,
    );
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_FOUND",
    );
    expect((await handle(req("/other"), env)).status).toBe(404);
  });
  it("with APP_ORIGIN unset, all writes are refused (fail closed)", async () => {
    expect(
      (
        await handle(
          req("/api/v1/x", {
            method: "POST",
            headers: { origin: "https://app.example.test" },
          }),
          {},
        )
      ).status,
    ).toBe(403);
  });
});
