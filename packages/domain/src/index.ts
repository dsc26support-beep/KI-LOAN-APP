export * from "./dates";
export * from "./money";
export * from "./interest";
export * from "./allocation";
export * from "./schedule";
export * from "./gate";

import type { RatePlan } from "./interest";

/**
 * SYNTHETIC TEST FIXTURE ONLY. These are the owner's *requested, UNVERIFIED* terms and are not legal advice.
 * The release gate rejects any plan with synthetic=true outside demo/test.
 */
export const SYNTHETIC_CANDIDATE_RATE_PLAN: RatePlan = {
  version: "synthetic-candidate-1",
  synthetic: true,
  bands: [
    { startFortnight: 1, endFortnight: 2, rateBps: 1250 },
    { startFortnight: 3, endFortnight: null, rateBps: 500 },
  ],
};
