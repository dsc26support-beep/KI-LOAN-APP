# handoff: lender screens
updated: 2026-12-23 | branch: claude/lender-screens | PR 1 (draft, open)

## goal
Loan-management PWA for a small lender in South Tarawa. This round: build the lender screens that were missing. Fake data only.

## next-steps
1. Owner to decide: merge PR 1 into main (asked, not answered).
2. Not started: replace a lost authenticator inside the app; schedules with custom dates and amounts; defining a product's fees.
3. Later: SMS provider, file storage and scanner, Sheets mirror, backups, CI, settlement and hardship requests.

## state
- done: decline, holidays, refunds, fees and cancelling them, default to debt release, statements, year-end close, account rename/close
- done: hosted demo updated 2026-12-23; `hosted:check` 23/23
- done: vitest 463; `e2e` 445 (with STEP_UP=1); `e2e:lender` 345; typecheck clean
- private preview artifact updated
- unverified: year-end button beyond the request it sends (demo year not over; server close has its own tests); any browser but Chromium

## decisions
- Write-off covers recorded principal, interest and fees only. The dialog now shows that amount, because the payoff figure included unrecorded interest and overstated the loss. Accountant must confirm the policy.
- Decline reason stays in the audit record; the borrower sees only the outcome and gets no message.
- Decline works with the lending gate closed: refusing is always safe.
- 512 KB body limit for statement import only; all other JSON routes keep 16 KB.
- Statement lines and matches saved in one statement each: D1 limits queries per request.
- "Cash" account type removed from the form: the server refuses it.
- Hosted demo was not reseeded, to keep the owner's data and sign-in.
- LIVE_LENDING_ENABLED stays false. Rates and fees are unverified fixtures.

## gotchas
- Run `npm run web:version` after any change in apps/web/public; new JS files must be listed in sw.js.
- Hosted deploy goes through the Cloudflare API, not wrangler (no working token): build with a dry run, pass the bundle through a temporary D1, PUT the script with keep_bindings secret_text, delete the temporary D1.
- `hosted:check` needs the gitignored .hosted/sign-in.json, which is lost with the container.
- Refunds and recovered money need a proof file: local demo only while uploads are off.
- "Charge a fee" is hidden on the hosted demo: its agreements only have a late fee.
- Preview builder must wait for the network to go idle before reloading, or it crashes.

## open-questions
- Merge PR 1?
- Accountant: treatment of unrecorded interest at write-off; calendar fiscal year.
