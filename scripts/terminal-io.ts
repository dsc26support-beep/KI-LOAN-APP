import { createInterface } from "node:readline";
import type { OperatorIo } from "../apps/api/src/node/operatorCli";

/* The real terminal for the operator scripts. Prompts go to stderr so stdout carries only results. */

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

export const terminalIo: Omit<OperatorIo, "openDb" | "migrationsDir"> = {
  out: (l) => process.stdout.write(l + "\n"),
  err: (l) => process.stderr.write(l + "\n"),
  stdoutIsTty: !!process.stdout.isTTY,
  readSecret: (p) => (tty ? hiddenPrompt(p) : nextPipedLine()),
  readLine: (p) => (tty ? visiblePrompt(p) : nextPipedLine()),
  now: () => new Date().toISOString(),
};
