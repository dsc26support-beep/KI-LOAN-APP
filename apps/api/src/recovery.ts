import { hmacHex, randomToken } from "./crypto";
import { Db } from "./db";

const normalize = (c: string) => c.replace(/[\s-]/g, "").toLowerCase();

/** Returns plaintext codes ONCE for the owner to store offline; only keyed hashes are persisted. */
export async function generateRecoveryCodes(
  db: Db,
  o: { userId: string; pepper: string; count?: number },
): Promise<string[]> {
  await db.run(
    "DELETE FROM recovery_codes WHERE user_id = ? AND consumed_at IS NULL",
    [o.userId],
  );
  const codes: string[] = [];
  for (let i = 0; i < (o.count ?? 10); i++) {
    const raw = randomToken(6); // 48 bits, 12 hex chars
    codes.push(`${raw.slice(0, 6)}-${raw.slice(6)}`);
    await db.run(
      "INSERT INTO recovery_codes(id,user_id,code_hash) VALUES (?,?,?)",
      [
        randomToken(8),
        o.userId,
        await hmacHex(o.pepper, `recovery|${o.userId}|${normalize(raw)}`),
      ],
    );
  }
  return codes;
}

/** One-time use, atomic: the UPDATE only matches an unconsumed code, so concurrent use cannot succeed twice. */
export async function consumeRecoveryCode(
  db: Db,
  o: { userId: string; code: string; pepper: string; now: string },
): Promise<boolean> {
  const h = await hmacHex(
    o.pepper,
    `recovery|${o.userId}|${normalize(o.code)}`,
  );
  return (
    (
      await db.run(
        "UPDATE recovery_codes SET consumed_at = ? WHERE user_id = ? AND code_hash = ? AND consumed_at IS NULL",
        [o.now, o.userId, h],
      )
    ).changes === 1
  );
}
