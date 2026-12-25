# handoff: setup script for a new lender's copy
updated: 2026-12-25 | branch: claude/project-thread-uq0sft (from main, which has PR 7) | draft PR, not merged

## this round
- done: `npm run lender` (`scripts/new-lender.ts`): dry-run, prepare, owner, finish; guide `docs/new-lender.md`; tsc clean; vitest 517
- done: full local run of a made-up copy (real prompts, import into local D1, sign-in over HTTP on wrangler dev)
- unverified: every Cloudflare command in the guide (rehearsed with --local / --dry-run only)
- gap told in the guide: no way to recover a locked-out owner on a hosted D1; no backup routine
- shared now: `scripts/d1-export.ts` (also used by hosted:prepare), `scripts/terminal-io.ts` (also used by operator)

# previous round: loan products screen (PR 7, merged)

## goal
Loan-management PWA for a small lender in South Tarawa. This round: lender sets up own loan products and fees. Fake data only.

## next-steps
1. Owner reviews the setup script PR. Merge only on their yes.
2. Then, in recommended order: own wording and Kiribati language; feature switches; staff sign-ins.

## state
- done: migration 0023 (terms immutable, products.row_version, status = offered or not); `apps/api/src/lending/products.ts`; routes `/products`, `/:id`, `/:id/{change,offer,stop}`
- done: `js/products.js` (pages, shared term rows), `js/terms.js` (sums, words); Settings tab "Loan products"; borrower sees cost before applying
- done: tsc clean; vitest 509; `e2e` 447; `e2e:lender` 625
- done: hosted demo has 0023 and the new code; hosted check passed incl. product pages; private preview artifact updated
- unverified: adding or changing a product on the hosted demo (done only on local copies)
- unverified: any browser but Chromium; real phones

## decisions
- WHY versioned: a borrower must keep the terms they applied under or signed. A change makes a new version; sent applications and loans keep theirs; drafts on old terms must be restarted.
- Demo/test copies always make synthetic terms, other copies always real ones that wait for a compliance review.
- 50%/fortnight and $1,000,000 are typing-mistake limits, not legal ones.
- LIVE_LENDING_ENABLED stays false. Demo rates and fees are unverified fixtures.

## gotchas
- No screen or API records a compliance review or confirms the holiday calendar, so a real product cannot be opened yet (told the owner).
- `defineFee` refuses once anybody has applied under the version (PRODUCT_IN_USE).
- products inserted by SQL default to DRAFT (hidden); seeds must set status ACTIVE.
- One text code per phone per minute: never sign the same borrower in twice in a browser walk.
- Never finish the authenticator replacement on the hosted demo.
- `npm run web:version` after any change in apps/web/public; new JS files must be listed in sw.js.
- Hosted deploy: migration first, then Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1.

## open-questions
- Owner: what next?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
