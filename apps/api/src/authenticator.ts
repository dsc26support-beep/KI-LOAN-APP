import { auditStatement, chainHead } from "./audit";
import { AuthDeps, audit, dummyHash, throttle } from "./auth";
import { otpauthUri } from "./bootstrap";
import { hmacHex, randomToken, verifyPassword } from "./crypto";
import { stmt } from "./db";
import { decryptField, encryptField } from "./encryption";
import { newRecoveryCodes } from "./recovery";
import { newTotpSecret, verifyTotp } from "./totp";
import { AppError } from "./util";

/*
 * Replacing the owner's authenticator from inside the app (lost or new phone). The owner account is the one thing that must not be
 * recoverable from the outside, so the route demands everything a sign-in does:
 *  - a live OWNER session with CSRF, whose second factor (a code from the old authenticator OR a one-time recovery code) was proved
 *    within the last five minutes (step-up, checked by the route), AND the password again;
 *  - a code from the NEW authenticator before anything changes. Until then the old one keeps working, so a failed or abandoned
 *    attempt can never lock the owner out. 10 minutes, 5 tries, only from the session that started it.
 * Success is one atomic batch with its audit event: the new secret replaces the old, every unused recovery code is replaced by ten
 * new ones, and every OTHER session ends. If the answer is lost on the way, the owner signs in with the new authenticator and does it
 * again to get codes they can see.
 * Someone with neither the authenticator nor a recovery code still needs the offline procedure (ownerRecovery.ts).
 */

export const REPLACEMENT_TTL_SECONDS = 10 * 60;
export const REPLACEMENT_MAX_ATTEMPTS = 5;

const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
const INVALID_CODE = () =>
  new AppError(
    422,
    "INVALID_CODE",
    "That code is not right. Wait for the next one in the new authenticator and try again.",
    { totp: "invalid" },
  );
const EXPIRED = () =>
  new AppError(
    409,
    "REPLACEMENT_EXPIRED",
    "This took too long or had too many wrong codes. Start again. Your old authenticator has not been changed.",
  );

export async function authenticatorStatus(
  d: AuthDeps,
  userId: string,
): Promise<{ setUpAt: string | null; recoveryCodesLeft: number }> {
  const m = await d.db.first<{ enabled_at: string | null }>(
    "SELECT enabled_at FROM mfa_credentials WHERE user_id = ?",
    [userId],
  );
  const c = await d.db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
    [userId],
  );
  return {
    setUpAt: m?.enabled_at ?? null,
    recoveryCodesLeft: Number(c?.n ?? 0),
  };
}

/** Returns the new secret ONCE, for the authenticator app. Nothing about the current authenticator changes. */
export async function authenticatorStart(
  d: AuthDeps,
  i: { userId: string; sessionId: string; password: string; ip: string },
): Promise<{ secret: string; otpauthUri: string; expiresAt: string }> {
  if (
    !(await throttle(d, "authr-ip", i.ip, 20, 600)) ||
    !(await throttle(d, "authr-user", i.userId, 5, 900))
  )
    throw THROTTLED();
  const me = await d.db.first<{ identifier: string; password_hash: string }>(
    "SELECT u.identifier, u.password_hash FROM users u JOIN mfa_credentials m ON m.user_id = u.id AND m.enabled_at IS NOT NULL WHERE u.id = ? AND u.role = 'OWNER' AND u.status = 'ACTIVE'",
    [i.userId],
  );
  const ok = await verifyPassword(
    i.password,
    me?.password_hash ?? (await dummyHash()),
  );
  if (!me || !ok) {
    await audit(d, "auth.authenticator_replace_denied", i.userId, i.ip);
    throw new AppError(
      403,
      "INVALID_CREDENTIALS",
      "That password is not right",
      { password: "invalid" },
    );
  }
  const secret = newTotpSecret();
  const now = d.now();
  const expiresAt = new Date(
    Date.parse(now) + REPLACEMENT_TTL_SECONDS * 1000,
  ).toISOString();
  await d.db.run(
    "INSERT INTO authenticator_replacements(user_id,session_id,secret_encrypted,attempts,expires_at,created_at) VALUES (?,?,?,0,?,?) ON CONFLICT(user_id) DO UPDATE SET session_id = excluded.session_id, secret_encrypted = excluded.secret_encrypted, attempts = 0, expires_at = excluded.expires_at, created_at = excluded.created_at",
    [
      i.userId,
      i.sessionId,
      // same context as mfa_credentials, so the finished secret moves across unchanged
      await encryptField(d.keyring, secret, `mfa:${i.userId}`),
      expiresAt,
      now,
    ],
  );
  await audit(d, "auth.authenticator_replace_started", i.userId, i.ip);
  return { secret, otpauthUri: otpauthUri(me.identifier, secret), expiresAt };
}

/** Switches over once a code from the new authenticator is right. Returns the ten new recovery codes ONCE. */
export async function authenticatorConfirm(
  d: AuthDeps,
  i: {
    userId: string;
    sessionId: string;
    totp: string;
    ip: string;
    requestId: string;
  },
): Promise<{ recoveryCodes: string[] }> {
  if (!(await throttle(d, "authrc-ip", i.ip, 30, 600))) throw THROTTLED();
  const now = d.now();
  // counting the try is part of finding the row, so parallel guesses cannot get extra tries
  const row = await d.db.first<{ secret_encrypted: string }>(
    "UPDATE authenticator_replacements SET attempts = attempts + 1 WHERE user_id = ? AND session_id = ? AND attempts < ? AND expires_at > ? RETURNING secret_encrypted",
    [i.userId, i.sessionId, REPLACEMENT_MAX_ATTEMPTS, now],
  );
  if (!row) throw EXPIRED();
  const step = await verifyTotp(
    await decryptField(d.keyring, row.secret_encrypted, `mfa:${i.userId}`),
    i.totp,
    Date.parse(now) / 1000,
    0,
  );
  if (step === null) {
    await audit(d, "auth.authenticator_replace_failed", i.userId, i.ip);
    throw INVALID_CODE();
  }
  const fresh = await newRecoveryCodes({ userId: i.userId, pepper: d.pepper });
  const ipHash = await hmacHex(d.pepper, `ip|${i.ip}`);
  const guard = stmt(
    "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
  );
  for (let n = 0; ; n++) {
    const head = await chainHead(d.db);
    try {
      await d.db.batch([
        // only the exact secret that was just proved: a restart or a second click in between aborts everything
        stmt(
          "DELETE FROM authenticator_replacements WHERE user_id = ? AND secret_encrypted = ?",
          i.userId,
          row.secret_encrypted,
        ),
        guard,
        // the code just used counts as spent, so it cannot be used again to sign in
        stmt(
          "UPDATE mfa_credentials SET secret_encrypted = ?, last_accepted_step = ?, enabled_at = ? WHERE user_id = ? AND enabled_at IS NOT NULL",
          row.secret_encrypted,
          step,
          now,
          i.userId,
        ),
        guard,
        stmt(
          "DELETE FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
          i.userId,
        ),
        ...fresh.stmts,
        stmt(
          "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
          now,
          i.userId,
          i.sessionId,
        ),
        await auditStatement(head, {
          id: randomToken(12),
          actorId: i.userId,
          action: "auth.authenticator_replaced",
          resourceType: "user",
          resourceId: i.userId,
          requestId: i.requestId,
          createdAt: now,
          details: { ipHash },
        }),
      ]);
      return { recoveryCodes: fresh.codes };
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      if (/NOT NULL/i.test(m)) throw EXPIRED(); // a guard fired: no longer the pending request
      // another writer took the audit chain head: nothing was changed, so try again
      if (!/UNIQUE/i.test(m) || n >= 7) throw e;
    }
  }
}

/** An expired request can never be finished, so its unused secret need not be kept. */
export async function pruneAuthenticatorReplacements(
  d: Pick<AuthDeps, "db">,
  nowIso: string,
): Promise<number> {
  return (
    await d.db.run(
      "DELETE FROM authenticator_replacements WHERE expires_at < ?",
      [nowIso],
    )
  ).changes;
}
