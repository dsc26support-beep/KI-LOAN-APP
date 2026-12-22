import { ageOn } from "../../../packages/domain/src";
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
import { AppError } from "./util";

/*
 * Borrower self-registration: prove phone ownership by SMS code, then create a BORROWER user and an UNVERIFIED borrower profile.
 * Identity verification (VERIFIED) is a separate owner decision. Registration never creates a session: the borrower signs in
 * through the normal password + SMS flow afterwards, so a code that was merely typed cannot grant access to anything by itself.
 *
 * Anti-enumeration: for a phone that already has an account the start step answers exactly as for a new one, sends nothing and
 * stores a decoy that can never verify. Rate limits are applied before the existence check so a 429 reveals nothing either.
 * Remaining, documented leak: an SMS is only sent for new numbers, so response TIMING can differ slightly.
 */

const INVALID_CODE = () =>
  new AppError(422, "INVALID_CODE", "That code is not valid or has expired");
const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");

export const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 256;

function validIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === m - 1 &&
    t.getUTCDate() === d
  );
}

function cleanName(raw: string): string {
  const n = raw.replace(/\s+/g, " ").trim();
  // eslint-disable-next-line no-control-regex
  if (n.length < 2 || n.length > 120 || /[\u0000-\u001f\u007f<>]/.test(n))
    throw new AppError(422, "VALIDATION", "Invalid full name", {
      fullName: "invalid",
    });
  return n;
}

export function checkPassword(password: string, phone?: string) {
  if (
    typeof password !== "string" ||
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH ||
    /^\d+$/.test(password) ||
    (phone !== undefined &&
      password.replace(/\D/g, "") === phone.replace(/\D/g, ""))
  )
    throw new AppError(
      422,
      "WEAK_PASSWORD",
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters and not only digits`,
      { password: "weak" },
    );
}

const codeBinding = (id: string, code: string) => `REGISTER|${id}|${code}`;

/** Step 1: validates the application, stores a pending registration and texts a code (new numbers only). */
export async function registerStart(
  d: AuthDeps,
  i: {
    phone: string;
    password: string;
    fullName: string;
    dateOfBirth: string;
    ip: string;
  },
): Promise<{ registrationId: string; expiresAt: string }> {
  const phone = (i.phone ?? "").replace(/[\s-]/g, "");
  if (!E164.test(phone))
    throw new AppError(422, "VALIDATION", "Invalid phone number", {
      phone: "invalid",
    });
  if (!d.sms)
    throw new AppError(
      503,
      "SMS_UNAVAILABLE",
      "Registration is temporarily unavailable",
    );
  const fullName = cleanName(i.fullName ?? "");
  checkPassword(i.password, phone);
  if (!validIsoDate(i.dateOfBirth ?? ""))
    throw new AppError(422, "VALIDATION", "Invalid date of birth", {
      dateOfBirth: "invalid",
    });
  const today = d.now().slice(0, 10);
  if (i.dateOfBirth < "1900-01-01" || i.dateOfBirth > today)
    throw new AppError(422, "VALIDATION", "Invalid date of birth", {
      dateOfBirth: "invalid",
    });
  if (ageOn(i.dateOfBirth, today) < 18)
    throw new AppError(422, "UNDERAGE", "You must be at least 18 to register");

  // Limits come BEFORE the existence check so throttling cannot be used to probe for accounts.
  if (
    !(await throttle(d, "reg-ip", i.ip, 10, 3600)) ||
    !(await throttle(d, "reg-phone", phone, 3, 3600)) ||
    !(await throttle(d, "sms-min", phone, 1, 60)) ||
    !(await throttle(d, "sms-day", phone, 10, 86_400))
  )
    throw THROTTLED();

  const exists = await d.db.first(
    "SELECT 1 AS x FROM users WHERE identifier = ?",
    [phone],
  );
  const id = randomToken(12);
  const code = randomDigits(6);
  const now = d.now();
  const expiresAt = new Date(
    Date.parse(now) + OTP_TTL_SECONDS * 1000,
  ).toISOString();
  // hash in both branches so the work done does not depend on whether the number is taken
  const passwordHash = await hashPassword(i.password);
  await d.db.run(
    "INSERT INTO registrations(id,phone,password_hash,full_name,date_of_birth,code_hash,decoy,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    [
      id,
      phone,
      passwordHash,
      fullName,
      i.dateOfBirth,
      await hmacHex(d.pepper, codeBinding(id, code)),
      exists ? 1 : 0,
      expiresAt,
      now,
    ],
  );
  if (!exists) {
    try {
      await d.sms.sendAuthCode(phone, code);
    } catch {
      await d.db.run("DELETE FROM registrations WHERE id = ?", [id]);
      throw new AppError(
        503,
        "SMS_UNAVAILABLE",
        "Registration is temporarily unavailable",
      );
    }
  }
  await audit(d, "auth.register_started", id, i.ip, { decoy: !!exists });
  return { registrationId: id, expiresAt };
}

/**
 * Step 2: checks the code and, only then, creates the user and the UNVERIFIED borrower atomically. Every failure looks the same.
 * Each attempt is counted before the code is compared, so guessing is capped at five tries per registration.
 */
export async function registerVerify(
  d: AuthDeps,
  i: { registrationId: string; code: string; ip: string },
): Promise<{ registered: true }> {
  if (!(await throttle(d, "regverify-ip", i.ip, 60, 600))) throw THROTTLED();
  const now = d.now();
  const row = await d.db.first<{
    phone: string;
    password_hash: string;
    full_name: string;
    date_of_birth: string;
    code_hash: string;
    decoy: number;
  }>(
    "UPDATE registrations SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > ? RETURNING phone, password_hash, full_name, date_of_birth, code_hash, decoy",
    [i.registrationId, OTP_MAX_ATTEMPTS, now],
  );
  const expected = await hmacHex(
    d.pepper,
    codeBinding(i.registrationId, i.code ?? ""),
  );
  const ok =
    !!row && row.decoy === 0 && constantTimeEqual(row.code_hash, expected);
  if (!ok) {
    if (!row) await dummyHash(); // keep the unknown-id path from being noticeably faster
    await audit(d, "auth.register_failed", i.registrationId, i.ip);
    throw INVALID_CODE();
  }
  const userId = randomToken(12);
  const borrowerId = randomToken(12);
  const publicId = `BRW-${randomToken(5).toUpperCase()}`;
  try {
    await d.db.batch([
      // consume first and guard, so a concurrent double-submit creates one account at most
      stmt(
        "UPDATE registrations SET consumed_at = ?, password_hash = '', full_name = '', date_of_birth = '0000-00-00', phone = '' WHERE id = ? AND consumed_at IS NULL",
        now,
        i.registrationId,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,'BORROWER',?,?,?,?)",
        userId,
        row!.phone,
        row!.password_hash,
        now,
        now,
      ),
      stmt(
        "INSERT INTO borrowers(id,public_id,user_id,full_name,date_of_birth,phone_normalized,verification_status,created_at,updated_at) VALUES (?,?,?,?,?,?,'UNVERIFIED',?,?)",
        borrowerId,
        publicId,
        userId,
        row!.full_name,
        row!.date_of_birth,
        row!.phone,
        now,
        now,
      ),
    ]);
  } catch {
    // lost a race or the number was taken meanwhile: same generic answer, nothing half-created (the batch is atomic)
    await audit(d, "auth.register_failed", i.registrationId, i.ip);
    throw INVALID_CODE();
  }
  await audit(d, "auth.register_completed", userId, i.ip);
  return { registered: true };
}

/** Deletes expired or finished registrations (and with them any leftover personal data). Not scheduled yet. */
export async function pruneRegistrations(
  d: Pick<AuthDeps, "db">,
  nowIso: string,
  olderThanSeconds = 86_400,
): Promise<number> {
  const cutoff = new Date(
    Date.parse(nowIso) - olderThanSeconds * 1000,
  ).toISOString();
  return (
    await d.db.run("DELETE FROM registrations WHERE expires_at < ?", [cutoff])
  ).changes;
}
