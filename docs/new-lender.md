# Setting up a copy for a new lender

Each lender gets their own web address, database and keys. Nothing is shared between copies and no code is changed.

**Status:** every step on your computer has been run with a made-up lender, including signing in to the finished copy locally. The three
Cloudflare commands have only been rehearsed; **nobody has yet put a real lender's copy online this way.**

**A new copy cannot lend.** It starts with `LIVE_LENDING_ENABLED=false` and no products, rates or fees. The lender can sign in, fill in
their business details and prepare products. Leave the switch off: turning lending on is a separate decision that needs a legal review,
a checked holiday calendar and work that is not built yet.

## See it first
```
npm ci
npm run lender -- dry-run --id tarawa-example --address https://loans-tarawa-example.example-account.workers.dev
```
This shows all nine steps for a made-up lender, then deletes what it made. It creates nothing on Cloudflare.

## What only you can do
The script never contacts Cloudflare. These are yours:

- [ ] Agree with the lender whose Cloudflare account is used and who pays. Check Cloudflare's current prices and limits first.
- [ ] Choose a short name, such as `tarawa-example`, and the address (below).
- [ ] Have the lender with you for step 2, with an authenticator app on their phone.
- [ ] Sign in to Cloudflare with `npx wrangler login`, then check with `npx wrangler whoami` that it is the right account.
- [ ] Run the commands in steps 3, 6 and 7. They change your Cloudflare account.
- [ ] Store the keys safely (step 5) and delete the leftovers (step 9).

**The address** is one of these:
- free: `https://loans-<short name>.<your account name>.workers.dev`
- your own: for example `https://loans.example.org`. The domain must already be in the same Cloudflare account, and the address must not
  be in use by anything else.

## The steps
Replace `tarawa-example` and the address with the real ones. If a step says "Stopped", do not go on; it tells you why.

1. **Make the settings, keys and empty database.**
   `npm run lender -- prepare --id tarawa-example --address <address> --yes`
2. **Create the lender's sign-in.** The lender types their own passphrase (at least 14 characters), adds the setup key to their
   authenticator app, types the 6-digit code and writes down the 10 recovery codes on paper. You should not see or keep any of these.
   Clear the window afterwards.
   `npm run lender -- owner --id tarawa-example --email <lender's email> --yes`
3. **Create the database on Cloudflare.** Copy the `database_id` it shows. If it offers to change your settings file, answer no.
   If it says the name is already used, stop.
   `npx wrangler d1 create loans-tarawa-example --location oc`
4. **Record the database id and check everything.**
   `npm run lender -- finish --id tarawa-example --database-id <id> --yes`
5. **Store the keys.** Put `secrets.json` and `wrangler.jsonc` from `.lenders/tarawa-example/` in two safe private places, such as a
   password manager and a locked-away USB stick. Never use email or chat. Cloudflare keeps
   using its copy but never shows it again. **If the app ever has to be put up again and the keys are lost, the lender's authenticator
   and recovery codes stop working.**
6. **Load the database, once.** If it fails part way, do not run it again on the same database: ask for help.
   `npx wrangler d1 execute DB --config .lenders/tarawa-example/wrangler.jsonc --remote --file .lenders/tarawa-example/import.sql`
7. **Put the app online.** If it warns that a Worker with this name already exists, stop.
   `npx wrangler deploy --config .lenders/tarawa-example/wrangler.jsonc --secrets-file .lenders/tarawa-example/secrets.json`
8. **Check it with the lender.** Open the address, sign in, and fill in **Settings > Your business**. The loan products page must be empty.
9. **Delete the leftovers.** Once the lender has signed in and step 5 is done, delete `secrets.json`, `import.sql` and `database.sqlite`
   from `.lenders/tarawa-example/`. Keep `wrangler.jsonc` there for updates.

## Off until you set it up
| Missing | What it means | To turn it on |
|---|---|---|
| Text messages | borrowers cannot register or sign in | an SMS account, which costs money: `docs/sms-provider.md` |
| File uploads | no receipts or payment proof | a private R2 bucket for this lender only, named in their `wrangler.jsonc` |
| Malware scan | uploaded files cannot be used as proof | a scanning service |
| Email | nothing in the app sends email yet | `docs/email-provider.md` |

Use separate accounts or keys for each lender.

## Updating a copy later
Run `npm run check` first, then for each lender:
```
npx wrangler d1 migrations apply DB --config .lenders/tarawa-example/wrangler.jsonc --remote
npx wrangler deploy --config .lenders/tarawa-example/wrangler.jsonc
```

## Known gaps
- **A lender who forgets their passphrase, or loses both phone and recovery codes, cannot yet be let back in on a hosted copy.** The
  recovery tool works only on a local database file (`docs/owner-bootstrap.md`). Build this before a lender depends on a copy.
- There is no written backup and restore routine for a hosted copy yet.

## What the script protects against
- The Worker and database are always called `loans-<short name>`, so the demo and any other Worker in the account cannot be overwritten.
- It refuses an address or database id already used by the demo or another lender prepared on this computer.
- `finish` refuses if lending is on, if the database holds anything besides the lender's sign-in, or if the keys do not match it.
- Keys are never printed. `.lenders/` is ignored by git. An existing lender's folder is never replaced.
