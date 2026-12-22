import { IsoDate, compareDates } from "./dates";
import { RatePlan, validateRatePlan } from "./interest";

export type AppEnv = "demo" | "test" | "staging" | "production";

export interface ComplianceReview {
  reviewer: string;
  reviewDate: IsoDate;
  expiryDate: IsoDate;
  jurisdiction: string;
  evidenceSha256: string;
  decision: "APPROVED" | "REJECTED" | "PENDING";
}

export interface ProductVersionForGate {
  id: string;
  /** synthetic/candidate fixtures: allowed only in demo/test */
  synthetic: boolean;
  durationUnit?: "FORTNIGHT" | "MONTH" | "WEEK";
  ratePlan?: RatePlan;
  compliance?: ComplianceReview;
  holidayCalendarReviewed: boolean;
}

export interface GateEnvironment {
  appEnv: unknown;
  liveLendingEnabled: unknown;
  today: IsoDate;
}

export interface GateDecision {
  allowed: boolean;
  reasons: string[];
}

const NON_PROD: ReadonlySet<string> = new Set(["demo", "test"]);

/**
 * Fail-closed release gate, evaluated server-side on every new obligation
 * (application submit, approval, agreement acceptance, disbursement, new charge, restructure, accrual).
 * Missing, malformed or unknown configuration is treated as PRODUCTION with lending OFF.
 */
export function evaluateReleaseGate(
  env: GateEnvironment,
  pv: ProductVersionForGate | undefined,
): GateDecision {
  const reasons: string[] = [];
  const appEnv = typeof env.appEnv === "string" ? env.appEnv : "production";
  const nonProd = NON_PROD.has(appEnv);

  if (!pv) return { allowed: false, reasons: ["no approved product version"] };

  if (nonProd) {
    // Demo/test engines may only use synthetic fixtures, so demo data can never be confused with real lending.
    if (!pv.synthetic)
      reasons.push(
        "demo/test environment accepts synthetic product versions only",
      );
  } else {
    if (env.liveLendingEnabled !== true && env.liveLendingEnabled !== "true")
      reasons.push("LIVE_LENDING_ENABLED is not true");
    if (pv.synthetic)
      reasons.push(
        "synthetic/candidate product version cannot be used outside demo/test",
      );
    const c = pv.compliance;
    if (!c) reasons.push("no compliance review recorded");
    else {
      if (c.decision !== "APPROVED")
        reasons.push("compliance review is not approved");
      if (!c.reviewer.trim() || !c.jurisdiction.trim())
        reasons.push("compliance review lacks reviewer identity/jurisdiction");
      if (!/^[0-9a-f]{64}$/i.test(c.evidenceSha256))
        reasons.push("compliance evidence hash missing or malformed");
      if (compareDates(c.expiryDate, env.today) < 0)
        reasons.push("compliance review expired");
    }
    if (!pv.holidayCalendarReviewed)
      reasons.push("holiday calendar not reviewed");
  }

  if (!pv.durationUnit) reasons.push("duration unit not confirmed");
  if (!pv.ratePlan) reasons.push("no rate plan");
  else {
    try {
      validateRatePlan(pv.ratePlan);
    } catch (e) {
      reasons.push(`invalid rate plan: ${(e as Error).message}`);
    }
    if (pv.ratePlan.synthetic && !nonProd)
      reasons.push("synthetic rate plan cannot be used outside demo/test");
  }

  return { allowed: reasons.length === 0, reasons };
}

export class ReleaseGateError extends Error {
  constructor(public readonly reasons: string[]) {
    super(`Release gate closed: ${reasons.join("; ")}`);
  }
}

export function assertReleaseGate(
  env: GateEnvironment,
  pv: ProductVersionForGate | undefined,
): void {
  const d = evaluateReleaseGate(env, pv);
  if (!d.allowed) throw new ReleaseGateError(d.reasons);
}
