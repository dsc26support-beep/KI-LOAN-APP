import { AuthDeps, audit } from "./auth";
import { checkOwnerPassword, otpauthUri } from "./bootstrap";
import { hashPassword } from "./crypto";
import { stmt } from "./db";
import { encryptField } from "./encryption";
import { newTotpSecret } from "./totp";
import { AppError } from "./util";

/*
 * Owner account recovery: the OFFLINE procedure for "lost the authenticator AND the recovery codes" (or forgot the password).
 * With a recovery code left, the owner replaces the authenticator inside the app instead (authenticator.ts).
 * Like bootstrap it is a library call for whoever controls the database and the Worker secrets (docs/owner-bootstrap.md), never
 * an HTTP route, never SMS or email: the owner account is the one thing that must not be recoverable from the outside.
 *
 * One atomic batch: sets a NEW strong password, unlocks the account, revokes EVERY session, deletes the old MFA credential and all
 * unused recovery codes, and installs a fresh PENDING TOTP secret. The owner cannot sign in until confirmOwnerEnrolment succeeds
 * (new password + a code from the new secret), which also issues a fresh set of recovery codes. Nothing from the old
 * authenticator or old codes survives, so a stolen old code or session is worthless afterwards.
 */

export async function recoverOwner(
  d: AuthDeps,
  i: { identifier: string; newPassword: string },
): Promise<{ userId: string; totpSecret: string; otpauthUri: string }> {
  const identifier = (i.identifier ?? "").trim().toLowerCase();
  checkOwnerPassword(i.newPassword, identifier);
  const owner = await d.db.first<{ id: string }>(
    "SELECT id FROM users WHERE identifier = ? AND role = 'OWNER'",
    [identifier],
  );
  if (!owner)
    throw new AppError(
      404,
      "OWNER_NOT_FOUND",
      "No owner account with that identifier",
    );
  const secret = newTotpSecret();
  const now = d.now();
  const secretEncrypted = await encryptField(
    d.keyring,
    secret,
    `mfa:${owner.id}`,
  );
  const passwordHash = await hashPassword(i.newPassword);
  await d.db.batch([
    stmt(
      "UPDATE users SET password_hash = ?, status = 'ACTIVE', auth_version = auth_version + 1, row_version = row_version + 1, updated_at = ? WHERE id = ? AND role = 'OWNER'",
      passwordHash,
      now,
      owner.id,
    ),
    stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
    stmt(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      now,
      owner.id,
    ),
    // consumed codes stay as a record that they were used; everything still usable goes
    stmt(
      "DELETE FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
      owner.id,
    ),
    stmt("DELETE FROM authenticator_replacements WHERE user_id = ?", owner.id),
    stmt("DELETE FROM mfa_credentials WHERE user_id = ?", owner.id),
    stmt(
      "INSERT INTO mfa_credentials(user_id,secret_encrypted,last_accepted_step,enabled_at) VALUES (?,?,0,NULL)",
      owner.id,
      secretEncrypted,
    ),
  ]);
  await audit(d, "auth.owner_recovered", owner.id, "offline");
  return {
    userId: owner.id,
    totpSecret: secret,
    otpauthUri: otpauthUri(identifier, secret),
  };
}
