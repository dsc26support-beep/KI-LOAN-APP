/*
 * Fake data for a demo copy. Everything goes through the real commands, so the books, receipts and audit record are genuine products
 * of the system; only the people, amounts and dates are invented. Never run this against a database that holds real records: it
 * refuses if any user already exists.
 *
 * The rates and the late fee are the UNVERIFIED candidate figures, attached to a product marked synthetic=1. The release gate accepts
 * synthetic products only where APP_ENV is demo or test, never in staging or production.
 */
import { randomBytes } from "node:crypto";
import type { FileDeps } from "../apps/api/src/attachments";
import {
  memoryObjectStore,
  uploadAttachment,
} from "../apps/api/src/attachments";
import type { AuthDeps, SmsPort } from "../apps/api/src/auth";
import {
  bootstrapOwner,
  confirmOwnerEnrolment,
} from "../apps/api/src/bootstrap";
import type { Db } from "../apps/api/src/db";
import type { Keyring } from "../apps/api/src/encryption";
import { createFinancialAccount } from "../apps/api/src/accounting/accounts";
import {
  autoMatchStatement,
  importBankStatement,
} from "../apps/api/src/accounting/bank";
import { recordBusinessEntry } from "../apps/api/src/accounting/business";
import { saveBusiness } from "../apps/api/src/profile";
import { createDraftApplication } from "../apps/api/src/lending/applications";
import { requestClaimCorrection } from "../apps/api/src/lending/claims";
import {
  Ctx,
  acceptAgreementDigital,
  approveApplication,
  createAgreement,
  createTranche,
  recordDirectPayment,
  startAgreementAcceptance,
  submitApplication,
  submitPaymentClaim,
  tarawaDate,
  verifyPaymentClaim,
  verifyTranche,
} from "../apps/api/src/lending/commands";
import { defineFee } from "../apps/api/src/lending/fees";
import { setBorrowerVerification } from "../apps/api/src/lending/portal";
import { createSchedule } from "../apps/api/src/lending/schedules";
import { closeLoan, quoteSettlement } from "../apps/api/src/lending/settlement";
import { registerStart, registerVerify } from "../apps/api/src/registration";
import { totpAt } from "../apps/api/src/totp";

export interface DemoCredentials {
  owner: {
    email: string;
    password: string;
    totpSecret: string;
    otpauthUri: string;
    recoveryCodes: string[];
  };
  borrowers: { name: string; phone: string; password: string; shows: string }[];
}

const ENV = { appEnv: "demo", liveLendingEnabled: false };
const DAY = 86_400_000;
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/** A one-time password, e.g. "Reef-7KQ2-X9MD-4TRB". Generated, never written in the source. */
export const oneTimePassword = () => {
  const set = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const c = [...randomBytes(12)].map((b) => set[b % set.length]).join("");
  return `Reef-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
};

export async function seedDemo(i: {
  db: Db;
  pepper: string;
  keyring: Keyring;
  files?: FileDeps;
  today?: Date;
}): Promise<DemoCredentials> {
  const { db } = i;
  if (await db.first("SELECT 1 AS x FROM users LIMIT 1"))
    throw new Error("this database already has users; demo data was not added");
  const base = (i.today ?? new Date()).getTime();
  const files = i.files ?? {
    store: memoryObjectStore(),
    scanner: { scan: async () => "CLEAN" as const },
  };
  let now = "";
  const at = (daysAgo: number, hour = 0) => {
    // 22:00 UTC is 10:00 the next morning in Tarawa; stay safely before "now" when daysAgo is 0
    now = new Date(
      base - daysAgo * DAY - (daysAgo ? 0 : 3_600_000) + hour * 60_000,
    ).toISOString();
    return tarawaDate(now);
  };
  let lastCode = "";
  const sms: SmsPort = {
    async sendAuthCode(_to, code) {
      lastCode = code;
    },
  };
  const auth: AuthDeps = {
    db,
    sms,
    pepper: i.pepper,
    keyring: i.keyring,
    now: () => now,
  };
  let n = 0;
  const ctx = (userId: string, role: "OWNER" | "BORROWER"): Ctx => ({
    db,
    actor: { userId, role },
    env: ENV,
    now,
    idempotencyKey: `demo-seed-${++n}`,
  });
  let ownerId = "";
  const owner = () => ctx(ownerId, "OWNER");
  const evidence = async (who?: string) => {
    // each picture differs, as real receipts do; identical bytes are treated as the same file
    const bytes = new Uint8Array([...PNG, ...randomBytes(12)]);
    const r = await uploadAttachment(
      who ? ctx(who, "BORROWER") : owner(),
      files,
      { bytes, declaredMime: "image/png" },
      { borrower: !!who },
    );
    return r.outcome.attachmentId;
  };

  /* ---- the owner, two accounts, and the money the business started with */
  at(80);
  const email = "owner@demo.invalid";
  const password = oneTimePassword();
  const boot = await bootstrapOwner(auth, { identifier: email, password });
  ownerId = boot.userId;
  const { recoveryCodes } = await confirmOwnerEnrolment(auth, {
    identifier: email,
    password,
    totp: await totpAt(boot.totpSecret, Date.parse(now) / 1000),
    ip: "seed",
  });
  await saveBusiness(owner(), {
    name: "Sample Lending",
    colour: "#0b4b57",
    phone: "+686 0000 0000",
    address: "Example Road, South Tarawa",
    hours: "Monday to Friday, 9 am to 4 pm",
    payHow:
      "Sample wallet or bank, account ending 0001.\nWrite your loan number as the reference.",
    expectedVersion: 0,
  });
  const bank = (
    await createFinancialAccount(owner(), {
      label: "Demo bank account",
      accountType: "BANK",
      maskedIdentifier: "****0001",
    })
  ).outcome.accountId;
  const wallet = (
    await createFinancialAccount(owner(), {
      label: "Demo mobile wallet",
      accountType: "MOBILE",
      maskedIdentifier: "****0002",
    })
  ).outcome.accountId;
  await recordBusinessEntry(owner(), {
    kind: "CAPITAL_IN",
    amountCents: 600_000,
    entryDate: tarawaDate(now),
    accountId: bank,
    description: "Starting money",
  });
  await recordBusinessEntry(owner(), {
    kind: "CAPITAL_IN",
    amountCents: 100_000,
    entryDate: tarawaDate(now),
    accountId: wallet,
    description: "Wallet float",
  });

  await db.run(
    "INSERT INTO products(id,code,name,status,created_at) VALUES ('demo-p','DEMO','Sample short loan','ACTIVE',?)",
    [now],
  );
  await db.run(
    "INSERT INTO product_versions(id,product_id,version,synthetic,duration_unit,min_cents,max_cents,effective_date,created_at) VALUES ('demo-pv','demo-p',1,1,'FORTNIGHT',10000,300000,?,?)",
    [tarawaDate(now), now],
  );
  await db.run(
    "INSERT INTO rate_bands(id,product_version_id,ordinal,start_fortnight,end_fortnight,rate_bps) VALUES ('demo-rb1','demo-pv',1,1,2,1250),('demo-rb2','demo-pv',2,3,NULL,500)",
  );
  await defineFee(owner(), {
    productVersionId: "demo-pv",
    feeType: "LATE_PAYMENT",
    amountCents: 1_000,
  });
  await defineFee(owner(), {
    productVersionId: "demo-pv",
    feeType: "ADMIN",
    amountCents: 1_000,
  });

  /* ---- people */
  const people: DemoCredentials["borrowers"] = [];
  const join = async (
    daysAgo: number,
    name: string,
    dob: string,
    phone: string,
    shows: string,
    verify = true,
  ) => {
    at(daysAgo);
    const pw = oneTimePassword();
    const { registrationId } = await registerStart(auth, {
      phone,
      password: pw,
      fullName: name,
      dateOfBirth: dob,
      ip: `seed-${phone}`,
    });
    await registerVerify(auth, {
      registrationId,
      code: lastCode,
      ip: `seed-${phone}`,
    });
    const b = (await db.first<{ id: string; user_id: string; v: number }>(
      "SELECT id, user_id, row_version AS v FROM borrowers WHERE phone_normalized = ?",
      [phone],
    ))!;
    if (verify)
      await setBorrowerVerification(owner(), {
        borrowerId: b.id,
        status: "VERIFIED",
        expectedVersion: b.v,
        reason: "Demo: original ID seen",
      });
    people.push({ name, phone, password: pw, shows });
    return b.user_id;
  };
  const apply = async (user: string, cents: number) => {
    const { outcome } = await createDraftApplication(ctx(user, "BORROWER"), {
      productVersionId: "demo-pv",
      requestedCents: cents,
    });
    const v = (await db.first<{ v: number }>(
      "SELECT row_version AS v FROM applications WHERE id = ?",
      [outcome.applicationId],
    ))!.v;
    await submitApplication(ctx(user, "BORROWER"), {
      applicationId: outcome.applicationId,
      expectedVersion: v,
    });
    return outcome.applicationId;
  };
  const approve = async (applicationId: string, cents: number) => {
    const v = (await db.first<{ v: number }>(
      "SELECT row_version AS v FROM applications WHERE id = ?",
      [applicationId],
    ))!.v;
    const { outcome } = await approveApplication(owner(), {
      applicationId,
      approvedCents: cents,
      expectedVersion: v,
      reason: "Demo: income and expenses discussed",
    });
    const ag = await createAgreement(owner(), { loanId: outcome.loanId });
    return { loanId: outcome.loanId, agreementId: ag.outcome.agreementId };
  };
  const accept = async (user: string, agreementId: string) => {
    const { challengeId } = await startAgreementAcceptance(
      ctx(user, "BORROWER"),
      sms,
      i.pepper,
      { agreementId },
    );
    await acceptAgreementDigital(ctx(user, "BORROWER"), i.pepper, {
      agreementId,
      challengeId,
      code: lastCode,
    });
  };
  const fund = async (
    user: string,
    cents: number,
    daysAgo: number,
    ref: string,
    parts: number | null,
  ) => {
    at(daysAgo + 1);
    const { loanId, agreementId } = await approve(
      await apply(user, cents),
      cents,
    );
    await accept(user, agreementId);
    const day = at(daysAgo);
    const { outcome } = await createTranche(owner(), {
      loanId,
      approvedCents: cents,
    });
    await verifyTranche(owner(), {
      trancheId: outcome.trancheId,
      disbursedCents: cents,
      transferDate: day,
      provider: "Demo bank",
      reference: ref,
      sourceAccountId: bank,
      evidenceId: await evidence(),
    });
    if (parts)
      await createSchedule(owner(), {
        loanId,
        kind: "EQUAL_PRINCIPAL",
        count: parts,
      });
    return loanId;
  };
  const claim = async (
    user: string,
    loanId: string,
    cents: number,
    daysAgo: number,
    reference: string,
  ) => {
    const day = at(daysAgo);
    const { outcome } = await submitPaymentClaim(ctx(user, "BORROWER"), {
      loanId,
      amountCents: cents,
      transferDate: day,
      provider: "Demo wallet",
      accountId: wallet,
      reference,
      evidenceId: await evidence(user),
    });
    return { id: outcome.claimId, day, reference, cents };
  };
  const claimVersion = async (id: string) =>
    (await db.first<{ v: number }>(
      "SELECT row_version AS v FROM payment_claims WHERE id = ?",
      [id],
    ))!.v;
  const verify = async (c: Awaited<ReturnType<typeof claim>>) =>
    verifyPaymentClaim(owner(), {
      claimId: c.id,
      expectedVersion: await claimVersion(c.id),
      verifiedAmountCents: c.cents,
      accountId: wallet,
      receivedDate: c.day,
      reference: c.reference,
      method: "MOBILE_RECEIPT_AND_FUNDS_CHECK",
    });

  // 1: repaying normally, one payment waiting to be checked
  const tebora = await join(
    40,
    "Tebora Sample",
    "1991-03-14",
    "+68600000001",
    "A loan being repaid, with one payment waiting to be checked",
  );
  const loan1 = await fund(tebora, 100_000, 33, "DEMO-OUT-1001", 4);
  await verify(await claim(tebora, loan1, 37_500, 19, "DEMO-IN-2001"));
  await verify(await claim(tebora, loan1, 35_000, 5, "DEMO-IN-2002"));
  await claim(tebora, loan1, 15_000, 1, "DEMO-IN-2003");

  // 2: behind, with a report the owner sent back
  const ioane = await join(
    55,
    "Ioane Sample",
    "1985-11-02",
    "+68600000002",
    "A loan that is behind, with a payment report to correct",
  );
  const loan2 = await fund(ioane, 80_000, 46, "DEMO-OUT-1002", 4);
  await verify(await claim(ioane, loan2, 20_000, 30, "DEMO-IN-2004"));
  const wrong = await claim(ioane, loan2, 25_000, 3, "DEMO-IN-2005");
  await requestClaimCorrection(owner(), {
    claimId: wrong.id,
    expectedVersion: await claimVersion(wrong.id),
    reason:
      "The photo is too blurry to read the amount. Please send a clearer one.",
    fields: ["evidence"],
  });

  // 3: repaid and closed
  const mere = await join(
    76,
    "Mere Sample",
    "1979-07-21",
    "+68600000003",
    "A loan that was repaid and closed",
  );
  const loan3 = await fund(mere, 50_000, 70, "DEMO-OUT-1003", null);
  const settled = at(44);
  const q = await quoteSettlement(owner(), { loanId: loan3, date: settled });
  await recordDirectPayment(owner(), {
    loanId: loan3,
    amountCents: q.totalPayoffCents,
    receivedDate: settled,
    accountId: bank,
    provider: "Demo bank",
    reference: "DEMO-IN-2006",
    method: "BANK_STATEMENT",
  });
  const v3 = (await db.first<{ v: number }>(
    "SELECT row_version AS v FROM loans WHERE id = ?",
    [loan3],
  ))!.v;
  await closeLoan(owner(), { loanId: loan3, expectedVersion: v3 });

  // 4: approved, agreement not accepted yet
  const karea = await join(
    9,
    "Karea Sample",
    "1996-01-30",
    "+68600000004",
    "Approved, with an agreement to read and accept",
  );
  at(6);
  await approve(await apply(karea, 60_000), 50_000);

  // 5: waiting for a decision   6: registered only
  const rui = await join(
    4,
    "Rui Sample",
    "1988-09-09",
    "+68600000005",
    "An application waiting for a decision",
  );
  at(2);
  await apply(rui, 120_000);
  await join(
    1,
    "Anna Sample",
    "2001-05-17",
    "+68600000006",
    "Just registered, identity not checked yet",
    false,
  );

  /* ---- running costs */
  for (const [ago, cents, code, what] of [
    [60, 4_500, "5210", "Phone and internet"],
    [31, 4_500, "5210", "Phone and internet"],
    [12, 2_300, "5290", "Receipt books and pens"],
  ] as const) {
    const day = at(ago, 5);
    await recordBusinessEntry(owner(), {
      kind: "EXPENSE",
      amountCents: cents,
      entryDate: day,
      accountId: wallet,
      categoryCode: code,
      description: what,
    });
  }

  /* ---- a wallet statement: everything matches except a charge that is not in the books yet */
  const lines = (
    [
      [80, 100_000, "Transfer in"],
      [60, -4_500, "Telecom"],
      [31, -4_500, "Telecom"],
      [30, 20_000, "Received"],
      [19, 37_500, "Received"],
      [12, -2_300, "Shop"],
      [11, -150, "Wallet charge"],
    ] as const
  ).map(([ago, amountCents, description]) => ({
    date: at(ago),
    amountCents,
    description,
  }));
  const start = at(80);
  const end = at(10);
  at(1);
  const { outcome: st } = await importBankStatement(owner(), {
    accountId: wallet,
    periodStart: start,
    periodEnd: end,
    openingCents: 0,
    closingCents: lines.reduce((s, l) => s + l.amountCents, 0),
    lines,
  });
  await autoMatchStatement(owner(), { statementId: st.statementId });
  return {
    owner: {
      email,
      password,
      totpSecret: boot.totpSecret,
      otpauthUri: boot.otpauthUri,
      recoveryCodes,
    },
    borrowers: people,
  };
}
