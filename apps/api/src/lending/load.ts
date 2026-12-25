import {
  ProductVersionForGate,
  RatePlan,
  TrancheState,
} from "../../../../packages/domain/src";
import { Db } from "../db";

export interface ProductVersionRow {
  id: string;
  synthetic: number;
  duration_unit: "WEEK" | "FORTNIGHT" | "MONTH" | null;
  min_cents: number;
  max_cents: number;
  grace_days: number;
  compliance_review_id: string | null;
}

export async function loadProductVersion(
  db: Db,
  id: string,
): Promise<ProductVersionRow | null> {
  return db.first<ProductVersionRow>(
    "SELECT id, synthetic, duration_unit, min_cents, max_cents, grace_days, compliance_review_id FROM product_versions WHERE id = ?",
    [id],
  );
}

export async function loadRatePlan(
  db: Db,
  productVersionId: string,
  synthetic: boolean,
): Promise<RatePlan | undefined> {
  const bands = await db.all<{
    start_fortnight: number;
    end_fortnight: number | null;
    rate_bps: number;
  }>(
    "SELECT start_fortnight, end_fortnight, rate_bps FROM rate_bands WHERE product_version_id = ? ORDER BY ordinal",
    [productVersionId],
  );
  if (bands.length === 0) return undefined;
  return {
    version: productVersionId,
    synthetic,
    bands: bands.map((b) => ({
      startFortnight: b.start_fortnight,
      endFortnight: b.end_fortnight,
      rateBps: b.rate_bps,
    })),
  };
}

/** The years whose public holidays must be confirmed: this one, and from 1 December the next one too, as new due dates reach into it. */
export const holidayYears = (today: string): string[] => {
  const y = today.slice(0, 4);
  return today.slice(5, 7) === "12" ? [y, String(Number(y) + 1)] : [y];
};

/** Confirmed means: somebody said the list was complete when it had exactly the holidays it has now. */
export async function holidaysConfirmed(
  db: Db,
  today: string,
): Promise<boolean> {
  const years = holidayYears(today);
  const r = await db.first<{ n: number }>(
    `SELECT COUNT(DISTINCT c.year) AS n FROM holiday_confirmations c WHERE c.year IN (SELECT value FROM json_each(?))
      AND c.holiday_count = (SELECT COUNT(*) FROM holidays h WHERE substr(h.date,1,4) = c.year)`,
    [JSON.stringify(years)],
  );
  return r?.n === years.length;
}

/** Maps DB rows to the pure gate input. Anything missing stays undefined so the gate fails closed. */
export async function loadGateProduct(
  db: Db,
  productVersionId: string,
  today: string,
): Promise<ProductVersionForGate | undefined> {
  const pv = await loadProductVersion(db, productVersionId);
  if (!pv) return undefined;
  const review = pv.compliance_review_id
    ? await db.first<{
        reviewer: string;
        review_date: string;
        expiry_date: string;
        jurisdiction: string;
        evidence_sha256: string;
        decision: "APPROVED" | "REJECTED" | "PENDING";
      }>(
        "SELECT reviewer, review_date, expiry_date, jurisdiction, evidence_sha256, decision FROM compliance_reviews WHERE id = ? AND product_version_id = ?",
        [pv.compliance_review_id, pv.id],
      )
    : null;
  return {
    id: pv.id,
    synthetic: pv.synthetic === 1,
    durationUnit: pv.duration_unit ?? undefined,
    ratePlan: await loadRatePlan(db, pv.id, pv.synthetic === 1),
    compliance: review
      ? {
          reviewer: review.reviewer,
          reviewDate: review.review_date,
          expiryDate: review.expiry_date,
          jurisdiction: review.jurisdiction,
          evidenceSha256: review.evidence_sha256,
          decision: review.decision,
        }
      : undefined,
    holidayCalendarReviewed: await holidaysConfirmed(db, today),
  };
}

export interface LoanRow {
  id: string;
  borrower_id: string;
  application_id: string;
  approved_cap_cents: number;
  lifecycle_status: string;
  funding_status: string;
  credit_status: string;
  closure_status: string;
  row_version: number;
  product_version_id: string;
}

export async function loadLoan(
  db: Db,
  loanId: string,
): Promise<LoanRow | null> {
  return db.first<LoanRow>(
    "SELECT l.id, l.borrower_id, l.application_id, l.approved_cap_cents, l.lifecycle_status, l.funding_status, l.credit_status, l.closure_status, l.row_version, a.product_version_id FROM loans l JOIN applications a ON a.id = l.application_id WHERE l.id = ?",
    [loanId],
  );
}

export interface TrancheView extends TrancheState {
  /** disbursed less verified principal allocations */
  outstandingCents: number;
  accruedPostedCents: number;
}

export interface LedgerState {
  tranches: TrancheView[];
  totalPrincipalCents: number;
  interestPostedCents: number;
  interestPaidCents: number;
  interestDueCents: number;
  lastAccrualThrough: string | null;
  feesChargedCents: number;
  feesWaivedCents: number;
  feesPaidCents: number;
  /** charged - waived - paid */
  feesDueCents: number;
  /** excess credit ever received on verified payments */
  excessPaidCents: number;
  excessRefundedCents: number;
  /** excess credit still held for the borrower (liability) */
  excessBalanceCents: number;
}

/** Derives every balance from events (verified tranches, accruals, verified payment allocations); nothing is edited in place. */
export async function loadLedgerState(
  db: Db,
  loanId: string,
): Promise<LedgerState> {
  const trs = await db.all<{
    id: string;
    actual_transfer_date: string;
    disbursed_cents: number;
  }>(
    "SELECT id, actual_transfer_date, disbursed_cents FROM tranches WHERE loan_id = ? AND status = 'VERIFIED' ORDER BY actual_transfer_date, id",
    [loanId],
  );
  const tranches: TrancheView[] = [];
  for (const t of trs) {
    const reds = await db.all<{ effective_date: string; cents: number }>(
      "SELECT p.effective_date, pa.cents FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE pa.tranche_id = ? AND pa.component = 'PRINCIPAL' AND p.status = 'VERIFIED' ORDER BY p.effective_date",
      [t.id],
    );
    const posted = await db.first<{ s: number }>(
      "SELECT COALESCE(SUM(posted_cents),0) AS s FROM accrual_events WHERE tranche_id = ?",
      [t.id],
    );
    const wo = await db.first<{ s: number }>(
      "SELECT COALESCE(SUM(cents),0) AS s FROM writeoff_principal WHERE tranche_id = ?",
      [t.id],
    );
    const reduced = reds.reduce((a, r) => a + r.cents, 0) + (wo?.s ?? 0);
    tranches.push({
      id: t.id,
      originDate: t.actual_transfer_date,
      disbursedCents: t.disbursed_cents,
      reductions: reds.map((r) => ({
        effectiveDate: r.effective_date,
        cents: r.cents,
      })),
      outstandingCents: t.disbursed_cents - reduced,
      accruedPostedCents: posted?.s ?? 0,
    });
  }
  const paid = await db.first<{ s: number }>(
    "SELECT COALESCE(SUM(pa.cents),0) AS s FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = ? AND p.status = 'VERIFIED' AND pa.component = 'INTEREST'",
    [loanId],
  );
  const excess = await db.first<{ s: number }>(
    "SELECT COALESCE(SUM(pa.cents),0) AS s FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = ? AND p.status = 'VERIFIED' AND pa.component = 'EXCESS'",
    [loanId],
  );
  const refunded = await db.first<{ s: number }>(
    "SELECT COALESCE(SUM(amount_cents),0) AS s FROM excess_refunds WHERE loan_id = ?",
    [loanId],
  );
  const sum = async (sql: string) =>
    (await db.first<{ s: number }>(sql, [loanId]))?.s ?? 0;
  const feesCharged = await sum(
    "SELECT COALESCE(SUM(amount_cents),0) AS s FROM fee_charges WHERE loan_id = ?",
  );
  const feesWaived = await sum(
    "SELECT COALESCE(SUM(amount_cents),0) AS s FROM fee_waivers WHERE loan_id = ?",
  );
  const feesPaid = await sum(
    "SELECT COALESCE(SUM(pa.cents),0) AS s FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE p.loan_id = ? AND p.status = 'VERIFIED' AND pa.component = 'FEE'",
  );
  const last = await db.first<{ d: string | null }>(
    "SELECT MAX(through_date) AS d FROM accrual_events WHERE loan_id = ?",
    [loanId],
  );
  const wroteOff = await db.first<{ i: number; f: number }>(
    "SELECT COALESCE(SUM(interest_cents),0) AS i, COALESCE(SUM(fee_cents),0) AS f FROM writeoffs WHERE loan_id = ?",
    [loanId],
  );
  const interestPosted = tranches.reduce((a, t) => a + t.accruedPostedCents, 0);
  const interestPaid = paid?.s ?? 0;
  return {
    tranches,
    totalPrincipalCents: tranches.reduce((a, t) => a + t.outstandingCents, 0),
    interestPostedCents: interestPosted,
    interestPaidCents: interestPaid,
    // written-off interest and fees are no longer owed
    interestDueCents: interestPosted - interestPaid - (wroteOff?.i ?? 0),
    lastAccrualThrough: last?.d ?? null,
    feesChargedCents: feesCharged,
    feesWaivedCents: feesWaived,
    feesPaidCents: feesPaid,
    feesDueCents: feesCharged - feesWaived - feesPaid - (wroteOff?.f ?? 0),
    excessPaidCents: excess?.s ?? 0,
    excessRefundedCents: refunded?.s ?? 0,
    excessBalanceCents: (excess?.s ?? 0) - (refunded?.s ?? 0),
  };
}
