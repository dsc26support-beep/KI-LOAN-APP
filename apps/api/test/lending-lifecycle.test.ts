import { afterAll, beforeAll, describe, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import {
  seedShared,
  lifecycleScenario,
} from "../../../tests/helpers/lending-fixtures";

describe("T32 lifecycle on SQLite", () => {
  it("registration-less lifecycle: apply -> approve -> agree -> fund -> claim -> verify -> receipts", async () => {
    const db = memoryDb();
    await seedShared(db);
    await lifecycleScenario(db, "1");
  });
});

describe("T32 lifecycle on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("same lifecycle, same numbers, on D1", async () => {
    await lifecycleScenario(ctx.db, "1");
  }, 120_000);
});
