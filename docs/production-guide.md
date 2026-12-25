# Production guide: every step before real borrower data

**Real borrowers must not be entered yet.** The steps marked *Not built* or *Decision* below are still open, and `LIVE_LENDING_ENABLED` stays `false`
until the last one is done. This guide is a work list, not legal advice.

- **Ready**: the code exists and is tested on fake data. It still has to be done on the real system.
- **Not built**: code or a written procedure is missing.
- **Decision**: only the owner (or their lawyer or accountant) can settle it.
- **Pays or creates**: needs the owner's yes, because it costs money or makes something new on Cloudflare or another service.

Do the parts in order. Write the date and the person beside each step when it is done.

## 1. Law, money rules and people

| # | Step | State |
|---|---|---|
| 1.1 | A lawyer in Kiribati confirms: licence to lend, limits on interest and fees, what a borrower must be told, digital signatures, debt collection, privacy | Decision |
| 1.2 | The lawyer confirms how long records and backups are kept, and whether borrower data may be stored outside Kiribati | Decision |
| 1.3 | The accountant approves the chart of accounts, rounding, interest on the repayment day, write-offs, interest never recorded, and the year-end close | Decision |
| 1.4 | Real rates, fees, limits and days of grace. The 12.5% and 5% in the demo are invented figures and the app refuses them in production | Decision |
| 1.5 | The privacy notice and consent borrowers agree to. The app has no screen or record for consent | Decision, Not built |
| 1.6 | Who holds the keys, who makes the daily backup, and who does it when that person is away | Decision |

## 2. Missing parts of the app

| # | Step | State |
|---|---|---|
| 2.1 | Creating the first lender account in a Cloudflare database. The operator commands only work on a local file (`docs/owner-bootstrap.md`) | Not built |
| 2.2 | In Settings, Legal check: record the lawyer's approval of the exact terms, and confirm the year's public holidays. Without both, the app refuses every real loan product. Keep the signed document yourself: the app stores only its name and fingerprint | Ready |
| 2.3 | A backup of uploaded files (receipts and payment proof), with a tested restore | Not built |
| 2.4 | Replacing `ENCRYPTION_KEY`. The Worker reads one key only: changing it locks the lender's authenticator. A written procedure is needed | Not built |
| 2.5 | A warning when something fails (errors, failed sign-ins, a missed backup, a daily job that did not run) | Not built |
| 2.6 | Names, dates of birth and phone numbers are stored readable in the database (backups are encrypted). Accept this or have it built | Decision |
| 2.7 | A notice to the old number when a borrower's phone changes | Not built |
| 2.8 | A security review by somebody who did not write the app | Decision, may cost money |

`docs/traceability.md` lists every other gap. Read its TODO rows with the lawyer and the accountant, and move any they need into this table.

## 3. Services

| # | Step | State |
|---|---|---|
| 3.1 | Cloudflare account: a second person who can get in, two-step sign-in for both, recovery codes on paper | Ready |
| 3.2 | Choose the plan. Free stops answering when the daily limits are passed and keeps 7 days of history; Paid keeps 30 | Decision, Pays or creates |
| 3.3 | A web address owned by the business | Decision, Pays or creates |
| 3.4 | Text messages (`docs/sms-provider.md`): borrowers cannot register, sign in or sign without them. Test on Kiribati networks | Ready, Pays or creates |
| 3.5 | A **private** R2 bucket for receipts, bound as `RECEIPTS` | Ready, Pays or creates. Only after 2.3 |
| 3.6 | A malware scanning service (`SCANNER_*`). Without one no file can be used as proof, so no transfer or payment that needs proof can be recorded | Ready, Pays or creates |
| 3.7 | Email (`docs/email-provider.md`), only if wanted | Ready, Pays or creates |

## 4. Rehearsal on Cloudflare, fake data only

| # | Step | State |
|---|---|---|
| 4.1 | On GitHub, protect `main` so that nothing merges before the checks pass | Decision |
| 4.2 | Export the hosted demo and `seal` it: the first real use of `docs/backup-and-restore.md` | Ready |
| 4.3 | Load that backup into a new, temporary database, run `compare`, see `identical`, delete the temporary database | Ready, Pays or creates |
| 4.4 | Deploy a version, then go back: `npx wrangler rollback --env staging`. This returns the **code only**, never the database, so a new migration must also work with the previous code | Ready |
| 4.5 | Confirm that the daily cleaning job runs, and how strong the password setting may be on real Workers (`docs/security.md`) | Ready |
| 4.6 | Go through every task on real phones, including iPhone and an old Android, on a slow connection | Ready |

## 5. Make the production system

Only after parts 1 to 4. It stays empty and closed to lending.

1. Create the database (Pays or creates): `npx wrangler d1 create kiribati-loans-production`. Put its id, and the real address as `APP_ORIGIN`, in
   `wrangler.jsonc` under `env.production`. Leave `LIVE_LENDING_ENABLED` at `"false"`.
2. `npm ci`, `npm run check`, `npx wrangler deploy --dry-run --env production`.
3. `npx wrangler d1 migrations apply DB --env production --remote`. **Never** load demo data.
4. Make new secrets, different from the demo's. Store them first in the two places named in `docs/backup-and-restore.md`, then set each one:
   `npx wrangler secret put SESSION_PEPPER --env production`, and the same for `ENCRYPTION_KEY_ID` and `ENCRYPTION_KEY`.
   Make and store `BACKUP_KEY` too. It is not set on Cloudflare.
5. `npx wrangler deploy --env production`.
6. Create the lender's account (2.1), sign in, set up the authenticator, keep the 10 recovery codes on paper.
7. Settings: business details, payment instructions, bank and mobile accounts, loan products, holidays, then the legal check (2.2).
8. Make the first backup, restore it into a separate temporary database, and see `identical`.
   Sign in to a local copy of it with the stored keys: this proves that the keys on paper are the right ones.

## 6. The last check before the first real borrower

Every answer must be yes. The owner signs and dates it.

- [ ] Every step in parts 1 to 5 is done, or the owner has accepted the gap in writing after advice
- [ ] The lawyer's approval is recorded in the app, has not expired, and matches the loan product offered
- [ ] This year's public holidays are confirmed (from 1 December, next year's too)
- [ ] A backup from today exists in two places, neither of them Cloudflare
- [ ] A restore on Cloudflare was identical within the last 7 days
- [ ] Two people can open the backups and can get into Cloudflare
- [ ] The person making daily backups has done it alone, from the written steps
- [ ] No fake people, products or payments are in the production database
- [ ] It is written down whom to call, and who may decide to restore

Only then does the owner, and nobody else, set `LIVE_LENDING_ENABLED` to `true`. Start with a few borrowers and check every figure by hand for the first weeks.

## 7. Afterwards

| How often | What |
|---|---|
| Every day | backup; compare payments with the bank and mobile money |
| Every week | copy a backup to the second place and check it is really there |
| Every month | `verify` the newest backup; reconcile; lock the month |
| Every 3 months | full restore drill on a new temporary database; check who has access |
| Every change to the app | backup first; checks pass; try it on the demo; migration, then deploy; know how to go back |
| Every December | confirm next year's public holidays. Without that the app stops new lending and interest on 1 January, and it gives no reminder |
| Every year | year-end close with the accountant; renew the legal check before its last day, when the app stops new lending |
