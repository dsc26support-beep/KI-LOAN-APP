import type { Db } from "./db";
import { rateLimitHit } from "./ratelimit";
import { AppError } from "./util";

/*
 * Email provider adapter (Resend REST API; one concrete provider behind the EmailPort). NOTHING in the app calls it yet: it is the
 * port + adapter only, so a later route (e.g. "your password was changed") has a safe sender to use.
 *
 * The port carries a recipient and a FIXED notice kind. There is no free-text subject or body, so no caller can put balances, names,
 * ID numbers or codes into an email, and no header/content injection is possible. Templates below are the only text ever sent.
 *
 * Safety properties (all tested with a fake fetch; no real email has ever been sent from this repository):
 *  - OFF unless fully configured: any missing/odd setting returns null.
 *  - Outside production, real sends go ONLY to an explicit test allowlist.
 *  - Global daily cap, single attempt (no retries, no duplicates), 8 s timeout, fixed provider host (no SSRF).
 *  - Every failure is the same generic 503; errors never contain the address, credentials or provider output.
 * Sender-domain verification (SPF/DKIM/DMARC) and deliverability to Kiribati mailboxes are UNVERIFIED and must be set up with the provider.
 */

export type EmailNoticeKind = "PASSWORD_CHANGED" | "SIGN_IN_ALERT";

/** Provider port. Only a fixed notice kind, never free text. */
export interface EmailPort {
  sendNotice(toEmail: string, kind: EmailNoticeKind): Promise<void>;
}

export const EMAIL_TEMPLATES: Record<
  EmailNoticeKind,
  { subject: string; text: string }
> = {
  PASSWORD_CHANGED: {
    subject: "Your password was changed",
    text: "The password on your loan account was just changed. If this was you, no action is needed. If it was not you, contact the lender straight away.",
  },
  SIGN_IN_ALERT: {
    subject: "New sign-in to your account",
    text: "Your loan account was just signed in to. If this was you, no action is needed. If it was not you, change your password and contact the lender straight away.",
  },
};

export interface EmailConfig {
  provider?: unknown; // "resend"
  apiKey?: unknown; // secret
  from?: unknown; // verified sender address
  appEnv?: unknown;
  testAllowlist?: unknown; // comma-separated addresses; required outside production
  dailyCap?: unknown; // default 100 per UTC day, whole service
}

export interface EmailDeps {
  db: Db;
  now: () => string;
  fetch?: typeof fetch;
}

export const DEFAULT_EMAIL_DAILY_CAP = 100;
export const EMAIL_TIMEOUT_MS = 8_000;
const RESEND_URL = "https://api.resend.com/emails";

/** Deliberately plain: one @, no whitespace/control characters/angle brackets/commas, so no header or recipient-list injection. */
export const EMAIL_ADDRESS =
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

const UNAVAILABLE = () =>
  new AppError(503, "EMAIL_UNAVAILABLE", "Email is temporarily unavailable");

const list = (v: unknown): string[] =>
  typeof v === "string"
    ? v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];

export function buildEmailPort(
  cfg: EmailConfig,
  deps: EmailDeps,
): EmailPort | null {
  if (cfg.provider !== "resend") return null;
  const key = cfg.apiKey;
  const from = cfg.from;
  if (typeof key !== "string" || key.length < 16 || /\s/.test(key)) return null;
  if (typeof from !== "string" || !EMAIL_ADDRESS.test(from)) return null;

  const production = cfg.appEnv === "production";
  const testAllowlist = list(cfg.testAllowlist);
  if (!testAllowlist.every((a) => EMAIL_ADDRESS.test(a))) return null;
  if (!production && testAllowlist.length === 0) return null;
  const capRaw =
    cfg.dailyCap === undefined ? DEFAULT_EMAIL_DAILY_CAP : Number(cfg.dailyCap);
  if (!Number.isInteger(capRaw) || capRaw < 1 || capRaw > 100_000) return null;

  const doFetch = deps.fetch ?? fetch;

  return {
    async sendNotice(toEmail: string, kind: EmailNoticeKind): Promise<void> {
      const tpl = Object.hasOwn(EMAIL_TEMPLATES, kind)
        ? EMAIL_TEMPLATES[kind]
        : undefined;
      if (!tpl || typeof toEmail !== "string" || !EMAIL_ADDRESS.test(toEmail))
        throw UNAVAILABLE();
      if (!production && !testAllowlist.includes(toEmail.toLowerCase()))
        throw UNAVAILABLE();
      const nowMs = Date.parse(deps.now());
      if (!(await rateLimitHit(deps.db, "email-global", capRaw, 86_400, nowMs)))
        throw UNAVAILABLE();

      let ok = false;
      try {
        const res = await doFetch(RESEND_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            from,
            to: [toEmail],
            subject: tpl.subject,
            text: tpl.text,
          }),
          signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
        });
        ok = res.ok;
        await res.arrayBuffer().catch(() => undefined); // drain; content never read or logged
      } catch {
        ok = false;
      }
      if (!ok) throw UNAVAILABLE();
    },
  };
}
