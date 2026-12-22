import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { realD1 } from "../helpers/d1-db";
import { rateLimitHit } from "../../apps/api/src/ratelimit";
import { createSession, verifySession } from "../../apps/api/src/sessions";

// Probes the real workerd runtime (the one Cloudflare Workers uses) rather than Node.
let mf: Miniflare;
beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: `export default { async fetch(req) {
      const it = Number(new URL(req.url).searchParams.get("it"));
      try {
        const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("pw"), "PBKDF2", false, ["deriveBits"]);
        const t = Date.now();
        await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(16), iterations: it }, k, 256);
        return Response.json({ ok: true, ms: Date.now() - t });
      } catch (e) { return Response.json({ ok: false, error: String(e) }); }
    } }`,
  });
});
afterAll(async () => mf?.dispose());

describe("workerd runtime probes", () => {
  it("PBKDF2-SHA256 iteration limits (informs DEFAULT_PBKDF2_ITERATIONS)", async () => {
    const probe = async (it: number) =>
      (await (await mf.dispatchFetch(`http://x/?it=${it}`)).json()) as {
        ok: boolean;
        ms?: number;
        error?: string;
      };
    const r100k = await probe(100_000);
    const r600k = await probe(600_000);
    console.log(
      "PBKDF2 100k:",
      JSON.stringify(r100k),
      "600k:",
      JSON.stringify(r600k),
    );
    expect(r100k.ok).toBe(true); // the default we ship must work
  });
});

describe("real D1: rate limiter and sessions", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await ctx.db.run(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('b1','BORROWER','+6865550001','x','t','t')",
    );
  }, 60_000);
  afterAll(async () => ctx?.dispose());

  it("UPSERT ... RETURNING counts correctly and blocks past the limit", async () => {
    const t = Date.parse("2026-12-17T01:00:00Z");
    const r = [];
    for (let i = 0; i < 4; i++)
      r.push(await rateLimitHit(ctx.db, "k", 3, 60, t));
    expect(r).toEqual([true, true, true, false]);
  });
  it("concurrent hits cannot all slip under the limit", async () => {
    const t = Date.parse("2026-12-17T02:00:00Z");
    const r = await Promise.all(
      Array.from({ length: 10 }, () => rateLimitHit(ctx.db, "burst", 3, 60, t)),
    );
    expect(r.filter(Boolean)).toHaveLength(3);
  });
  it("session create/verify/expiry works on D1", async () => {
    const pepper = "p".repeat(40);
    const now = "2026-12-17T01:00:00.000Z";
    const s = await createSession(ctx.db, {
      userId: "b1",
      pepper,
      now,
      mfaVerified: true,
    });
    expect(await verifySession(ctx.db, s.token, pepper, now)).toMatchObject({
      role: "BORROWER",
    });
    expect(
      await verifySession(ctx.db, s.token, pepper, "2026-12-17T03:00:00.000Z"),
    ).toBeNull();
  });
});
