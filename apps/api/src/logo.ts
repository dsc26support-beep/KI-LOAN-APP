/*
 * The lender's logo. The app redraws whatever picture was chosen as one plain square PNG before sending it; this checks that nothing
 * else arrives, and keeps only the parts a picture needs, so notes, places and anything hidden behind the image are dropped.
 */

export const LOGO_SIZE = 256;
export const MAX_LOGO_BYTES = 150 * 1024;
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const KEEP = new Set(["IHDR", "PLTE", "tRNS", "sRGB", "gAMA", "IDAT", "IEND"]);

export function fromBase64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 8192)
    s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
}

/** The same picture with only the needed parts, or null when it is not a 256 by 256 PNG of an ordinary kind. */
export function cleanLogo(b: Uint8Array): Uint8Array | null {
  if (b.length > MAX_LOGO_BYTES || SIGNATURE.some((x, i) => b[i] !== x))
    return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const kept: Uint8Array[] = [b.subarray(0, 8)];
  let data = false;
  for (let at = 8; at + 12 <= b.length; ) {
    const size = v.getUint32(at);
    const end = at + 12 + size;
    if (end > b.length) return null;
    const type = String.fromCharCode(...b.subarray(at + 4, at + 8));
    if ((at === 8) !== (type === "IHDR")) return null;
    if (type === "IHDR") {
      const [depth, colour, , , interlace] = b.subarray(at + 16, at + 21);
      if (
        size !== 13 ||
        v.getUint32(at + 8) !== LOGO_SIZE ||
        v.getUint32(at + 12) !== LOGO_SIZE ||
        depth !== 8 ||
        ![0, 2, 3, 4, 6].includes(colour!) ||
        interlace !== 0
      )
        return null;
    }
    if (type === "IDAT") data = true;
    if (KEEP.has(type)) kept.push(b.subarray(at, end));
    else if (type.charCodeAt(0) < 97) return null; // an unknown part the picture cannot be shown without
    if (type === "IEND") {
      if (!data || size !== 0) return null;
      const out = new Uint8Array(kept.reduce((n, k) => n + k.length, 0));
      let o = 0;
      for (const k of kept) {
        out.set(k, o);
        o += k.length;
      }
      return out; // whatever followed the end is left behind
    }
    at = end;
  }
  return null;
}
