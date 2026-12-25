# Kiribati Loan Management PWA (work in progress)

**Status: working demo on fake data. Not production ready. Live lending is OFF and nothing here is legally approved.**
See `docs/traceability.md` for exactly what exists and what does not.

## Requirements
Node ≥ 22.5 and npm (the DB tests use the built-in `node:sqlite`, which prints an experimental warning).

## Setup and checks (same on Windows PowerShell and Bash)
```
npm ci
npm run typecheck
npm test
```
Expected: typecheck prints nothing; `Tests 523 passed (523)` (the D1 tests start a local workerd via miniflare and take a few seconds).

GitHub runs all of this, plus both browser walks below, on every pull request and every change to `main` (`.github/workflows/tests.yml`). It uses fake data, needs no secrets and deploys nothing.

## See it running (fake data, this computer only)
```
npm run demo
```
Open http://localhost:8787 in Chrome or Edge. The terminal lists one-time passwords for the lender and six sample borrowers (new ones every start) and prints the text-message codes; nothing is really sent. For the lender's authenticator code run `npm run demo:code`. The data disappears when you stop it.

- `npm run e2e:lender` walks the lender's less common work (declining, default to debt release, refunds, bank statements, year end, a lost authenticator) against its own fresh demo
- `npm run e2e` walks every screen in a real browser against a freshly started demo (needs Playwright with Chromium, which is not a dependency here)
- `npm run web:version` after changing anything in `apps/web/public`, so installed copies update; a test fails if you forget
- `npm run preview:build` makes a static click-through from a fresh demo. Hosting a demo copy: `docs/hosted-demo.md`

## One copy for each lender
The app is made for one lender. Another lender gets their own copy: own web address, own database, own keys. After signing in, they
open **Settings > Your business** to set the name, logo, main colour, contact details and payment instructions. No code is changed.

## Layout
- `apps/web/public/` the app people see: plain HTML, CSS and browser modules, no framework and no build step
- `scripts/demo-seed.ts` invented people and loans, created through the real commands; refuses a database that already has users
- `packages/domain/` pure, deterministic TypeScript: money (integer cents), dates, interest, allocation, schedules, release gate
- `migrations/0001_core.sql` core schema; invariants enforced with constraints/triggers; seeds nothing
- `tests/helpers/lending-fixtures.ts` shared synthetic fixtures for the lending tests (seed data, funded-loan builders, HTTP helpers); the tests themselves are `apps/api/test/lending-*.test.ts`, one file per area
- `scripts/operator.ts` operator CLI (`npm run operator -- --help`): migrate a local DB file, create/confirm/recover the owner. Local SQLite only; see `docs/owner-bootstrap.md`
- `tests/db/` migration invariant tests (SQLite stand-in; must be re-run on real D1 before relying on them)
- `scripts/backup.ts` encrypted backups and restore (`npm run backup -- --help`); see `docs/backup-and-restore.md`
- `docs/production-guide.md` every step before real borrower data may be used
- `docs/traceability.md` requirement status, plan, assumptions

## Safety rules in effect
- Candidate rates (12.5% / 5%) are a synthetic fixture only and are rejected by the gate outside demo/test.
- Unknown or malformed `APP_ENV` is treated as production; production requires `LIVE_LENDING_ENABLED=true`, an approved unexpired compliance review with evidence hash, a confirmed duration unit and a reviewed holiday calendar.
- No secrets in the repo. `.dev.vars` and `.env` are gitignored.
