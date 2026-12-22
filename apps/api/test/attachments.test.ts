import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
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
import {
  type FileDeps,
  MAX_UPLOAD_BYTES,
  type ScannerPort,
  getAttachment,
  inspectUpload,
  memoryObjectStore,
  readAttachmentFile,
  scanAttachment,
  sniffMime,
  uploadAttachment,
} from "../src/attachments";
import { recordBusinessEntry } from "../src/accounting/business";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

let seq = 0;
const tail = () => Array.from({ length: 32 }, (_, i) => (++seq + i) & 0xff);
const png = () =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...tail()]);
const jpg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...tail()]);
const webp = () =>
  new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    1,
    2,
    3,
    4,
    0x57,
    0x45,
    0x42,
    0x50,
    ...tail(),
  ]);
const pdf = (body = "") =>
  new TextEncoder().encode(
    `%PDF-1.4\n1 0 obj<<>>endobj\n${body}\n%%EOF ${++seq}`,
  );

const scanner = (
  v: "CLEAN" | "INFECTED" | "FAILED" | "THROW",
): ScannerPort => ({
  async scan() {
    if (v === "THROW") throw new Error("scanner down");
    return v;
  },
});
const mkFiles = (s: ScannerPort | null = null) => {
  const store = memoryObjectStore();
  const files: FileDeps = { store, scanner: s };
  return { store, files };
};
const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};
const up = (db: Db, files: FileDeps, bytes = png(), mime = "image/png") =>
  uploadAttachment(owner(db), files, { bytes, declaredMime: mime });

describe("inspecting bytes", () => {
  it("recognises the four allowed types by content", () => {
    expect(sniffMime(png())).toBe("image/png");
    expect(sniffMime(jpg())).toBe("image/jpeg");
    expect(sniffMime(webp())).toBe("image/webp");
    expect(sniffMime(pdf())).toBe("application/pdf");
    expect(
      sniffMime(new TextEncoder().encode("<svg onload=alert(1)></svg>")),
    ).toBeNull();
    expect(
      sniffMime(new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0])),
    ).toBeNull(); // an .exe
  });
  it("refuses a lying type, tiny, huge and active-content files", () => {
    expect(inspectUpload(png(), "image/png")).toBe("image/png");
    expect(inspectUpload(jpg(), "IMAGE/JPEG; charset=x")).toBe("image/jpeg");
    expect(() => inspectUpload(png(), "application/pdf")).toThrow();
    expect(() => inspectUpload(png(), "")).toThrow();
    expect(() => inspectUpload(new Uint8Array(5), "image/png")).toThrow();
    expect(() =>
      inspectUpload(
        new TextEncoder().encode("hello hello hello hello"),
        "text/plain",
      ),
    ).toThrow();
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    big.set(png());
    expect(() => inspectUpload(big, "image/png")).toThrow(/5 MB/);
    for (const bad of [
      "/JavaScript (app.alert(1))",
      "/OpenAction 5 0 R",
      "/Launch",
      "/EmbeddedFile",
    ])
      expect(() => inspectUpload(pdf(bad), "application/pdf")).toThrow(
        /active content/,
      );
  });
});

describe("uploading", () => {
  it("fails closed: with no scanner the file is stored PENDING and cannot back evidence", async () => {
    const db = await fresh();
    const { store, files } = mkFiles();
    const r = await up(db, files);
    expect(r.outcome).toMatchObject({
      scanStatus: "PENDING",
      mime: "image/png",
      duplicateOf: null,
    });
    expect(store.objects.size).toBe(1);
    const row = await db.first<{ object_key: string; sha256: string }>(
      "SELECT object_key, sha256 FROM attachments",
    );
    expect(row!.object_key).toMatch(/^receipts\/[0-9a-f]{32}$/);
    expect(row!.sha256).toHaveLength(64);

    await expect(
      recordBusinessEntry(owner(db), {
        kind: "CAPITAL_IN",
        amountCents: 1000,
        entryDate: "2026-12-01",
        accountId: "fa1",
        description: "x",
        evidenceId: r.outcome.attachmentId,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });
    await expect(
      readAttachmentFile(db, files, r.outcome.attachmentId),
    ).rejects.toMatchObject({
      code: "NOT_CLEAN",
    });
    await expect(
      scanAttachment(owner(db), files, {
        attachmentId: r.outcome.attachmentId,
      }),
    ).rejects.toMatchObject({
      code: "SCANNER_UNAVAILABLE",
    });
  });

  it("a CLEAN verdict makes the receipt usable and downloadable; duplicates are flagged; replays are safe", async () => {
    const db = await fresh();
    const { files } = mkFiles(scanner("CLEAN"));
    const bytes = jpg();
    const a = await up(db, files, bytes, "image/jpeg");
    expect(a.outcome.scanStatus).toBe("CLEAN");
    const b = await up(db, files, bytes, "image/jpeg");
    expect(b.outcome.duplicateOf).toBe(a.outcome.attachmentId);

    const entry = await recordBusinessEntry(owner(db), {
      kind: "CAPITAL_IN",
      amountCents: 1000,
      entryDate: "2026-12-01",
      accountId: "fa1",
      description: "with receipt",
      evidenceId: a.outcome.attachmentId,
    });
    expect(entry.outcome.entryId).toBeDefined();
    expect(
      (await getAttachment(db, a.outcome.attachmentId)).usedByBusinessEntries,
    ).toBe(1);
    const f = await readAttachmentFile(db, files, a.outcome.attachmentId);
    expect(f.mime).toBe("image/jpeg");
    expect(f.filename).toMatch(/^receipt-ATT-[0-9a-f]+\.jpg$/);
    expect(Array.from(f.bytes)).toEqual(Array.from(bytes));

    // the same Idempotency-Key replays the original result and stores nothing new
    const ctx = owner(db);
    const same = png();
    const x = await uploadAttachment(ctx, files, {
      bytes: same,
      declaredMime: "image/png",
    });
    const before = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM attachments",
    );
    const replay = await uploadAttachment(ctx, files, {
      bytes: same,
      declaredMime: "image/png",
    });
    expect(replay.outcome.attachmentId).toBe(x.outcome.attachmentId);
    // a different body under the same key is a conflict, not a second upload
    const again = await uploadAttachment(ctx, files, {
      bytes: png(),
      declaredMime: "image/png",
    }).catch((e) => e);
    expect(again).toMatchObject({ status: 409 });
    expect(
      Number(
        (await db.first<{ n: number }>(
          "SELECT COUNT(*) AS n FROM attachments",
        ))!.n,
      ),
    ).toBe(Number(before!.n));
    expect(x.outcome.attachmentId).toMatch(/^ATT-/);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("rejects an infected upload without storing it, and treats a scanner outage as FAILED", async () => {
    const db = await fresh();
    const bad = mkFiles(scanner("INFECTED"));
    await expect(up(db, bad.files)).rejects.toMatchObject({
      code: "UPLOAD_REJECTED",
    });
    expect(bad.store.objects.size).toBe(0);
    expect(
      Number(
        (await db.first<{ n: number }>(
          "SELECT COUNT(*) AS n FROM attachments",
        ))!.n,
      ),
    ).toBe(0);

    const down = mkFiles(scanner("THROW"));
    const r = await up(db, down.files);
    expect(r.outcome.scanStatus).toBe("FAILED");
    await expect(
      recordBusinessEntry(owner(db), {
        kind: "CAPITAL_IN",
        amountCents: 1000,
        entryDate: "2026-12-01",
        accountId: "fa1",
        description: "x",
        evidenceId: r.outcome.attachmentId,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_CLEAN" });

    // once a scanner is back, a rescan can promote it - and only once
    const ok = { store: down.store, scanner: scanner("CLEAN") };
    expect(
      (
        await scanAttachment(owner(db), ok, {
          attachmentId: r.outcome.attachmentId,
        })
      ).outcome.scanStatus,
    ).toBe("CLEAN");
    await expect(
      scanAttachment(owner(db), ok, { attachmentId: r.outcome.attachmentId }),
    ).rejects.toMatchObject({
      code: "BAD_STATE",
    });
  });

  it("an infected rescan removes the stored object", async () => {
    const db = await fresh();
    const { store, files } = mkFiles();
    const r = await up(db, files);
    expect(store.objects.size).toBe(1);
    await scanAttachment(
      owner(db),
      { store, scanner: scanner("INFECTED") },
      { attachmentId: r.outcome.attachmentId },
    );
    expect(store.objects.size).toBe(0);
    expect((await getAttachment(db, r.outcome.attachmentId)).scanStatus).toBe(
      "INFECTED",
    );
  });

  it("the database keeps identity frozen and verdicts final", async () => {
    const db = await fresh();
    const { files } = mkFiles(scanner("CLEAN"));
    const clean = await up(db, files);
    const { files: f2 } = mkFiles();
    const pending = await up(db, f2);
    for (const [sql, p] of [
      [
        "UPDATE attachments SET sha256 = ? WHERE id = ?",
        ["b".repeat(64), pending.outcome.attachmentId],
      ],
      [
        "UPDATE attachments SET object_key = 'x' WHERE id = ?",
        [pending.outcome.attachmentId],
      ],
      [
        "UPDATE attachments SET scan_status = 'PENDING' WHERE id = ?",
        [clean.outcome.attachmentId],
      ],
      [
        "UPDATE attachments SET scan_status = 'INFECTED' WHERE id = ?",
        [clean.outcome.attachmentId],
      ],
      ["DELETE FROM attachments WHERE id = ?", [pending.outcome.attachmentId]],
    ] as const)
      await expect(db.run(sql, [...p])).rejects.toBeDefined();
  });
});

const rawUpload = async (
  app: (r: Request) => Promise<Response>,
  s: Sess | null,
  bytes: Uint8Array,
  o: {
    type?: string;
    key?: string | null;
    csrf?: boolean;
    origin?: string;
    length?: boolean;
  } = {},
) => {
  const headers: Record<string, string> = {
    origin: o.origin ?? ORIGIN,
    "content-type": o.type ?? "image/png",
  };
  if (o.length !== false) headers["content-length"] = String(bytes.length);
  if (o.key !== null)
    headers["idempotency-key"] = o.key ?? `up-key-${++seq}-abcd`;
  if (s) {
    headers.cookie = s.cookie;
    if (o.csrf !== false) headers["x-csrf-token"] = s.csrf;
  }
  const res = await app(
    new Request("https://api.example.test/api/v1/receipts", {
      method: "POST",
      headers,
      body: bytes,
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
};
const get = (
  app: (r: Request) => Promise<Response>,
  s: Sess | null,
  path: string,
) =>
  app(
    new Request(`https://api.example.test/api/v1${path}`, {
      headers: { origin: ORIGIN, ...(s ? { cookie: s.cookie } : {}) },
    }),
  );

describe("routes", () => {
  it("upload, inspect and download over HTTP with owner-only, step-up, CSRF and idempotency rules", async () => {
    const db = await fresh();
    const { files, store } = mkFiles(scanner("CLEAN"));
    const { app } = mkApp(db, undefined, false, files);
    const o = await sessionFor(db, "owner");
    const bytes = png();
    const ok = await rawUpload(app, o, bytes);
    expect(ok.status).toBe(200);
    const id = ok.body.data.attachmentId as string;
    expect(ok.body.data.scanStatus).toBe("CLEAN");

    const meta = (await (await get(app, o, `/receipts/${id}`)).json()) as any;
    expect(meta.data).toMatchObject({
      id,
      mime: "image/png",
      sizeBytes: bytes.length,
      scanStatus: "CLEAN",
    });
    const dl = await get(app, o, `/receipts/${id}/file`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("image/png");
    expect(dl.headers.get("content-disposition")).toMatch(
      /^attachment; filename="receipt-ATT-/,
    );
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dl.headers.get("cache-control")).toBe("no-store");
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");
    expect(Array.from(new Uint8Array(await dl.arrayBuffer()))).toEqual(
      Array.from(bytes),
    );
    expect((await get(app, o, "/receipts/ATT-none")).status).toBe(404);
    expect((await get(app, o, "/receipts/bad%20id")).status).toBe(404);

    // rejections
    expect((await rawUpload(app, o, png(), { key: null })).status).toBe(400);
    expect((await rawUpload(app, o, png(), { csrf: false })).status).toBe(403);
    expect(
      (await rawUpload(app, o, png(), { origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await rawUpload(app, await sessionFor(db, "owner", false), png()))
        .status,
    ).toBe(403);
    expect(
      (await rawUpload(app, o, png(), { type: "application/pdf" })).status,
    ).toBe(422);
    expect(
      (
        await rawUpload(
          app,
          o,
          new TextEncoder().encode("not an image at all, sorry"),
          { type: "image/png" },
        )
      ).status,
    ).toBe(422);
    expect((await rawUpload(app, o, png(), { length: false })).status).toBe(
      411,
    );
    const huge = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    expect((await rawUpload(app, o, huge)).status).toBe(413);
    expect(store.objects.size).toBe(1);

    // borrowers and anonymous callers
    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    expect((await rawUpload(app, b, png())).status).toBe(403);
    expect((await rawUpload(app, null, png())).status).toBe(401);
    for (const p of [`/receipts/${id}`, `/receipts/${id}/file`]) {
      expect((await get(app, b, p)).status).toBe(403);
      expect((await get(app, null, p)).status).toBe(401);
    }
    expect(store.objects.size).toBe(1);
  });

  it("no scanner: the file downloads as 409 and scan answers 503; no storage: 503", async () => {
    const db = await fresh();
    const { files } = mkFiles();
    const { app } = mkApp(db, undefined, false, files);
    const o = await sessionFor(db, "owner");
    const r = await rawUpload(app, o, png());
    expect(r.body.data.scanStatus).toBe("PENDING");
    expect(
      (await get(app, o, `/receipts/${r.body.data.attachmentId}/file`)).status,
    ).toBe(409);

    const none = mkApp(db).app;
    expect((await rawUpload(none, o, png())).status).toBe(503);
    expect(
      (await get(none, o, `/receipts/${r.body.data.attachmentId}`)).status,
    ).toBe(503);
  });
});

describe("attachments on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("upload, evidence use and trigger refusals behave the same on D1", async () => {
    const db = ctx.db;
    const { files } = mkFiles(scanner("CLEAN"));
    const a = await up(db, files, pdf(), "application/pdf");
    await recordBusinessEntry(owner(db), {
      kind: "CAPITAL_IN",
      amountCents: 1000,
      entryDate: "2026-12-01",
      accountId: "fa1",
      description: "receipt on D1",
      evidenceId: a.outcome.attachmentId,
    });
    await expect(
      db.run("UPDATE attachments SET mime = 'image/png'"),
    ).rejects.toBeDefined();
    await expect(db.run("DELETE FROM attachments")).rejects.toBeDefined();
  }, 120_000);
});
