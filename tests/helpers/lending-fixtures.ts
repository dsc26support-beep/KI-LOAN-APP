/* Shared fixtures for the lending tests (all data is synthetic). Split out of the former lending.test.ts. */
import { expect } from "vitest";
import type { Db } from "../../apps/api/src/db";
import type { SmsPort } from "../../apps/api/src/auth";
import type { FileDeps } from "../../apps/api/src/attachments";
import { verifyAuditChain } from "../../apps/api/src/audit";
import { TRIAL_BALANCE_SQL } from "../../apps/api/src/lending/ledger";
import { loadLedgerState } from "../../apps/api/src/lending/load";
import {
  Ctx,
  acceptAgreementDigital,
  approveApplication,
  createAgreement,
  createTranche,
  getReceipt,
  recordDirectPayment,
  startAgreementAcceptance,
  submitApplication,
  submitPaymentClaim,
  verifyPaymentClaim,
  verifyTranche,
} from "../../apps/api/src/lending/commands";
import { requestClaimCorrection } from "../../apps/api/src/lending/claims";
import {
  createSchedule,
  getSchedule,
} from "../../apps/api/src/lending/schedules";
import { chargeFee, defineFee } from "../../apps/api/src/lending/fees";
import { refundExcess } from "../../apps/api/src/lending/settlement";
import {
  declareDefault,
  recordRecovery,
  writeOffLoan,
} from "../../apps/api/src/lending/default";
import { createApp } from "../../apps/api/src/app";
import { createSession, csrfTokenFor } from "../../apps/api/src/sessions";

export const PEPPER = "p".repeat(40);
export const NOW = "2026-12-17T01:00:00.000Z"; // 2026-12-17 in Pacific/Tarawa (UTC+12)
export const DEMO = { appEnv: "demo", liveLendingEnabled: false };
export const PROD = { appEnv: "production", liveLendingEnabled: false };
export let seq = 0;
export const key = () => `k${++seq}`;

export const owner = (db: Db, env: Ctx["env"] = DEMO): Ctx => ({
  db,
  actor: { userId: "owner", role: "OWNER" },
  env,
  now: NOW,
  idempotencyKey: key(),
});
export const borrower = (db: Db, n: string, env: Ctx["env"] = DEMO): Ctx => ({
  db,
  actor: { userId: `u${n}`, role: "BORROWER" },
  env,
  now: NOW,
  idempotencyKey: key(),
});
export const code: { last?: string } = {};
export const sms: SmsPort = {
  async sendAuthCode(_p, c) {
    code.last = c;
  },
};

export async function seedShared(db: Db) {
  await db.run(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('owner','OWNER','owner@example.test','x','t','t')",
  );
  await db.run(
    "INSERT INTO financial_accounts(id,label,account_type,ledger_account_id,created_at) VALUES ('fa1','Test mobile wallet','MOBILE','acc-1000','t')",
  );
  await db.run(
    "INSERT INTO products(id,code,name,status,created_at) VALUES ('p1','SYN','Synthetic fixture','ACTIVE','t'),('p2','REAL','Unreviewed real product','ACTIVE','t')",
  );
  await db.run(
    "INSERT INTO product_versions(id,product_id,version,synthetic,duration_unit,min_cents,max_cents,effective_date,created_at) VALUES ('pv1','p1',1,1,'FORTNIGHT',10000,500000,'2026-12-01','t')",
  );
  await db.run(
    "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,end_fortnight,rate_bps) VALUES ('rb1','pv1',1,1,2,1250),('rb2','pv1',2,3,NULL,500)",
  );
  // a REAL (non-synthetic) product version with no compliance review, never active
  await db.run(
    "INSERT INTO product_versions(id,product_id,version,synthetic,duration_unit,min_cents,max_cents,effective_date,created_at) VALUES ('pv-real','p2',1,0,'FORTNIGHT',10000,500000,'2026-12-01','t')",
  );
  await db.run(
    "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,end_fortnight,rate_bps) VALUES ('rb3','pv-real',1,1,NULL,100)",
  );
}

export async function seedBorrower(
  db: Db,
  n: string,
  dob = "1990-01-01",
  verified = true,
) {
  await db.run(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    [`u${n}`, "BORROWER", `+686555${n.padStart(4, "0")}`, "x", "t", "t"],
  );
  await db.run(
    "INSERT INTO borrowers(id,public_id,user_id,full_name,date_of_birth,phone_normalized,verification_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    [
      `b${n}`,
      `BRW-${n}`,
      `u${n}`,
      "Fake Person",
      dob,
      `+686555${n.padStart(4, "0")}`,
      verified ? "VERIFIED" : "UNVERIFIED",
      "t",
      "t",
    ],
  );
}
export async function seedApp(
  db: Db,
  n: string,
  cents = 100_000,
  status = "DRAFT",
  pv = "pv1",
  id = `app${n}`,
) {
  await db.run(
    "INSERT INTO applications(id,borrower_id,product_version_id,requested_cents,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    [id, `b${n}`, pv, cents, status, "t", "t"],
  );
  return id;
}
export let attSeq = 0;
export async function seedAttachment(db: Db, uploader: string, scan = "CLEAN") {
  const id = `att${++attSeq}`;
  await db.run(
    "INSERT INTO attachments(id,object_key,sha256,mime,size_bytes,scan_status,uploader_id,created_at) VALUES (?,?,?,?,?,?,?,?)",
    [id, `obj-${id}`, "a".repeat(64), "image/png", 1000, scan, uploader, "t"],
  );
  return id;
}

/** application -> approval -> agreement -> OTP acceptance -> funded loan. Returns ids. */
export async function fundedLoan(
  db: Db,
  n: string,
  cap = 100_000,
  transferDate = "2026-12-03",
  firstDisbursed = cap,
) {
  await seedBorrower(db, n);
  const app = await seedApp(db, n, cap);
  await submitApplication(borrower(db, n), {
    applicationId: app,
    expectedVersion: 1,
  });
  const { outcome: ap } = await approveApplication(owner(db), {
    applicationId: app,
    approvedCents: cap,
    expectedVersion: 2,
    reason: "meets checklist",
  });
  const loanId = ap.loanId;
  const { outcome: ag } = await createAgreement(owner(db), { loanId });
  const { challengeId } = await startAgreementAcceptance(
    borrower(db, n),
    sms,
    PEPPER,
    { agreementId: ag.agreementId },
  );
  await acceptAgreementDigital(borrower(db, n), PEPPER, {
    agreementId: ag.agreementId,
    challengeId,
    code: code.last!,
  });
  const { outcome: tr } = await createTranche(owner(db), {
    loanId,
    approvedCents: firstDisbursed,
  });
  const ev = await seedAttachment(db, "owner");
  await verifyTranche(owner(db), {
    trancheId: tr.trancheId,
    disbursedCents: firstDisbursed,
    transferDate,
    provider: "MWALLET",
    reference: `OUT-${n}-1`,
    sourceAccountId: "fa1",
    evidenceId: ev,
  });
  return { loanId, trancheId: tr.trancheId, agreementId: ag.agreementId };
}

export const count = async (db: Db, sql: string, p: (string | number)[] = []) =>
  (await db.first<{ c: number }>(`SELECT COUNT(*) c FROM (${sql})`, p))!.c;
export const balanced = async (db: Db) => {
  const t = (await db.first<{ debits: number; credits: number }>(
    TRIAL_BALANCE_SQL,
  ))!;
  expect(t.debits).toBe(t.credits);
  return t;
};

/** Claim -> verify path used by the lifecycle tests. Returns payment outcome. */
export async function claimAndVerify(
  db: Db,
  n: string,
  loanId: string,
  amount: number,
  date: string,
  ref: string,
) {
  const evidenceId = await seedAttachment(db, `u${n}`);
  const { outcome: cl } = await submitPaymentClaim(borrower(db, n), {
    loanId,
    amountCents: amount,
    transferDate: date,
    provider: "MWALLET",
    accountId: "fa1",
    reference: ref,
    evidenceId,
  });
  const row = (await db.first<{ row_version: number }>(
    "SELECT row_version FROM payment_claims WHERE id = ?",
    [cl.claimId],
  ))!;
  const v = await verifyPaymentClaim(owner(db), {
    claimId: cl.claimId,
    expectedVersion: row.row_version,
    verifiedAmountCents: amount,
    accountId: "fa1",
    receivedDate: date,
    reference: ref,
    method: "MOBILE_RECEIPT_AND_FUNDS_CHECK",
  });
  return { claimId: cl.claimId, ...v };
}

/** T32-style end-to-end lifecycle, shared by the SQLite and real-D1 runs. */
export async function lifecycleScenario(db: Db, n: string) {
  const { loanId, trancheId } = await fundedLoan(db, n);
  const st0 = await loadLedgerState(db, loanId);
  expect(st0.totalPrincipalCents).toBe(100_000);
  expect(
    await db.first<{ lifecycle_status: string; funding_status: string }>(
      "SELECT lifecycle_status, funding_status FROM loans WHERE id = ?",
      [loanId],
    ),
  ).toEqual({ lifecycle_status: "ACTIVE", funding_status: "FUNDED" });

  // 14 days at 1250 bps on 100,000 = 12,500 interest; 30,000 payment => 12,500 / 17,500
  const p1 = await claimAndVerify(db, n, loanId, 30_000, "2026-12-17", "RCV-1");
  expect(p1.outcome.split).toEqual({
    interestCents: 12_500,
    principalCents: 17_500,
    feeCents: 0,
    excessCents: 0,
  });
  expect(p1.outcome.accruedCents).toBe(12_500);
  const st1 = await loadLedgerState(db, loanId);
  expect(st1.totalPrincipalCents).toBe(82_500);
  expect(st1.interestDueCents).toBe(0);

  // same-day second payment accrues nothing more and goes straight to principal
  const p2 = await claimAndVerify(db, n, loanId, 1_000, "2026-12-17", "RCV-2");
  expect(p2.outcome.split).toEqual({
    interestCents: 0,
    principalCents: 1_000,
    feeCents: 0,
    excessCents: 0,
  });
  expect((await loadLedgerState(db, loanId)).totalPrincipalCents).toBe(81_500);

  // receipt: split equals payment, reference masked
  const rcp = (await getReceipt(
    db,
    { userId: `u${n}`, role: "BORROWER" },
    (p1.outcome as { paymentId: string }).paymentId,
  )) as {
    amountCents: number;
    referenceMasked: string;
    split: Record<string, number>;
    previous: { principalCents: number };
    current: { principalCents: number };
  };
  expect(Object.values(rcp.split).reduce((a, b) => a + b, 0)).toBe(
    rcp.amountCents,
  );
  expect(rcp.referenceMasked).toBe("****"); // a 4-character reference is fully masked
  expect([rcp.previous.principalCents, rcp.current.principalCents]).toEqual([
    100_000, 82_500,
  ]);

  // allocations sum to payments; trial balance holds; tranche balance == consolidated principal
  expect(
    await count(
      db,
      "SELECT p.id FROM payments p WHERE p.amount_cents <> (SELECT SUM(cents) FROM payment_allocations WHERE payment_id = p.id)",
    ),
  ).toBe(0);
  const tb = await balanced(db);
  expect(tb.debits).toBeGreaterThan(0);
  expect(
    (await db.first<{ s: number }>(
      "SELECT SUM(disbursed_cents) - COALESCE((SELECT SUM(cents) FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE pa.component='PRINCIPAL' AND p.status='VERIFIED' AND pa.tranche_id = ?),0) AS s FROM tranches WHERE id = ?",
      [trancheId, trancheId],
    ))!.s,
  ).toBe(81_500);
  expect((await verifyAuditChain(db)).ok).toBe(true);
  return { loanId };
}

export async function pay(db: Db, loanId: string, cents: number, ref: string) {
  const r = await recordDirectPayment(owner(db), {
    loanId,
    amountCents: cents,
    receivedDate: "2026-12-17",
    accountId: "fa1",
    provider: "MWALLET",
    reference: ref,
    method: "BANK_STATEMENT",
  });
  return (r.outcome as { paymentId: string }).paymentId;
}
export const loanVersion = async (db: Db, loanId: string) =>
  (await db.first<{ v: number }>(
    "SELECT row_version v FROM loans WHERE id = ?",
    [loanId],
  ))!.v;

export async function refund(
  db: Db,
  loanId: string,
  cents: number,
  ref: string,
  over: Partial<Parameters<typeof refundExcess>[1]> = {},
  ctx: Ctx = owner(db),
) {
  return refundExcess(ctx, {
    loanId,
    amountCents: cents,
    transferDate: "2026-12-17",
    accountId: "fa1",
    provider: "MWALLET",
    reference: ref,
    evidenceId: await seedAttachment(db, "owner"),
    ...over,
  });
}

export const FEE_CENTS = 1_000;
/** a fee must be defined BEFORE the agreement is created, because agreements disclose the fees in their frozen terms */
export async function feeLoan(db: Db, n = "1") {
  await defineFee(owner(db), {
    productVersionId: "pv1",
    feeType: "LATE_PAYMENT",
    amountCents: FEE_CENTS,
  });
  return fundedLoan(db, n);
}
export const charge = (
  db: Db,
  loanId: string,
  period = "2026-12-17",
  over: Partial<Parameters<typeof chargeFee>[1]> = {},
  ctx: Ctx = owner(db),
) =>
  chargeFee(ctx, {
    loanId,
    feeType: "LATE_PAYMENT",
    periodKey: period,
    reason: "missed due date",
    ...over,
  });
export const feesDue = async (db: Db, loanId: string) =>
  (await loadLedgerState(db, loanId)).feesDueCents;

export async function submitClaim(
  db: Db,
  n: string,
  loanId: string,
  cents: number,
  ref: string,
  extra: { priorClaimId?: string } = {},
) {
  const r = await submitPaymentClaim(borrower(db, n), {
    loanId,
    amountCents: cents,
    transferDate: "2026-12-17",
    provider: "MWALLET",
    accountId: "fa1",
    reference: ref,
    evidenceId: await seedAttachment(db, `u${n}`),
    ...extra,
  });
  return (r.outcome as { claimId: string }).claimId;
}
export const claimVer = async (db: Db, id: string) =>
  (await db.first<{ v: number }>(
    "SELECT row_version v FROM payment_claims WHERE id = ?",
    [id],
  ))!.v;
export const askFix = async (
  db: Db,
  id: string,
  over: Partial<Parameters<typeof requestClaimCorrection>[1]> = {},
  ctx: Ctx = owner(db),
) =>
  requestClaimCorrection(ctx, {
    claimId: id,
    expectedVersion: await claimVer(db, id),
    reason: "amount does not match the receipt",
    fields: ["amount"],
    ...over,
  });
export const owner_ = { userId: "owner", role: "OWNER" as const };

/* 2026-12-17 is a Thursday; the funded fixture loan was disbursed 2026-12-03, so the default first due date is 2026-12-17. */

export const at = (db: Db, iso: string, env: Ctx["env"] = DEMO): Ctx => ({
  ...owner(db, env),
  now: iso,
});
export const view = async (db: Db, loanId: string, asOf = "2026-12-17") =>
  (await getSchedule(db, owner_, loanId, asOf))!;
export const sched3 = (db: Db, loanId: string) =>
  createSchedule(owner(db), { loanId, kind: "EQUAL_PRINCIPAL", count: 3 });

export const OD = "2027-01-05T01:00:00.000Z";
export const WRITTEN_OFF_TOTAL = 108_500; // 100,000 principal + 7,500 interest + 1,000 fee

export const decl = async (
  db: Db,
  loanId: string,
  over: Partial<Parameters<typeof declareDefault>[1]> = {},
  ctx: Ctx = owner(db),
) =>
  declareDefault(ctx, {
    loanId,
    expectedVersion: await loanVersion(db, loanId),
    basis: "OWNER_DETERMINATION",
    reason: "borrower uncontactable for ninety days",
    ...over,
  });
export const writeOff = async (
  db: Db,
  loanId: string,
  ctx: Ctx = owner(db),
  reason = "uncollectable after recovery attempts",
) =>
  writeOffLoan(ctx, {
    loanId,
    expectedVersion: await loanVersion(db, loanId),
    reason,
  });
export const recover = async (
  db: Db,
  loanId: string,
  cents: number,
  ref: string,
  over: Partial<Parameters<typeof recordRecovery>[1]> = {},
  ctx: Ctx = owner(db),
) =>
  recordRecovery(ctx, {
    loanId,
    amountCents: cents,
    receivedDate: "2026-12-17",
    accountId: "fa1",
    provider: "MWALLET",
    reference: ref,
    evidenceId: await seedAttachment(db, "owner"),
    ...over,
  });
export const acctBal = async (db: Db, acct: string) =>
  (await db.first<{ n: number }>(
    "SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) n FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE l.account_id = ? AND j.status = 'POSTED'",
    [acct],
  ))!.n;
export const loanRow = (db: Db, loanId: string) =>
  db.first<{ l: string; c: string; k: string }>(
    "SELECT lifecycle_status l, credit_status c, closure_status k FROM loans WHERE id = ?",
    [loanId],
  );
/** funded loan with a partial payment (7,500 interest still due), one fee charged, and a 3-instalment schedule */
export async function defaultable(db: Db, n = "1") {
  const { loanId } = await feeLoan(db, n);
  await pay(db, loanId, 5_000, `DW-${n}`);
  await charge(db, loanId);
  return loanId;
}

export const ORIGIN = "https://app.example.test";
export const KEYRING = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
export let httpSeq = 0;

export function mkApp(
  db: Db,
  env: Ctx["env"] | null = DEMO,
  withSms = false,
  files?: FileDeps,
) {
  const clock = { now: NOW };
  const app = createApp({
    appOrigin: ORIGIN,
    env: env ?? undefined,
    files,
    auth: {
      db,
      sms: withSms ? sms : null,
      pepper: PEPPER,
      keyring: KEYRING,
      now: () => clock.now,
    },
  });
  return { app, clock };
}
export async function sessionFor(db: Db, userId: string, mfa = true) {
  const s = await createSession(db, {
    userId,
    pepper: PEPPER,
    now: NOW,
    mfaVerified: mfa,
  });
  return {
    cookie: `__Host-session=${s.token}`,
    csrf: await csrfTokenFor(s.token, PEPPER),
  };
}
export type Sess = Awaited<ReturnType<typeof sessionFor>>;
export async function call(
  app: (r: Request) => Promise<Response>,
  sess: Sess | null,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  o: {
    key?: string | null;
    csrf?: boolean;
    origin?: string;
    raw?: string;
  } = {},
) {
  const headers: Record<string, string> = { origin: o.origin ?? ORIGIN };
  if (sess) headers.cookie = sess.cookie;
  if (sess && o.csrf !== false) headers["x-csrf-token"] = sess.csrf;
  if (method === "POST") {
    headers["content-type"] = "application/json";
    if (o.key !== null)
      headers["idempotency-key"] = o.key ?? `http-key-${++httpSeq}-abcd`;
  }
  const res = await app(
    new Request(`https://api.example.test/api/v1${path}`, {
      method,
      headers,
      body:
        method === "POST" ? (o.raw ?? JSON.stringify(body ?? {})) : undefined,
    }),
  );
  const json = (await res.json()) as {
    data?: unknown;
    error?: { code: string; fieldErrors?: Record<string, string> };
  };
  return {
    status: res.status,
    data: json.data as any,
    error: json.error,
    headers: res.headers,
  };
}
export const payBody = (cents: number, ref: string) => ({
  amountCents: cents,
  receivedDate: "2026-12-17",
  accountId: "fa1",
  provider: "MWALLET",
  reference: ref,
  method: "BANK_STATEMENT",
});
