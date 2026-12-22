import { describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { owner, seedShared } from "../../../tests/helpers/lending-fixtures";
import { memoryObjectStore, uploadAttachment } from "../src/attachments";
import { sha256Hex } from "../src/crypto";
import { SCANNER_DEFAULT_TIMEOUT_MS, buildScannerPort } from "../src/scanner";

const TOKEN = "t".repeat(40);
const URL_OK = "https://scan.example.org/v1/scan";
const GOOD = { provider: "http", url: URL_OK, token: TOKEN };
const bytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
]);

type Call = { url: string; init: RequestInit };
/** A fake scanning service. `answer` receives the real hash of the body it was sent. */
const fakeService = (
  answer: (hash: string) => Response | Promise<Response> | "THROW",
) => {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const hash = await sha256Hex(init.body as Uint8Array);
    const a = await answer(hash);
    if (a === "THROW") throw new TypeError("network down");
    return a;
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
};
const json = (body: unknown, status = 200, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": type },
  });
const port = (fetchFn: typeof fetch, cfg: object = {}) =>
  buildScannerPort({ ...GOOD, ...cfg }, { fetch: fetchFn })!;

describe("configuration (OFF unless complete, valid and safe)", () => {
  it("returns a port for a good config", () => {
    expect(buildScannerPort(GOOD)).not.toBeNull();
  });
  it("returns null for anything missing, odd or unsafe", () => {
    const bad: object[] = [
      {},
      { ...GOOD, provider: "clamav" },
      { ...GOOD, provider: undefined },
      { ...GOOD, url: undefined },
      { ...GOOD, token: undefined },
      { ...GOOD, token: "short" },
      { ...GOOD, token: `${"t".repeat(40)}\n` },
      { ...GOOD, url: "http://scan.example.org/v1" },
      { ...GOOD, url: "not a url" },
      { ...GOOD, url: "https://user:pw@scan.example.org/" },
      { ...GOOD, url: "https://scan.example.org/?token=x" },
      { ...GOOD, url: "https://scan.example.org/#x" },
      { ...GOOD, url: "https://scan.example.org:8443/" },
      { ...GOOD, url: "https://127.0.0.1/" },
      { ...GOOD, url: "https://2130706433/" },
      { ...GOOD, url: "https://[::1]/" },
      { ...GOOD, url: "https://localhost/" },
      { ...GOOD, url: "https://scanner/" },
      { ...GOOD, url: "https://scan.internal/" },
      { ...GOOD, url: "https://printer.local/" },
      { ...GOOD, timeoutMs: "500" },
      { ...GOOD, timeoutMs: "31000" },
      { ...GOOD, timeoutMs: "abc" },
    ];
    for (const cfg of bad)
      expect(buildScannerPort(cfg), JSON.stringify(cfg)).toBeNull();
  });
  it("accepts a timeout in range", () => {
    expect(buildScannerPort({ ...GOOD, timeoutMs: "5000" })).not.toBeNull();
    expect(SCANNER_DEFAULT_TIMEOUT_MS).toBe(15_000);
  });
});

describe("scanning", () => {
  it("sends the raw bytes with the token and returns the verdict", async () => {
    const svc = fakeService((h) => json({ verdict: "CLEAN", sha256: h }));
    expect(await port(svc.fetchFn).scan(bytes, "image/png")).toBe("CLEAN");
    expect(svc.calls).toHaveLength(1);
    const { url, init } = svc.calls[0]!;
    expect(url).toBe(URL_OK);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.body).toBe(bytes);
    const h = init.headers as Record<string, string>;
    expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(h["X-Declared-Type"]).toBe("image/png");
    expect(h["Content-Type"]).toBe("application/octet-stream");

    const inf = fakeService((hash) =>
      json({ verdict: "INFECTED", sha256: hash }),
    );
    expect(await port(inf.fetchFn).scan(bytes, "image/png")).toBe("INFECTED");
  });

  it("never says CLEAN for an answer about a different file, or any odd answer", async () => {
    const wrongHash = "0".repeat(64);
    const answers: Array<(h: string) => Response | "THROW"> = [
      () => json({ verdict: "CLEAN", sha256: wrongHash }),
      () => json({ verdict: "CLEAN" }),
      (h) => json({ verdict: "clean", sha256: h }),
      (h) => json({ verdict: "OK", sha256: h }),
      (h) => json({ verdict: "FAILED", sha256: h }),
      (h) => json({ verdict: true, sha256: h }),
      (h) => json({ verdict: "CLEAN", sha256: h.toUpperCase() }),
      () => json("[]"),
      () => json("null"),
      () => json("not json"),
      (h) => json({ verdict: "CLEAN", sha256: h }, 202),
      (h) => json({ verdict: "CLEAN", sha256: h }, 500),
      (h) => json({ verdict: "CLEAN", sha256: h }, 200, "text/plain"),
      (h) => json({ verdict: "CLEAN", sha256: h, pad: "x".repeat(600) }),
      () => "THROW",
    ];
    for (const a of answers) {
      const svc = fakeService(a);
      await expect(port(svc.fetchFn).scan(bytes, "image/png")).rejects.toThrow(
        "scanner unavailable",
      );
    }
  });

  it("times out instead of waiting forever, and makes exactly one attempt", async () => {
    let calls = 0;
    const hang = ((_u: string, init: RequestInit) => {
      calls++;
      return new Promise((_res, rej) =>
        init.signal!.addEventListener("abort", () => rej(new Error("aborted"))),
      );
    }) as unknown as typeof fetch;
    const p = port(hang, { timeoutMs: "1000" });
    const t0 = Date.now();
    await expect(p.scan(bytes, "image/png")).rejects.toThrow(
      "scanner unavailable",
    );
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls).toBe(1);
  }, 10_000);

  it("errors never contain the token, the URL or the service's words", async () => {
    const svc = fakeService(() =>
      json({ error: `secret-detail ${TOKEN} ${URL_OK}` }, 500),
    );
    const err = await port(svc.fetchFn)
      .scan(bytes, "image/png")
      .catch((e: Error) => e);
    expect(String((err as Error).message)).toBe("scanner unavailable");
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });
});

describe("with uploads", () => {
  it("a real adapter promotes a file to CLEAN, records an outage as FAILED and rejects INFECTED", async () => {
    const db = memoryDb();
    await seedShared(db);
    const up = (fetchFn: typeof fetch, b = bytes) =>
      uploadAttachment(
        owner(db),
        { store: memoryObjectStore(), scanner: port(fetchFn) },
        { bytes: b, declaredMime: "image/png" },
      );

    const ok = await up(
      fakeService((h) => json({ verdict: "CLEAN", sha256: h })).fetchFn,
    );
    expect(ok.outcome.scanStatus).toBe("CLEAN");

    const down = await up(
      fakeService(() => "THROW").fetchFn,
      new Uint8Array([...bytes, 1]),
    );
    expect(down.outcome.scanStatus).toBe("FAILED");

    const mixedUp = await up(
      fakeService(() => json({ verdict: "CLEAN", sha256: "a".repeat(64) }))
        .fetchFn,
      new Uint8Array([...bytes, 2]),
    );
    expect(mixedUp.outcome.scanStatus).toBe("FAILED");

    await expect(
      up(
        fakeService((h) => json({ verdict: "INFECTED", sha256: h })).fetchFn,
        new Uint8Array([...bytes, 3]),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});
