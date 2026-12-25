# handoff: reminders for legal checks and holidays
updated: 2026-12-25 | branch: claude/legal-reminders (from main, which has PR 11) | PR 12 draft (base main), not merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: Today page warns before a legal check or holiday year runs out. Fake data only.

## next-steps
1. Owner was asked "merge the reminders PR (12) into main?"; awaiting answer. Merge only on their yes, once the 3 GitHub checks pass on the newest commit (commits after f52fbff only touch this file).
2. PRs 8 (new lender copy script), 9 (backups, production guide), 10 (Kiribati wording) come from OTHER project threads. Do not edit or merge without the owner's ask.
3. PR 10 overlaps main: merge main in, fix business.js, owner.js, ui.js, sw.js, hosted-check, lender.mjs, README, traceability; rerun web:version. Rename its migration 0024_wording to 0025, because 0024_legal_checks is merged and applied on the hosted demo. Offered to the owner, not answered; its own thread may still be working on it.
4. Later: feature switches; staff sign-ins; storing the signed document (needs R2, may cost money); reminders by email or text (paid, needs approval).

## state
- done: `GET /legal-reminders` (`legalReminders` in `apps/api/src/lending/legal.ts`), `reminderWords` in `js/terms.js`, `reminderNote` in `js/legal.js`, shown in home of `js/owner.js`. No migration
- done: tsc clean; vitest 542; e2e 440 (without STEP_UP wait); e2e:lender 700; GitHub 3 of 3 on f52fbff
- done: hosted demo runs this code, all files match, hosted check 28 of 28; private preview artifact updated
- unverified: browsers other than Chromium; real phones

## decisions
- WHY reminders: a missed date makes the release gate stop new loans, charges and interest with no warning.
- 30 days ahead for checks; next year's holidays from 1 November, a month before the gate needs them.
- Only terms on offer or still in use, so unused products do not nag. Never-checked products are not listed; their own page says so.
- Practice copies show reminders too, with a line that nothing is really stopped, so the owner can see and try it on the demo.
- Read-only and same helpers as the gate, so the two cannot disagree. LIVE_LENDING_ENABLED stays outside the app.

## gotchas
- Hook: Bash commands max 500 chars and 10 separators; use scripts.
- Cloudflare calls may wait for the owner's approval; if one closes unanswered it did not run. Check state, then ask again.
- Hosted deploy: migration first, then Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1. A file or two can be served old for about a minute.
- One text code per phone per minute in browser walks. Never finish the authenticator replacement on the hosted demo.

## open-questions
- Owner: merge PR 12? Adjust PR 10 next? Order of 8, 9, 10?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
