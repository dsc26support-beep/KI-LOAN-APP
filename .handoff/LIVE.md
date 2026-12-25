# handoff: backups, restore, production guide
updated: 2026-12-26 (Tarawa) | branch: claude/project-thread-a7l1al (main merged in, incl. PR 11) | PR 9 draft (base main), not merged

## goal
Loan-management PWA for a small lender in South Tarawa. This round: free encrypted backups, a proved restore, a guide to every step before real borrowers. Fake data only.

## next-steps
1. PR 9: confirm GitHub checks and mergeable on the merge commit 7b9a4bb. Owner was asked to read the guide and say if it should be merged; merge only on their yes.
2. PRs 8 (new lender copy script) and 10 (Kiribati wording) come from OTHER threads. Do not edit without the owner's ask.
3. PR 10's migration is numbered 0024 (0024_wording): rename to 0025, because 0024_legal_checks is already on the hosted demo.
4. First real backup and restore on Cloudflare: guide part 4. Needs the owner's yes (temporary database).
5. Later: owner account on remote D1, backup of uploaded files, key rotation, failure warnings, reminder before a legal check or holiday year runs out.

## state
- done: `npm run backup` seal/verify/restore/unseal/compare (`apps/api/src/node/backup.ts`, `backupCli.ts`); `docs/backup-and-restore.md`, `docs/production-guide.md`
- done: drill with real wrangler export/import on two local D1s (`tests/db/backup-d1.test.ts`): identical
- done: tsc clean; vitest 548 after merging main; GitHub 3 of 3 on 56fb866 (before the merge)
- unverified: anything against real Cloudflare D1; browser walks not run locally this round

## decisions
- Owner chose daily backup BY HAND (WHY: free, no Cloudflare key in GitHub, no real data yet). Nightly GitHub or R2 only on a new ask.
- WHY own restore SQL: a plain export does not load back into D1 (rows come before the tables they point to), drops rowids, and large logos exceed the 100 KB statement limit.
- Tool never contacts Cloudflare, so it cannot overwrite a live database. Restores go into a NEW database; the old one stays as evidence.
- BACKUP_KEY is separate from ENCRYPTION_KEY and read from the environment only.
- LIVE_LENDING_ENABLED stays false and outside the app.

## gotchas
- Schedule sums use the hidden rowid of `payments`: any copy must keep order and numbers.
- wrangler's export turns a typed `\n` into a line break when the same value also has a real line break. Cannot be noticed later (docs, Known limits).
- `inspect()` compares the schema with `migrations/`: a hand-made schema change on D1 makes `seal` refuse.
- The gate closes on 1 January if that year's holidays are not confirmed.
- Hook: Bash commands max 500 chars and 10 separators; use scripts.
- Never finish the authenticator replacement on the hosted demo. One text code per phone per minute in browser walks.
- Hosted deploy: migration first, then Cloudflare API via a temporary D1, keep_bindings secret_text, delete the temporary D1.
- Cloud sessions cannot open developers.cloudflare.com; doc facts came from search results.

## open-questions
- Owner: merge PR 9? Order with 8 and 10? Branch protection on main?
- Lawyer: record keeping period, data stored abroad. Accountant: unrecorded interest at write-off; calendar fiscal year.
