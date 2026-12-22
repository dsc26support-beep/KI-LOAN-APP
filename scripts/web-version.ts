/*
 * Ties the offline cache name to the content of the app files, so a changed file always reaches people who installed the app.
 * `npm run web:version` rewrites VERSION in sw.js; apps/web/test/shell.test.ts fails when it is out of date.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../apps/web/public", import.meta.url));

export function shell() {
  const sw = readFileSync(`${web}/sw.js`, "utf8");
  const files = [
    ...sw
      .split("const FILES")[1]!
      .split("]")[0]!
      .matchAll(/"(\/[^"]*)"/g),
  ].map((m) => m[1]!);
  const version = /const VERSION = "([^"]*)"/.exec(sw)![1]!;
  const hash = createHash("sha256").update(
    sw.replace(/const VERSION = "[^"]*"/, ""),
  );
  for (const f of files)
    hash.update(f).update(readFileSync(web + (f === "/" ? "/index.html" : f)));
  hash.update(readFileSync(`${web}/_headers`));
  return { sw, files, version, expected: hash.digest("hex").slice(0, 12) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = shell();
  writeFileSync(
    `${web}/sw.js`,
    s.sw.replace(/const VERSION = "[^"]*"/, `const VERSION = "${s.expected}"`),
  );
  console.log(s.expected);
}
