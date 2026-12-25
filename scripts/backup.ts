import { fileURLToPath } from "node:url";
import { runBackup } from "../apps/api/src/node/backupCli";

/* `npm run backup -- <command> ...`: see docs/backup-and-restore.md. All logic and its tests are in apps/api/src/node/. */

process.exitCode = await runBackup(process.argv.slice(2), process.env, {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  now: () => new Date().toISOString(),
  migrationsDir: fileURLToPath(new URL("../migrations/", import.meta.url)),
});
