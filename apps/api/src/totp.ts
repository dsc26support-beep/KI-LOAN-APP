import { Db } from "./db";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0,
    value = 0,
    out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array {
  const clean = s.replace(/=+$/, "").replace(/\s/g, "").toUpperCase();
  let bits = 0,
    value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new RangeError("invalid base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

export function newTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

/** RFC 4226/6238 HOTP with HMAC-SHA1 (the algorithm authenticator apps expect). */
export async function hotp(
  secret: Uint8Array,
  counter: number,
  digits = 6,
): Promise<string> {
  const msg = new ArrayBuffer(8);
  new DataView(msg).setBigUint64(0, BigInt(counter));
  const k = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  const o = h[h.length - 1]! & 15;
  const bin =
    ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const TOTP_STEP_SECONDS = 30;
export const stepAt = (epochSeconds: number) =>
  Math.floor(epochSeconds / TOTP_STEP_SECONDS);

export async function totpAt(
  secretB32: string,
  epochSeconds: number,
  digits = 6,
): Promise<string> {
  return hotp(base32Decode(secretB32), stepAt(epochSeconds), digits);
}

/** Returns the accepted time-step, or null. Window of +/-1 step; steps <= lastAcceptedStep are rejected (replay). */
export async function verifyTotp(
  secretB32: string,
  code: string,
  epochSeconds: number,
  lastAcceptedStep: number,
  window = 1,
): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretB32);
  const now = stepAt(epochSeconds);
  let hit: number | null = null;
  for (let s = now - window; s <= now + window; s++) {
    if (s <= lastAcceptedStep) continue;
    if ((await hotp(secret, s)) === code && (hit === null || s > hit)) hit = s;
  }
  return hit;
}

/**
 * Atomically record the accepted step. The UPDATE only succeeds if the stored step is still lower, so two concurrent
 * submissions of the same code cannot both pass.
 */
export async function acceptTotpStep(
  db: Db,
  userId: string,
  step: number,
): Promise<boolean> {
  const r = await db.run(
    "UPDATE mfa_credentials SET last_accepted_step = ? WHERE user_id = ? AND last_accepted_step < ?",
    [step, userId, step],
  );
  return r.changes === 1;
}
