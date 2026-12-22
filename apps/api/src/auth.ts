import { recordAudit } from "./audit";
import { hmacHex, hashPassword, randomToken, verifyPassword } from "./crypto";
import { Db } from "./db";
import { Keyring, decryptField } from "./encryption";
import { issueChallenge, verifyChallenge } from "./otp";
import { rateLimitHit } from "./ratelimit";
import { consumeRecoveryCode } from "./recovery";
import { createSession } from "./sessions";
import { acceptTotpStep, verifyTotp } from "./totp";
import { AppError } from "./util";

/** Provider port. The ONLY content ever passed is a one-time code; never balances, names or ID numbers. */
export interface SmsPort {
  sendAuthCode(toPhone: string, code: string): Promise<void>;
}

export interface AuthDeps {
  db: Db;
  sms: SmsPort | null;
  /** Optional: no route uses it yet (see email.ts). null/absent = email OFF. */
  email?: import("./email").EmailPort | null;
  pepper: string;
  keyring: Keyring;
  now: () => string;
}

const INVALID = () =>
  new AppError(401, "INVALID_CREDENTIALS", "Invalid credentials");
const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
const normId = (s: string) => s.trim().toLowerCase();
export const E164 = /^\+[1-9]\d{7,14}$/; // generic E.164 shape only: country-specific rules need verified numbering data

let dummy: Promise<string> | undefined;
/** Verified against when the account does not exist, so response time does not reveal account existence. */
export const dummyHash = () =>
  (dummy ??= hashPassword("dummy-password-for-timing"));

export async function audit(
  d: AuthDeps,
  action: string,
  resourceId: string,
  ip: string,
  details?: unknown,
) {
  await recordAudit(d.db, {
    id: randomToken(12),
    actorId: null,
    action,
    resourceType: "user",
    resourceId,
    createdAt: d.now(),
    details: {
      ...(details as object),
      ipHash: await hmacHex(d.pepper, `ip|${ip}`),
    },
  });
}

export async function throttle(
  d: AuthDeps,
  scope: string,
  subject: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  return rateLimitHit(
    d.db,
    `${scope}:${await hmacHex(d.pepper, subject)}`,
    limit,
    windowSeconds,
    Date.parse(d.now()),
  );
}

export async function ownerLogin(
  d: AuthDeps,
  i: {
    identifier: string;
    password: string;
    totp?: string;
    recoveryCode?: string;
    ip: string;
  },
): Promise<{ token: string }> {
  const id = normId(i.identifier);
  if (
    !(await throttle(d, "ologin-ip", i.ip, 30, 600)) ||
    !(await throttle(d, "ologin-id", id, 5, 900))
  )
    throw THROTTLED();

  const user = await d.db.first<{ id: string; password_hash: string }>(
    "SELECT id, password_hash FROM users WHERE identifier = ? AND role = 'OWNER' AND status = 'ACTIVE'",
    [id],
  );
  const passwordOk = await verifyPassword(
    i.password,
    user?.password_hash ?? (await dummyHash()),
  );
  if (!user || !passwordOk) {
    await audit(d, "auth.owner_login_failed", user?.id ?? "unknown", i.ip, {
      stage: "password",
    });
    throw INVALID();
  }

  const mfa = await d.db.first<{
    secret_encrypted: string;
    last_accepted_step: number;
    enabled_at: string | null;
  }>(
    "SELECT secret_encrypted, last_accepted_step, enabled_at FROM mfa_credentials WHERE user_id = ?",
    [user.id],
  );
  // An owner without enabled MFA can never obtain a session (no bypass, not even temporarily).
  let second = false;
  if (mfa?.enabled_at) {
    if (i.totp) {
      const secret = await decryptField(
        d.keyring,
        mfa.secret_encrypted,
        `mfa:${user.id}`,
      );
      const step = await verifyTotp(
        secret,
        i.totp,
        Date.parse(d.now()) / 1000,
        mfa.last_accepted_step,
      );
      second = step !== null && (await acceptTotpStep(d.db, user.id, step));
    } else if (i.recoveryCode) {
      second = await consumeRecoveryCode(d.db, {
        userId: user.id,
        code: i.recoveryCode,
        pepper: d.pepper,
        now: d.now(),
      });
      if (second) await audit(d, "auth.recovery_code_used", user.id, i.ip);
    }
  }
  if (!second) {
    await audit(d, "auth.owner_login_failed", user.id, i.ip, { stage: "mfa" });
    throw INVALID();
  }
  const s = await createSession(d.db, {
    userId: user.id,
    pepper: d.pepper,
    now: d.now(),
    mfaVerified: true,
  });
  await audit(d, "auth.owner_login", user.id, i.ip);
  return { token: s.token };
}

/** Step 1 for borrowers. The response shape is identical whether or not the account/password is valid. */
export async function borrowerLoginStart(
  d: AuthDeps,
  i: { phone: string; password: string; ip: string },
): Promise<{ challengeId: string }> {
  const phone = i.phone.replace(/[\s-]/g, "");
  if (!E164.test(phone)) throw INVALID();
  if (!d.sms)
    throw new AppError(
      503,
      "SMS_UNAVAILABLE",
      "Sign-in is temporarily unavailable",
    );
  if (
    !(await throttle(d, "blogin-ip", i.ip, 30, 600)) ||
    !(await throttle(d, "blogin-id", phone, 5, 900))
  )
    throw THROTTLED();

  const user = await d.db.first<{ id: string; password_hash: string }>(
    "SELECT id, password_hash FROM users WHERE identifier = ? AND role = 'BORROWER' AND status = 'ACTIVE'",
    [phone],
  );
  const ok = await verifyPassword(
    i.password,
    user?.password_hash ?? (await dummyHash()),
  );
  const fake = { challengeId: randomToken(12) };
  if (!user || !ok) {
    await audit(d, "auth.borrower_login_failed", user?.id ?? "unknown", i.ip);
    return fake;
  }
  // SMS cost / abuse controls: per-phone resend cooldown (1/min) and a daily cap.
  if (
    !(await throttle(d, "sms-min", phone, 1, 60)) ||
    !(await throttle(d, "sms-day", phone, 10, 86_400))
  )
    throw THROTTLED();
  const c = await issueChallenge(d.db, {
    id: randomToken(12),
    userId: user.id,
    purpose: "LOGIN",
    pepper: d.pepper,
    now: d.now(),
  });
  await d.sms.sendAuthCode(phone, c.code);
  return { challengeId: c.id };
}

export async function borrowerLoginVerify(
  d: AuthDeps,
  i: { challengeId: string; code: string; ip: string },
): Promise<{ token: string }> {
  if (!(await throttle(d, "bverify-ip", i.ip, 60, 600))) throw THROTTLED();
  const ch = await d.db.first<{ user_id: string }>(
    "SELECT user_id FROM auth_challenges WHERE id = ? AND purpose = 'LOGIN'",
    [i.challengeId],
  );
  const res = ch
    ? await verifyChallenge(d.db, {
        id: i.challengeId,
        userId: ch.user_id,
        purpose: "LOGIN",
        code: i.code,
        pepper: d.pepper,
        now: d.now(),
      })
    : "INVALID";
  if (!ch || res !== "OK") {
    await audit(d, "auth.borrower_otp_failed", ch?.user_id ?? "unknown", i.ip);
    throw INVALID();
  }
  const s = await createSession(d.db, {
    userId: ch.user_id,
    pepper: d.pepper,
    now: d.now(),
    mfaVerified: true,
  });
  await audit(d, "auth.borrower_login", ch.user_id, i.ip);
  return { token: s.token };
}
