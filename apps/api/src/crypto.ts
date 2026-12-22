const enc = new TextEncoder();

export function toHex(b: ArrayBuffer | Uint8Array): string {
  return [...(b instanceof Uint8Array ? b : new Uint8Array(b))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}
export function fromHex(h: string): Uint8Array {
  if (h.length % 2 || /[^0-9a-f]/i.test(h)) throw new RangeError("invalid hex");
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return toHex(
    await crypto.subtle.digest(
      "SHA-256",
      typeof data === "string" ? enc.encode(data) : data,
    ),
  );
}

/** Keyed hash for tokens/OTPs: HMAC-SHA256 with a server-side pepper. */
export async function hmacHex(pepper: string, data: string): Promise<string> {
  if (!pepper) throw new Error("pepper not configured");
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

export function randomToken(bytes = 32): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Uniform numeric code from a CSPRNG, rejection sampling (no modulo bias). */
export function randomDigits(n: number): string {
  let out = "";
  while (out.length < n) {
    const b = crypto.getRandomValues(new Uint8Array(1))[0]!;
    if (b < 250) out += String(b % 10);
  }
  return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}

/**
 * Password hashing: PBKDF2-HMAC-SHA256 via WebCrypto (documented alternative: Argon2id is not available in the
 * Workers runtime without WASM). Cloudflare Workers has historically capped PBKDF2 iterations at 100,000 -
 * VERIFY against current docs before staging; the iteration count is stored per hash so it can be raised later.
 */
export const DEFAULT_PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return toHex(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      k,
      256,
    ),
  );
}

export async function hashPassword(
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
  if (password.length < 10)
    throw new RangeError("password too short (min 10 characters)");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${toHex(salt)}$${await pbkdf2(password, salt, iterations)}`;
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [alg, it, salt, hash] = stored.split("$");
  if (alg !== "pbkdf2-sha256" || !it || !salt || !hash) return false;
  const iterations = Number(it);
  if (
    !Number.isInteger(iterations) ||
    iterations < 1 ||
    iterations > 10_000_000
  )
    return false;
  return constantTimeEqual(
    await pbkdf2(password, fromHex(salt), iterations),
    hash,
  );
}
