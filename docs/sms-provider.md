# SMS provider runbook

Status: adapter built and tested with a fake `fetch` (`apps/api/src/sms.ts`, `apps/api/test/sms.test.ts`). **No real message has ever been
sent from this repository, no provider account exists, and nothing here has been verified against the live provider.** Turning it on needs
the owner's approval (it costs money and texts real people).

## What it is
One adapter behind the existing `SmsPort` (`sendAuthCode(phone, code)`): Twilio's Messages REST API. The port only ever carries a phone
number and a one-time code. The message text is fixed: "Your verification code is NNNNNN. It expires in 5 minutes. Do not share it with anyone."

## Off by default (fail closed)
Without a complete, valid configuration `sms` is `null` and every SMS-dependent route answers 503 (sign-in, registration, password reset,
agreement acceptance). Invalid settings also mean off, never a guess.

## Settings
| Name | Kind | Meaning |
|---|---|---|
| `SMS_PROVIDER` | var | must be `twilio` |
| `TWILIO_ACCOUNT_SID` | **secret** | `AC` + 32 hex |
| `TWILIO_AUTH_TOKEN` | **secret** | at least 16 characters. Use `wrangler secret put`; never a file, never chat, never logs |
| `SMS_FROM` | var | E.164 number, `MG…` messaging-service SID, or 3-11 character alphanumeric sender id |
| `SMS_TEST_ALLOWLIST` | var | comma-separated E.164. **Required whenever `APP_ENV` is not `production`**: only these numbers can receive real texts |
| `SMS_ALLOWED_PREFIXES` | var, optional | e.g. `+686,+61`; anything else is refused (SMS-pumping defence) |
| `SMS_DAILY_CAP` | var, optional | whole-service messages per UTC day, default 200 |

## Safety properties (tested)
- Staging/demo can never text a real borrower: without an allowlist the adapter is off; with one, other numbers are refused before any call.
- Single attempt, 8 s timeout, fixed host `api.twilio.com`; no retries (a retry could text someone twice).
- Every failure is one generic 503; no phone number, code, credential or provider output appears in errors.
- Blocked sends (bad prefix, not allow-listed) do not use up the daily cap; the cap counts attempts that reached the provider.
- Existing per-phone limits (1/min, 10/day) and per-IP limits still apply before the adapter is reached.

## Before enabling (owner decisions, not made)
1. Choose and contract the provider; confirm it can deliver to Kiribati (+686) numbers and what sender id is allowed/registered. **Unverified.**
2. Confirm per-message price and set `SMS_DAILY_CAP` to a budget the owner accepts.
3. Set `SMS_ALLOWED_PREFIXES` to the countries borrowers actually live in.
4. Put the secrets in the correct environment only (staging and production use different credentials).
5. Test in staging with the allowlist containing only the owner's own phone.

## Known limits
- Provider delivery receipts/webhooks are not handled; a "sent" text is only "accepted by the provider".
- Login and registration still differ slightly for real vs unknown numbers on a provider outage (503 only when a message would have been sent): a small, documented enumeration signal.
- Only the Twilio adapter exists. Another provider is another adapter behind the same port.
- Email: port and adapter exist but nothing uses them yet; see `docs/email-provider.md`.
