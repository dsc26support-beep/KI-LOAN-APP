/*
 * Writes docs/kiribati-translations.md, the list a fluent speaker checks, from apps/web/public/js/kiribati.js.
 * `npm run translations` after any change there; apps/web/test/lang.test.ts fails when the list is out of date.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { KIRIBATI } = (await import(
  new URL("../apps/web/public/js/kiribati.js", import.meta.url).href
)) as { KIRIBATI: [string, string, string?][] };
export const LIST = fileURLToPath(
  new URL("../docs/kiribati-translations.md", import.meta.url),
);

const cell = (s: string) => s.trim().replace(/\|/g, "\\|");
const table = (rows: [string, string, string?][]) =>
  [
    "| English | Kiribati (draft) | Right? | Better wording |",
    "|---|---|---|---|",
    ...rows.map(([en, gil]) => `| ${cell(en)} | ${cell(gil)} | | |`),
  ].join("\n");

export function list(): string {
  const why = [...new Set(KIRIBATI.map((r) => r[2]).filter((w) => !!w))];
  const unsure = KIRIBATI.filter((r) => r[2]).length;
  return `# Kiribati translation: list for the reviewer

**Status: DRAFT. No line has been checked by a fluent speaker.** Made by \`npm run translations\`; change
\`apps/web/public/js/kiribati.js\`, not this file.

${KIRIBATI.length} texts, of which ${unsure} are uncertain. Please check the uncertain ones first, but every line needs a look.

- Words in curly brackets, such as {amount} or {date}, are filled in by the app. Keep them exactly as they are.
- The most important question for each line: could a borrower misunderstand it and lose money?
- Dates and money amounts stay as they are in English (for example 14 Jan 2027 and $120.50).

## Uncertain: check these first
${why
  .map(
    (w) => `
### ${w}

${table(KIRIBATI.filter((r) => r[2] === w))}
`,
  )
  .join("")}
## Not checked yet, but less doubtful

${table(KIRIBATI.filter((r) => !r[2]))}
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(LIST, list());
  console.log(`${KIRIBATI.length} texts written to ${LIST}`);
}
