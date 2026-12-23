# handoff: lost authenticator
updated: 2026-12-23 | branch: claude/replace-authenticator | PR 2 merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: let the lender replace a lost authenticator in the app. Fake data only.

## next-steps
1. PR 2 merged at the owner's OK; full handoff: .handoff/20261223-0332-lost-authenticator-merged.md
2. Offered: automatic tests on GitHub (CI).
3. Not started: schedules with custom dates and amounts; defining a product's fees.
4. Later: SMS provider, file storage and scanner, Sheets mirror, backups, settlement and hardship requests.

## state
- done: PR 1 (lender screens) merged
- done: Security > Set up a new authenticator; recovery code accepted in the re-confirm dialog
- done: migration 0021 applied to the hosted demo, code deployed; `hosted:check` 24/24
- done: vitest 474; `e2e` 445 (STEP_UP=1); `e2e:lender` 400; typecheck clean
- done: private preview artifact updated; owner told that the earlier 23/23 live check never opened the year-end screen (wrong address, now fixed)
- unverified: a real authenticator app on a real phone; any browser but Chromium

## decisions
- Old authenticator works until a code from the new one is proved, so a failed attempt cannot lock the owner out.
- Switch needs: live session, second factor in last 5 min (recovery code counts), password, new code. 10 min, 5 tries, same session.
- Success ends other sessions and replaces all recovery codes.
- New recovery codes only come with setting up the authenticator again.
- No authenticator AND no recovery code: offline procedure only (docs/owner-bootstrap.md).
- QR drawn on the device by our own encoder; change it only with an independent reader check (test pins a fingerprint).
- LIVE_LENDING_ENABLED stays false. Rates and fees are unverified fixtures.

## gotchas
- Never finish the replacement on the hosted demo: it would invalidate the owner's sign-in details. `hosted:check` starts and cancels only.
- Router address is `year-2026`, not `year/2026`; an unknown address silently shows Home.
- Browsers let a page block Escape on a dialog only once; the codes dialog reopens itself instead.
- Run `npm run web:version` after any change in apps/web/public; new JS files must be listed in sw.js.
- Hosted deploy goes through the Cloudflare API: dry-run build, bundle via a temporary D1, PUT script with keep_bindings secret_text, delete the temporary D1. Migrations first, recorded in d1_migrations.
- `hosted:check` needs the gitignored .hosted/sign-in.json, lost with the container.

## open-questions
- Accountant: unrecorded interest at write-off; calendar fiscal year.
