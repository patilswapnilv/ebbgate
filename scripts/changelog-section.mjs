#!/usr/bin/env node
/**
 * Print the body of one Keep-a-Changelog section from CHANGELOG.md.
 * Usage: node scripts/changelog-section.mjs <version>
 * Exits non-zero when the section is missing or empty.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!version || process.argv.length !== 3) {
  console.error("usage: node scripts/changelog-section.mjs <version>");
  process.exit(1);
}

const changelogPath = fileURLToPath(new URL("../CHANGELOG.md", import.meta.url));
const lines = readFileSync(changelogPath, "utf8").split(/\r?\n/);
const heading = `## [${version}]`;
const start = lines.findIndex((line) => line.startsWith(heading));
if (start < 0) {
  console.error(`no CHANGELOG section for ${version}`);
  process.exit(1);
}

const body = [];
for (let i = start + 1; i < lines.length; i++) {
  const line = lines[i];
  if (/^## \[/.test(line)) break;
  // Stop before the version→tag footer links (e.g. `[0.1.0]: https://...`).
  if (/^\[[^\]]+\]:\s+\S/.test(line)) break;
  body.push(line);
}

while (body.length > 0 && body[0] === "") body.shift();
while (body.length > 0 && body[body.length - 1] === "") body.pop();

if (body.length === 0) {
  console.error(`CHANGELOG section for ${version} is empty`);
  process.exit(1);
}

process.stdout.write(`${body.join("\n")}\n`);
