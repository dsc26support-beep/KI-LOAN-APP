/*
 * Draws a QR code on the device itself, so an authenticator secret is never sent to a drawing service.
 * Byte mode, error correction level L, versions 1 to 10 (up to 271 bytes): enough for an authenticator address, nothing more.
 */

/** Per version: [error-correction bytes per block, blocks, all bytes, alignment pattern centres] */
const V = [
  [7, 1, 26, []],
  [10, 1, 44, [6, 18]],
  [15, 1, 70, [6, 22]],
  [20, 1, 100, [6, 26]],
  [26, 1, 134, [6, 30]],
  [18, 2, 172, [6, 34]],
  [20, 2, 196, [6, 22, 38]],
  [24, 2, 242, [6, 24, 42]],
  [30, 2, 292, [6, 26, 46]],
  [18, 4, 346, [6, 28, 50]],
];

/** Multiplication in the field the code's error correction uses. */
function mul(a, b) {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}
function errorBytes(data, n) {
  const gen = Array(n).fill(0);
  gen[n - 1] = 1;
  let root = 1;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      gen[j] = mul(gen[j], root);
      if (j + 1 < n) gen[j] ^= gen[j + 1];
    }
    root = mul(root, 2);
  }
  const rest = Array(n).fill(0);
  for (const b of data) {
    const f = b ^ rest.shift();
    rest.push(0);
    gen.forEach((g, i) => (rest[i] ^= mul(g, f)));
  }
  return rest;
}

const MASKS = [
  (x, y) => (x + y) % 2,
  (x, y) => y % 2,
  (x) => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

function codewords(bytes, version) {
  const [ec, blocks, all] = V[version - 1];
  const room = all - ec * blocks;
  const bits = [];
  const put = (v, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8)
    data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);

  // some versions have blocks one byte longer than the others; the short ones come first
  const short = Math.floor(room / blocks);
  const longer = room % blocks;
  const parts = [];
  let at = 0;
  for (let i = 0; i < blocks; i++) {
    const len = short + (i >= blocks - longer ? 1 : 0);
    parts.push(data.slice(at, at + len));
    at += len;
  }
  const checks = parts.map((p) => errorBytes(p, ec));
  const out = [];
  for (let i = 0; i <= short; i++)
    for (const p of parts) if (i < p.length) out.push(p[i]);
  for (let i = 0; i < ec; i++) for (const c of checks) out.push(c[i]);
  return out;
}

/** How hard a pattern is to scan: long runs, solid blocks, shapes like the corner squares, and uneven dark and light. */
function penalty(g) {
  const n = g.length;
  let p = 0;
  let dark = 0;
  for (const line of [...g, ...g.map((_, x) => g.map((r) => r[x]))]) {
    const s = line.map(Number).join("");
    for (const run of s.match(/0{5,}|1{5,}/g) ?? []) p += run.length - 2;
    for (let i = 0; i + 11 <= n; i++)
      if (/^(10111010000|00001011101)$/.test(s.slice(i, i + 11))) p += 40;
  }
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      if (g[y][x]) dark++;
      if (
        x + 1 < n &&
        y + 1 < n &&
        g[y][x] === g[y][x + 1] &&
        g[y][x] === g[y + 1][x] &&
        g[y][x] === g[y + 1][x + 1]
      )
        p += 3;
    }
  return p + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
}

/** Rows of dark (true) and light (false) squares, or null when the text is too long. */
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const version =
    V.findIndex(
      ([ec, blocks, all], i) =>
        bytes.length + (i < 9 ? 2 : 3) <= all - ec * blocks,
    ) + 1;
  if (!version) return null;
  const n = version * 4 + 17;
  const grid = Array.from({ length: n }, () => Array(n).fill(false));
  const fixed = Array.from({ length: n }, () => Array(n).fill(false));
  const set = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= n || y >= n) return;
    grid[y][x] = !!dark;
    fixed[y][x] = true;
  };

  for (let i = 0; i < n; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ])
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const r = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, r !== 2 && r !== 4);
      }
  const centres = V[version - 1][3];
  for (const cx of centres)
    for (const cy of centres) {
      const corner =
        (cx === 6 && (cy === 6 || cy === n - 7)) || (cy === 6 && cx === n - 7);
      if (corner) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++)
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, (bits >>> i) & 1);
      set(b, a, (bits >>> i) & 1);
    }
  }
  const format = (mask) => {
    const data = (1 << 3) | mask; // level L
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
    set(8, n - 8, true);
  };
  format(0); // reserves the places; the chosen mask is written below

  const words = codewords(bytes, version);
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < n; v++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? n - 1 - v : v;
        if (fixed[y][x] || i >= words.length * 8) continue;
        grid[y][x] = ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
  }
  const flip = (mask) => {
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (!fixed[y][x] && MASKS[mask](x, y) === 0) grid[y][x] = !grid[y][x];
  };
  let best = 0;
  let least = Infinity;
  for (let m = 0; m < 8; m++) {
    flip(m);
    format(m);
    const p = penalty(grid);
    if (p < least) [best, least] = [m, p];
    flip(m); // the same change again takes it back
  }
  flip(best);
  format(best);
  return grid;
}

/** The code as a picture, always dark on white so it scans in dark mode too. */
export function qrPicture(text, label) {
  const grid = qrMatrix(text);
  if (!grid) return null;
  const ns = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, ...kids) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...kids);
    return e;
  };
  const size = grid.length + 8;
  const d = grid
    .flatMap((r, y) =>
      r.map((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : "")),
    )
    .join("");
  return el(
    "svg",
    {
      viewBox: `0 0 ${size} ${size}`,
      class: "qr",
      role: "img",
      "aria-label": label,
      "shape-rendering": "crispEdges",
    },
    el("rect", { width: size, height: size, fill: "#fff" }),
    el("path", { d, fill: "#000" }),
  );
}
