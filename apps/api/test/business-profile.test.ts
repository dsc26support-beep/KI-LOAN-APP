import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import {
  NOW,
  ORIGIN,
  call,
  fundedLoan,
  mkApp,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";
import { cleanLogo, toBase64 } from "../src/logo";

const chunk = (type: string, data: Uint8Array) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, "latin1");
  b.set(data, 8);
  return b; // the checksum is not looked at
};
const picture = (
  o: { size?: number; extra?: Buffer[]; tail?: string; depth?: number } = {},
) => {
  const size = o.size ?? 256;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([o.depth ?? 8, 6, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      ...(o.extra ?? []),
      chunk("IDAT", deflateSync(Buffer.alloc(size * (size * 4 + 1)))),
      chunk("IEND", new Uint8Array()),
      Buffer.from(o.tail ?? ""),
    ]),
  );
};

const base = {
  name: "Te Mwane Lending",
  colour: "#7A1F5C",
  phone: "+686 7300 0000",
  address: "Example Road\nBetio",
  hours: "Monday to Friday",
  payHow: "Example Bank, account 0001",
  expectedVersion: 0,
};

async function setUp(db: Db) {
  await seedShared(db);
  await seedBorrower(db, "9");
  const { app, clock } = mkApp(db);
  const users = await db.first<{ id: string }>(
    "SELECT id FROM users WHERE role = 'BORROWER' LIMIT 1",
  );
  const owner = await sessionFor(db, "owner");
  const borrower = await sessionFor(db, users!.id, false);
  const save = (body: object, sess = owner, o = {}) =>
    call(app, sess, "POST", "/business-profile", body, o);
  const read = async (sess: typeof owner | null) =>
    (await call(app, sess, "GET", "/business-profile")) as unknown as {
      status: number;
      data: any;
    };
  const raw = (path: string) =>
    app(new Request(`https://api.example.test/api/v1${path}`));
  return { app, clock, owner, borrower, save, read, raw };
}

describe("the logo check", () => {
  it("keeps the picture and drops everything around it", () => {
    const plain = cleanLogo(picture())!;
    expect(plain).toEqual(picture());
    const noisy = picture({
      extra: [chunk("tEXt", Buffer.from("Comment\0a secret place"))],
      tail: "<script>alert(1)</script>",
    });
    expect(cleanLogo(noisy)).toEqual(plain);
  });
  it("refuses anything that is not a plain 256 by 256 PNG", () => {
    const good = picture();
    for (const [what, b] of [
      ["empty", new Uint8Array()],
      ["markup", new TextEncoder().encode("<svg onload=alert(1)>".repeat(9))],
      ["another size", picture({ size: 255 })],
      ["another depth", picture({ depth: 16 })],
      ["cut short", good.slice(0, good.length - 13)],
      ["unknown needed part", picture({ extra: [chunk("EVIL", good)] })],
      ["too large", picture({ extra: [chunk("tEXt", Buffer.alloc(160_000))] })],
    ] as const)
      expect(cleanLogo(b), what).toBeNull();
  });
});

describe("business details", () => {
  it("starts with the standard look and shows what the lender saved", async () => {
    const t = await setUp(memoryDb());
    expect((await t.read(null)).data).toMatchObject({
      version: 0,
      name: "Kiribati Loans",
      colour: "#0b4b57",
      logoUrl: null,
    });
    expect(await t.save(base)).toMatchObject({
      status: 200,
      data: { version: 1 },
    });
    const pub = (await t.read(null)).data;
    expect(pub).toMatchObject({
      version: 1,
      name: "Te Mwane Lending",
      colour: "#7a1f5c",
      address: "Example Road\nBetio",
    });
    // where to pay is not for strangers
    expect(JSON.stringify(pub)).not.toMatch(/payHow|0001/);
    expect((await t.read(t.borrower)).data).toMatchObject({
      payHow: base.payHow,
      payHowSince: NOW,
    });
  });

  it("only the lender can change it, with a recent code, from this app", async () => {
    const db = memoryDb();
    const t = await setUp(db);
    expect((await t.save(base, t.borrower)).status).toBe(403);
    expect((await t.save(base, null as never)).status).toBe(401);
    expect((await t.save(base, t.owner, { csrf: false })).status).toBe(403);
    expect(
      (await t.save(base, t.owner, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await t.save(base, t.owner, { key: null })).status).toBe(400);
    t.clock.now = new Date(Date.parse(NOW) + 6 * 60_000).toISOString();
    expect(await t.save(base)).toMatchObject({
      status: 403,
      error: { code: "STEP_UP_REQUIRED" },
    });
    expect((await t.read(null)).data.version).toBe(0);
  });

  it("explains what is wrong, and refuses hidden characters", async () => {
    const t = await setUp(memoryDb());
    for (const [field, value] of [
      ["name", " "],
      ["name", "x".repeat(41)],
      ["name", "Two\nlines"],
      ["name", "Lend\u202Eing"],
      ["colour", "red"],
      ["colour", "#fff;}"],
      ["phone", "call me"],
      ["address", "x".repeat(201)],
      ["payHow", "Account 12\u200B34"],
      ["payHow", "x".repeat(501)],
      ["payHow", 5],
    ] as const) {
      const r = (await t.save({ ...base, [field]: value })) as any;
      expect(r.status, `${field} ${value}`).toBe(422);
    }
    expect((await t.save({ ...base, logoPng: "PHN2Zz4=" })).status).toBe(422);
    expect(
      (await t.save({ ...base, logoPng: "x".repeat(300_000) })).status,
    ).toBe(413);
    expect((await t.read(null)).data.version).toBe(0);
  });

  it("keeps every version, and dates the payment instructions", async () => {
    const db = memoryDb();
    const t = await setUp(db);
    await t.save(base);
    t.clock.now = new Date(Date.parse(NOW) + 60_000).toISOString();
    await t.save({ ...base, name: "New name", expectedVersion: 1 });
    expect((await t.read(t.borrower)).data).toMatchObject({
      name: "New name",
      payHowSince: NOW,
    });
    // a second tab with old details cannot put them back
    expect(await t.save({ ...base, expectedVersion: 1 })).toMatchObject({
      status: 409,
      error: { code: "STALE_VERSION" },
    });
    await t.save({ ...base, payHow: "Other account", expectedVersion: 2 });
    expect((await t.read(t.borrower)).data.payHowSince).toBe(t.clock.now);
    await t.save({ ...base, payHow: " ", expectedVersion: 3 });
    expect((await t.read(t.borrower)).data).toMatchObject({
      payHow: null,
      payHowSince: null,
    });
    const all = await db.all<{ pay_how: string | null }>(
      "SELECT pay_how FROM business_profiles ORDER BY version",
    );
    expect(all.map((r) => r.pay_how)).toEqual([
      base.payHow,
      base.payHow,
      "Other account",
      null,
    ]);
    for (const sql of [
      "UPDATE business_profiles SET pay_how = 'x'",
      "DELETE FROM business_profiles",
    ])
      await expect(db.run(sql)).rejects.toThrow(/immutable/);
    const log = await db.first<{ d: string }>(
      "SELECT details_json AS d FROM audit_events WHERE action = 'business.save' ORDER BY rowid LIMIT 1 OFFSET 1",
    );
    expect(log!.d).toContain("New name");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("serves the logo as a picture only, keeps it until it is changed, and uses it on the home screen", async () => {
    const t = await setUp(memoryDb());
    const standard = (await (
      await t.raw("/business-profile/manifest")
    ).json()) as any;
    expect(standard).toMatchObject({ name: "Kiribati Loans", start_url: "/" });
    expect(standard.icons).toHaveLength(3);
    await t.save({ ...base, logoPng: toBase64(picture()) });
    const url = (await t.read(null)).data.logoUrl as string;
    expect(url).toMatch(/^\/api\/v1\/business-profile\/logo\/[0-9a-f]{64}$/);
    const r = await t.app(new Request(ORIGIN + url));
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(picture());
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    const m = await t.raw("/business-profile/manifest");
    expect(m.headers.get("content-type")).toBe("application/manifest+json");
    expect(await m.json()).toMatchObject({
      name: "Te Mwane Lending",
      theme_color: "#7a1f5c",
      icons: [{ src: url, sizes: "256x256" }],
    });
    await t.save({ ...base, expectedVersion: 1 });
    expect((await t.read(null)).data.logoUrl).toBe(url);
    await t.save({ ...base, expectedVersion: 2, logoPng: null });
    expect((await t.read(null)).data.logoUrl).toBeNull();
    // the same picture again is stored once
    await t.save({
      ...base,
      expectedVersion: 3,
      logoPng: toBase64(picture()),
    });
    expect((await t.read(null)).data.logoUrl).toBe(url);
    expect(
      (await t.raw(`/business-profile/logo/${"0".repeat(64)}`)).status,
    ).toBe(404);
  });

  it("writes the lender into new agreements and leaves old ones as they were", async () => {
    const db = memoryDb();
    const t = await setUp(db);
    const terms = async (loanId: string) =>
      JSON.parse(
        (await db.first<{ t: string }>(
          "SELECT canonical_terms_json AS t FROM agreements WHERE loan_id = ?",
          [loanId],
        ))!.t,
      );
    const before = await fundedLoan(db, "1");
    await t.save(base);
    const after = await fundedLoan(db, "2");
    expect((await terms(before.loanId)).lender).toBeUndefined();
    expect((await terms(after.loanId)).lender).toEqual({
      name: "Te Mwane Lending",
      address: "Example Road\nBetio",
      phone: "+686 7300 0000",
    });
  });

  it("works on real D1, and two saves at once cannot both win", async () => {
    const ctx = await realD1();
    try {
      const t = await setUp(ctx.db);
      const r = await Promise.all([
        t.save({ ...base, logoPng: toBase64(picture()) }),
        t.save({ ...base, name: "Somebody else" }),
      ]);
      expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
      expect((await t.read(null)).data.version).toBe(1);
      expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
    } finally {
      await ctx.dispose();
    }
  }, 60_000);
});
