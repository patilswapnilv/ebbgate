import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cliDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

// Packs the CLI the way the Release workflow does (`pnpm pack` runs prepack and the
// root pnpmfile's beforePacking hook) and inspects the tarball. Takes about a second.
let dir: string;
let pkg: {
  version: string;
  homepage?: string;
  exports?: unknown;
  devDependencies?: unknown;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};
let readme: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ebbgate-pack-"));
  execFileSync("pnpm", ["pack", "--pack-destination", dir], {
    cwd: cliDir,
    stdio: "pipe",
    timeout: 60_000,
  });
  const tarball = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  if (!tarball) throw new Error("pnpm pack wrote no tarball");
  execFileSync("tar", ["-xzf", tarball], { cwd: dir, timeout: 30_000 });
  pkg = JSON.parse(readFileSync(join(dir, "package", "package.json"), "utf8"));
  readme = readFileSync(join(dir, "package", "README.md"), "utf8");
}, 90_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("packed package.json", () => {
  it("points homepage at the docs site", () => {
    expect(pkg).toMatchObject({
      homepage: "https://patilswapnilv.github.io/ebbgate/",
    });
  });

  it("has no ebbgate-source export condition", () => {
    expect(JSON.stringify(pkg.exports)).not.toContain("ebbgate-source");
    expect(pkg.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    });
  });

  it("has no devDependencies and no private workspace packages", () => {
    expect(pkg.devDependencies).toBeUndefined();
    expect(Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith("@ebbgate/"))).toEqual(
      [],
    );
  });

  it("drops build-only scripts", () => {
    expect(pkg.scripts).toBeUndefined();
  });

  it("ships the SwiftBar plugin, executable and identical to the repo copy", () => {
    const shipped = join(dir, "package", "plugins", "swiftbar", "ebbgate.30s.sh");
    expect(readFileSync(shipped, "utf8")).toBe(
      readFileSync(join(repoRoot, "plugins", "swiftbar", "ebbgate.30s.sh"), "utf8"),
    );
    expect(statSync(shipped).mode & 0o111).not.toBe(0);
  });
});

describe("packed README", () => {
  const base = "https://github.com/patilswapnilv/ebbgate/";
  const docsSite = "https://patilswapnilv.github.io/ebbgate";
  const targets = (md: string) =>
    [...md.replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)/g)].map((m) => m[1] ?? "");

  it("has no relative links", () => {
    const relative = targets(readme).filter((t) => !/^(https?:|mailto:|#)/.test(t));
    expect(relative).toEqual([]);
  });

  it("rewrites docs/*.md to the live docs site and keeps images on raw GitHub", () => {
    expect(readme).toContain(`${docsSite}/getting-started`);
    expect(readme).toContain(`${docsSite}/architecture`);
    expect(readme).toContain(`${docsSite}/policy`);
    expect(readme).toContain(`${docsSite}/privacy-guarantee`);
    expect(readme).toContain(`${docsSite}/security`);
    expect(readme).toContain(`${docsSite}/troubleshooting`);
    expect(readme).not.toMatch(
      new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}blob/v[^/]+/docs/[^)\\s]+\\.md`),
    );
    expect(readme).toContain(
      `https://raw.githubusercontent.com/patilswapnilv/ebbgate/v${pkg.version}/docs/demo.gif`,
    );
  });

  it("links remaining GitHub paths to files that exist at the release tag", () => {
    const prefix = `${base}blob/v${pkg.version}/`;
    const repoLinks = targets(readme).filter((t) => t.startsWith(prefix));
    expect(repoLinks.length).toBeGreaterThan(0);
    for (const link of repoLinks) {
      const path = link.slice(prefix.length).split("#")[0] ?? "";
      expect(() => statSync(join(repoRoot, path)), link).not.toThrow();
    }
  });

  it("is the repo README apart from the links", () => {
    const source = readFileSync(join(repoRoot, "README.md"), "utf8");
    const strip = (md: string) => md.replace(/\]\([^)]*\)/g, "]()");
    expect(strip(readme)).toBe(strip(source));
  });
});

describe("source resolution in the workspace", () => {
  it("keeps the ebbgate-source condition in the checked-in manifests", () => {
    for (const name of ["cli", "core", "agent", "dispatcher"]) {
      const manifest = readFileSync(join(repoRoot, "packages", name, "package.json"), "utf8");
      expect(manifest, name).toContain('"ebbgate-source"');
    }
  });
});
