# Email provider runbook

Status: **port and adapter only.** Nothing in the app sends email yet (no route calls it). No real email has ever been sent from this
repository; tests use a fake `fetch`. Code: `apps/api/src/email.ts`; tests: `apps/api/test/email.test.ts` (9).

## What it is
`EmailPort.sendNotice(toEmail, kind)` with a closed list of kinds (`PASSWORD_CHANGED`, `SIGN_IN_ALERT`). Subject and body are fixed
templates in `EMAIL_TEMPLATES`. There is no free-text input, so a caller cannot put balances, names, ID numbers or codes in an email, and
header/recipient-list injection is not possible (recipient regex rejects whitespace, commas, angle brackets and newlines).
One provider: Resend REST API, fixed host `api.resend.com`.

## Safety properties (tested)
- OFF (`null`) unless provider, key (>=16 chars, no whitespace) and sender address are all valid.
- Outside production, `EMAIL_TEST_ALLOWLIST` is required and is the only set of recipients that can be emailed.
- Global daily cap (default 100 per UTC day, key `email-global`); rejected sends still count.
- One attempt, 8 s timeout, no retries; every failure is the same generic `503 EMAIL_UNAVAILABLE` with no address, key or provider output.

## Settings (none are set in this repo)
| Name | Kind | Notes |
|---|---|---|
| `EMAIL_API_KEY` | secret (`wrangler secret put`) | never in files |
| `EMAIL_PROVIDER` | var | `resend` |
| `EMAIL_FROM` | var | a sender address on a domain verified with the provider |
| `EMAIL_TEST_ALLOWLIST` | var | comma-separated; required outside production |
| `EMAIL_DAILY_CAP` | var | optional, 1 to 100000 |

## Not done / unverified
- No consumer: a "password was changed" or sign-in alert still needs a route, a stored borrower email (borrowers register by phone only today)
  and a decision on consent. Do not add an email column without an owner-approved privacy decision.
- Sender-domain verification (SPF, DKIM, DMARC), deliverability to Kiribati mailboxes, provider pricing and terms are UNVERIFIED.
- No delivery receipts or bounce handling. Providers are interchangeable behind the port; Resend is an engineering default, not an owner decision.
