import { AuthDeps, audit, dummyHash, throttle } from "./auth";
import { hashPassword, randomToken, verifyPassword } from "./crypto";
import { stmt } from "./db";
import { decryptField, encryptField } from "./encryption";
import { generateRecoveryCodes } from "./recovery";
import { newTotpSecret, verifyTotp } from "./totp";
import { AppError } from "./util";

/*
 * Owner bootstrap: the one-time creation of the single OWNER account, run OFFLINE by whoever controls the database and the
 * Worker secrets (see docs/owner-bootstrap.md). Deliberately NOT an HTTP route: the router is deny-by-default and there is no
 * unauthenticated way to create or take over an owner.
 *
 *   1. bootstrapOwner      creates the owner with a PENDING TOTP secret (AES-GCM encrypted, never stored in plaintext).
 *                          The plaintext secret is returned once, to be scanned into an authenticator app. The owner cannot
 *                          obtain any session yet: ownerLogin requires MFA to be enabled.
 *   2. confirmOwnerEnrolment  needs the password AND a valid TOTP code from that secret; only then is MFA enabled and the
 *                          recovery codes issued (plaintext returned once, keyed hashes stored). No session is created.
 *
 * Rules: at most one owner. Once MFA is enabled bootstrap refuses forever. A bootstrap that was never confirmed may be redone
 * (lost QR code); that replaces the pending owner and invalidates its old secret and password.
 */

const OWNER_EXISTS = () =>
  new AppError(409, "OWNER_EXISTS", "An owner account already exists");
const INVALID = () =>
  new AppError(401, "INVALID_CREDENTIALS", "Invalid credentials");
const THROTTLED = () =>
  new AppError(429, "RATE_LIMITED", "Too many attempts. Try again later.");

export const MIN_OWNER_PASSWORD_LENGTH = 14;
const EMAIL =
  /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9.-]{0,251}\.[a-z]{2,}$/;
export const TOTP_ISSUER = "KiribatiLoans";

export const otpauthUri = (identifier: string, secret: string) =>
  `otpauth://totp/${TOTP_ISSUER}:${encodeURIComponent(identifier)}?secret=${secret}&issuer=${TOTP_ISSUER}&algorithm=SHA1&digits=6&period=30`;

export function checkOwnerPassword(password: string, identifier: string) {
  const local = identifier.split("@")[0]!;
  if (
    typeof password !== "string" ||
    password.length < MIN_OWNER_PASSWORD_LENGTH ||
    password.length > 256 ||
    /^\d+$/.test(password) ||
    password.toLowerCase().includes(local)
  )
    throw new AppError(
      422,
      "WEAK_PASSWORD",
      `Owner password must be at least ${MIN_OWNER_PASSWORD_LENGTH} characters, not only digits and not contain the account name`,
      { password: "weak" },
    );
}

export interface BootstrapResult {
  userId: string;
  /** Base32 secret and URI for the authenticator app. Shown once; never log or store them. */
  totpSecret: string;
  otpauthUri: string;
  replacedPending: boolean;
}

export async function bootstrapOwner(
  d: AuthDeps,
  i: { identifier: string; password: string },
): Promise<BootstrapResult> {
  const identifier = (i.identifier ?? "").trim().toLowerCase();
  if (!EMAIL.test(identifier))
    throw new AppError(
      422,
      "VALIDATION",
      "Owner identifier must be an email address",
      {
        identifier: "invalid",
      },
    );
  checkOwnerPassword(i.password, identifier);

  const owners = await d.db.all<{ id: string; enabled_at: string | null }>(
    "SELECT u.id AS id, m.enabled_at AS enabled_at FROM users u LEFT JOIN mfa_credentials m ON m.user_id = u.id WHERE u.role = 'OWNER'",
  );
  // any owner other than a never-confirmed bootstrap blocks a new one
  const pending = owners.filter((o) => o.enabled_at === null);
  if (owners.length > pending.length || owners.length > 1) throw OWNER_EXISTS();
  const existing = pending[0];
  if (existing) {
    const hasMfaRow = await d.db.first(
      "SELECT 1 AS x FROM mfa_credentials WHERE user_id = ?",
      [existing.id],
    );
    if (!hasMfaRow) throw OWNER_EXISTS(); // an owner we did not create through this flow: never replace
  }

  const userId = randomToken(12);
  const secret = newTotpSecret();
  const now = d.now();
  const secretEncrypted = await encryptField(
    d.keyring,
    secret,
    `mfa:${userId}`,
  );
  const passwordHash = await hashPassword(i.password);
  try {
    await d.db.batch([
      ...(existing
        ? [
            stmt(
              "DELETE FROM recovery_codes WHERE user_id = ? AND ? IN (SELECT user_id FROM mfa_credentials WHERE user_id = ? AND enabled_at IS NULL)",
              existing.id,
              existing.id,
              existing.id,
            ),
            stmt(
              "DELETE FROM mfa_credentials WHERE user_id = ? AND enabled_at IS NULL",
              existing.id,
            ),
            stmt(
              "DELETE FROM users WHERE id = ? AND role = 'OWNER' AND NOT EXISTS (SELECT 1 FROM mfa_credentials WHERE user_id = users.id)",
              existing.id,
            ),
          ]
        : []),
      // the INSERT itself is the one-owner guard: it selects nothing if any owner remains
      stmt(
        "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) SELECT ?,'OWNER',?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'OWNER')",
        userId,
        identifier,
        passwordHash,
        now,
        now,
      ),
      stmt("INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0"),
      stmt(
        "INSERT INTO mfa_credentials(user_id,secret_encrypted,last_accepted_step,enabled_at) VALUES (?,?,0,NULL)",
        userId,
        secretEncrypted,
      ),
    ]);
  } catch {
    throw OWNER_EXISTS();
  }
  await audit(d, "auth.owner_bootstrapped", userId, "offline", {
    replacedPending: !!existing,
  });
  return {
    userId,
    totpSecret: secret,
    otpauthUri: otpauthUri(identifier, secret),
    replacedPending: !!existing,
  };
}

/** Enables MFA after the owner proves password + a code from the new secret, and issues the recovery codes (once). */
export async function confirmOwnerEnrolment(
  d: AuthDeps,
  i: { identifier: string; password: string; totp: string; ip: string },
): Promise<{ recoveryCodes: string[] }> {
  const identifier = (i.identifier ?? "").trim().toLowerCase();
  if (
    !(await throttle(d, "oenrol-ip", i.ip, 20, 600)) ||
    !(await throttle(d, "oenrol-id", identifier, 5, 900))
  )
    throw THROTTLED();
  const row = await d.db.first<{
    id: string;
    password_hash: string;
    secret_encrypted: string | null;
    last_accepted_step: number | null;
  }>(
    "SELECT u.id AS id, u.password_hash AS password_hash, m.secret_encrypted AS secret_encrypted, m.last_accepted_step AS last_accepted_step FROM users u LEFT JOIN mfa_credentials m ON m.user_id = u.id AND m.enabled_at IS NULL WHERE u.identifier = ? AND u.role = 'OWNER' AND u.status = 'ACTIVE'",
    [identifier],
  );
  const passwordOk = await verifyPassword(
    i.password,
    row?.password_hash ?? (await dummyHash()),
  );
  let step: number | null = null;
  if (row && passwordOk && row.secret_encrypted) {
    const secret = await decryptField(
      d.keyring,
      row.secret_encrypted,
      `mfa:${row.id}`,
    );
    step = await verifyTotp(
      secret,
      i.totp ?? "",
      Date.parse(d.now()) / 1000,
      row.last_accepted_step ?? 0,
    );
  }
  if (!row || !passwordOk || step === null) {
    await audit(d, "auth.owner_enrol_failed", row?.id ?? "unknown", i.ip);
    throw INVALID();
  }
  // codes first, so a failure can never leave an enabled owner with nothing to recover with
  const codes = await generateRecoveryCodes(d.db, {
    userId: row.id,
    pepper: d.pepper,
  });
  const r = await d.db.run(
    "UPDATE mfa_credentials SET enabled_at = ?, last_accepted_step = ? WHERE user_id = ? AND enabled_at IS NULL",
    [d.now(), step, row.id],
  );
  if (r.changes !== 1) {
    await d.db.run(
      "DELETE FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
      [row.id],
    );
    await audit(d, "auth.owner_enrol_failed", row.id, i.ip);
    throw INVALID();
  }
  await audit(d, "auth.owner_enrolled", row.id, i.ip);
  return { recoveryCodes: codes };
}
