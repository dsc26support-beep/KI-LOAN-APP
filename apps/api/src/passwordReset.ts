import { AuthDeps, E164, audit, dummyHash, throttle } from "./auth";
import {
  constantTimeEqual,
  hashPassword,
  hmacHex,
  randomDigits,
  randomToken,
} from "./crypto";
import { stmt } from "./db";
import { OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS } from "./otp";
import { checkPassword } from "./registration";
import { AppError } from "./util";

/*
 * Borrower password reset: prove phone ownership by SMS code, then set a new password. OWNER accounts are deliberately excluded
 * (their recovery is the offline recovery-code procedure, never SMS). A successful reset revokes every session of the account.
 * It does not sign anyone in: the borrower logs in normally afterwards.
 *
 * Anti-enumeration: unknown numbers, owners and inactive accounts get the same response as a real borrower, no SMS and a decoy
 * that can never verify. Limits come before the account lookup. Documented leak: an SMS is only sent for real accounts, so
 * response TIMING can differ slightly.
 */

const INVALID_CODE = () =>
  new AppError(422, "INVALID_CODE", "That code is not valid or has expired");
const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
const UNAVAILABLE = () =>
  new AppError(
    503,
    "SMS_UNAVAILABLE",
    "Password reset is temporarily unavailable",
  );

const codeBinding = (id: string, code: string) => `RESET|${id}|${code}`;

export async function resetStart(
  d: AuthDeps,
  i: { phone: string; ip: string },
): Promise<{ resetId: string; expiresAt: string }> {
  const phone = (i.phone ?? "").replace(/[\s-]/g, "");
  if (!E164.test(phone))
    throw new AppError(422, "VALIDATION", "Invalid phone number", {
      phone: "invalid",
    });
  if (!d.sms) throw UNAVAILABLE();
  if (
    !(await throttle(d, "reset-ip", i.ip, 10, 3600)) ||
    !(await throttle(d, "reset-phone", phone, 3, 3600)) ||
    !(await throttle(d, "sms-min", phone, 1, 60)) ||
    !(await throttle(d, "sms-day", phone, 10, 86_400))
  )
    throw THROTTLED();

  const user = await d.db.first<{ id: string }>(
    "SELECT id FROM users WHERE identifier = ? AND role = 'BORROWER' AND status = 'ACTIVE'",
    [phone],
  );
  const id = randomToken(12);
  const code = randomDigits(6);
  const now = d.now();
  const expiresAt = new Date(
    Date.parse(now) + OTP_TTL_SECONDS * 1000,
  ).toISOString();
  await d.db.run(
    "INSERT INTO password_resets(id,user_id,code_hash,decoy,expires_at,created_at) VALUES (?,?,?,?,?,?)",
    [
      id,
      user?.id ?? null,
      await hmacHex(d.pepper, codeBinding(id, code)),
      user ? 0 : 1,
      expiresAt,
      now,
    ],
  );
  if (user) {
    try {
      await d.sms.sendAuthCode(phone, code);
    } catch {
      await d.db.run("DELETE FROM password_resets WHERE id = ?", [id]);
      throw UNAVAILABLE();
    }
  }
  await audit(d, "auth.reset_started", id, i.ip, { decoy: !user });
  return { resetId: id, expiresAt };
}

/** Checks the code (5 tries per request), then atomically sets the password and revokes all sessions. Every failure looks alike. */
export async function resetVerify(
  d: AuthDeps,
  i: { resetId: string; code: string; newPassword: string; ip: string },
): Promise<{ reset: true }> {
  if (!(await throttle(d, "resetverify-ip", i.ip, 60, 600))) throw THROTTLED();
  // validated first and independent of any stored state, so it reveals nothing and costs the caller no attempt
  checkPassword(i.newPassword);
  const now = d.now();
  const row = await d.db.first<{
    user_id: string | null;
    code_hash: string;
    decoy: number;
  }>(
    "UPDATE password_resets SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > ? RETURNING user_id, code_hash, decoy",
    [i.resetId, OTP_MAX_ATTEMPTS, now],
  );
  const expected = await hmacHex(
    d.pepper,
    codeBinding(i.resetId, i.code ?? ""),
  );
  const ok =
    !!row &&
    row.decoy === 0 &&
    !!row.user_id &&
    constantTimeEqual(row.code_hash, expected);
  if (!ok) {
    if (!row) await dummyHash();
    await audit(d, "auth.reset_failed", i.resetId, i.ip);
    throw INVALID_CODE();
  }
  const hash = await hashPassword(i.newPassword);
  try {
    await d.db.batch([
      stmt(
        "UPDATE password_resets SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        now,
        i.resetId,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND role = 'BORROWER' AND status = 'ACTIVE'",
        hash,
        now,
        row!.user_id,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        now,
        row!.user_id,
      ),
      // any other code still outstanding for this account dies with this reset
      stmt(
        "UPDATE password_resets SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL",
        now,
        row!.user_id,
      ),
    ]);
  } catch {
    await audit(d, "auth.reset_failed", i.resetId, i.ip);
    throw INVALID_CODE();
  }
  await audit(d, "auth.reset_completed", row!.user_id!, i.ip);
  return { reset: true };
}

export async function prunePasswordResets(
  d: Pick<AuthDeps, "db">,
  nowIso: string,
  olderThanSeconds = 86_400,
): Promise<number> {
  const cutoff = new Date(
    Date.parse(nowIso) - olderThanSeconds * 1000,
  ).toISOString();
  return (
    await d.db.run("DELETE FROM password_resets WHERE expires_at < ?", [cutoff])
  ).changes;
}
