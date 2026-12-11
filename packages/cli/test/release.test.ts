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
});

describe("release workflow OIDC trusted publishing", () => {
  it("requests id-token write and does not use NPM_TOKEN", () => {
    expect(releaseWorkflow).toMatch(/id-token:\s*write/);
    // YAML keys / secret refs only — comments may mention these names.
    expect(releaseWorkflow).not.toMatch(/\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/);
    expect(releaseWorkflow).not.toMatch(/^\s*NODE_AUTH_TOKEN\s*:/m);
    // registry-url would write a placeholder _authToken that suppresses OIDC
    expect(releaseWorkflow).not.toMatch(/^\s*registry-url\s*:/m);
  });

  it("keeps provenance and a dry-run default for manual runs", () => {
    expect(releaseWorkflow).toMatch(/NPM_CONFIG_PROVENANCE:\s*"true"/);
    expect(releaseWorkflow).toMatch(/dry_run:/);
    expect(releaseWorkflow).toMatch(/default:\s*true/);
    // npm CLI must be new enough for trusted publishing (11.5.1+)
    expect(releaseWorkflow).toMatch(/npm@\^11\.5\.1/);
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
