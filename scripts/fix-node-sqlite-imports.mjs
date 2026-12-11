#!/usr/bin/env node
/**
 * tsup/esbuild rewrites `node:sqlite` → `sqlite` (same as `node:fs` → `fs`).
 * Bare `sqlite` is not a Node builtin — only `node:sqlite` resolves — so put
 * the prefix back after the bundle is written.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: fix-node-sqlite-imports.mjs <dist-dir>");
  process.exit(2);
}

const replacements = [
  [/from\s*["']sqlite["']/g, 'from "node:sqlite"'],
  [/import\s*\(\s*["']sqlite["']\s*\)/g, 'import("node:sqlite")'],
  [/require\s*\(\s*["']sqlite["']\s*\)/g, 'require("node:sqlite")'],
];
let fixed = 0;
for (const name of readdirSync(dir)) {
  if (!name.endsWith(".js")) continue;
  const path = join(dir, name);
  const before = readFileSync(path, "utf8");
  let after = before;
  for (const [from, to] of replacements) {
    after = after.replace(from, to);
  }
  if (after !== before) {
    writeFileSync(path, after);
    fixed++;
  }
}
if (fixed > 0) {
  console.log(`fix-node-sqlite-imports: rewrote ${fixed} file(s) in ${dir}`);
}
