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

  it("embeds the demo GIF with alt text and a vhs tape to regenerate it", () => {
    expect(existsSync(path("docs/demo.tape")), "docs/demo.tape").toBe(true);
    expect(read("docs/demo.tape")).toMatch(/Output\s+docs\/demo\.gif/);
    expect(readme).toMatch(/!\[[^\]]+\]\(\.\/docs\/demo\.gif\)/);
    expect(readme).toContain("./docs/demo.tape");
    expect(readme).toContain("CI= vhs docs/demo.tape");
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
