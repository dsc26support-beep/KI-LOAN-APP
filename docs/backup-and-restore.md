# Backup and restore

**Status (25 December 2026):** the commands work, and a full restore has been proved identical on this repo's *local* D1 with fake data.
Nothing here has been run against a real Cloudflare database. The first run on Cloudflare is a step in `docs/production-guide.md`.

## The choices

| Option | Cost | Protects against | Owner decision needed? |
|---|---|---|---|
| **A. Time Travel**: Cloudflare keeps the database's history by itself | Free, last 7 days | a recent mistake. Not a lost account. It overwrites the database in place | No, always on |
| **B. Export, encrypt, keep a copy away from Cloudflare** (built here) | Free | a mistake, a deleted database, a lost Cloudflare account | No, but somebody must do it every day |
| C. The same, run every night by GitHub | Free within GitHub's allowance | as B, without relying on a person | **Yes**: a Cloudflare key with write access to the database would be stored in GitHub |
| D. Nightly copy to Cloudflare file storage (R2) | Free to 10 GB a month, then paid | a mistake, a deleted database. Not a lost account | **Yes**: a new Cloudflare resource, and R2 must be switched on for the account |
| E. Workers Paid plan: 30 days of Time Travel | Paid | a mistake noticed late | **Yes**: a paid service |

Use **A and B together** from the first day. The owner chose B by hand, every day (26 December 2026, Tarawa time). C is the best next step if exports are being missed.

Sources, read on 25 December 2026 through search results (this machine could not open the pages, so check them again before launch):
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/),
[export and import](https://developers.cloudflare.com/d1/best-practices/import-export-data/),
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## The keys to keep

Losing the first one makes every backup useless. Nobody can recover it.

| Key | Needed for | Where |
|---|---|---|
| `BACKUP_KEY` | opening backups | two places away from the computer and away from the backups: a password manager and a printed copy in a safe |
| `ENCRYPTION_KEY`, `ENCRYPTION_KEY_ID`, `SESSION_PEPPER` | the lender's authenticator and recovery codes in a restored copy. Cloudflare never shows them again after they are set | the same two places |

Make the backup key once, then store it: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
It must be different from `ENCRYPTION_KEY`. Never put a key in the repo, a chat, an email or a command's options.

## Every day: make a backup

Do it when nobody is using the app: the database does not answer while it is being exported. `DB --env production` is the live database;
for the hosted demo use `--env staging`.

1. Put the key in this window only.
   - PowerShell: `$env:BACKUP_KEY = Read-Host "Backup key"`
   - Bash: `read -rs BACKUP_KEY && export BACKUP_KEY`
2. Make the folder once: `mkdir backups` (git ignores it).
3. `npx wrangler d1 export DB --env production --remote --output backups/export.sql`
4. `npm run backup -- seal --sql backups/export.sql --out backups/2027-01-31.klbackup --delete-sql`
5. Wait for `OK: encrypted, and a trial restore was identical`. Compare the counts of borrowers, loans and payments with the app.
6. Copy the `.klbackup` file to a second place that is not Cloudflare and not this computer. Close the window.

If step 4 reports an error, there is **no** backup for today. `export.sql` is still there and is readable: export again, or ask for help,
then delete it. If PowerShell loses the options after `--`, use `npx tsx scripts/backup.ts` in place of `npm run backup --`.

Suggested keeping: 30 daily, 12 monthly, and one for every closed year. How long the law requires is a question for the lawyer.

## Every month: check that a restore works

`npm run backup -- verify --in backups/<file>` rebuilds the newest backup in memory and compares it with the original's fingerprints.
Four times a year do the full drill below with a **new, separate** database, then delete that database. Write down the date and result.

## When something goes wrong

Write down the time, then **do not change anything in the database**.

### A mistake in the last 7 days, and the database still exists
Time Travel can go back to any minute, but it **replaces the live database**: everything recorded after that minute disappears.
1. Make a backup first (above), so that nothing is lost for good.
2. `npx wrangler d1 time-travel info DB --env production --timestamp <time>` shows the point it would return to.
3. The owner decides. `npx wrangler d1 time-travel restore DB --env production --timestamp <time>`. Keep the bookmark it prints: it undoes the restore.
4. Continue at "After any restore".

### The database or the account is lost, or the mistake is older
The backup goes into a **new** database. The old one is not touched and stays as evidence.
1. `npm run backup -- verify --in backups/<file>`
2. `npm run backup -- unseal --in backups/<file> --sql backups/load.sql` (readable: delete it after step 4)
3. Create the new database (**owner approval: a new Cloudflare resource**): `npx wrangler d1 create kiribati-loans-production-2`.
   Put its name and id in `wrangler.jsonc` under `env.production`. From here on `DB` means the new database. Check the id twice.
4. `npx wrangler d1 execute DB --env production --remote --file backups/load.sql`. Then delete `load.sql`.
5. Prove it, before anybody uses it:
   `npx wrangler d1 export DB --env production --remote --output backups/check.sql`, then
   `npm run backup -- compare --in backups/<file> --sql backups/check.sql`. It must say `identical`. Delete `check.sql`.
6. Do steps 1 and 2 of "After any restore".
7. If the code is newer than the backup: `npx wrangler d1 migrations apply DB --env production --remote`.
8. On a new account, set the secrets again **with the same values**. Then `npx wrangler deploy --env production`.

### After any restore
A restore also brings back what had been changed since: ended sign-ins, old passwords, used recovery codes, released blocks.
1. End every sign-in:
   `npx wrangler d1 execute DB --env production --remote --command "UPDATE sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL"`
2. If a password or phone was changed because it was stolen, change it again before opening the app.
3. Compare the bank and mobile money statements with the app from the backup's date, and enter what is missing.
4. The lender sets up a new authenticator (Security), which also replaces the recovery codes.
5. Tell borrowers whose records were affected. Ask the lawyer whether anybody else must be told.

## Practise on this computer (fake data)
`npx vitest run tests/db/backup-d1.test.ts` does the whole drill with the real export and import commands on two local databases.
It runs on GitHub for every pull request too. `npm run backup -- restore --in <file> --sqlite <new file>` rebuilds a backup as a local file to look at.

## What is checked
- `seal` refuses a database that is cut short, damaged, has different tables or rules from its migrations, an audit record that does not
  add up, or books that do not balance. It then opens the sealed file again, rebuilds it and compares every table.
- The comparison covers every row of every table, SQLite's row numbers, the counters, and all tables, indexes and rules.
- The file is sealed with AES-256-GCM: without the key it cannot be read, and any change to it is noticed.

## Why not just keep Cloudflare's export file?
It is readable by anybody who finds it. It also **cannot be loaded back as it is**: local D1 refused it (`no such table: main.journals`),
because rows are written before the tables they point to exist. A logo over 100 KB would also break D1's limit on one statement.
`unseal` writes SQL without either problem.

## Known limits
- **Uploaded files are not in the backup**, only the list of them. File storage is not set up yet; before it is, its own backup must exist.
- Whatever was recorded after the last backup is lost if Time Travel cannot be used: up to one day with daily backups.
- Wrangler's export changes a value that holds both a line break and a typed `\n` (backslash and n): the typed one becomes a line break too.
  Only boxes with several lines (address, payment instructions, reasons) could hold both. This happens before our tool sees the file, so it
  cannot be noticed. Seen in wrangler 4.177 on local D1; not checked on Cloudflare.
- An export does not carry row numbers. Rows are numbered again from 1 in the same order. That is exact for payments, which are never
  deleted, and those are the only ones the app does sums with.
- A backup needs this repo's code of the same age or newer. Keep the code as well (GitHub, plus a copy).
