# handoff: custom repayment schedules
updated: 2026-12-23 | branch: claude/custom-schedules | PR 5 draft, not merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: lender sets own repayment dates and amounts. Fake data only.

## next-steps
1. Confirm the 3 GitHub checks on PR 5 (were still running; this push restarts them).
2. Merge PR 5 only when the owner asks.
3. Owner wants lenders to "own" (customise) their app. Recommended, awaiting answer: separate copy per lender; first build a "Your business" page (name, logo, colour, contact, hours, payment instructions).
4. After that: loan products and fees screen, own wording and Kiribati language, feature switches, staff sign-ins.

## state
- done: `js/schedule.js` (dialogs), `js/plan.js` (sums and dates); "Change dates or amounts" and "Choose my own dates and amounts"
- done: server names both figures on a wrong total, refuses dates over 10 years away, saves all rows in one statement
- done: tsc clean; vitest 481; `e2e` 445 (STEP_UP=1); `e2e:lender` 454
- done: hosted demo deployed, no migration; hosted check passed, files byte-identical; private preview artifact updated
- unverified: saving a custom schedule on the hosted demo; any browser but Chromium; real phones

## decisions
- Weekends and holidays are pointed out, never moved by themselves: the lender's own dates are a deliberate choice.
- Amounts are principal only; must equal principal owing exactly.
- Rows saved with json_each because D1 limits queries per request.
- Separate copies recommended over one shared app: only one active owner allowed, no lender id in any table, better privacy, far less work. Shared app only pays off with dozens of lenders.
- Stay locked in any customising: ledger rules, audit, sign-in security, signed agreements, live-lending switch, rates until legally checked, readable colours.
- LIVE_LENDING_ENABLED stays false. Rates and fees are unverified fixtures.

## gotchas
- A new schedule starts lateness afresh; old overdue status is not carried over. Late fees already charged stay. Borrower gets no message.
- App name and colours are hardcoded: index.html, manifest.webmanifest, js/app.js, app.css.
- Never finish the authenticator replacement on the hosted demo.
- `npm run web:version` after any change in apps/web/public; new JS files must be listed in sw.js.
- Hosted deploy: Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1; migrations first.
- `hosted:check` needs the gitignored .hosted/sign-in.json, lost with the container.

## open-questions
- Owner: separate copy per lender, and build "Your business" next?
- Owner, optional: branch protection on main; delete leftover branch claude/tests-must-fail.
- Accountant: unrecorded interest at write-off; calendar fiscal year.
