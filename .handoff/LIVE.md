# handoff: automatic tests on GitHub
updated: 2026-12-23 | branch: claude/github-tests (merged by PR 3) | main at 9dc63d2

## goal
Loan-management PWA for a small lender in South Tarawa. This round: run all checks on GitHub for every pull request and change to main. Fake data only.

## next-steps
1. Owner, optional: branch protection rule on main requiring the 3 checks; delete leftover branch claude/tests-must-fail.
2. Owner to choose next: schedules with custom dates and amounts; defining a product's fees; settlement and hardship requests.
3. Later: SMS provider (paid), R2 file storage + scanner (paid), Sheets mirror, backups, OpenAPI, production runbook.
4. Fuller background: .handoff/20261223-0332-lost-authenticator-merged.md

## state
- done: PR 1, 2, 3 merged at the owner's OK
- done: .github/workflows/tests.yml, 3 checks: code + tests + trial Cloudflare build; two browser walks
- done: all 3 green on PR 3 and on main after the merge; PR 4 (closed, never merged) broke one screen text on purpose and was caught by 2 checks
- app code unchanged this round; hosted demo not redeployed, no need
- unverified: real authenticator app on a real phone; any browser but Chromium

## decisions
- No secrets in the checks, read-only access, nothing deployed: the repo is public.
- Hosted demo not checked from GitHub: would need the owner's sign-in details stored there.
- GitHub's actions pinned to commit ids, so a moved version tag cannot change what runs.
- Playwright installed only inside the browser job (pinned 1.63.0), not an app dependency.
- STEP_UP=1 kept in the check although it waits five minutes: it guards money actions.
- LIVE_LENDING_ENABLED stays false. Rates and fees are unverified fixtures.

## gotchas
- A new push to a pull request cancels its run in progress.
- Failed checks do not block merging until the owner adds the rule.
- This session cannot delete remote branches or read Actions settings (403).
- Screenshots of a failed walk: artifact on the run, 7 days.
- After any change in apps/web/public: `npm run web:version`, else the code check fails.
- Never finish the authenticator switch on the hosted demo.
- `hosted:check` needs the gitignored .hosted/sign-in.json, lost with the container.

## open-questions
- Asked, not answered: custom repayment schedules (my pick: fee amounts are still unverified) or product fees?
- Accountant: unrecorded interest at write-off; calendar fiscal year; chart of accounts.
