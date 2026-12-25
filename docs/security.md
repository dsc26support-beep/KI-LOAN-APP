# Security notes (Phase 2 state)

Status: implemented pieces only. This is not a complete threat model.

## Implemented and tested
| Control | Where | Notes |
|---|---|---|
| Password hashing | `crypto.ts` | PBKDF2-HMAC-SHA256, salt, iteration count stored per hash (rehash path open). Argon2id not used (no native Workers support). **Default 100,000.** In local workerd 600,000 iterations ran in ~88 ms, but the *production* Workers cap is unverified: confirm in current Cloudflare docs/staging, then raise the default (OWASP guidance for PBKDF2-SHA256 is 600,000). |
| Owner auth | `auth.ts` | password + TOTP (or one-time recovery code) in one request; owner without enabled MFA can never obtain a session; generic 401 for every failure; dummy hash verified for unknown accounts. |
| Borrower auth | `auth.ts`, `otp.ts` | password then SMS OTP; step-1 response identical for valid/invalid accounts; OTP 5 min TTL, 5 attempts, single use, bound to user+purpose(+agreement hash), only keyed hash stored; per-phone resend cooldown (60 s) and daily cap. |
| SMS content | `SmsPort` | interface only accepts phone + code. No provider is wired: borrower login returns 503 instead of pretending. |
| TOTP | `totp.ts` | RFC 6238 vectors pass; ±1 step window; replay rejected via atomic last-step update. |
| Replacing the authenticator | `authenticator.ts` | needs a live owner session with a second factor proved in the last 5 minutes, the password, and a code from the new authenticator; the old one works until the switch; other sessions and old recovery codes end with it. |
| Secrets at rest | `encryption.ts` | AES-256-GCM, random nonce, context-bound AAD, key-id rotation. TOTP secret is stored this way. Key custody/rotation procedure is not written yet. |
| Sessions | `sessions.ts`, `http.ts` | random 256-bit token, HMAC-hashed at rest, `__Host-` HttpOnly Secure SameSite=Strict cookie, 30 min idle / 12 h absolute, server-side revoke, disabled users rejected. |
| CSRF | `app.ts` | Origin must equal `APP_ORIGIN` on every write (fails closed if unset) **plus** per-session `x-csrf-token` on authenticated writes. |
| RBAC | `app.ts` | deny by default, exact role match, owner session must be MFA-verified, denials audited. `requireStepUp` helper exists (5 min MFA recency) but no route uses it yet. |
| Rate limiting | `ratelimit.ts` | atomic UPSERT…RETURNING counters; per IP and per identifier; verified on real D1 under concurrency. |
| Audit | `audit.ts` | hash chain, redaction of sensitive keys, fork-proof via unique `prev_hash`; tamper-**evident** only. Failed-login entries hold only a keyed hash of the IP. |
| Input handling | `app.ts` | JSON content-type, 16 KB cap, field validation, parameterised SQL everywhere, internal errors never leaked. |
| Backups | `node/backup.ts` | AES-256-GCM with its own key (`BACKUP_KEY`, from the environment only), random nonce, header authenticated; never replaces a file; prints counts only. The export and `unseal` files are readable while they exist. Procedure: `backup-and-restore.md`. |
| Fail closed | `index.ts` | missing DB binding / pepper (<32 chars) / encryption key ⇒ all auth routes return 503. |

## Not implemented yet (do not assume present)
A notice to the OLD number after a phone change (needs an SMS template port), secret-key rotation runbook (custody: `backup-and-restore.md`), a real, owner-chosen malware scanning service connected and tested (the HTTP adapter exists, but uploads stay PENDING until SCANNER_* settings point at a service; see traceability), CSP for the web app, dependency/secret scanning in CI, logging/telemetry redaction pipeline, any route that uses the email port, Turnstile/bot defence, IP allow-listing for owner. (Done since this list was written: password reset, owner bootstrap/recovery, SMS and email adapters, session list/revoke, phone change; see `docs/traceability.md`.)

## Verified runtime facts (this repo, miniflare 4 / workerd, not Cloudflare production)
Migrations apply (including triggers), the `changes()`-based version guard aborts the whole batch, concurrent same-row commands let exactly one win, `UPSERT…RETURNING` works through `.first()`, mid-batch failure rolls back.
Not verified: real Cloudflare D1 service behaviour, production PBKDF2 cap, latency/cost.
Tooling note: `miniflare@5.x` (latest at time of work) had an undocumented options schema; the repo pins `miniflare@4`.
