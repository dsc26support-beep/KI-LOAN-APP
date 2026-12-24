# handoff: "Your business" page
updated: 2026-12-24 | branch: claude/your-business | PR 6 draft (base claude/custom-schedules), PR 5 draft; neither merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: lender sets own name, logo, colour, contact details, payment instructions. Fake data only.

## next-steps
1. GitHub checks: all 3 passed on 93aea62 (first run failed on a test fault, fixed: same borrower signed in twice within a minute).
2. Owner was asked "merge PR 5 and PR 6?"; awaiting answer. PR 5 first, then retarget PR 6 to main.
3. After that, in recommended order: loan products and fees screen; own wording and Kiribati language; feature switches; staff sign-ins; setup script for a new lender's copy.

## state
- done: migration 0022 (append-only versions, logos in D1); `apps/api/src/{profile,logo}.ts`; routes `/business-profile`, `/logo/<sha>`, `/manifest`
- done: `js/business.js` (page, branding), `js/brand.js` (contrast); Settings has tabs Your business / Security
- done: shown on top bar, sign-in, account, pay, receipts, PDF exports, home-screen manifest; new agreements freeze lender name/address/phone
- done: tsc clean; vitest 494; `e2e` 445; `e2e:lender` 532
- done: hosted demo has 0022 and the new code; hosted check passed; private preview artifact updated
- unverified: saving on the hosted demo; installing to a real home screen; any browser but Chromium; real phones

## decisions
- One copy per lender (own address, database, keys); no shared multi-lender app.
- Payment instructions only for signed-in people; name, logo, contact public. Borrowers see the date they last changed.
- Colour never refused, only darkened/lightened to 4.5:1.
- Logo redrawn on device to 256x256 PNG, stripped again on server; D1 because R2 is not enabled.
- LIVE_LENDING_ENABLED stays false. Rates and fees are unverified fixtures.

## gotchas
- `/business/...` was already income and costs; the profile lives at `/business-profile`.
- One text code per phone per minute: never sign the same borrower in twice in a browser walk.
- Hosted demo shows the standard name until the owner saves their own.
- Never finish the authenticator replacement on the hosted demo.
- `npm run web:version` after any change in apps/web/public; new JS files must be listed in sw.js.
- Hosted deploy: Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1; migrations first.
- `hosted:check` needs the gitignored .hosted/sign-in.json, lost with the container.

## open-questions
- Owner: merge PR 5 and PR 6? What next?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
