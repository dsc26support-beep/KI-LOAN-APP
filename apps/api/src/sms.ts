import type { SmsPort } from "./auth";
import { E164 } from "./auth";
import type { Db } from "./db";
import { rateLimitHit } from "./ratelimit";
import { AppError } from "./util";

/*
 * SMS provider adapter (Twilio REST API; one concrete provider behind the SmsPort). The port only ever carries a phone number and a
 * one-time code, never balances, names or ID numbers.
 *
 * Safety properties (all tested with a fake fetch; no real message has ever been sent from this repository):
 *  - OFF unless fully configured: any missing/odd setting returns null and every SMS-dependent route answers 503.
 *  - Outside production, real sends go ONLY to an explicit test allowlist, so staging/demo can never text a real borrower.
 *  - Optional destination-prefix allowlist and a global daily cap, against SMS-pumping fraud and runaway cost.
 *  - Single attempt (no retries, so no duplicate texts/costs), 8 s timeout, fixed provider host (no SSRF).
 *  - Every failure is the same generic 503; errors never contain the phone number, the code, credentials or provider output.
 * Country coverage, sender-id registration and prices for Kiribati are UNVERIFIED and must be checked with the provider.
 */

export interface SmsConfig {
  provider?: unknown; // "twilio"
  accountSid?: unknown; // AC… (secret)
  authToken?: unknown; // (secret)
  from?: unknown; // E.164 number, MG… messaging service SID, or 3-11 character alphanumeric sender id
  appEnv?: unknown;
  testAllowlist?: unknown; // comma-separated E.164; required outside production
  allowedPrefixes?: unknown; // optional comma-separated, e.g. "+686,+61"
  dailyCap?: unknown; // default 200 messages per UTC day, whole service
}

export interface SmsDeps {
  db: Db;
  now: () => string;
  fetch?: typeof fetch;
}

export const DEFAULT_SMS_DAILY_CAP = 200;
export const SMS_TIMEOUT_MS = 8_000;
const TWILIO_HOST = "https://api.twilio.com";

const UNAVAILABLE = () =>
  new AppError(
    503,
    "SMS_UNAVAILABLE",
    "Text messages are temporarily unavailable",
  );

const list = (v: unknown): string[] =>
  typeof v === "string"
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

export function buildSmsPort(cfg: SmsConfig, deps: SmsDeps): SmsPort | null {
  if (cfg.provider !== "twilio") return null;
  const sid = cfg.accountSid;
  const token = cfg.authToken;
  const from = cfg.from;
  if (typeof sid !== "string" || !/^AC[0-9a-f]{32}$/i.test(sid)) return null;
  if (typeof token !== "string" || token.length < 16) return null;
  if (
    typeof from !== "string" ||
    !(
      E164.test(from) ||
      /^MG[0-9a-f]{32}$/i.test(from) ||
      /^[A-Za-z][A-Za-z0-9 ]{2,10}$/.test(from)
    )
  )
    return null;

  const production = cfg.appEnv === "production";
  const testAllowlist = list(cfg.testAllowlist);
  if (!testAllowlist.every((n) => E164.test(n))) return null;
  // fail closed: a non-production deployment without an explicit test allowlist sends nothing
  if (!production && testAllowlist.length === 0) return null;
  const prefixes = list(cfg.allowedPrefixes);
  if (!prefixes.every((p) => /^\+[1-9]\d{0,5}$/.test(p))) return null;
  const capRaw =
    cfg.dailyCap === undefined ? DEFAULT_SMS_DAILY_CAP : Number(cfg.dailyCap);
  if (!Number.isInteger(capRaw) || capRaw < 1 || capRaw > 100_000) return null;

  const doFetch = deps.fetch ?? fetch;
  const auth = `Basic ${btoa(`${sid}:${token}`)}`;
  const url = `${TWILIO_HOST}/2010-04-01/Accounts/${sid}/Messages.json`;

  return {
    async sendAuthCode(toPhone: string, code: string): Promise<void> {
      if (!E164.test(toPhone) || !/^\d{4,10}$/.test(code)) throw UNAVAILABLE();
      if (prefixes.length && !prefixes.some((p) => toPhone.startsWith(p)))
        throw UNAVAILABLE();
      if (!production && !testAllowlist.includes(toPhone)) throw UNAVAILABLE();
      const nowMs = Date.parse(deps.now());
      if (!(await rateLimitHit(deps.db, "sms-global", capRaw, 86_400, nowMs)))
        throw UNAVAILABLE();

      const form = new URLSearchParams({
        To: toPhone,
        Body: `Your verification code is ${code}. It expires in 5 minutes. Do not share it with anyone.`,
      });
      form.set(/^MG/i.test(from) ? "MessagingServiceSid" : "From", from);
      let ok = false;
      try {
        const res = await doFetch(url, {
          method: "POST",
          headers: {
            authorization: auth,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(SMS_TIMEOUT_MS),
        });
        ok = res.ok;
        await res.arrayBuffer().catch(() => undefined); // drain; the content is never read or logged
      } catch {
        ok = false;
      }
      if (!ok) throw UNAVAILABLE();
    },
  };
}
