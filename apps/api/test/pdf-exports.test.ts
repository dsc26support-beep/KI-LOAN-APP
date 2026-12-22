import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  ORIGIN,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
  type Sess,
} from "../../../tests/helpers/lending-fixtures";
import { importBankStatement } from "../src/accounting/bank";
import { recordBusinessEntry } from "../src/accounting/business";
import {
  exportBankStatement,
  exportBusinessEntries,
  exportIncomeStatement,
  exportLedger,
  exportTrialBalance,
} from "../src/accounting/exports";
import {
  MAX_PDF_PAGES,
  pdfText,
  renderTablePdf,
  type PdfTable,
} from "../src/accounting/pdf";
import { inspectUpload, sniffMime } from "../src/attachments";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const NOW = "2026-12-17T01:00:00.000Z";
const ascii = (b: Uint8Array) =>
  Array.from(b, (c) => String.fromCharCode(c)).join("");

/** every string shown on a page, unescaped, in drawing order */
const shown = (pdf: string): string[] =>
  [...pdf.matchAll(/\(((?:\\.|[^\\()])*)\) Tj/g)].map((m) =>
    m[1]!.replace(/\\([0-7]{3}|.)/g, (_, x: string) =>
      /^[0-7]{3}$/.test(x) ? String.fromCharCode(parseInt(x, 8)) : x,
    ),
  );

/** throws unless the file is structurally sound: header, trailer, every xref offset, every stream length */
function validate(bytes: Uint8Array) {
  const pdf = ascii(bytes);
  expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
  expect(pdf.endsWith("%%EOF\n")).toBe(true);
  for (const b of bytes)
    expect(b === 0x0a || (b >= 0x20 && b <= 0x7e)).toBe(true);
  const sx = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(pdf)![1]);
  expect(pdf.slice(sx, sx + 5)).toBe("xref\n");
  const [, count] = /^xref\n0 (\d+)\n/.exec(pdf.slice(sx))!.map(Number) as [
    number,
    number,
  ];
  const entries = pdf
    .slice(sx)
    .split("\n")
    .slice(2, 2 + count);
  expect(entries[0]).toBe("0000000000 65535 f ");
  for (let n = 1; n < count; n++) {
    expect(entries[n]).toMatch(/^\d{10} 00000 n $/);
    const off = Number(entries[n]!.slice(0, 10));
    expect(pdf.slice(off, off + `${n} 0 obj\n`.length)).toBe(`${n} 0 obj\n`);
  }
  expect(pdf).toContain(`/Size ${count}`);
  let streams = 0;
  for (const m of pdf.matchAll(
    /<< \/Length (\d+) >>\nstream\n([\s\S]*?)endstream/g,
  )) {
    expect(m[2]!.length).toBe(Number(m[1]));
    streams++;
  }
  const pages = (pdf.match(/\/Type \/Page /g) ?? []).length;
  expect(streams).toBe(pages);
  expect(pdf).toContain(`/Count ${pages}`);
  expect(count - 1).toBe(5 + 2 * pages); // catalog, pages, 2 fonts, info + (content, page) per page: nothing extra
  return { pdf, pages };
}

const table = (over: Partial<PdfTable> = {}): PdfTable => ({
  title: "Test report",
  subtitle: ["A to B", "Amounts in AUD"],
  headers: ["name", "note", "amount_cents", "amount_aud"],
  rows: [["Alpha", "first", 100, "1.00"]],
  columns: [0, 1, 3],
  ...over,
});
const render = (t: PdfTable) => renderTablePdf(t, { generatedAt: NOW });

describe("the PDF writer", () => {
  it("makes a sound, ASCII-only file with nothing active in it", () => {
    const bytes = render(table());
    const { pdf, pages } = validate(bytes);
    expect(pages).toBe(1);
    for (const bad of [
      "/JavaScript",
      "/JS",
      "/Launch",
      "/OpenAction",
      "/AA",
      "/EmbeddedFile",
      "/URI",
      "/AcroForm",
      "/RichMedia",
      "/XFA",
      "/SubmitForm",
      "/Annots",
      "/Filter",
    ])
      expect(pdf).not.toContain(bad);
    // our own upload gate treats it as an ordinary PDF
    expect(sniffMime(bytes)).toBe("application/pdf");
    expect(inspectUpload(bytes, "application/pdf")).toBe("application/pdf");
    expect(pdf).toContain("/CreationDate (D:20261217010000Z)");
    const t = shown(pdf);
    expect(t).toContain("Test report");
    expect(t).toContain("Amounts in AUD");
    expect(t).toContain("amount (AUD)"); // _aud headers read as AUD, the exact-cents column is not shown
    expect(t).toContain("Alpha");
    expect(t).toContain("1.00");
    expect(t).not.toContain("100");
    expect(t.some((s) => /^Page 1 of 1$/.test(s))).toBe(true);
    expect(
      t.some((s) => s.includes("not audited and not accountant-reviewed")),
    ).toBe(true);
  });

  it("is deterministic for the same input", () => {
    expect(ascii(render(table()))).toBe(ascii(render(table())));
  });

  it("escapes anything that could break out of a string", () => {
    const nasty = ") Tj ET /JavaScript (app.alert\\(1\\)) \\ end";
    const { pdf } = validate(
      render(table({ rows: [[nasty, "x", 1, "1.00"]] })),
    );
    expect(shown(pdf)).toContain(nasty);
    // no stray operators or objects appeared: the only objects are the expected ones
    expect((pdf.match(/ obj\n/g) ?? []).length).toBe(7);
    expect(pdf).not.toMatch(/\/JavaScript[^)]*\) Tj ET\n[^B]*\/JavaScript/); // only inside the string
    // every ( and ) in the content is either escaped or a string delimiter that pairs up
    const content = /stream\n([\s\S]*?)endstream/.exec(pdf)![1]!;
    let depth = 0;
    for (let i = 0; i < content.length; i++) {
      if (content[i] === "\\") i++;
      else if (content[i] === "(") depth++;
      else if (content[i] === ")") depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });

  it("reduces text to what the font can show: accents kept, macrons and other scripts reduced", () => {
    expect(pdfText("Ōkī ā é ñ")).toBe("Oki a é ñ");
    expect(pdfText("日本")).toBe("??");
    expect(pdfText("a\u0000b\tc\nd\u007fe")).toBe("a b c d e");
    expect(pdfText("tab\u200Bzero")).toBe("tab?zero");
    const { pdf } = validate(
      render(table({ rows: [["Tāne é 日本", "x", 1, "1.00"]] })),
    );
    expect(shown(pdf)).toContain("Tane é ??");
    expect(pdf).toContain("\\351"); // é as an octal escape, so the file stays ASCII
  });

  it("paginates, repeats the headings and loses no row", () => {
    const rows = Array.from({ length: 200 }, (_, i) => [
      `Row ${i}`,
      `note ${i}`,
      i,
      `${i}.00`,
    ]);
    const { pdf, pages } = validate(render(table({ rows })));
    expect(pages).toBeGreaterThan(3);
    const t = shown(pdf);
    for (let i = 0; i < 200; i++)
      expect(t.filter((s) => s === `Row ${i}`)).toHaveLength(1);
    expect(t.filter((s) => s === "Test report")).toHaveLength(pages);
    expect(t.filter((s) => s === "amount (AUD)")).toHaveLength(pages);
    for (let p = 1; p <= pages; p++)
      expect(t).toContain(`Page ${p} of ${pages}`);
  });

  it("keeps every drawn position on the page, right-aligns amounts and truncates long text", () => {
    const long = "x".repeat(400);
    const { pdf } = validate(
      render(
        table({ rows: [[long, long, 1, "123456.78"]], columns: [0, 1, 3] }),
      ),
    );
    for (const m of pdf.matchAll(/ Tf (-?[\d.]+) (-?[\d.]+) Td /g)) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(0);
      expect(Number(m[1])).toBeLessThanOrEqual(842);
      expect(Number(m[2])).toBeGreaterThanOrEqual(0);
      expect(Number(m[2])).toBeLessThanOrEqual(595);
    }
    const t = shown(pdf);
    expect(t.some((s) => s.endsWith("...") && s.startsWith("xxx"))).toBe(true);
    expect(t).toContain("123456.78"); // amounts are never the part that is cut
    expect(t).not.toContain(long);
  });

  it("handles an empty table and refuses an absurd page count", () => {
    expect(validate(render(table({ rows: [] }))).pages).toBe(1);
    const rows = Array.from({ length: 60 * MAX_PDF_PAGES }, (_, i) => [
      `${i}`,
      "",
      0,
      "0.00",
    ]);
    expect(() => render(table({ rows }))).toThrow(/too long/);
  });
});

/* ---------------------------------------------------------------- the reports, and the HTTP route */

const seed = async (db: Db) => {
  await recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: 100_000,
    entryDate: "2026-12-01",
    accountId: "fa1",
    description: "Opening capital",
  });
  await recordBusinessEntry(owner(db), {
    kind: "EXPENSE",
    amountCents: 2_550,
    entryDate: "2026-12-10",
    accountId: "fa1",
    categoryCode: "5210",
    description: '=HYPERLINK("http://x","click"), more',
    payee: "+Evil Co",
  });
  const s = await importBankStatement(owner(db), {
    accountId: "fa1",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-17",
    openingCents: 0,
    closingCents: 97_450,
    lines: [
      { date: "2026-12-01", description: "Deposit", amountCents: 100_000 },
      { date: "2026-12-10", description: "SMS", amountCents: -2_550 },
    ],
  });
  return (s.outcome as { statementId: string }).statementId;
};
const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  const statementId = await seed(db);
  return { db, statementId };
};

describe("PDF and CSV carry the same figures", () => {
  it("every shown cell of every report appears in its PDF", async () => {
    const { db, statementId } = await fresh();
    const exports = [
      await exportTrialBalance(db, "2026-12-17"),
      await exportIncomeStatement(db, "2026-12-01", "2026-12-17"),
      await exportLedger(db, "1000", "2026-12-01", "2026-12-17"),
      await exportBusinessEntries(db, "2026-12-01", "2026-12-17"),
      await exportBankStatement(db, statementId),
    ];
    for (const ex of exports) {
      const { pdf } = validate(render(ex.table));
      const t = new Set(shown(pdf));
      expect(ex.table.rows.length).toBeGreaterThan(0);
      for (const r of ex.table.rows)
        for (const c of ex.table.columns) {
          const v = r[c];
          if (v === null || v === undefined || v === "") continue;
          const want =
            typeof v === "boolean" ? (v ? "yes" : "no") : pdfText(String(v));
          expect(t.has(want), `${ex.filename}: ${want}`).toBe(true);
        }
    }
    // spot checks on real numbers
    const tb = shown(validate(render(exports[0]!.table)).pdf);
    expect(tb).toContain("974.50"); // bank 100000 - 2550 cents
    expect(tb).toContain("Amounts in AUD. Debits equal credits.");
    const is = shown(validate(render(exports[1]!.table)).pdf);
    expect(is).toContain("-25.50");
  });
});

const get = async (
  app: (r: Request) => Promise<Response>,
  s: Sess | null,
  path: string,
) =>
  app(
    new Request(`https://api.example.test/api/v1${path}`, {
      headers: { origin: ORIGIN, ...(s ? { cookie: s.cookie } : {}) },
    }),
  );

describe("GET /exports/*?format=pdf", () => {
  it("serves each report as a download PDF with the same guards as the CSV", async () => {
    const { db, statementId } = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const urls = [
      "/exports/trial-balance?asOf=2026-12-17",
      "/exports/income-statement?from=2026-12-01&to=2026-12-17",
      "/exports/ledger?account=1000&from=2026-12-01&to=2026-12-17",
      "/exports/business-entries?from=2026-12-01&to=2026-12-17",
      `/exports/bank-statement?statementId=${statementId}`,
    ];
    for (const u of urls) {
      const res = await get(app, o, `${u}&format=pdf`);
      expect(res.status, u).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("content-disposition")).toMatch(
        /^attachment; filename="[a-z0-9-]+\.pdf"$/,
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      const bytes = new Uint8Array(await res.arrayBuffer());
      validate(bytes);
      const csv = await get(app, o, u);
      expect(csv.headers.get("content-type")).toContain("text/csv"); // default is unchanged
      expect(csv.headers.get("content-disposition")).toMatch(/\.csv"$/);
    }
    const t = shown(
      ascii(
        new Uint8Array(
          await (await get(app, o, `${urls[0]}&format=pdf`)).arrayBuffer(),
        ),
      ),
    );
    expect(t).toContain("Trial balance");
    expect(t).toContain("974.50");

    // a text cell that is a spreadsheet formula is plain text in a PDF (nothing to execute)
    const be = shown(
      ascii(
        new Uint8Array(
          await (await get(app, o, `${urls[3]}&format=pdf`)).arrayBuffer(),
        ),
      ),
    );
    expect(be.some((s) => s.startsWith('=HYPERLINK("http://x"'))).toBe(true);

    expect((await get(app, o, `${urls[0]}&format=docx`)).status).toBe(422);
    expect((await get(app, o, `${urls[0]}&format=`)).status).toBe(422);
    expect((await get(app, o, "/exports/nope?format=pdf")).status).toBe(404);
    expect(
      (await get(app, o, "/exports/income-statement?format=pdf")).status,
    ).toBe(422); // missing from
    expect(
      (await get(app, o, `/exports/bank-statement?statementId=nope&format=pdf`))
        .status,
    ).toBe(404);
  });

  it("is owner only with recent step-up, audited by name, count and format, never by content", async () => {
    const { db } = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const u = "/exports/trial-balance?asOf=2026-12-17&format=pdf";
    expect((await get(app, o, u)).status).toBe(200);
    const stale = await sessionFor(db, "owner", false);
    expect((await get(app, stale, u)).status).toBe(403);
    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    expect((await get(app, b, u)).status).toBe(403);
    expect((await get(app, null, u)).status).toBe(401);

    const a = await db.first<{ details: string }>(
      "SELECT details_json AS details FROM audit_events WHERE action = 'export.generated' ORDER BY rowid DESC LIMIT 1",
    );
    expect(JSON.parse(a!.details)).toEqual({
      rows: expect.any(Number),
      format: "pdf",
    });
    expect(a!.details).not.toContain("974.50");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("shares the CSV's rate limit of 20 an hour", async () => {
    const { db } = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const u = "/exports/trial-balance?asOf=2026-12-17";
    for (let n = 0; n < 10; n++)
      expect((await get(app, o, u)).status).toBe(200);
    for (let n = 0; n < 10; n++)
      expect((await get(app, o, `${u}&format=pdf`)).status).toBe(200);
    expect((await get(app, o, `${u}&format=pdf`)).status).toBe(429);
    expect((await get(app, o, u)).status).toBe(429);
  });
});
