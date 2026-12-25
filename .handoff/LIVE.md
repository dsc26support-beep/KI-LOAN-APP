# handoff: Kiribati language and the lender's own wording
updated: 2026-12-25 | branch: claude/project-thread-kp741u (from main, which has PRs 5, 6 and 7) | draft PR (base main), not merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: borrowers can switch between English and Kiribati on the first screens; the lender can reword six friendly messages. Fake data only.

## next-steps
1. A fluent speaker checks `docs/kiribati-translations.md` (255 texts, all drafts; the uncertain ones come first). Put corrections in `js/kiribati.js`, then `npm run translations` and `npm run web:version`.
2. Owner decides on merging the PR. Merge only on their yes.
3. Not deployed: the hosted demo needs migration 0024 first, then the new code.
4. After that: translate applying, application and receipts; feature switches; staff sign-ins; setup script for a new lender's copy.

## state
- done: `js/lang.js` (English text is the key), `js/kiribati.js` (rows: English, Kiribati, why uncertain), language button, draft notice
- done: migration 0024, `apps/api/src/wording.ts`, `POST /business-profile/wording`, Settings tab "Wording" (`js/wording.js`, `js/own.js`)
- unverified: every Kiribati text; any browser but Chromium; real phones

## decisions
- Agreements, signing, receipts, applying and lender screens stay in English. What is signed must not change; loan costs wait for checked money words.
- The draft is offered only where APP_ENV is demo or test (`KIRIBATI_CHECKED` in wording.ts).
- The lender cannot reword amounts, warnings or payment safety. Numbers of 6 or more digits are refused in messages: they belong with the dated payment instructions.
- Dates keep English month names, so a due date cannot be misread.
- LIVE_LENDING_ENABLED stays false. Demo rates and fees are unverified fixtures.

## gotchas
- A new text on a translated screen: write `t("English")` and add a row to kiribati.js; a unit test and the browser walk fail otherwise. Inside `(t) => …` callbacks the name `t` is taken.
- Never call `t()` at the top level of a file: it would keep the language the file was loaded in.
- A second step on the same screen goes through `showStep(() => nodes)`, so it survives a change of language.
- No screen or API records a compliance review or confirms the holiday calendar, so a real product cannot be opened yet (told the owner).
- One text code per phone per minute: never sign the same borrower in twice in a browser walk.
- Never finish the authenticator replacement on the hosted demo.
- Hosted deploy: migration first, then Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1.

## open-questions
- Owner: who will check the Kiribati text? Merge this PR?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
