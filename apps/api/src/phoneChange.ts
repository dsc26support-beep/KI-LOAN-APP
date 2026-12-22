import { AuthDeps, E164, audit, dummyHash, throttle } from "./auth";
import {
  constantTimeEqual,
  hmacHex,
  randomDigits,
  randomToken,
  verifyPassword,
} from "./crypto";
import { stmt } from "./db";
import { OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS } from "./otp";
import { AppError } from "./util";

/*
 * Borrower phone-number change. The phone number is the borrower's login identifier AND their SMS channel, so changing it is
 * account-takeover-sensitive. Requirements, all enforced here:
 *  - the caller is already signed in as an active BORROWER (the route checks session + CSRF) AND re-enters the current password;
 *  - ownership of the NEW number is proved by an SMS code sent to it (5-minute, 5-attempt, single-use);
 *  - starting a new request voids any earlier pending one; success blanks the pending number;
 *  - success moves users.identifier and borrowers.phone_normalized together in one atomic batch, revokes every OTHER session
 *    (the current one stays signed in), and voids outstanding password-reset codes (they were bound to the old number).
 * Owner accounts have no phone: their identifier changes are an offline operator matter, never this route.
 *
 * Anti-enumeration: a signed-in user could otherwise probe which numbers have accounts. A number that already belongs to an account
 * gets the same response, no SMS and a decoy that can never verify. Limits run BEFORE the existence check. Documented leak: an SMS is
 * only sent for free numbers, so response TIMING can differ slightly. Not built: a notice to the OLD number (SmsPort only carries
 * login codes).
 */

const INVALID_CODE = () =>
  new AppError(422, "INVALID_CODE", "That code is not valid or has expired");
const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
const UNAVAILABLE = () =>
  new AppError(
    503,
    "SMS_UNAVAILABLE",
    "Changing your phone number is temporarily unavailable",
  );
const BAD_PASSWORD = () =>
  new AppError(403, "INVALID_CREDENTIALS", "Current password is incorrect");

const codeBinding = (id: string, code: string) => `PHONECHANGE|${id}|${code}`;

export async function phoneChangeStart(
  d: AuthDeps,
  i: { userId: string; currentPassword: string; newPhone: string; ip: string },
): Promise<{ changeId: string; expiresAt: string }> {
  const newPhone = (i.newPhone ?? "").replace(/[\s-]/g, "");
  if (!E164.test(newPhone))
    throw new AppError(422, "VALIDATION", "Invalid phone number", {
      newPhone: "invalid",
    });
  if (!d.sms) throw UNAVAILABLE();
  if (
    !(await throttle(d, "pchg-ip", i.ip, 10, 3600)) ||
    !(await throttle(d, "pchg-user", i.userId, 3, 3600)) ||
    !(await throttle(d, "pchg-pw", i.userId, 5, 900))
  )
    throw THROTTLED();

  const me = await d.db.first<{ password_hash: string; identifier: string }>(
    "SELECT password_hash, identifier FROM users WHERE id = ? AND role = 'BORROWER' AND status = 'ACTIVE'",
    [i.userId],
  );
  const pwOk = await verifyPassword(
    i.currentPassword ?? "",
    me?.password_hash ?? (await dummyHash()),
  );
  if (!me || !pwOk) {
    await audit(d, "auth.phone_change_denied", i.userId, i.ip);
    throw BAD_PASSWORD();
  }
  if (newPhone === me.identifier)
    throw new AppError(422, "VALIDATION", "That is already your phone number", {
      newPhone: "same",
    });
  // SMS cost / abuse controls on the destination, before anything is sent
  if (
    !(await throttle(d, "sms-min", newPhone, 1, 60)) ||
    !(await throttle(d, "sms-day", newPhone, 10, 86_400))
  )
    throw THROTTLED();

  const taken = await d.db.first<{ id: string }>(
    "SELECT id FROM users WHERE identifier = ?",
    [newPhone],
  );
  const id = randomToken(12);
  const code = randomDigits(6);
  const now = d.now();
  const expiresAt = new Date(
    Date.parse(now) + OTP_TTL_SECONDS * 1000,
  ).toISOString();
  await d.db.batch([
    // an earlier pending request for this user is superseded and its number blanked
    stmt(
      "UPDATE phone_changes SET consumed_at = ?, new_phone = '' WHERE user_id = ? AND consumed_at IS NULL",
      now,
      i.userId,
    ),
    stmt(
      "INSERT INTO phone_changes(id,user_id,new_phone,code_hash,decoy,expires_at,created_at) VALUES (?,?,?,?,?,?,?)",
      id,
      i.userId,
      newPhone,
      await hmacHex(d.pepper, codeBinding(id, code)),
      taken ? 1 : 0,
      expiresAt,
      now,
    ),
  ]);
  if (!taken) {
    try {
      await d.sms.sendAuthCode(newPhone, code);
    } catch {
      await d.db.run(
        "UPDATE phone_changes SET consumed_at = ?, new_phone = '' WHERE id = ?",
        [now, id],
      );
      throw UNAVAILABLE();
    }
  }
  await audit(d, "auth.phone_change_started", id, i.ip, { decoy: !!taken });
  return { changeId: id, expiresAt };
}

/** Checks the code (5 tries per request), then atomically moves the number and revokes the user's other sessions. */
export async function phoneChangeVerify(
  d: AuthDeps,
  i: {
    userId: string;
    keepSessionId: string;
    changeId: string;
    code: string;
    ip: string;
  },
): Promise<{ changed: true }> {
  if (!(await throttle(d, "pchgverify-ip", i.ip, 60, 600))) throw THROTTLED();
  const now = d.now();
  // bound to the signed-in user: someone else's change id behaves exactly like an unknown one
  const row = await d.db.first<{
    new_phone: string;
    code_hash: string;
    decoy: number;
  }>(
    "UPDATE phone_changes SET attempts = attempts + 1 WHERE id = ? AND user_id = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > ? RETURNING new_phone, code_hash, decoy",
    [i.changeId, i.userId, OTP_MAX_ATTEMPTS, now],
  );
  const expected = await hmacHex(
    d.pepper,
    codeBinding(i.changeId, i.code ?? ""),
  );
  const ok =
    !!row && row.decoy === 0 && constantTimeEqual(row.code_hash, expected);
  if (!ok) {
    if (!row) await dummyHash();
    await audit(d, "auth.phone_change_failed", i.changeId, i.ip);
    throw INVALID_CODE();
  }
  try {
    await d.db.batch([
      stmt(
        "UPDATE phone_changes SET consumed_at = ?, new_phone = '' WHERE id = ? AND consumed_at IS NULL",
        now,
        i.changeId,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      // users.identifier is UNIQUE: if the number was registered in the meantime this aborts the whole batch
      stmt(
        "UPDATE users SET identifier = ?, updated_at = ? WHERE id = ? AND role = 'BORROWER' AND status = 'ACTIVE'",
        row!.new_phone,
        now,
        i.userId,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "UPDATE borrowers SET phone_normalized = ?, updated_at = ? WHERE user_id = ?",
        row!.new_phone,
        now,
        i.userId,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
        now,
        i.userId,
        i.keepSessionId,
      ),
      // reset codes were sent to the old number
      stmt(
        "UPDATE password_resets SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL",
        now,
        i.userId,
      ),
    ]);
  } catch {
    await audit(d, "auth.phone_change_failed", i.changeId, i.ip);
    throw INVALID_CODE();
  }
  await audit(d, "auth.phone_changed", i.userId, i.ip);
  return { changed: true };
}

export async function prunePhoneChanges(
  d: Pick<AuthDeps, "db">,
  nowIso: string,
  olderThanSeconds = 86_400,
): Promise<number> {
  const cutoff = new Date(
    Date.parse(nowIso) - olderThanSeconds * 1000,
  ).toISOString();
  return (
    await d.db.run("DELETE FROM phone_changes WHERE expires_at < ?", [cutoff])
  ).changes;
}
