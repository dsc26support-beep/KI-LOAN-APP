import {
  EntryKind,
  getBusinessEntry,
  listBusinessCategories,
  listBusinessEntries,
  recordBusinessEntry,
  reverseBusinessEntry,
} from "../accounting/business";
import {
  StatementLineInput,
  autoMatchStatement,
  bankPosition,
  bookStatementLine,
  getBankStatement,
  importBankStatement,
  lineCandidates,
  listBankStatements,
  matchLine,
  reconcileStatement,
  reopenStatement,
  unmatchLine,
} from "../accounting/bank";
import {
  closeFinancialAccount,
  createFinancialAccount,
  listFinancialAccounts,
  updateFinancialAccount,
} from "../accounting/accounts";
import {
  getPeriod,
  listPeriods,
  lockPeriod,
  unlockPeriod,
} from "../accounting/periods";
import { closeYear, getYearEnd, listYearEnds } from "../accounting/yearend";
import { SmsPort } from "../auth";
import { Db } from "../db";
import { rateLimitHit } from "../ratelimit";
import { AppError } from "../util";
import {
  Actor,
  Ctx,
  acceptAgreementDigital,
  approveApplication,
  createAgreement,
  createTranche,
  failTranche,
  getReceipt,
  recordDirectPayment,
  rejectPaymentClaim,
  startAgreementAcceptance,
  submitApplication,
  submitPaymentClaim,
  tarawaDate,
  verifyPaymentClaim,
  verifyTranche,
} from "./commands";
import {
  createDraftApplication,
  declineApplication,
  getAgreement,
  getApplication,
  getLoan,
  listApplications,
  listLoans,
  withdrawApplication,
} from "./applications";
import { listClaims, requestClaimCorrection } from "./claims";
import {
  declareDefault,
  loanStatusHistory,
  recordRecovery,
  releaseDebt,
  revokeDefault,
  startRecovery,
  writeOffLoan,
} from "./default";
import { chargeFee, defineFee, waiveFees } from "./fees";
import {
  getOwnProfile,
  listBorrowers,
  listClaimQueue,
  listPaymentAccounts,
  loanActivity,
  setBorrowerVerification,
} from "./portal";
import {
  confirmHolidays,
  legalCheck,
  legalOverview,
  legalReminders,
  recordReview,
} from "./legal";
import {
  changeProduct,
  createProduct,
  getProduct,
  listProductVersions,
  listProducts,
  setProductOffered,
} from "./products";
import {
  addHoliday,
  assessLateFees,
  cancelSchedule,
  createSchedule,
  getSchedule,
  listHolidays,
} from "./schedules";
import {
  closeLoan,
  quoteSettlement,
  refundExcess,
  reversePayment,
} from "./settlement";

/*
 * Lending HTTP surface (v1). Deliberately thin: every route validates and WHITELISTS its body fields, builds a Ctx from the
 * authenticated session (never from the client), and calls one domain command. Business rules live in the commands, not here.
 *
 * Deny by default: a path that is not in the table is a 404. Each route names the role allowed; the wrong role is a 403.
 * Every owner POST needs recent MFA (step-up). Every POST needs an Idempotency-Key header (scoped per principal + operation).
 * Nothing here can open the release gate: it comes from server configuration only.
 */

export interface LendingDeps {
  db: Db;
  env: Ctx["env"];
  now: string;
  /** null => no SMS provider is wired: OTP-based routes answer 503 */
  sms: SmsPort | null;
  pepper: string;
}

export interface LendingRequest {
  method: string;
  /** path below /api/v1, e.g. /loans/LN-1/quote */
  path: string;
  query: URLSearchParams;
  /** read lazily so authorisation always happens before the body is touched */
  body: () => Promise<Record<string, unknown>>;
  idempotencyKey: string | null;
  actor: Actor;
  /** true only when the owner's MFA was verified recently */
  stepUp: boolean;
}

type Body = Record<string, unknown>;
const bad = (field: string) =>
  new AppError(422, "VALIDATION", `Invalid ${field}`, { [field]: "invalid" });

function str(b: Body, k: string, max = 256): string {
  const v = b[k];
  if (typeof v !== "string" || v.trim().length === 0 || v.length > max)
    throw bad(k);
  return v;
}
function optStr(b: Body, k: string, max = 256): string | undefined {
  return b[k] === undefined ? undefined : str(b, k, max);
}
function int(b: Body, k: string): number {
  const v = b[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw bad(k);
  return v;
}
function strArray(b: Body, k: string, maxItems = 20): string[] {
  const v = b[k];
  if (
    !Array.isArray(v) ||
    v.length === 0 ||
    v.length > maxItems ||
    v.some((x) => typeof x !== "string" || x.length === 0 || x.length > 64)
  )
    throw bad(k);
  return v as string[];
}

const METHODS = [
  "BANK_STATEMENT",
  "MOBILE_RECEIPT_AND_FUNDS_CHECK",
  "OWNER_ENTRY_WITH_EVIDENCE",
] as const;
function method(b: Body): (typeof METHODS)[number] {
  const v = b.method;
  if (!METHODS.includes(v as (typeof METHODS)[number])) throw bad("method");
  return v as (typeof METHODS)[number];
}

interface Args {
  d: LendingDeps;
  c: Ctx;
  id: string;
  b: () => Promise<Body>;
  q: URLSearchParams;
}

interface Route {
  method: "GET" | "POST";
  pattern: string;
  who: "OWNER" | "BORROWER" | "ANY";
  handle: (a: Args) => Promise<unknown>;
}

const out = (r: { outcome: unknown }) => r.outcome;

const ROUTES: Route[] = [
  /* ------------------------------------------------------------ reads: catalogue, applications, loans, agreements */
  {
    method: "GET",
    pattern: "/product-versions",
    who: "ANY",
    handle: ({ c }) => listProductVersions(c),
  },
  {
    method: "GET",
    pattern: "/products",
    who: "OWNER",
    handle: ({ c }) => listProducts(c),
  },
  {
    method: "GET",
    pattern: "/products/:id",
    who: "OWNER",
    handle: ({ c, id }) => getProduct(c, id),
  },
  {
    method: "POST",
    pattern: "/products",
    who: "OWNER",
    handle: async ({ c, b }) => out(await createProduct(c, await b())),
  },
  {
    method: "POST",
    pattern: "/products/:id/change",
    who: "OWNER",
    handle: async ({ c, id, b }) => out(await changeProduct(c, id, await b())),
  },
  {
    method: "POST",
    pattern: "/products/:id/offer",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await setProductOffered(c, id, true, int(await b(), "expectedVersion")),
      ),
  },
  {
    method: "POST",
    pattern: "/products/:id/stop",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await setProductOffered(
          c,
          id,
          false,
          int(await b(), "expectedVersion"),
        ),
      ),
  },
  {
    method: "GET",
    pattern: "/applications",
    who: "ANY",
    handle: ({ c, q }) => listApplications(c.db, c.actor, q),
  },
  {
    method: "GET",
    pattern: "/applications/:id",
    who: "ANY",
    handle: ({ c, id }) => getApplication(c.db, c.actor, id),
  },
  {
    method: "GET",
    pattern: "/loans",
    who: "ANY",
    handle: ({ c, q }) => listLoans(c.db, c.actor, q),
  },
  {
    method: "GET",
    pattern: "/loans/:id",
    who: "ANY",
    handle: ({ c, id }) => getLoan(c.db, c.actor, id),
  },
  {
    method: "GET",
    pattern: "/agreements/:id",
    who: "ANY",
    handle: ({ c, id }) => getAgreement(c.db, c.actor, id),
  },
  {
    method: "POST",
    pattern: "/applications",
    who: "BORROWER",
    handle: async ({ c, b }) => {
      const x = await b();
      return out(
        await createDraftApplication(c, {
          productVersionId: str(x, "productVersionId", 64),
          requestedCents: int(x, "requestedCents"),
          clientDraftId: optStr(x, "clientDraftId", 64),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/applications/:id/withdraw",
    who: "BORROWER",
    handle: async ({ c, id, b }) =>
      out(
        await withdrawApplication(c, {
          applicationId: id,
          expectedVersion: int(await b(), "expectedVersion"),
        }),
      ),
  },

  /* ------------------------------------------------------------ applications, agreements, tranches */
  {
    method: "POST",
    pattern: "/applications/:id/submit",
    who: "BORROWER",
    handle: async ({ c, id, b }) =>
      out(
        await submitApplication(c, {
          applicationId: id,
          expectedVersion: int(await b(), "expectedVersion"),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/applications/:id/approve",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await approveApplication(c, {
          applicationId: id,
          approvedCents: int(x, "approvedCents"),
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/applications/:id/decline",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await declineApplication(c, {
          applicationId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/agreement",
    who: "OWNER",
    handle: async ({ c, id }) => out(await createAgreement(c, { loanId: id })),
  },
  {
    method: "POST",
    pattern: "/agreements/:id/acceptance/start",
    who: "BORROWER",
    handle: async ({ c, d, id }) => {
      if (!d.sms)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      // a code is sent by SMS, so cap how often one borrower can trigger it
      if (
        !(await rateLimitHit(
          c.db,
          `agreement-otp:${c.actor.userId}`,
          5,
          900,
          Date.parse(c.now),
        ))
      )
        throw new AppError(
          429,
          "RATE_LIMITED",
          "Too many requests; try again later",
        );
      return startAgreementAcceptance(c, d.sms, d.pepper, { agreementId: id });
    },
  },
  {
    method: "POST",
    pattern: "/agreements/:id/accept",
    who: "BORROWER",
    handle: async ({ c, d, id, b }) => {
      const x = await b();
      return out(
        await acceptAgreementDigital(c, d.pepper, {
          agreementId: id,
          challengeId: str(x, "challengeId", 64),
          code: str(x, "code", 12),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/tranches",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await createTranche(c, {
          loanId: id,
          approvedCents: int(await b(), "approvedCents"),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/tranches/:id/verify",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await verifyTranche(c, {
          trancheId: id,
          disbursedCents: int(x, "disbursedCents"),
          transferDate: str(x, "transferDate", 10),
          provider: str(x, "provider", 64),
          reference: str(x, "reference", 128),
          sourceAccountId: str(x, "sourceAccountId", 64),
          evidenceId: str(x, "evidenceId", 64),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/tranches/:id/fail",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await failTranche(c, {
          trancheId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },

  /* ------------------------------------------------------------ screens: profile, borrowers, activity, claim queue */
  {
    method: "GET",
    pattern: "/profile",
    who: "BORROWER",
    handle: ({ c }) => getOwnProfile(c),
  },
  {
    method: "GET",
    pattern: "/payment-accounts",
    who: "BORROWER",
    handle: ({ c }) => listPaymentAccounts(c.db),
  },
  {
    method: "GET",
    pattern: "/loans/:id/activity",
    who: "ANY",
    handle: ({ c, id }) => loanActivity(c.db, c.actor, id),
  },
  {
    method: "GET",
    pattern: "/payment-claims",
    who: "OWNER",
    handle: ({ c, q }) => listClaimQueue(c.db, q),
  },
  {
    method: "GET",
    pattern: "/borrowers",
    who: "OWNER",
    handle: ({ c, q }) => listBorrowers(c.db, q),
  },
  {
    method: "POST",
    pattern: "/borrowers/:id/verification",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await setBorrowerVerification(c, {
          borrowerId: id,
          status: str(x, "status", 16),
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 500),
        }),
      );
    },
  },

  /* ------------------------------------------------------------ owner settings */
  {
    method: "GET",
    pattern: "/holidays",
    who: "OWNER",
    handle: ({ c }) => listHolidays(c.db),
  },
  {
    method: "POST",
    pattern: "/holidays/confirm",
    who: "OWNER",
    handle: async ({ c, b }) => out(await confirmHolidays(c, await b())),
  },
  {
    method: "GET",
    pattern: "/legal-reminders",
    who: "OWNER",
    handle: ({ c }) => legalReminders(c),
  },
  {
    method: "GET",
    pattern: "/legal",
    who: "OWNER",
    handle: ({ c }) => legalOverview(c),
  },
  {
    method: "GET",
    pattern: "/legal/:id",
    who: "OWNER",
    handle: ({ c, id }) => legalCheck(c, id),
  },
  {
    method: "POST",
    pattern: "/legal/:id/reviews",
    who: "OWNER",
    handle: async ({ c, id, b }) => out(await recordReview(c, id, await b())),
  },
  {
    method: "POST",
    pattern: "/holidays",
    who: "OWNER",
    handle: async ({ c, b }) => {
      const x = await b();
      return out(
        await addHoliday(c, {
          date: str(x, "date", 10),
          name: str(x, "name", 128),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/product-versions/:id/fees",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await defineFee(c, {
          productVersionId: id,
          feeType: str(x, "feeType", 32),
          amountCents: int(x, "amountCents"),
        }),
      );
    },
  },

  /* ------------------------------------------------------------ reads */
  {
    method: "GET",
    pattern: "/loans/:id/quote",
    who: "ANY",
    handle: ({ c, id, q }) =>
      quoteSettlement(c, { loanId: id, date: q.get("date") ?? undefined }),
  },
  {
    method: "GET",
    pattern: "/loans/:id/schedule",
    who: "ANY",
    handle: ({ c, id, q }) =>
      getSchedule(c.db, c.actor, id, q.get("asOf") ?? tarawaDate(c.now)),
  },
  {
    method: "GET",
    pattern: "/loans/:id/claims",
    who: "ANY",
    handle: ({ c, id }) => listClaims(c.db, c.actor, id),
  },
  {
    method: "GET",
    pattern: "/payments/:id/receipt",
    who: "ANY",
    handle: ({ c, id }) => getReceipt(c.db, c.actor, id),
  },
  {
    method: "GET",
    pattern: "/loans/:id/status-history",
    who: "OWNER",
    handle: ({ c, id }) => loanStatusHistory(c, id),
  },

  /* ------------------------------------------------------------ borrower */
  {
    method: "POST",
    pattern: "/loans/:id/payment-claims",
    who: "BORROWER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await submitPaymentClaim(c, {
          loanId: id,
          amountCents: int(x, "amountCents"),
          transferDate: str(x, "transferDate", 10),
          provider: str(x, "provider", 64),
          accountId: str(x, "accountId", 64),
          reference: str(x, "reference", 128),
          senderName: optStr(x, "senderName", 128),
          evidenceId: str(x, "evidenceId", 64),
          priorClaimId: optStr(x, "priorClaimId", 64),
        }),
      );
    },
  },

  /* ------------------------------------------------------------ owner: payments and claims */
  {
    method: "POST",
    pattern: "/loans/:id/payments",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await recordDirectPayment(c, {
          loanId: id,
          amountCents: int(x, "amountCents"),
          receivedDate: str(x, "receivedDate", 10),
          accountId: str(x, "accountId", 64),
          provider: str(x, "provider", 64),
          reference: str(x, "reference", 128),
          evidenceId: optStr(x, "evidenceId", 64),
          method: method(x),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/payment-claims/:id/verify",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await verifyPaymentClaim(c, {
          claimId: id,
          expectedVersion: int(x, "expectedVersion"),
          verifiedAmountCents: int(x, "verifiedAmountCents"),
          accountId: str(x, "accountId", 64),
          receivedDate: str(x, "receivedDate", 10),
          reference: str(x, "reference", 128),
          evidenceId: optStr(x, "evidenceId", 64),
          method: method(x),
          note: optStr(x, "note", 500),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/payment-claims/:id/reject",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await rejectPaymentClaim(c, {
          claimId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 500),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/payment-claims/:id/request-correction",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await requestClaimCorrection(c, {
          claimId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 500),
          fields: strArray(x, "fields"),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/payments/:id/reverse",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await reversePayment(c, {
          paymentId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },

  /* ------------------------------------------------------------ owner: closing, refunds, fees */
  {
    method: "POST",
    pattern: "/loans/:id/close",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await closeLoan(c, {
          loanId: id,
          expectedVersion: int(await b(), "expectedVersion"),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/loans/:id/excess-refunds",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await refundExcess(c, {
          loanId: id,
          amountCents: int(x, "amountCents"),
          transferDate: str(x, "transferDate", 10),
          accountId: str(x, "accountId", 64),
          provider: str(x, "provider", 64),
          reference: str(x, "reference", 128),
          evidenceId: str(x, "evidenceId", 64),
        }),
      );
    },
  },
  /* ------------------------------------------------------------ business finance (owner only): capital, drawings, expenses */
  {
    method: "GET",
    pattern: "/business/categories",
    who: "OWNER",
    handle: ({ c }) => listBusinessCategories(c.db),
  },
  {
    method: "GET",
    pattern: "/business/entries",
    who: "OWNER",
    handle: ({ c, q }) => listBusinessEntries(c.db, q),
  },
  {
    method: "GET",
    pattern: "/business/entries/:id",
    who: "OWNER",
    handle: ({ c, id }) => getBusinessEntry(c.db, id),
  },
  {
    method: "POST",
    pattern: "/business/entries",
    who: "OWNER",
    handle: async ({ c, b }) => {
      const x = await b();
      return out(
        await recordBusinessEntry(c, {
          kind: str(x, "kind", 16) as EntryKind,
          amountCents: int(x, "amountCents"),
          entryDate: str(x, "entryDate", 10),
          accountId: str(x, "accountId", 64),
          categoryCode: optStr(x, "categoryCode", 8),
          description: str(x, "description", 200),
          payee: optStr(x, "payee", 100),
          reference: optStr(x, "reference", 128),
          evidenceId: optStr(x, "evidenceId", 64),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/business/entries/:id/reversal",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await reverseBusinessEntry(c, {
          entryId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },
  /* ------------------------------------------------------------ bank and mobile accounts (owner only) */
  {
    method: "GET",
    pattern: "/financial-accounts",
    who: "OWNER",
    handle: ({ c }) => listFinancialAccounts(c.db),
  },
  {
    method: "POST",
    pattern: "/financial-accounts",
    who: "OWNER",
    handle: async ({ c, b }) => {
      const x = await b();
      return out(
        await createFinancialAccount(c, {
          label: str(x, "label", 60),
          accountType: str(x, "accountType", 16),
          maskedIdentifier: optStr(x, "maskedIdentifier", 24),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/financial-accounts/:id",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await updateFinancialAccount(c, {
          accountId: id,
          label: optStr(x, "label", 60),
          maskedIdentifier: optStr(x, "maskedIdentifier", 24),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/financial-accounts/:id/close",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await closeFinancialAccount(c, {
          accountId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },
  /* ------------------------------------------------------------ month locks (owner only) */
  {
    method: "GET",
    pattern: "/periods",
    who: "OWNER",
    handle: ({ c }) => listPeriods(c.db),
  },
  {
    method: "GET",
    pattern: "/periods/:id",
    who: "OWNER",
    handle: ({ c, id }) => getPeriod(c.db, id),
  },
  {
    method: "POST",
    pattern: "/periods/:id/lock",
    who: "OWNER",
    handle: async ({ c, id }) => out(await lockPeriod(c, { month: id })),
  },
  {
    method: "POST",
    pattern: "/periods/:id/unlock",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await unlockPeriod(c, {
          month: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },
  /* ------------------------------------------------------------ year-end close (owner only) */
  {
    method: "GET",
    pattern: "/year-end",
    who: "OWNER",
    handle: ({ c }) => listYearEnds(c.db),
  },
  {
    method: "GET",
    pattern: "/year-end/:id",
    who: "OWNER",
    handle: ({ c, id }) => getYearEnd(c.db, id, c.now),
  },
  {
    method: "POST",
    pattern: "/year-end/:id/close",
    who: "OWNER",
    handle: async ({ c, id }) => out(await closeYear(c, { year: id })),
  },
  /* ------------------------------------------------------------ bank reconciliation (owner only; statements are pasted/uploaded text) */
  {
    method: "GET",
    pattern: "/bank/statements",
    who: "OWNER",
    handle: ({ c, q }) => listBankStatements(c.db, q),
  },
  {
    method: "GET",
    pattern: "/bank/statements/:id",
    who: "OWNER",
    handle: ({ c, id }) => getBankStatement(c.db, id),
  },
  {
    method: "GET",
    pattern: "/bank/statements/:id/position",
    who: "OWNER",
    handle: ({ c, id }) => bankPosition(c.db, id),
  },
  {
    method: "GET",
    pattern: "/bank/lines/:id/candidates",
    who: "OWNER",
    handle: ({ c, id }) => lineCandidates(c.db, id),
  },
  {
    method: "POST",
    pattern: "/bank/statements",
    who: "OWNER",
    handle: async ({ c, b }) => {
      const x = await b();
      return out(
        await importBankStatement(c, {
          accountId: str(x, "accountId", 64),
          periodStart: str(x, "periodStart", 10),
          periodEnd: str(x, "periodEnd", 10),
          openingCents: int(x, "openingCents"),
          closingCents: int(x, "closingCents"),
          lines: x.lines as StatementLineInput[] | undefined,
          csv: x.csv === undefined ? undefined : str(x, "csv", 500_000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/bank/statements/:id/auto-match",
    who: "OWNER",
    handle: async ({ c, id }) =>
      out(await autoMatchStatement(c, { statementId: id })),
  },
  {
    method: "POST",
    pattern: "/bank/statements/:id/reconcile",
    who: "OWNER",
    handle: async ({ c, id }) =>
      out(await reconcileStatement(c, { statementId: id })),
  },
  {
    method: "POST",
    pattern: "/bank/statements/:id/reopen",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await reopenStatement(c, {
          statementId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/bank/lines/:id/match",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await matchLine(c, {
          lineId: id,
          journalLineId: str(await b(), "journalLineId", 64),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/bank/lines/:id/book",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await bookStatementLine(c, {
          lineId: id,
          kind: str(x, "kind", 16) as EntryKind,
          categoryCode: optStr(x, "categoryCode", 8),
          description: optStr(x, "description", 200),
          payee: optStr(x, "payee", 100),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/bank/matches/:id/unmatch",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await unmatchLine(c, {
          matchId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },
  {
    method: "POST",
    pattern: "/loans/:id/fees",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await chargeFee(c, {
          loanId: id,
          feeType: str(x, "feeType", 32),
          periodKey: str(x, "periodKey", 64),
          reason: str(x, "reason", 500),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/fee-waivers",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await waiveFees(c, {
          loanId: id,
          amountCents: int(x, "amountCents"),
          reason: str(x, "reason", 500),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/late-fee-assessments",
    who: "OWNER",
    handle: async ({ c, id }) => out(await assessLateFees(c, { loanId: id })),
  },

  /* ------------------------------------------------------------ owner: schedules */
  {
    method: "POST",
    pattern: "/loans/:id/schedule",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      if (x.kind === "EQUAL_PRINCIPAL")
        return out(
          await createSchedule(c, {
            loanId: id,
            kind: "EQUAL_PRINCIPAL",
            count: int(x, "count"),
            firstNominalDate: optStr(x, "firstNominalDate", 10),
          }),
        );
      if (x.kind === "CUSTOM") {
        const raw = x.items;
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 120)
          throw bad("items");
        const items = raw.map((it) => {
          const o = (it ?? {}) as Body;
          return {
            dueDate: str(o, "dueDate", 10),
            principalCents: int(o, "principalCents"),
          };
        });
        return out(
          await createSchedule(c, { loanId: id, kind: "CUSTOM", items }),
        );
      }
      throw bad("kind");
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/schedule/cancel",
    who: "OWNER",
    handle: async ({ c, id, b }) =>
      out(
        await cancelSchedule(c, {
          loanId: id,
          reason: str(await b(), "reason", 500),
        }),
      ),
  },

  /* ------------------------------------------------------------ owner: default, write-off, recovery */
  {
    method: "POST",
    pattern: "/loans/:id/default",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      const basis = x.basis;
      if (basis !== "OVERDUE_INSTALMENT" && basis !== "OWNER_DETERMINATION")
        throw bad("basis");
      return out(
        await declareDefault(c, {
          loanId: id,
          expectedVersion: int(x, "expectedVersion"),
          basis,
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/default/revoke",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await revokeDefault(c, {
          loanId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/recovery/start",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await startRecovery(c, {
          loanId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/write-off",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await writeOffLoan(c, {
          loanId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/recoveries",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await recordRecovery(c, {
          loanId: id,
          amountCents: int(x, "amountCents"),
          receivedDate: str(x, "receivedDate", 10),
          accountId: str(x, "accountId", 64),
          provider: str(x, "provider", 64),
          reference: str(x, "reference", 128),
          evidenceId: str(x, "evidenceId", 64),
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/loans/:id/debt-release",
    who: "OWNER",
    handle: async ({ c, id, b }) => {
      const x = await b();
      return out(
        await releaseDebt(c, {
          loanId: id,
          expectedVersion: int(x, "expectedVersion"),
          reason: str(x, "reason", 1000),
        }),
      );
    },
  },
];

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function matchPattern(pattern: string, path: string): string | null {
  const a = pattern.split("/");
  const b = path.split("/");
  if (a.length !== b.length) return null;
  let id: string | null = "";
  for (let i = 0; i < a.length; i++) {
    if (a[i] === ":id") {
      if (!ID.test(b[i] ?? "")) return null;
      id = b[i] as string;
    } else if (a[i] !== b[i]) return null;
  }
  return id;
}

/** Paths this module owns. Anything else is not a lending route. */
export const isLendingPath = (path: string) =>
  /^\/(loans|payments|payment-claims|applications|agreements|tranches|products|product-versions|business|bank|periods|financial-accounts|year-end|borrowers|legal|holidays)\//.test(
    path,
  ) ||
  [
    "/legal",
    "/legal-reminders",
    "/holidays",
    "/loans",
    "/applications",
    "/products",
    "/product-versions",
    "/periods",
    "/financial-accounts",
    "/year-end",
    "/profile",
    "/payment-accounts",
    "/payment-claims",
    "/borrowers",
  ].includes(path);

/** Returns `{ matched: false }` for an unknown route so the caller can answer 404 (deny by default). */
export async function handleLending(
  deps: LendingDeps,
  req: LendingRequest,
): Promise<{ matched: false } | { matched: true; data: unknown }> {
  for (const r of ROUTES) {
    if (r.method !== req.method) continue;
    const id = matchPattern(r.pattern, req.path);
    if (id === null) continue;
    if (r.who !== "ANY" && r.who !== req.actor.role)
      throw new AppError(403, "FORBIDDEN", "Forbidden");
    if (r.method === "POST") {
      if (req.actor.role === "OWNER" && !req.stepUp)
        throw new AppError(
          403,
          "STEP_UP_REQUIRED",
          "Re-verify your authenticator to continue",
        );
      const k = req.idempotencyKey ?? "";
      if (k.length < 8 || k.length > 128 || !/^[\x21-\x7e]+$/.test(k))
        throw new AppError(
          400,
          "IDEMPOTENCY_KEY_REQUIRED",
          "An Idempotency-Key header of 8-128 visible characters is required",
        );
    }
    // blanket write limit per principal (120 per minute); stricter per-route limits sit on top, e.g. SMS-sending routes
    if (
      r.method === "POST" &&
      !(await rateLimitHit(
        deps.db,
        `lending-write:${req.actor.userId}`,
        120,
        60,
        Date.parse(deps.now),
      ))
    )
      throw new AppError(
        429,
        "RATE_LIMITED",
        "Too many requests; try again later",
      );
    let cache: Promise<Body> | undefined;
    const c: Ctx = {
      db: deps.db,
      actor: req.actor,
      env: deps.env,
      now: deps.now,
      idempotencyKey: req.idempotencyKey ?? "",
    };
    const data = await r.handle({
      d: deps,
      c,
      id,
      q: req.query,
      b: () => (cache ??= req.body()),
    });
    return { matched: true, data };
  }
  return { matched: false };
}
