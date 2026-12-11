import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const version = (
  JSON.parse(readFileSync(root("packages/cli/package.json"), "utf8")) as {
    version: string;
  }
).version;
const changelog = readFileSync(root("CHANGELOG.md"), "utf8");
const releaseYml = readFileSync(root(".github/workflows/release.yml"), "utf8");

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
    expect(releaseYml).toMatch(/contents:\s*write/);
    expect(releaseYml).toContain("Create GitHub Release");
    expect(releaseYml).toContain("gh release create");
    expect(releaseYml).toContain("scripts/changelog-section.mjs");
    expect(releaseYml).toContain("/tmp/pack/ebbgate-*.tgz");
    // Tag push only: do not mint a release from workflow_dispatch on a tag ref.
    const createStep = releaseYml.slice(releaseYml.indexOf("Create GitHub Release"));
    expect(createStep).toContain("github.event_name == 'push'");
    expect(createStep).toContain("startsWith(github.ref, 'refs/tags/v')");
  });
});

describe("release workflow OIDC trusted publishing", () => {
  it("requests id-token write and does not use NPM_TOKEN", () => {
    expect(releaseYml).toMatch(/id-token:\s*write/);
    // YAML keys / secret refs only — comments may mention these names.
    expect(releaseYml).not.toMatch(/\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/);
    expect(releaseYml).not.toMatch(/^\s*NODE_AUTH_TOKEN\s*:/m);
  });

  it("publishes without registry-url auth that would suppress OIDC", () => {
    // verify matrix may use registry-url for dry-run; publish job must not.
    const publish = releaseYml.split(/\n\s*publish:\s*\n/, 2)[1] ?? "";
    expect(publish).not.toMatch(/^\s*registry-url\s*:/m);
    expect(releaseYml).toMatch(/npm@\^11\.5\.1/);
    expect(releaseYml).toMatch(/NPM_CONFIG_PROVENANCE:\s*"true"/);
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

describe("release workflow hardening (#46)", () => {
  const workflow = parse(releaseYml) as {
    on: {
      push?: { tags?: string[] };
      workflow_dispatch?: null | Record<string, unknown>;
    };
    jobs: Record<
      string,
      {
        needs?: string | string[];
        if?: string;
        "runs-on"?: string | { matrix?: unknown };
        strategy?: {
          matrix?: { os?: string[]; "node-version"?: number[] };
        };
        steps?: Array<{ name?: string; run?: string; if?: string; uses?: string }>;
      }
    >;
  };

  it("publishes only from v* tag pushes (manual runs never publish)", () => {
    expect(workflow.on.push?.tags).toEqual(["v*"]);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    // No dry_run=false path: workflow_dispatch has no publish toggle.
    expect(workflow.on.workflow_dispatch).toEqual(null);
    // Require push + tag: workflow_dispatch --ref v* must stay dry-run only.
    expect(workflow.jobs.publish?.if).toBe(
      "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
    );
    const publishRun = workflow.jobs.publish?.steps?.map((s) => s.run).join("\n") ?? "";
    expect(publishRun).toContain("pnpm --filter ebbgate publish");
    expect(publishRun).not.toMatch(/inputs\.dry_run/);
  });

  it("checks the package version on every run, including manual", () => {
    const guardSteps = workflow.jobs.guard?.steps ?? [];
    const versionStep = guardSteps.find((s) => s.name === "Package version / tag check");
    expect(versionStep?.run).toContain("packages/cli/package.json");
    expect(versionStep?.run).toContain("manual run");
    expect(versionStep?.if).toBeUndefined();
  });

  it("requires the tagged commit to be reachable from main before publish", () => {
    const guardAncestry = workflow.jobs.guard?.steps?.find(
      (s) => s.name === "Tag commit is reachable from main",
    );
    expect(guardAncestry?.if).toBe("startsWith(github.ref, 'refs/tags/v')");
    expect(guardAncestry?.run).toContain("merge-base --is-ancestor");
    expect(guardAncestry?.run).toContain("origin/main");

    const publishAncestry = workflow.jobs.publish?.steps?.find(
      (s) => s.name === "Re-check tag commit is reachable from main",
    );
    expect(publishAncestry?.run).toContain("merge-base --is-ancestor");
  });

  it("dry-runs npm publish and checks pack contents before the real publish", () => {
    const verifyRun =
      workflow.jobs.verify?.steps
        ?.map((s) => s.run)
        .filter(Boolean)
        .join("\n") ?? "";
    expect(verifyRun).toContain("pnpm --filter ebbgate pack");
    expect(verifyRun).toContain("npm publish");
    expect(verifyRun).toContain("--dry-run");
    expect(verifyRun).toContain("ebbgate-source");
    expect(verifyRun).toContain("package/dist/cli.js");
  });

  it("smoke-tests the tarball across ubuntu/macOS and Node 22/24", () => {
    expect(workflow.jobs.verify?.strategy?.matrix).toEqual({
      os: ["ubuntu-latest", "macos-latest"],
      "node-version": [22, 24],
    });
    const smoke = workflow.jobs.verify?.steps?.find((s) => s.name?.includes("Tarball smoke"));
    expect(smoke?.run).toContain("scripts/release-tarball-smoke.mjs");
    expect(existsSync(root("scripts/release-tarball-smoke.mjs"))).toBe(true);
    const smokeSrc = readFileSync(root("scripts/release-tarball-smoke.mjs"), "utf8");
    for (const needle of ["demo", "init", "doctor", "serve", "try"]) {
      expect(smokeSrc).toContain(needle);
    }
    // try is long-running: smoke must start it async, probe readiness, then stop it.
    expect(smokeSrc).toMatch(/SIGTERM|SIGINT/);
    expect(smokeSrc).toMatch(/waitForHealthz|playground/);
    expect(smokeSrc).not.toMatch(/run\(npx,\s*\["ebbgate",\s*"try"\]/);
  });

  it("runs the full gate before publish", () => {
    expect(workflow.jobs.publish?.needs).toEqual(["gate", "verify"]);
    const gateRun = workflow.jobs.gate?.steps?.map((s) => s.run).join("\n") ?? "";
    for (const cmd of ["pnpm lint", "pnpm typecheck", "pnpm test", "pnpm build", "pnpm smoke"]) {
      expect(gateRun).toContain(cmd);
    }
  });
});
