/*
 * A tiny dependency-free PDF writer for owner reports (tables only). Runs in a Worker: no Node APIs, no files, no network.
 *
 * Safety and shape of the output:
 *   - ASCII-only file, PDF 1.4, the two built-in fonts Helvetica and Helvetica-Bold (WinAnsi). Nothing is embedded or fetched.
 *   - no JavaScript, no actions (OpenAction/Launch/AA), no forms, no links, no attachments, no compression. A report is plain pages
 *     of text and thin lines, so a viewer has nothing to execute.
 *   - every string goes through one escape: control characters become spaces, ( ) \ are escaped, and anything outside Latin-1 is
 *     reduced to its base letter where there is one (a, from a-macron) or "?" (so Kiribati text with macrons stays readable, and no
 *     character can break out of a string).
 *   - the same rows the CSV export writes are rendered, so the PDF and the CSV cannot disagree.
 *   - A4 landscape, header and column titles repeat on each page, "Page n of N" and a plain-language footer.
 * Limits: text is truncated with "..." to fit its column (the CSV always has the full text); at most MAX_PDF_PAGES pages.
 * Layout was checked by tests that parse the bytes; it has NOT been opened in Acrobat, Preview or a printer.
 */

export type PdfCell = string | number | boolean | null | undefined;

export interface PdfTable {
  title: string;
  subtitle: string[];
  headers: string[];
  rows: PdfCell[][];
  /** indexes of the columns to show, in order (the CSV carries extra machine columns such as exact cents) */
  columns: number[];
}

export const MAX_PDF_PAGES = 300;
const PAGE_W = 842;
const PAGE_H = 595;
const MARGIN = 36;
const ROW_H = 12;
const FOOT_Y = 22;
const TABLE_BOTTOM = 44;
const BODY_PT = 8;
const PAD = 4;
const MAX_COL = 300;
const MIN_COL = 40;

// Helvetica advance widths (1000 units/em) for ASCII 0x20..0x7E; other Latin-1 characters are measured as 556.
const W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278,
  278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584,
  584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278,
  278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500,
  500, 334, 260, 334, 584,
];
const charW = (code: number) =>
  code >= 0x20 && code <= 0x7e ? W[code - 0x20]! : 556;

/** Reduces text to characters WinAnsi can show; never returns a control character. */
export function pdfText(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFC")) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) {
      out += ch;
      continue;
    }
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0)) {
      out += " ";
      continue;
    }
    const base = ch.normalize("NFD")[0]!;
    const b = base.codePointAt(0)!;
    out += b >= 0x20 && b <= 0x7e ? base : "?";
  }
  return out;
}

const textWidth = (s: string, pt: number, bold = false) => {
  let w = 0;
  for (let i = 0; i < s.length; i++) w += charW(s.charCodeAt(i));
  return (w * pt * (bold ? 1.08 : 1)) / 1000;
};

/** A PDF literal string, ASCII only: ( ) \ escaped, Latin-1 above 0x7E as octal. */
function lit(s: string): string {
  let o = "(";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x28 || c === 0x29 || c === 0x5c) o += `\\${s[i]}`;
    else if (c >= 0x20 && c <= 0x7e) o += s[i];
    else o += `\\${c.toString(8).padStart(3, "0")}`;
  }
  return `${o})`;
}

const fit = (s: string, width: number, pt: number, bold = false) => {
  if (textWidth(s, pt, bold) <= width + 0.01) return s; // tolerance for float rounding
  let t = s;
  while (t.length > 0 && textWidth(`${t}...`, pt, bold) > width)
    t = t.slice(0, -1);
  return `${t}...`;
};

const num = (n: number) => (Math.round(n * 100) / 100).toString();

function cellText(v: PdfCell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "yes" : "no";
  return pdfText(String(v));
}
const label = (h: string) =>
  pdfText(h.replace(/_aud$/, " (AUD)").replace(/_/g, " "));

export function renderTablePdf(
  t: PdfTable,
  meta: { generatedAt: string },
): Uint8Array {
  const heads = t.columns.map((i) => label(t.headers[i] ?? ""));
  const right = t.columns.map((i) => (t.headers[i] ?? "").endsWith("_aud"));
  const data = t.rows.map((r) => t.columns.map((i) => cellText(r[i])));

  // column widths: natural width of the widest cell, text columns shrink first when the page is too narrow
  const usable = PAGE_W - 2 * MARGIN;
  const natural = heads.map((h, c) => {
    let w = textWidth(h, BODY_PT, true);
    for (const r of data) w = Math.max(w, textWidth(r[c]!, BODY_PT));
    return Math.min(MAX_COL, w) + 2 * PAD;
  });
  let widths = [...natural];
  const total = () => widths.reduce((a, b) => a + b, 0);
  if (total() > usable) {
    // amount columns keep their width. Text columns share the rest fairly: those narrower than the fair share are left
    // alone, and only the widest ones are cut down to a common cap (so a short payee is never squeezed by a long description)
    const fixed = widths.reduce((a, w, c) => a + (right[c] ? w : 0), 0);
    const flex = widths
      .map((w, c) => ({ w, c }))
      .filter((x) => !right[x.c])
      .sort((a, b) => a.w - b.w);
    let remaining = Math.max(usable - fixed, MIN_COL * flex.length);
    let left = flex.length;
    for (const x of flex) {
      if (x.w <= remaining / left) {
        remaining -= x.w;
        left--;
      } else break;
    }
    const cap = left > 0 ? remaining / left : Number.POSITIVE_INFINITY;
    widths = widths.map((w, c) =>
      right[c] ? w : Math.max(MIN_COL, Math.min(w, cap)),
    );
    if (total() > usable) {
      const k2 = usable / total();
      widths = widths.map((w) => w * k2);
    }
  }
  const xs: number[] = [];
  widths.reduce((x, w, c) => {
    xs[c] = x;
    return x + w;
  }, MARGIN);

  const sub = t.subtitle.map((s) => pdfText(s));
  const headTop = PAGE_H - MARGIN;
  const tableTop = headTop - 22 - sub.length * 12 - 6; // y of the column-title row baseline area
  const firstRowY = tableTop - 16;
  const perPage = Math.max(
    1,
    Math.floor((firstRowY - TABLE_BOTTOM) / ROW_H) + 1,
  );
  const pageCount = Math.max(1, Math.ceil(data.length / perPage));
  if (pageCount > MAX_PDF_PAGES)
    throw new Error("report is too long for a PDF");

  const stamp = pdfText(
    `${meta.generatedAt.replace("T", " ").slice(0, 16)} UTC`,
  );
  const pages: string[] = [];
  for (let p = 0; p < pageCount; p++) {
    let s = "";
    const text = (
      font: "F1" | "F2",
      pt: number,
      x: number,
      y: number,
      str: string,
    ) => {
      s += `BT /${font} ${pt} Tf ${num(x)} ${num(y)} Td ${lit(str)} Tj ET\n`;
    };
    text(
      "F2",
      14,
      MARGIN,
      headTop - 14,
      fit(pdfText(t.title), usable, 14, true),
    );
    sub.forEach((line, i) =>
      text("F1", 9, MARGIN, headTop - 30 - i * 12, fit(line, usable, 9)),
    );
    // column titles and a rule
    heads.forEach((h, c) => {
      const str = fit(h, widths[c]! - 2 * PAD, BODY_PT, true);
      const x = right[c]
        ? xs[c]! + widths[c]! - PAD - textWidth(str, BODY_PT, true)
        : xs[c]! + PAD;
      text("F2", BODY_PT, x, tableTop - 10, str);
    });
    s += `0.5 w ${num(MARGIN)} ${num(tableTop - 14)} m ${num(PAGE_W - MARGIN)} ${num(tableTop - 14)} l S\n`;
    for (
      let r = p * perPage;
      r < Math.min(data.length, (p + 1) * perPage);
      r++
    ) {
      const y = firstRowY - (r - p * perPage) * ROW_H - 8;
      data[r]!.forEach((v, c) => {
        if (v === "") return;
        const str = fit(v, widths[c]! - 2 * PAD, BODY_PT);
        const x = right[c]
          ? xs[c]! + widths[c]! - PAD - textWidth(str, BODY_PT)
          : xs[c]! + PAD;
        text("F1", BODY_PT, x, y, str);
      });
    }
    s += `0.5 w ${num(MARGIN)} ${num(FOOT_Y + 12)} m ${num(PAGE_W - MARGIN)} ${num(FOOT_Y + 12)} l S\n`;
    text(
      "F1",
      7,
      MARGIN,
      FOOT_Y,
      fit(
        `Generated ${stamp} from the system ledger. Management report: not audited and not accountant-reviewed.`,
        usable - 80,
        7,
      ),
    );
    const pn = `Page ${p + 1} of ${pageCount}`;
    text("F1", 7, PAGE_W - MARGIN - textWidth(pn, 7), FOOT_Y, pn);
    pages.push(s);
  }

  // objects: 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, 5 info, then (content, page) pairs
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${7 + 2 * i} 0 R`).join(" ");
  const created = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(meta.generatedAt)
    ? `/CreationDate (D:${meta.generatedAt.slice(0, 19).replace(/[-:T]/g, "")}Z) `
    : "";
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`;
  objs[3] =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objs[5] = `<< /Title ${lit(pdfText(t.title))} /Producer (Kiribati Loan Management) ${created}>>`;
  pages.forEach((content, i) => {
    objs[6 + 2 * i] =
      `<< /Length ${content.length} >>\nstream\n${content}endstream`;
    objs[7 + 2 * i] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + 2 * i} 0 R >>`;
  });

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let n = 1; n < objs.length; n++) {
    offsets[n] = out.length;
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objs.length; n++)
    out += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) {
    const c = out.charCodeAt(i);
    if (c > 0x7e && c !== 0x0a) throw new Error("non-ASCII byte in PDF");
    bytes[i] = c;
  }
  return bytes;
}
