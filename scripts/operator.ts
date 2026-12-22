import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type OperatorIo, runOperator } from "../apps/api/src/node/operatorCli";
import { openSqliteFile } from "../apps/api/src/node/sqliteFile";

/*
 * Operator entry point: `npm run operator -- <command> --sqlite <file> ...` (see docs/owner-bootstrap.md).
 * All logic lives in apps/api/src/node/operatorCli.ts (tested with injected I/O); this file only provides the real terminal.
 * Prompts go to stderr so stdout carries only results.
 */

const tty = !!process.stdin.isTTY;
let piped: string[] | undefined;

async function nextPipedLine(): Promise<string> {
  if (!piped) {
    let all = "";
    for await (const chunk of process.stdin) all += String(chunk);
    piped = all.split(/\r?\n/);
  }
  return piped.shift() ?? "";
}

function hiddenPrompt(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\u0003") {
          cleanup();
          reject(new Error("interrupted"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
    };
    stdin.on("data", onData);
  });
}

function visiblePrompt(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(prompt, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

const io: OperatorIo = {
  out: (l) => process.stdout.write(l + "\n"),
  err: (l) => process.stderr.write(l + "\n"),
  stdoutIsTty: !!process.stdout.isTTY,
  readSecret: (p) => (tty ? hiddenPrompt(p) : nextPipedLine()),
  readLine: (p) => (tty ? visiblePrompt(p) : nextPipedLine()),
  now: () => new Date().toISOString(),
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
