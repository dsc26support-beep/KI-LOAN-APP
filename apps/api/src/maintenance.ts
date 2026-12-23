import { recordAudit } from "./audit";
import { pruneAuthenticatorReplacements } from "./authenticator";
import { randomToken } from "./crypto";
import type { Db } from "./db";
import { prunePasswordResets } from "./passwordReset";
import { prunePhoneChanges } from "./phoneChange";
import { pruneRateLimits } from "./ratelimit";
import { pruneRegistrations } from "./registration";

/*
 * Scheduled housekeeping (Cloudflare cron trigger -> `scheduled` in index.ts). It only ever deletes rows that can no longer
 * grant anything and hold no evidence:
 *   - expired pending registrations / password resets (the latter hold no personal data; the former are blanked once used)
 *   - unfinished authenticator replacements that have expired (they hold an unused, encrypted secret)
 *   - old rate-limit windows
 *   - sign-in style OTP challenges that are expired or consumed, after a retention period
 *   - sessions that are revoked or past their absolute expiry, after a retention period
 * It NEVER touches: audit events (append-only), agreement-acceptance OTP challenges (they are evidence of acceptance),
 * ledger, payments, or anything else with an immutability trigger.
 */

export const SESSION_RETENTION_SECONDS = 30 * 86_400; // kept for a month after they stop being usable, for investigations
export const CHALLENGE_RETENTION_SECONDS = 86_400;

export interface MaintenanceResult {
  registrations: number;
  resetRequests: number;
  phoneChanges: number;
  authenticatorReplacements: number;
  rateLimits: number;
  challenges: number;
  sessions: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function pruneChallenges(
  db: Db,
  nowIso: string,
  retentionSeconds = CHALLENGE_RETENTION_SECONDS,
): Promise<number> {
  const cutoff = iso(Date.parse(nowIso) - retentionSeconds * 1000);
  return (
    await db.run(
      // AGREEMENT_ACCEPT challenges back signed agreements, so they stay even when unreferenced
      "DELETE FROM auth_challenges WHERE purpose <> 'AGREEMENT_ACCEPT' AND (expires_at < ? OR consumed_at < ?) AND NOT EXISTS (SELECT 1 FROM agreement_acceptances a WHERE a.otp_challenge_id = auth_challenges.id)",
      [cutoff, cutoff],
    )
  ).changes;
}

export async function pruneSessions(
  db: Db,
  nowIso: string,
  retentionSeconds = SESSION_RETENTION_SECONDS,
): Promise<number> {
  const cutoff = iso(Date.parse(nowIso) - retentionSeconds * 1000);
  return (
    await db.run(
      "DELETE FROM sessions WHERE revoked_at < ? OR absolute_expires_at < ? OR (expires_at < ? AND absolute_expires_at < ?)",
      [cutoff, cutoff, cutoff, cutoff],
    )
  ).changes;
}

/** Runs every prune; each is independent, idempotent and safe to run twice at once. Audits counts only, and only if something went. */
export async function runMaintenance(
  d: { db: Db },
  nowIso: string,
): Promise<MaintenanceResult> {
  const r: MaintenanceResult = {
    registrations: await pruneRegistrations(d, nowIso),
    resetRequests: await prunePasswordResets(d, nowIso),
    phoneChanges: await prunePhoneChanges(d, nowIso),
    authenticatorReplacements: await pruneAuthenticatorReplacements(d, nowIso),
    rateLimits: await pruneRateLimits(d.db, Date.parse(nowIso)),
    challenges: await pruneChallenges(d.db, nowIso),
    sessions: await pruneSessions(d.db, nowIso),
  };
  if (Object.values(r).some((n) => n > 0))
    await recordAudit(d.db, {
      id: randomToken(12),
      actorId: null,
      action: "system.maintenance_pruned",
      resourceType: "system",
      resourceId: "maintenance",
      createdAt: nowIso,
      details: r,
    });
  return r;
}
