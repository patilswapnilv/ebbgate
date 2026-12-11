import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const path = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(path(p), "utf8");

describe("top-level README", () => {
  const readme = read("README.md");

  it("uses commands that work from a clean checkout", () => {
    expect(readme).not.toContain("--filter @ebbgate/cli exec");
    expect(readme).toContain("pnpm ebbgate agent install");
    expect(readme).toContain("pnpm ebbgate init");
  });

  it("builds the quickstart around init and doctor", () => {
    expect(readme).toContain("npx ebbgate init && npx ebbgate doctor");
    expect(readme).toContain("ebbgate agent install");
    expect(readme).toContain("ebbgate agent uninstall");
    expect(readme).toMatch(/mode 600/);
  });

  it("gives nodes only their own token through an env file", () => {
    expect(readme).toContain("--env-file ~/.ebbgate/.env");
    expect(readme).toContain("chmod 600 ~/.ebbgate/.env");
  });

  it("hero shows demo then try, with measured times (D-1)", () => {
    const hero = readme.slice(0, readme.indexOf("## Why"));
    expect(hero.indexOf("npx ebbgate demo")).toBeGreaterThan(-1);
    expect(hero.indexOf("npx ebbgate try")).toBeGreaterThan(hero.indexOf("npx ebbgate demo"));
    expect(hero).toMatch(/~7 s measured/);
    expect(hero).toMatch(/under five minutes/);
    expect(hero).not.toMatch(/Demo GIF coming soon/);
    expect(hero).not.toMatch(/60 seconds, nothing to set up/);
  });

  it("embeds the demo GIF with alt text and a vhs tape to regenerate it", () => {
    expect(existsSync(path("docs/demo.tape")), "docs/demo.tape").toBe(true);
    expect(read("docs/demo.tape")).toMatch(/Output\s+docs\/demo\.gif/);
    expect(readme).toMatch(/!\[[^\]]+\]\(\.\/docs\/demo\.gif\)/);
    expect(readme).toContain("./docs/demo.tape");
    expect(readme).toContain("CI= vhs docs/demo.tape");
  });

  it("has an OS support matrix and an unpublished Status box", () => {
    expect(readme).toMatch(/### OS support/);
    expect(readme).toMatch(/\| Piece/);
    expect(readme).toMatch(/Presence agent/);
    expect(readme).toMatch(/SwiftBar/);
    expect(readme).toMatch(/\*\*Status: v0\.1\.0 in preparation — not published to npm yet\.\*\*/);
    expect(readme).not.toMatch(/works once the package is published to npm; until then/);
  });
});

describe("contributor guidance", () => {
  it("sends PRs to develop, not main", () => {
    const agents = read("AGENTS.md");
    expect(agents).toContain("Start a branch from `origin/develop`");
    expect(agents).not.toMatch(/PRs? against `main`/);
    expect(read(".cursor/rules/ebbgate.mdc")).toContain("Branch from `origin/develop`");
    expect(read("README.md")).toContain("open your PR against `develop`");
    expect(JSON.parse(read(".changeset/config.json")).baseBranch).toBe("develop");
  });

  it("does not ask for changesets before v0.1.0 is tagged", () => {
    expect(read("README.md")).not.toContain("User-visible change? Add a changeset");
  });
});

describe("getting-started measured times (aligned with D-3 / #39)", () => {
  const gettingStarted = read("docs/getting-started.md");

  it("uses the audit's measured Paperclip onboard time and calls out the untimed model download", () => {
    expect(gettingStarted).toMatch(/~1–2 min \(71 s measured\)/);
    expect(gettingStarted).toMatch(/\*\*untimed\*\*/);
    expect(gettingStarted).toMatch(/about 7 seconds/);
    expect(gettingStarted).not.toMatch(/nobody has timed a clean-machine run yet/);
    expect(gettingStarted).not.toMatch(/Paperclip \+ API key\s+\|\s+~15–30 minutes/);
    expect(read("README.md")).toMatch(/Paperclip onboard was \*\*~1–2 min\*\*/);
  });

  it("documents allowlist, agent verification, and 30-day token expiry", () => {
    expect(gettingStarted).toContain("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST");
    expect(gettingStarted).toContain("Test Environment");
    expect(gettingStarted).toMatch(/expires after 30 days/);
  });

  it("marks steps macOS and Linux in the time table", () => {
    const table = gettingStarted.slice(gettingStarted.indexOf("## Time, at a glance"));
    expect(table).toMatch(/macOS \/ Linux/);
    expect(table).toMatch(/\*\*macOS\*\*/);
    expect(table).toMatch(/Platform/);
    expect(table).toMatch(/ebbgate try/);
  });
});
