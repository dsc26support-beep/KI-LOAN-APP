import { createApp } from "./app";
import { AuthDeps } from "./auth";
import { D1DatabaseLike, d1Adapter } from "./db";
import { runMaintenance } from "./maintenance";
import { buildEmailPort } from "./email";
import { buildSmsPort } from "./sms";
import { R2BucketLike, r2ObjectStore } from "./attachments";
import { buildScannerPort } from "./scanner";

export interface Env {
  DB?: D1DatabaseLike;
  // PRIVATE R2 bucket for receipts (no public access, no custom domain). Without it uploads answer 503.
  RECEIPTS?: R2BucketLike;
  APP_ENV?: string;
  APP_ORIGIN?: string;
  LIVE_LENDING_ENABLED?: string;
  // secrets (wrangler secret put) - never in files
  SESSION_PEPPER?: string;
  ENCRYPTION_KEY_ID?: string;
  ENCRYPTION_KEY?: string;
  // SMS (all optional; without a complete, valid set SMS stays OFF and sign-in/registration answer 503)
  SMS_PROVIDER?: string; // "twilio"
  SMS_FROM?: string;
  SMS_TEST_ALLOWLIST?: string; // REQUIRED outside production: the only numbers that may receive real texts
  SMS_ALLOWED_PREFIXES?: string;
  SMS_DAILY_CAP?: string;
  TWILIO_ACCOUNT_SID?: string; // secret
  TWILIO_AUTH_TOKEN?: string; // secret
  // Email (all optional; without a complete, valid set email stays OFF)
  EMAIL_PROVIDER?: string; // "resend"
  EMAIL_FROM?: string;
  EMAIL_TEST_ALLOWLIST?: string; // REQUIRED outside production
  EMAIL_DAILY_CAP?: string;
  EMAIL_API_KEY?: string; // secret
  // Malware scanner (all optional; without a complete, valid set uploads stay PENDING and cannot back evidence)
  SCANNER_PROVIDER?: string; // "http"
  SCANNER_URL?: string; // https URL of the owner's scanning service
  SCANNER_TIMEOUT_MS?: string; // 1000-30000, default 15000
  SCANNER_TOKEN?: string; // secret
}

/** Fails closed: without a DB binding, a session pepper and an encryption key there is no authentication at all. */
export function buildAuthDeps(env: Env): AuthDeps | null {
  if (
    !env.DB ||
    !env.SESSION_PEPPER ||
    env.SESSION_PEPPER.length < 32 ||
    !env.ENCRYPTION_KEY ||
    !env.ENCRYPTION_KEY_ID
  )
    return null;
  const db = d1Adapter(env.DB);
  const now = () => new Date().toISOString();
  return {
    db,
    // null (=> 503 on every SMS-dependent route) unless the provider settings are complete, valid and safe; see sms.ts
    sms: buildSmsPort(
      {
        provider: env.SMS_PROVIDER,
        accountSid: env.TWILIO_ACCOUNT_SID,
        authToken: env.TWILIO_AUTH_TOKEN,
        from: env.SMS_FROM,
        appEnv: env.APP_ENV,
        testAllowlist: env.SMS_TEST_ALLOWLIST,
        allowedPrefixes: env.SMS_ALLOWED_PREFIXES,
        dailyCap: env.SMS_DAILY_CAP,
      },
      { db, now },
    ),
    // null unless complete, valid and safe; nothing calls it yet (see email.ts)
    email: buildEmailPort(
      {
        provider: env.EMAIL_PROVIDER,
        apiKey: env.EMAIL_API_KEY,
        from: env.EMAIL_FROM,
        appEnv: env.APP_ENV,
        testAllowlist: env.EMAIL_TEST_ALLOWLIST,
        dailyCap: env.EMAIL_DAILY_CAP,
      },
      { db, now },
    ),
    pepper: env.SESSION_PEPPER,
    keyring: {
      activeKeyId: env.ENCRYPTION_KEY_ID,
      keys: { [env.ENCRYPTION_KEY_ID]: env.ENCRYPTION_KEY },
    },
    now,
  };
}

export default {
  /** Cron trigger. Fails closed like the router: without the database binding there is nothing to do, and it never throws secrets. */
  scheduled: async (_event: unknown, env: Env) => {
    if (!env.DB) return;
    await runMaintenance({ db: d1Adapter(env.DB) }, new Date().toISOString());
  },
  fetch: (req: Request, env: Env) =>
    createApp({
      appOrigin: env.APP_ORIGIN,
      auth: buildAuthDeps(env),
      // scanner is null (uploads stay PENDING and unusable as evidence) unless the settings are complete, valid and safe; see scanner.ts
      files: env.RECEIPTS
        ? {
            store: r2ObjectStore(env.RECEIPTS),
            scanner: buildScannerPort({
              provider: env.SCANNER_PROVIDER,
              url: env.SCANNER_URL,
              token: env.SCANNER_TOKEN,
              timeoutMs: env.SCANNER_TIMEOUT_MS,
            }),
          }
        : undefined,
      env: {
        appEnv: env.APP_ENV,
        liveLendingEnabled: env.LIVE_LENDING_ENABLED,
      },
    })(req),
};
