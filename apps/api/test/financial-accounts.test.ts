import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realD1 } from "../../../tests/helpers/d1-db";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import {
  call,
  mkApp,
  owner,
  seedBorrower,
  seedShared,
  sessionFor,
} from "../../../tests/helpers/lending-fixtures";
import {
  closeFinancialAccount,
  createFinancialAccount,
  listFinancialAccounts,
  updateFinancialAccount,
} from "../src/accounting/accounts";
import { importBankStatement } from "../src/accounting/bank";
import { recordBusinessEntry } from "../src/accounting/business";
import { verifyAuditChain } from "../src/audit";
import type { Db } from "../src/db";

const fresh = async () => {
  const db = memoryDb();
  await seedShared(db);
  return db;
};
const create = (db: Db, label = "BOK current", type = "BANK", m?: string) =>
  createFinancialAccount(owner(db), {
    label,
    accountType: type,
    maskedIdentifier: m,
  });
const capital = (db: Db, accountId: string, cents = 10_000) =>
  recordBusinessEntry(owner(db), {
    kind: "CAPITAL_IN",
    amountCents: cents,
    entryDate: "2026-12-10",
    accountId,
    description: "Capital",
  });
const closeIt = (
  db: Db,
  accountId: string,
  reason = "account no longer used",
) => closeFinancialAccount(owner(db), { accountId, reason });

describe("creating accounts", () => {
  it("creates an account with its own ledger account and uses it for postings", async () => {
    const db = await fresh();
    const r = await create(db, "BOK current", "BANK", "****1234");
    const id = (r.outcome as { accountId: string }).accountId;
    expect((r.outcome as { ledgerCode: string }).ledgerCode).toBe("1001");
    const second = await create(db, "M-Money wallet", "MOBILE");
    expect((second.outcome as { ledgerCode: string }).ledgerCode).toBe("1002");

    await capital(db, id, 25_000);
    const list = (await listFinancialAccounts(db)).accounts;
    const a = list.find((x) => x.id === id)!;
    expect(a).toMatchObject({
      label: "BOK current",
      accountType: "BANK",
      maskedIdentifier: "****1234",
      ledgerCode: "1001",
      status: "ACTIVE",
      balanceCents: 25_000,
      sharedLedgerAccount: false,
    });
    // the legacy fixture account shares nothing, the new one is independent
    expect(list.find((x) => x.id === "fa1")!.balanceCents).toBe(0);
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("validates input", async () => {
    const db = await fresh();
    for (const bad of [
      { label: "", accountType: "BANK" },
      { label: "x".repeat(61), accountType: "BANK" },
      { label: "Ok", accountType: "CASH" },
      { label: "Ok", accountType: "BANK", maskedIdentifier: "123456789" },
      { label: "Ok", accountType: "BANK", maskedIdentifier: "ab\u0000cd" },
    ])
      await expect(
        createFinancialAccount(owner(db), bad as never),
      ).rejects.toMatchObject({ status: 422 });
    expect(
      (await db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM financial_accounts",
      ))!.n,
    ).toBe(1); // only the fixture
  });

  it("refuses a duplicate active name, ignoring case, but allows it once closed", async () => {
    const db = await fresh();
    const a = (await create(db, "Savings")).outcome as { accountId: string };
    await expect(create(db, "SAVINGS")).rejects.toMatchObject({
      code: "DUPLICATE_LABEL",
    });
    await closeIt(db, a.accountId);
    await expect(create(db, "Savings")).resolves.toBeTruthy();
  });

  it("caps the number of active accounts", async () => {
    const db = await fresh();
    for (let n = 0; n < 19; n++) await create(db, `Account ${n}`);
    await expect(create(db, "One too many")).rejects.toMatchObject({
      code: "TOO_MANY_ACCOUNTS",
    });
  });

  it("is idempotent under the same key and rejects a different payload", async () => {
    const db = await fresh();
    const c = owner(db);
    const a = await createFinancialAccount(c, {
      label: "A",
      accountType: "BANK",
    });
    const again = await createFinancialAccount(c, {
      label: "A",
      accountType: "BANK",
    });
    expect(again.outcome).toEqual(a.outcome);
    await expect(
      createFinancialAccount(c, { label: "B", accountType: "BANK" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await db.first<{ n: number }>(
        "SELECT COUNT(*) AS n FROM financial_accounts WHERE label = 'A'",
      ))!.n,
    ).toBe(1);
  });
});

describe("renaming", () => {
  it("renames the account and its ledger account, never the legacy shared one", async () => {
    const db = await fresh();
    const id = ((await create(db, "Old name")).outcome as { accountId: string })
      .accountId;
    await updateFinancialAccount(owner(db), {
      accountId: id,
      label: "New name",
      maskedIdentifier: "ending 9876",
    });
    const a = (await listFinancialAccounts(db)).accounts.find(
      (x) => x.id === id,
    )!;
    expect(a.label).toBe("New name");
    expect(a.maskedIdentifier).toBe("ending 9876");
    expect(
      (await db.first<{ name: string }>(
        "SELECT name FROM chart_accounts WHERE code = '1001'",
      ))!.name,
    ).toBe("New name");

    await updateFinancialAccount(owner(db), {
      accountId: "fa1",
      label: "Renamed wallet",
    });
    expect(
      (await db.first<{ name: string }>(
        "SELECT name FROM chart_accounts WHERE code = '1000'",
      ))!.name,
    ).toBe("Bank and mobile accounts");
  });

  it("refuses empty changes, a taken name, a long digit run and unknown or closed accounts", async () => {
    const db = await fresh();
    const a = ((await create(db, "A")).outcome as { accountId: string })
      .accountId;
    await create(db, "B");
    const up = (i: object) =>
      updateFinancialAccount(owner(db), { accountId: a, ...i });
    await expect(up({})).rejects.toMatchObject({ status: 422 });
    await expect(up({ label: "b" })).rejects.toMatchObject({
      code: "DUPLICATE_LABEL",
    });
    await expect(up({ maskedIdentifier: "1234567" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      updateFinancialAccount(owner(db), { accountId: "nope", label: "X" }),
    ).rejects.toMatchObject({ status: 404 });
    await closeIt(db, a);
    await expect(up({ label: "C" })).rejects.toMatchObject({ status: 404 });
  });

  it("clears the masked identifier with null", async () => {
    const db = await fresh();
    const a = (
      (await create(db, "A", "BANK", "x1234")).outcome as { accountId: string }
    ).accountId;
    await updateFinancialAccount(owner(db), {
      accountId: a,
      maskedIdentifier: null,
    });
    expect(
      (await listFinancialAccounts(db)).accounts.find((x) => x.id === a)!
        .maskedIdentifier,
    ).toBeNull();
  });
});

describe("closing", () => {
  it("closes an empty account, keeps it final and refuses new postings to it", async () => {
    const db = await fresh();
    const id = ((await create(db)).outcome as { accountId: string }).accountId;
    await expect(closeIt(db, id, "short")).rejects.toMatchObject({
      status: 422,
    });
    await closeIt(db, id);
    const a = (await listFinancialAccounts(db)).accounts.find(
      (x) => x.id === id,
    )!;
    expect(a).toMatchObject({
      status: "CLOSED",
      closeReason: "account no longer used",
    });
    expect(a.closedAt).toBeTruthy();
    await expect(closeIt(db, id)).rejects.toMatchObject({
      code: "ALREADY_CLOSED",
    });
    await expect(capital(db, id)).rejects.toMatchObject({ status: 422 });
    await expect(closeIt(db, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(
      db.run("UPDATE financial_accounts SET status = 'ACTIVE' WHERE id = ?", [
        id,
      ]),
    ).rejects.toThrow(/final/);
  });

  it("refuses to close while money is in the account, and allows it once the balance is zero", async () => {
    const db = await fresh();
    const id = ((await create(db)).outcome as { accountId: string }).accountId;
    await capital(db, id, 5_000);
    await expect(closeIt(db, id)).rejects.toMatchObject({
      code: "BALANCE_NOT_ZERO",
      fieldErrors: { balanceCents: "5000" },
    });
    await recordBusinessEntry(owner(db), {
      kind: "DRAWING",
      amountCents: 5_000,
      entryDate: "2026-12-11",
      accountId: id,
      description: "Emptied",
    });
    await expect(closeIt(db, id)).resolves.toBeTruthy();
  });

  it("refuses to close while a bank statement is still open", async () => {
    const db = await fresh();
    const id = ((await create(db)).outcome as { accountId: string }).accountId;
    await importBankStatement(owner(db), {
      accountId: id,
      periodStart: "2026-12-01",
      periodEnd: "2026-12-17",
      openingCents: 0,
      closingCents: 100,
      lines: [
        { date: "2026-12-02", description: "Interest", amountCents: 100 },
      ],
    });
    await expect(closeIt(db, id)).rejects.toMatchObject({
      code: "STATEMENT_OPEN",
    });
  });

  it("the database itself refuses what the command layer refuses", async () => {
    const db = await fresh();
    const id = ((await create(db)).outcome as { accountId: string }).accountId;
    await capital(db, id, 5_000);
    const close = (
      extra = ", closed_at='t', closed_by='owner', close_reason='r'",
    ) =>
      db.run(
        `UPDATE financial_accounts SET status='CLOSED'${extra} WHERE id = ?`,
        [id],
      );
    await expect(close()).rejects.toThrow(/balance is not zero/);
    // an empty account still needs a time, a user and a reason
    const empty = (
      (await create(db, "Empty one")).outcome as { accountId: string }
    ).accountId;
    await expect(
      db.run("UPDATE financial_accounts SET status='CLOSED' WHERE id = ?", [
        empty,
      ]),
    ).rejects.toThrow(/time, a user and a reason/);
    await expect(
      db.run("DELETE FROM financial_accounts WHERE id = ?", [id]),
    ).rejects.toThrow(/never deleted/);
    await expect(
      db.run(
        "UPDATE financial_accounts SET ledger_account_id='acc-1000' WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.run(
        "UPDATE financial_accounts SET account_type='MOBILE' WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.run(
        "UPDATE financial_accounts SET masked_identifier='123456' WHERE id = ?",
        [id],
      ),
    ).rejects.toThrow(/four digits/);
    await expect(
      db.run(
        "INSERT INTO financial_accounts(id,label,account_type,ledger_account_id,created_at) VALUES ('x','Bad','BANK','acc-4000','t')",
      ),
    ).rejects.toThrow(/asset ledger account/);
  });

  it("two accounts sharing a ledger account can close without a balance check on the shared total", async () => {
    const db = await fresh();
    await db.run(
      "INSERT INTO financial_accounts(id,label,account_type,ledger_account_id,created_at) VALUES ('fa2','Second wallet','MOBILE','acc-1000','t')",
    );
    await capital(db, "fa1", 5_000);
    const list = (await listFinancialAccounts(db)).accounts;
    expect(list.find((x) => x.id === "fa1")).toMatchObject({
      sharedLedgerAccount: true,
      balanceCents: null,
    });
    await expect(closeIt(db, "fa2")).resolves.toBeTruthy();
  });
});

describe("HTTP routes", () => {
  it("are owner only, need step-up, CSRF and an Idempotency-Key, and work end to end", async () => {
    const db = await fresh();
    const { app } = mkApp(db);
    const o = await sessionFor(db, "owner");
    const post = (p: string, body: object, opt = {}) =>
      call(app, o, "POST", p, body, opt);

    expect(
      (
        await post(
          "/financial-accounts",
          { label: "A", accountType: "BANK" },
          { key: null },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await post(
          "/financial-accounts",
          { label: "A", accountType: "BANK" },
          { csrf: false },
        )
      ).status,
    ).toBe(403);
    const stale = await sessionFor(db, "owner", false);
    expect(
      (
        await call(app, stale, "POST", "/financial-accounts", {
          label: "A",
          accountType: "BANK",
        })
      ).status,
    ).toBe(403);

    const made = await post("/financial-accounts", {
      label: "A",
      accountType: "BANK",
      maskedIdentifier: "****0042",
    });
    expect(made.status).toBe(200);
    const id = made.data.accountId as string;
    expect(
      (await post("/financial-accounts", { label: "A2", accountType: "CASH" }))
        .status,
    ).toBe(422);
    expect(
      (await post(`/financial-accounts/${id}`, { label: "A renamed" })).status,
    ).toBe(200);
    expect(
      (await call(app, o, "GET", "/financial-accounts")).data.accounts.map(
        (a: { label: string }) => a.label,
      ),
    ).toContain("A renamed");
    expect(
      (await post(`/financial-accounts/${id}/close`, { reason: "x" })).status,
    ).toBe(422);
    expect(
      (
        await post(`/financial-accounts/${id}/close`, {
          reason: "closing this account",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(`/financial-accounts/${id}/close`, {
          reason: "closing this account",
        })
      ).status,
    ).toBe(409);

    await seedBorrower(db, "1");
    const b = await sessionFor(db, "u1");
    for (const [m, p] of [
      ["GET", "/financial-accounts"],
      ["POST", "/financial-accounts"],
      ["POST", `/financial-accounts/${id}`],
      ["POST", `/financial-accounts/${id}/close`],
    ] as const) {
      expect((await call(app, b, m, p, {})).status).toBe(403);
      expect((await call(app, null, m, p, {})).status).toBe(401);
    }
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });
});

describe("on local D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
    await seedShared(ctx.db);
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("creates, renames and closes against the real D1 binding", async () => {
    const db = ctx.db;
    const id = (
      (await create(db, "D1 account")).outcome as { accountId: string }
    ).accountId;
    await updateFinancialAccount(owner(db), {
      accountId: id,
      label: "D1 renamed",
    });
    await closeIt(db, id);
    const a = (await listFinancialAccounts(db)).accounts.find(
      (x) => x.id === id,
    )!;
    expect(a).toMatchObject({ label: "D1 renamed", status: "CLOSED" });
  }, 120_000);
});
