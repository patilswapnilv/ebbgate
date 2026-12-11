import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const version = (
  JSON.parse(readFileSync(root("packages/cli/package.json"), "utf8")) as {
    version: string;
  }
).version;
const changelog = readFileSync(root("CHANGELOG.md"), "utf8");
const releaseWorkflow = readFileSync(root(".github/workflows/release.yml"), "utf8");

describe("release metadata", () => {
  it("CHANGELOG has a dated section for the package version", () => {
    const heading = changelog.match(/^## \[([^\]]+)\] - (.+)$/m);
    expect(heading?.[1]).toBe(version);
    expect(heading?.[2]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("links that section to its tag", () => {
    expect(changelog).toContain(
      `[${version}]: https://github.com/patilswapnilv/ebbgate/releases/tag/v${version}`,
    );
  });

  it("changelog-section.mjs prints that section for GitHub Release notes", () => {
    const notes = execFileSync(process.execPath, [root("scripts/changelog-section.mjs"), version], {
      encoding: "utf8",
    });
    expect(notes).toContain("First usable release");
    expect(notes).not.toMatch(/^## \[/m);
    expect(notes).not.toContain(
      `[${version}]: https://github.com/patilswapnilv/ebbgate/releases/tag/v${version}`,
    );
  });

  it("changelog-section.mjs fails closed on a missing version", () => {
    try {
      execFileSync(process.execPath, [root("scripts/changelog-section.mjs"), "9.9.9"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect.unreachable("expected changelog-section.mjs to exit non-zero");
    } catch (err) {
      const failure = err as { status?: number; stderr?: string };
      expect(failure.status).toBe(1);
      expect(failure.stderr).toMatch(/no CHANGELOG section/);
    }
  });
});

describe("release workflow", () => {
  it("creates a GitHub Release with CHANGELOG notes and the tarball after publish", () => {
    expect(releaseWorkflow).toMatch(/contents:\s*write/);
    expect(releaseWorkflow).toContain("Create GitHub Release");
    expect(releaseWorkflow).toContain("gh release create");
    expect(releaseWorkflow).toContain("scripts/changelog-section.mjs");
    expect(releaseWorkflow).toContain("/tmp/pack/ebbgate-*.tgz");
    // Tag-only: do not mint a release from a manual dry_run=false publish.
    const createStep = releaseWorkflow.slice(releaseWorkflow.indexOf("Create GitHub Release"));
    expect(createStep).toContain("startsWith(github.ref, 'refs/tags/v')");
  });
});

// Pre-release guard: packages/cli already says 0.1.0, so any pending changeset would
// make `pnpm version-packages` publish 0.1.1 or 0.2.0 as the first release (decision
// D4). Delete this block once v0.1.0 is tagged; changesets are used from then on.
describe("before the first release", () => {
  it("is on 0.1.0 with no pending changesets", () => {
    expect(version).toBe("0.1.0");
    const pending = readdirSync(root(".changeset")).filter(
      (f) => f.endsWith(".md") && f !== "README.md",
    );
    expect(pending, "record changes in CHANGELOG.md [0.1.0] instead").toEqual([]);
  });
});
