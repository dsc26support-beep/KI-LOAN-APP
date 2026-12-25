import { fileURLToPath } from "node:url";
import { type OperatorIo, runOperator } from "../apps/api/src/node/operatorCli";
import { openSqliteFile } from "../apps/api/src/node/sqliteFile";
import { terminalIo } from "./terminal-io";

/*
 * Operator entry point: `npm run operator -- <command> --sqlite <file> ...` (see docs/owner-bootstrap.md).
 * All logic lives in apps/api/src/node/operatorCli.ts (tested with injected I/O); terminal-io.ts provides the real terminal.
 */

const io: OperatorIo = {
  ...terminalIo,
  openDb: (path, o) => openSqliteFile(path, o),
  migrationsDir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};

runOperator(process.argv.slice(2), process.env, io).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stderr.write("Error: interrupted\n");
    process.exitCode = 1;
  },
);
