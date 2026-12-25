# handoff: legal check screen
updated: 2026-12-25 | branch: claude/legal-check (from main, which has PR 7) | PR 11 draft (base main), not merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: lender records legal checks of rates and fees, confirms public holidays. Fake data only.

## next-steps
1. Owner was asked "merge the legal check PR (11) into main?"; awaiting answer. Merge only on their yes. Recommended to them: 11 first, then adjust 10 to fit (WHY: 0024_legal_checks is already on the hosted demo).
2. PRs 8 (new lender copy script), 9 (backups, production guide), 10 (Kiribati wording) come from OTHER project threads. Do not edit or merge without the owner's ask.
3. Whichever of PR 10 and 11 merges second: merge main in, fix overlaps in business.js, owner.js, ui.js, sw.js, hosted-check, lender.mjs, README, traceability; rerun web:version. PR 10's migration is also numbered 0024 (0024_wording): rename it to 0025, because 0024_legal_checks is already applied on the hosted demo.
4. Later: reminder before a check or holiday year runs out; feature switches; staff sign-ins.

## state
- done: migration 0024; `apps/api/src/lending/legal.ts`; `holidaysConfirmed`, `holidayYears` in `load.ts`; routes `/legal`, `/legal/:id`, `/legal/:id/reviews`, `/holidays/confirm`; `js/legal.js`
- done: tsc clean; vitest 534; e2e 440 (without STEP_UP wait); e2e:lender 678; GitHub 3 of 3 on 547e525
- done: hosted demo has 0024 and the new code, all files match; hosted check passed incl. the legal page; private preview artifact updated
- unverified: recording a check or confirming holidays on the hosted demo (done only on local copies); browsers other than Chromium

## decisions
- WHY a check is tied to one version: a lawyer approves exact numbers. Changed terms need a new check; checked terms cannot get new fees.
- Append-only, newest counts: a refusal takes back an approval at once and history stays.
- Document never uploaded (R2 is off): only name and SHA-256, worked out on the device.
- Holidays confirmed per year by count, because holidays are only ever added. From 1 December next year is needed too, as new due dates reach into it.
- LIVE_LENDING_ENABLED stays outside the app, so no screen can turn on real lending.
- Demo/test: records can be tried but the gate ignores them (synthetic terms only).

## gotchas
- `product_versions.holiday_calendar_reviewed` is no longer read by the gate.
- The gate closes on 1 January if that year is not confirmed. This also freezes interest and new charges.
- Hook: Bash commands max 500 chars and 10 separators; use scripts.
- One text code per phone per minute in browser walks. Never finish the authenticator replacement on the hosted demo.
- Hosted deploy: migration first, then Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1.
- After a deploy a file or two can be served old for about a minute: compare again before worrying.

## open-questions
- Owner: merge PR 11? In which order with 8, 9, 10?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
