import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  ORIGIN,
  mkApp,
  seedBorrower,
  seedShared,
  sessionFor,
  type Sess,
} from "../../../tests/helpers/lending-fixtures";
import {
  MAX_FILES_PER_BORROWER,
  type FileDeps,
  type ScannerPort,
  memoryObjectStore,
} from "../src/attachments";
import { verifyAuditChain } from "../src/audit";
import { requireCleanEvidence } from "../src/lending/commands";

let seq = 0;
const png = () =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...Array.from({ length: 32 }, (_, i) => (++seq + i) & 0xff),
  ]);
const scanner = (v: "CLEAN" | "INFECTED" | "THROW"): ScannerPort => ({
  async scan() {
    if (v === "THROW") throw new Error("down");
    return v;
  },
});
const mkFiles = (s: ScannerPort | null) => {
  const store = memoryObjectStore();
  const files: FileDeps = { store, scanner: s };
  return { store, files };
};
const setup = async (s: ScannerPort | null = scanner("CLEAN")) => {
  const db = memoryDb();
  await seedShared(db);
  await seedBorrower(db, "1");
  await seedBorrower(db, "2");
  const { files, store } = mkFiles(s);
  const { app } = mkApp(db, undefined, false, files);
  return { db, app, store };
};

type App = (r: Request) => Promise<Response>;
const upload = async (
  app: App,
  s: Sess | null,
  bytes: Uint8Array,
  o: {
    type?: string;
    key?: string | null;
    csrf?: boolean;
    length?: boolean;
    path?: string;
  } = {},
) => {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    "content-type": o.type ?? "image/png",
  };
  if (o.length !== false) headers["content-length"] = String(bytes.length);
  if (o.key !== null)
    headers["idempotency-key"] = o.key ?? `ev-key-${++seq}-abcd`;
  if (s) {
    headers.cookie = s.cookie;
    if (o.csrf !== false) headers["x-csrf-token"] = s.csrf;
  }
  const res = await app(
    new Request(`https://api.example.test/api/v1${o.path ?? "/evidence"}`, {
      method: "POST",
      headers,
      body: bytes,
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
};
const get = async (app: App, s: Sess | null, path: string) => {
  const res = await app(
    new Request(`https://api.example.test/api/v1${path}`, {
      headers: { origin: ORIGIN, ...(s ? { cookie: s.cookie } : {}) },
    }),
  );
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  return {
    status: res.status,
    res,
    body: isJson ? ((await res.clone().json()) as any) : null,
  };
};
const count = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  Number(
    (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM attachments"))!.n,
  );

describe("borrower evidence upload", () => {
  it("stores the file privately, scans it and shows the borrower only its status", async () => {
    const { db, app, store } = await setup();
    const b1 = await sessionFor(db, "u1");
    const r = await upload(app, b1, png());
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      mime: "image/png",
      scanStatus: "CLEAN",
    });
    const id = r.body.data.attachmentId as string;
    expect([...store.objects.keys()][0]).toMatch(/^evidence\//);

    const own = await get(app, b1, `/evidence/${id}`);
    expect(own.status).toBe(200);
    expect(own.body.data).toMatchObject({
      id,
      scanStatus: "CLEAN",
      usedByPaymentClaims: 0,
    });
    // no hash, no storage key, no download
    expect(Object.keys(own.body.data).sort()).toEqual(
      [
        "createdAt",
        "id",
        "mime",
        "scanStatus",
        "sizeBytes",
        "usedByPaymentClaims",
      ].sort(),
    );
    expect((await get(app, b1, `/evidence/${id}/file`)).status).toBe(404);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("is idempotent: the same bytes under the same key give the same file", async () => {
    const { db, app } = await setup();
    const b1 = await sessionFor(db, "u1");
    const bytes = png();
    const a = await upload(app, b1, bytes, { key: "same-key-12345" });
    const b = await upload(app, b1, bytes, { key: "same-key-12345" });
    expect(b.body.data.attachmentId).toBe(a.body.data.attachmentId);
    expect(await count(db)).toBe(1);
  });

  it("another borrower, the owner's receipts path and strangers cannot reach the file", async () => {
    const { db, app } = await setup();
    const b1 = await sessionFor(db, "u1");
    const b2 = await sessionFor(db, "u2");
    const id = (await upload(app, b1, png())).body.data.attachmentId as string;

    const other = await get(app, b2, `/evidence/${id}`);
    const unknown = await get(app, b2, "/evidence/ATT-doesnotexist");
    expect(other.status).toBe(404);
    expect(unknown.status).toBe(404);
    // same answer for "someone else's" and "does not exist": ids cannot be probed
    expect(other.body.error.code).toBe("NOT_FOUND");
    expect(other.body.error.code).toBe(unknown.body.error.code);
    expect(other.body.error.message).toBe(unknown.body.error.message);
    expect((await get(app, null, `/evidence/${id}`)).status).toBe(401);
    // borrowers have no access to the owner-only receipts routes
    expect((await get(app, b1, `/receipts/${id}`)).status).toBe(403);
    expect((await get(app, b1, `/receipts/${id}/file`)).status).toBe(403);
    expect((await upload(app, b1, png(), { path: "/receipts" })).status).toBe(
      403,
    );
  });

  it("the owner can open a borrower's CLEAN evidence", async () => {
    const { db, app } = await setup();
    const b1 = await sessionFor(db, "u1");
    const id = (await upload(app, b1, png())).body.data.attachmentId as string;
    const o = await sessionFor(db, "owner");
    const meta = await get(app, o, `/receipts/${id}`);
    expect(meta.status).toBe(200);
    const dl = await get(app, o, `/receipts/${id}/file`);
    expect(dl.status).toBe(200);
    expect(dl.res.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("the owner cannot use the borrower route and unauthenticated callers are refused", async () => {
    const { db, app } = await setup();
    const o = await sessionFor(db, "owner");
    expect((await upload(app, o, png())).status).toBe(403);
    expect((await upload(app, null, png())).status).toBe(401);
    expect((await get(app, o, "/evidence/ATT-x")).status).toBe(403);
  });

  it("enforces CSRF, Idempotency-Key, Content-Length, size, type and content", async () => {
    const { db, app, store } = await setup();
    const b1 = await sessionFor(db, "u1");
    expect((await upload(app, b1, png(), { csrf: false })).status).toBe(403);
    expect((await upload(app, b1, png(), { key: null })).status).toBe(400);
    expect((await upload(app, b1, png(), { length: false })).status).toBe(411);
    expect(
      (await upload(app, b1, new Uint8Array(5 * 1024 * 1024 + 1))).status,
    ).toBe(413);
    expect(
      (await upload(app, b1, png(), { type: "application/pdf" })).status,
    ).toBe(422);
    expect(
      (
        await upload(
          app,
          b1,
          new TextEncoder().encode("<script>alert(1)</script>"),
          {
            type: "text/html",
          },
        )
      ).status,
    ).toBe(422);
    expect(store.objects.size).toBe(0);
    expect(await count(db)).toBe(0);
  });

  it("rate limits uploads to 10 an hour per borrower, without affecting others", async () => {
    const { db, app } = await setup();
    const b1 = await sessionFor(db, "u1");
    for (let n = 0; n < 10; n++)
      expect((await upload(app, b1, png())).status).toBe(200);
    expect((await upload(app, b1, png())).status).toBe(429);
    const b2 = await sessionFor(db, "u2");
    expect((await upload(app, b2, png())).status).toBe(200);
  });

  it("caps the files one borrower can keep", async () => {
    const { db, app } = await setup();
    const uid = (await db.first<{ id: string }>(
      "SELECT id FROM users WHERE id = 'u1'",
    ))!.id;
    for (let n = 0; n < MAX_FILES_PER_BORROWER; n++)
      await db.run(
        "INSERT INTO attachments(id,object_key,sha256,mime,size_bytes,scan_status,uploader_id,created_at) VALUES (?,?,?,?,?,?,?,?)",
        [
          `ATT-q${n}`,
          `evidence/q${n}`,
          String(n).padStart(64, "a"),
          "image/png",
          40,
          "CLEAN",
          uid,
          "t",
        ],
      );
    const b1 = await sessionFor(db, "u1");
    expect(
      (await upload(app, b1, png(), { key: "quota-key-1234" })).status,
    ).toBe(409);
    const b2 = await sessionFor(db, "u2");
    expect((await upload(app, b2, png())).status).toBe(200);
  });

  it("refuses RESTRICTED borrowers", async () => {
    const { db, app, store } = await setup();
    await db.run(
      "UPDATE borrowers SET verification_status = 'RESTRICTED' WHERE user_id = 'u1'",
    );
    const b1 = await sessionFor(db, "u1");
    expect((await upload(app, b1, png())).status).toBe(403);
    expect(store.objects.size).toBe(0);
  });
});

describe("scanner states and claim evidence", () => {
  it("with no scanner the file is PENDING and cannot back a claim; the borrower cannot trigger a scan", async () => {
    const { db, app } = await setup(null);
    const b1 = await sessionFor(db, "u1");
    const r = await upload(app, b1, png());
    expect(r.body.data.scanStatus).toBe("PENDING");
    const id = r.body.data.attachmentId as string;
    await expect(requireCleanEvidence(db, id, "u1")).rejects.toMatchObject({
      code: "EVIDENCE_NOT_CLEAN",
    });
    const scan = await app(
      new Request(`https://api.example.test/api/v1/evidence/${id}/scan`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: b1.cookie,
          "x-csrf-token": b1.csrf,
          "idempotency-key": "scan-try-12345",
        },
      }),
    );
    expect(scan.status).toBe(404);
    expect(
      Number(
        (await db.first<{ n: number }>(
          "SELECT COUNT(*) AS n FROM attachments WHERE scan_status = 'PENDING'",
        ))!.n,
      ),
    ).toBe(1);
  });

  it("an outage is FAILED and an infected file is rejected and never stored", async () => {
    const down = await setup(scanner("THROW"));
    const d = await upload(down.app, await sessionFor(down.db, "u1"), png());
    expect(d.body.data.scanStatus).toBe("FAILED");

    const inf = await setup(scanner("INFECTED"));
    const i = await upload(inf.app, await sessionFor(inf.db, "u1"), png());
    expect(i.status).toBe(422);
    expect(inf.store.objects.size).toBe(0);
    expect(await count(inf.db)).toBe(0);
  });

  it("a CLEAN file backs a claim only for the borrower who uploaded it", async () => {
    const { db, app } = await setup();
    const b1 = await sessionFor(db, "u1");
    const id = (await upload(app, b1, png())).body.data.attachmentId as string;
    await expect(requireCleanEvidence(db, id, "u1")).resolves.toBeUndefined();
    await expect(requireCleanEvidence(db, id, "u2")).rejects.toMatchObject({
      code: "EVIDENCE_INVALID",
    });
  });

  it("no storage configured: 503", async () => {
    const db = memoryDb();
    await seedShared(db);
    await seedBorrower(db, "1");
    const { app } = mkApp(db);
    const b1 = await sessionFor(db, "u1");
    expect((await upload(app, b1, png())).status).toBe(503);
  });
});
