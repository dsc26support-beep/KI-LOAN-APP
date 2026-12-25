# Owner bootstrap, recovery and operator CLI runbook

Status: library, tests and an operator CLI are done and exercised against a **local SQLite file** (what `wrangler dev` uses as its local
D1). **A remote Cloudflare D1 backend is NOT built**: it needs the owner's approval, a Cloudflare account, and verification that the
Cloudflare API runs a batch atomically (the owner guards depend on that). Nothing here has been run against production or any real account.

## Rules
- There is **no HTTP route** for bootstrap, first enrolment or recovery without a recovery code. The router is deny-by-default; tests assert 404 for the obvious paths.
- Exactly one OWNER. Once MFA is enabled, bootstrap refuses permanently (`OWNER_EXISTS`). An owner row that this flow did not
  create is never replaced.
- An owner without enabled MFA can never obtain a session (`ownerLogin`), so a half-finished bootstrap grants nothing.
- A bootstrap that was **never confirmed** may be redone (lost QR code). That replaces the pending owner; its old secret and password stop working.
- Nothing secret is stored in plaintext: password = PBKDF2 hash, TOTP secret = AES-256-GCM (context `mfa:<userId>`), recovery codes = keyed hashes.
- Nothing secret is audited: audit rows carry only the action, the new user id and a keyed IP hash (`offline`).
- Owner password: at least 14 characters, not digits only, must not contain the part of the email before `@`.
  (Engineering default, not owner-approved policy.)

## The operator CLI
`npm run operator -- <command> --sqlite <file> [options]` (`scripts/operator.ts`; logic and tests in `apps/api/src/node/operatorCli.ts`).
It only wraps the library calls above; it adds no authentication logic.

| Command | What it does |
|---|---|
| `migrate --create --yes` | applies pending migrations to a local file (`--create` makes a new one; a mistyped path never creates a database) |
| `owner-status` | read-only: owner present?, account status, authenticator none/pending/enabled, unused recovery codes, live sessions. No secrets |
| `bootstrap-owner --identifier <email> --yes` | creates the owner with a pending authenticator; prints the TOTP secret and URI once |
| `confirm-owner --identifier <email> --yes` | asks for the passphrase and a current code; enables MFA; prints 10 recovery codes once |
| `recover-owner --identifier <email> --confirm-identifier <email> --yes` | offline recovery (see below) |

Safety rules the CLI enforces (all tested):
- Secrets are **never** accepted as arguments (a `--password`-style flag is refused). Passphrases come from a hidden prompt, or one line of
  stdin per prompt when not a terminal. The pepper and keyring come from the environment: `SESSION_PEPPER`, `ENCRYPTION_KEY_ID`, `ENCRYPTION_KEY`
  (the SAME values the Worker uses, otherwise the stored authenticator secret cannot be read by the Worker).
- One-time secrets are printed only to an interactive terminal; `--allow-non-tty` overrides that knowing logs may keep them.
- Every write needs `--yes`; recovery also needs the identifier repeated. Errors show a code and a short message, never a password, key, SQL or stack trace.
- Exit codes: 0 done, 1 refused/failed, 2 usage error. A passphrase typed twice that does not match changes nothing.

## Procedure (local or staging-like database)
1. Create a database file: `npm run operator -- migrate --sqlite ./dev.db --create --yes`.
2. Put the three environment values in the shell for this one run only (never in a file in the repo, never in chat).
3. `bootstrap-owner`; scan the secret into an authenticator app; clear the terminal. Do not paste the secret anywhere.
4. `confirm-owner` with a current code. Store the 10 recovery codes **offline** (printed, in a safe). They cannot be shown again.
5. Sign in through the normal owner login with the next code (the enrolment code is rejected as a replay; wait for the next 30-second step).
6. Check with `owner-status`.

## Lost or new phone, with a recovery code left
Done in the app, no operator needed: lender sign-in, "I cannot use my authenticator", then Security, "Set up a new authenticator".
It asks for the password and a code from the new authenticator, then gives 10 new recovery codes. See `apps/api/src/authenticator.ts`.

## Recovery (lost authenticator AND recovery codes, or forgotten password)
`recover-owner` (library: `recoverOwner` in `apps/api/src/ownerRecovery.ts`). Offline only: never SMS or email.
1. In one atomic step it sets the new password (same rules), unlocks the account, revokes every session, deletes the old authenticator and all
   unused recovery codes (used ones stay as a record), and installs a fresh pending TOTP secret (printed once).
2. The owner cannot sign in yet. Run `confirm-owner` with the new password and a current code; it issues 10 new recovery codes.
3. Nothing from before the recovery (password, authenticator, codes, sessions) works any more.
If the person asking is not demonstrably the owner, do not run it: recovery hands the account to whoever holds database access.

## Doing this for a real D1 (NOT built)
For a NEW lender's copy this is not needed: the sign-in is made in a local file, which is then loaded into the empty D1
(`docs/new-lender.md`). What follows is about a D1 already in use, for example to recover an owner.

Needed before it can be done, each requiring the owner's approval: a Cloudflare account and D1 database; migrations applied with
`wrangler d1 migrations apply` (the repo's `migrations/` is the source); a verified way to run the same library calls against the remote
database with atomic batches (a one-off authenticated Worker invocation or the D1 HTTP API, neither verified); and the Worker secrets set so the CLI
and the Worker share the pepper and keyring. Until then use a local file.

## Housekeeping
A daily `scheduled` handler (`apps/api/src/maintenance.ts`) prunes dead rows only; see the file header for exactly what it never touches.
The cron line in `wrangler.jsonc` is a placeholder (not created on Cloudflare; needs owner approval).

## Known limits
- No expiry on a pending bootstrap. New recovery codes come only with setting up the authenticator again.
- Single owner only. Staff or a second owner would need a separate, owner-approved design.
- `migrate` is a local-file convenience (it records applied files in `operator_migrations`); it is not the D1 migration mechanism.
- The hidden-prompt code path (raw terminal mode) is only exercised manually-by-design: tests inject the prompts and the piped-stdin path was run for real.
