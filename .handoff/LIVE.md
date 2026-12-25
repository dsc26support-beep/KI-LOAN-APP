# handoff: legal check screen
updated: 2026-12-25 | PR 11 MERGED into main (9be44f6), checks green on main | branch claude/legal-check is finished: start new work from main

## goal
Loan-management PWA for a small lender in South Tarawa. This round: lender records legal checks of rates and fees, confirms public holidays. Fake data only.

## next-steps
1. Owner was asked "add reminders next?" (Today page warns before a legal check runs out or a holiday year needs confirming; WHY first: a missed one stops new lending and interest). Awaiting answer.
2. PRs 8 (new lender copy script), 9 (backups, production guide), 10 (Kiribati wording) come from OTHER project threads. Do not edit or merge without the owner's ask.
3. PR 10 now overlaps main: merge main in, fix business.js, owner.js, ui.js, sw.js, hosted-check, lender.mjs, README, traceability; rerun web:version. Rename its migration 0024_wording to 0025, because 0024_legal_checks is merged and applied on the hosted demo. Offered to the owner, not answered; its own thread may still be working on it.
4. Later: feature switches; staff sign-ins; storing the signed document (needs R2, may cost money).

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
- Owner: reminders next, or adjust PR 10? Order of 8, 9, 10?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
