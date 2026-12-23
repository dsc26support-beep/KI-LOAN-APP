# handoff: lost-authenticator-merged
project: kiribati-loans (repo https://github.com/dsc26support-beep/KI-LOAN-APP, PUBLIC)
type: code
generated: 2026-12-23 03:32 UTC
goal: Original mobile-first loan-management PWA for a small owner-operated lender in South Tarawa. Cloudflare Workers + D1, plain-JS web app, AUD integer cents, double-entry books. Fake data only until the owner approves otherwise.

## next-steps  <!-- resume here -->
1. Confirm PR 2 is merged (owner said merge, 2026-12-23): `git log --oneline -3 origin/main`. Start new work on a new branch from main.
2. Suggested, not chosen by owner: automatic tests on GitHub (`.github/workflows`, run `npm ci`, `npm run check`; no CI exists yet).
3. Owner's choice after that: schedules with custom dates and amounts; defining a product's fees; settlement and hardship requests.
4. Later: SMS provider (paid), R2 file storage + scanner (paid), Sheets mirror, backups, OpenAPI, production runbook.

## state
- done: server and lender/borrower screens for the routine work; status per feature in `docs/traceability.md`
- done: PR 1 (missing lender screens) merged
- done: PR 2, replace a lost authenticator in the app
- done: live demo runs PR 2 code, migration 0021 applied: https://kiribati-loans-staging.dsc26-support.workers.dev
- done: private preview artifact updated (slug 9d52e382-cd46-4f9a-92ed-341f30a98844, version 1797996299-d1a5, 17 files)

## changes (PR 2)
- A `migrations/0021_authenticator_replacement.sql`, `apps/api/src/authenticator.ts`, `apps/web/public/js/authenticator.js`, `js/qr.js`
- M `apps/api/src/app.ts` (3 routes), `recovery.ts`, `ownerRecovery.ts`, `maintenance.ts`, `js/app.js` (recovery code in the re-confirm dialog)

## decisions
- Old authenticator works until a code from the new one is proved — a failed attempt must not lock the owner out
- Switch needs session + second factor in last 5 min (recovery code counts) + password + new code; 10 min, 5 tries, same session
- QR drawn on the device — secret never goes to a drawing service
- No authenticator AND no recovery code: offline procedure only, `docs/owner-bootstrap.md`
- Write-off covers recorded principal, interest, fees only — payoff figure overstated the loss; accountant to confirm
- Payment order: interest, principal, fees, then excess credit
- LIVE_LENDING_ENABLED=false; rates 12.5%/5% and AUD 10 fees are unverified fixtures, never active in production
- Needs owner approval first: production deploy, paid resources, real SMS/email, resetting the demo database, merging PRs

## verified
- works: vitest 474, typecheck, `e2e` 445 (STEP_UP=1), `e2e:lender` 400, `hosted:check` 24/24
- unverified: real authenticator app on a real phone; any browser but Chromium; year-end button beyond the request it sends
- corrected: earlier 23/23 live check never opened the year-end screen (wrong address)

## gotchas
- Never finish the authenticator switch on the live demo — it invalidates the owner's sign-in details
- `.hosted/sign-in.json` is gitignored and lost with the container; without it `hosted:check` cannot sign in
- No working wrangler token: deploy through the Cloudflare connector. Dry-run build (`--env staging --minify --outdir`), pass bundle + web files through a temporary D1 import, check its hash, upload assets, PUT script with `keep_bindings: ["secret_text"]`, delete the temporary D1. Apply new migrations first and add them to `d1_migrations`
- Do not touch the owner's other Worker `mainkt`
- After any change in `apps/web/public`: `npm run web:version`; new JS files go in `sw.js` FILES
- Unknown screen address silently shows Home; year screen is `year-2026`
- D1 limits queries per request — batch statements
- Changing `js/qr.js` needs a new check with an independent QR reader (test pins a fingerprint)
- `gh` GraphQL is blocked: use `gh api` REST; leave draft with `POST pulls/N/ccr/ready_for_review`

## git
- branch: claude/replace-authenticator (merged by PR 2), clean

## open-questions
- Which next step?
- Accountant: unrecorded interest at write-off; calendar fiscal year; chart of accounts
