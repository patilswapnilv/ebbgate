#!/usr/bin/env node
// Writes the README that goes into the `ebbgate` npm tarball: the repo README with
// relative links made absolute, because npmjs.com cannot resolve `./docs/…` against
// the repository. Docs pages (`docs/*.md`) point at the live VitePress site
// (`homepage`); other files use the release tag (`v<version>`) on GitHub, and
// images use raw.githubusercontent.com so GIFs render on npmjs.com. Run by
// packages/cli `prepack`.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const IMAGE = /\.(png|gif|jpe?g|svg|webp)$/i;

/** `docs/foo.md` or `docs/foo.md#anchor` → VitePress path (cleanUrls). */
const DOCS_PAGE = /^docs\/([^/#]+)\.md(#.*)?$/;

/**
 * @param {string} target
 * @param {{ url: string; ref: string; docs?: string }} repo
 */
function absolute(target, { url, ref, docs }) {
  if (target === "" || target.startsWith("#") || target.startsWith("/") || SCHEME.test(target)) {
    return target;
  }
  const path = target.replace(/^\.\//, "");
  const file = path.split("#")[0];
  if (IMAGE.test(file)) {
    return `${url.replace("https://github.com/", "https://raw.githubusercontent.com/")}/${ref}/${path}`;
  }
  const docsPage = DOCS_PAGE.exec(path);
  if (docs && docsPage) {
    const base = docs.replace(/\/$/, "");
    const slug = docsPage[1] === "index" ? "" : `/${docsPage[1]}`;
    return `${base}${slug}${docsPage[2] ?? ""}`;
  }
  return `${url}/${file.endsWith("/") ? "tree" : "blob"}/${ref}/${path}`;
}

function rewriteProse(text, repo) {
  return text
    .replace(
      /\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g,
      (_m, target, title) => `](${absolute(target, repo)}${title})`,
    )
    .replace(
      /^(\s*\[[^\]]+\]:\s*)(\S+)/gm,
      (_m, lead, target) => `${lead}${absolute(target, repo)}`,
    )
    .replace(
      /(<(?:img|a)\b[^>]*?\s(?:src|href)=")([^"]+)(")/g,
      (_m, pre, target, post) => `${pre}${absolute(target, repo)}${post}`,
    );
}

/** Makes relative links absolute, leaving fenced code blocks and inline code untouched. */
export function absolutizeLinks(markdown, repo) {
  const code = [];
  const hidden = markdown.replace(/^[ \t]*```[\s\S]*?^[ \t]*```[^\n]*$|`[^`\n]+`/gm, (m) => {
    code.push(m);
    return `\uE000${code.length - 1}\uE000`;
  });
  return rewriteProse(hidden, repo).replace(/\uE000(\d+)\uE000/g, (_m, i) => code[Number(i)]);
}

/** `git+https://github.com/o/r.git` → `https://github.com/o/r`. */
export function githubUrl(repository) {
  const raw = typeof repository === "string" ? repository : repository?.url;
  const m = /github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?$/.exec(raw ?? "");
  if (!m) throw new Error("package.json repository.url is not a GitHub URL");
  return `https://github.com/${m[1]}/${m[2]}`;
}

function main() {
  const [src, pkgPath, out] = process.argv.slice(2);
  if (!src || !pkgPath || !out) {
    console.error("usage: npm-readme.mjs <README.md> <package.json> <out>");
    process.exit(2);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const homepage = typeof pkg.homepage === "string" ? pkg.homepage : undefined;
  const repo = {
    url: githubUrl(pkg.repository),
    ref: `v${pkg.version}`,
    // Prefer package homepage (docs site) for docs/*.md; fall back to nothing so
    // those links still resolve on GitHub at the release tag.
    ...(homepage ? { docs: homepage } : {}),
  };
  writeFileSync(out, absolutizeLinks(readFileSync(src, "utf8"), repo));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
