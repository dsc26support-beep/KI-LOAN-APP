import { fromHex, toHex } from "./crypto";

/**
 * Application-level AES-256-GCM envelope: `v1:<keyId>:<iv hex>:<ciphertext+tag hex>`.
 * - Fresh random 96-bit nonce per message. - `context` is authenticated (AAD) so a ciphertext copied to another
 *   row/purpose fails to decrypt. - Keyring supports rotation: new data uses the active key id; old ids still decrypt.
 * Keys come from Worker secrets (64 hex chars = 32 bytes); never from source control.
 */
export interface Keyring {
  activeKeyId: string;
  keys: Record<string, string>;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

async function importKey(hex: string): Promise<Awaited<ReturnType<typeof crypto.subtle.importKey>>> {
  if (!/^[0-9a-f]{64}$/i.test(hex))
    throw new Error("encryption key must be 64 hex characters (32 bytes)");
  return crypto.subtle.importKey("raw", fromHex(hex), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptField(
  ring: Keyring,
  plaintext: string,
  context: string,
): Promise<string> {
  const hex = ring.keys[ring.activeKeyId];
  if (!hex) throw new Error("active encryption key not configured");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(context) },
    await importKey(hex),
    enc.encode(plaintext),
  );
  return `v1:${ring.activeKeyId}:${toHex(iv)}:${toHex(ct)}`;
}

export async function decryptField(
  ring: Keyring,
  blob: string,
  context: string,
): Promise<string> {
  const [v, keyId, iv, ct] = blob.split(":");
  if (v !== "v1" || !keyId || !iv || !ct)
    throw new Error("unsupported ciphertext format");
  const hex = ring.keys[keyId];
  if (!hex) throw new Error("unknown encryption key id");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromHex(iv), additionalData: enc.encode(context) },
    await importKey(hex),
    fromHex(ct),
  );
  return dec.decode(pt);
}
