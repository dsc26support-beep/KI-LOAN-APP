# Hosted demo copy

A copy on Cloudflare for looking around with **fake data only**. It is reachable by anyone who has the address, so it must never hold a real person, product or payment.

| | |
|---|---|
| Address | https://kiribati-loans-staging.dsc26-support.workers.dev |
| Worker and database | `kiribati-loans-staging` (both) |
| Mode | `APP_ENV=demo`, `LIVE_LENDING_ENABLED=false`: only products marked synthetic work |
| Off | text messages (so borrowers cannot sign in or register), email, file uploads (so no transfer or payment proof), malware scan |

First deployed on 22 December 2026 through the Cloudflare API rather than with wrangler, because no working API token was available. Same Worker code, files, settings and database as below. The wrangler steps have only been dry-run: they need a token with Workers Scripts Edit and D1 Edit.

## Deploy from nothing
1. `npm run hosted:prepare` writes the import file, secrets and sign-in details to `.hosted/` (gitignored). It refuses to overwrite.
2. `npx wrangler d1 create kiribati-loans-staging`, then put the id in `wrangler.jsonc` under `env.staging`.
3. `npx wrangler d1 execute DB --env staging --remote --file .hosted/seed.sql` (empty database only).
4. `npx wrangler deploy --env staging --secrets-file .hosted/secrets.json`
5. `APP_URL=https://kiribati-loans-staging.dsc26-support.workers.dev npm run hosted:check`
6. Give `.hosted/sign-in.txt` to the owner privately, then delete `.hosted/`.

Later code changes: `npm run check`, `npm run web:version`, new migrations with `npx wrangler d1 migrations apply DB --env staging --remote`, then step 4 without `--secrets-file`.

Backups: `docs/backup-and-restore.md` with `--env staging`. Not run against this copy yet; never restore over it.

## Remove it
`npx wrangler delete --env staging` and `npx wrangler d1 delete kiribati-loans-staging`. This removes the copy and its fake data for good.
