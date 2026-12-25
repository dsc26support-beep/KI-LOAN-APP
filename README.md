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
Expected: typecheck prints nothing; `Tests 525 passed (525)` (the D1 tests start a local workerd via miniflare and take a few seconds).

GitHub runs all of this, plus both browser walks below, on every pull request and every change to `main` (`.github/workflows/tests.yml`). It uses fake data, needs no secrets and deploys nothing.

## See it running (fake data, this computer only)
```
npm run demo
```
Open http://localhost:8787 in Chrome or Edge. The terminal lists one-time passwords for the lender and six sample borrowers (new ones every start) and prints the text-message codes; nothing is really sent. For the lender's authenticator code run `npm run demo:code`. The data disappears when you stop it.

- `npm run e2e:lender` walks the lender's less common work (declining, default to debt release, refunds, bank statements, year end, a lost authenticator) against its own fresh demo
- `npm run e2e` walks every screen in a real browser against a freshly started demo (needs Playwright with Chromium, which is not a dependency here)
- `npm run translations` after changing a Kiribati text in `apps/web/public/js/kiribati.js`, so the list for the reviewer follows
- `npm run web:version` after changing anything in `apps/web/public`, so installed copies update; a test fails if you forget
- `npm run preview:build` makes a static click-through from a fresh demo. Hosting a demo copy: `docs/hosted-demo.md`

## One copy for each lender
The app is made for one lender. Another lender gets their own copy: own web address, own database, own keys. After signing in, they
open **Settings > Your business** to set the name, logo, main colour, contact details and payment instructions. No code is changed.

## English and Kiribati
Borrowers switch language with the button at the top. The sign-in pages, home, my loan, report a payment and account are in both
languages. Applying, receipts, agreements and all lender screens are in English only; an agreement must read exactly as it was signed.

**The Kiribati text is a draft that no fluent speaker has checked** (`docs/kiribati-translations.md`). Every Kiribati page says so, and
borrowers can choose it only where `APP_ENV` is `demo` or `test`. After a full check, set `KIRIBATI_CHECKED` in `apps/api/src/wording.ts`
and remove the draft notice in `apps/web/public/js/app.js`.

The lender can put six friendly messages in their own words, in both languages, under **Settings > Wording**. Amounts, warnings,
payment safety texts and agreements cannot be changed there.

## Layout
- `apps/web/public/` the app people see: plain HTML, CSS and browser modules, no framework and no build step
- `scripts/demo-seed.ts` invented people and loans, created through the real commands; refuses a database that already has users
- `packages/domain/` pure, deterministic TypeScript: money (integer cents), dates, interest, allocation, schedules, release gate
- `migrations/0001_core.sql` core schema; invariants enforced with constraints/triggers; seeds nothing
- `tests/helpers/lending-fixtures.ts` shared synthetic fixtures for the lending tests (seed data, funded-loan builders, HTTP helpers); the tests themselves are `apps/api/test/lending-*.test.ts`, one file per area
- `scripts/operator.ts` operator CLI (`npm run operator -- --help`): migrate a local DB file, create/confirm/recover the owner. Local SQLite only; see `docs/owner-bootstrap.md`
- `tests/db/` migration invariant tests (SQLite stand-in; must be re-run on real D1 before relying on them)
- `docs/traceability.md` requirement status, plan, assumptions

## Safety rules in effect
- Candidate rates (12.5% / 5%) are a synthetic fixture only and are rejected by the gate outside demo/test.
- Unknown or malformed `APP_ENV` is treated as production; production requires `LIVE_LENDING_ENABLED=true`, an approved unexpired compliance review with evidence hash, a confirmed duration unit and a reviewed holiday calendar.
- No secrets in the repo. `.dev.vars` and `.env` are gitignored.
