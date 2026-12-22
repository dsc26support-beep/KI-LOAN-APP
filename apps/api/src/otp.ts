import { constantTimeEqual, hmacHex, randomDigits } from "./crypto";
import { Db } from "./db";

export type ChallengePurpose =
  | "LOGIN"
  | "AGREEMENT_ACCEPT"
  | "REGISTER"
  | "RECOVERY"
  | "PHONE_CHANGE";
export const OTP_TTL_SECONDS = 300; // proposed default, 5 minutes
export const OTP_MAX_ATTEMPTS = 5;

export interface IssuedChallenge {
  id: string;
  /** plaintext code: hand to the SMS adapter ONLY; never persist or log it */
  code: string;
  expiresAt: string;
}

const bind = (
  purpose: string,
  userId: string,
  agreementHash: string | null,
  code: string,
) => `${purpose}|${userId}|${agreementHash ?? ""}|${code}`;

export async function issueChallenge(
  db: Db,
  o: {
    id: string;
    userId: string;
    purpose: ChallengePurpose;
    agreementHash?: string;
    pepper: string;
    now: string;
  },
): Promise<IssuedChallenge> {
  if (o.purpose === "AGREEMENT_ACCEPT" && !o.agreementHash)
    throw new RangeError(
      "agreement challenges must bind the exact agreement hash",
    );
  const code = randomDigits(6);
  const codeHash = await hmacHex(
    o.pepper,
    bind(o.purpose, o.userId, o.agreementHash ?? null, code),
  );
  const expiresAt = new Date(
    Date.parse(o.now) + OTP_TTL_SECONDS * 1000,
  ).toISOString();
  await db.run(
    "INSERT INTO auth_challenges(id,user_id,purpose,code_hash,agreement_hash,expires_at,created_at) VALUES (?,?,?,?,?,?,?)",
    [
      o.id,
      o.userId,
      o.purpose,
      codeHash,
      o.agreementHash ?? null,
      expiresAt,
      o.now,
    ],
  );
  return { id: o.id, code, expiresAt };
}

export type VerifyResult = "OK" | "INVALID";

/**
 * Generic outcome by design (no hint whether expired, consumed, locked or wrong). Every attempt first consumes one
 * attempt atomically; success consumes the challenge atomically so it is single use even under concurrency.
 * The code hash binds purpose + user + exact agreement hash, so a login code can never accept an agreement and
 * a code for agreement v1 can never accept v2.
 */
export async function verifyChallenge(
  db: Db,
  o: {
    id: string;
    userId: string;
    purpose: ChallengePurpose;
    agreementHash?: string;
    code: string;
    pepper: string;
    now: string;
  },
): Promise<VerifyResult> {
  const row = await db.first<{
    code_hash: string;
    agreement_hash: string | null;
    purpose: string;
    user_id: string;
  }>(
    "SELECT code_hash, agreement_hash, purpose, user_id FROM auth_challenges WHERE id = ?",
    [o.id],
  );
  const bump = await db.run(
    "UPDATE auth_challenges SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > ?",
    [o.id, OTP_MAX_ATTEMPTS, o.now],
  );
  if (!row || bump.changes !== 1) return "INVALID";
  if (
    row.user_id !== o.userId ||
    row.purpose !== o.purpose ||
    (row.agreement_hash ?? null) !== (o.agreementHash ?? null)
  )
    return "INVALID";
  const expected = await hmacHex(
    o.pepper,
    bind(o.purpose, o.userId, o.agreementHash ?? null, o.code),
  );
  if (!constantTimeEqual(expected, row.code_hash)) return "INVALID";
  const used = await db.run(
    "UPDATE auth_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
    [o.now, o.id],
  );
  return used.changes === 1 ? "OK" : "INVALID";
}
