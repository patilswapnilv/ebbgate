import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const path = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(path(p), "utf8");

describe("top-level README", () => {
  const readme = read("README.md");

  it("uses commands that work without a checkout (npx) and documents compose via pnpm", () => {
    expect(readme).not.toContain("--filter @ebbgate/cli exec");
    expect(readme).toContain("npx ebbgate init && npx ebbgate doctor");
    expect(readme).toContain("npx ebbgate serve --with-runner");
    expect(readme).toContain("pnpm ebbgate agent install");
  });

  it("builds the quickstart around init and doctor", () => {
    expect(readme).toContain("npx ebbgate init && npx ebbgate doctor");
    expect(readme).toContain("ebbgate agent install");
    expect(readme).toContain("ebbgate agent uninstall");
    expect(readme).toMatch(/mode 600/);
  });

  it("documents Linux/Windows presence install and collector fallback", () => {
    expect(readme).toContain("serve --with-agent");
    expect(readme).toMatch(/agent install --systemd|systemd/);
    expect(readme).toMatch(/agent install --schtasks|schtasks/);
    expect(read("docs/getting-started.md")).toMatch(/Linux \/ Windows presence|Linux presence/);
    expect(read("docs/getting-started.md")).toContain("agent install --systemd");
    expect(read("docs/getting-started.md")).toContain("agent install --schtasks");
    expect(read("docs/getting-started.md")).toContain("loginctl");
    expect(read("docs/getting-started.md")).toContain("upower");
    expect(read("docs/getting-started.md")).toContain("GetLastInputInfo");
    expect(read("docs/getting-started.md")).toContain("Win32_Battery");
    expect(read("docs/getting-started.md")).toContain("ebbgate agent run");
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

  it("points doctor failures at the troubleshooting page", () => {
    expect(readme).toContain("./docs/troubleshooting.md");
  });

  it("embeds the demo GIF with alt text and a vhs tape to regenerate it", () => {
    expect(existsSync(path("docs/demo.tape")), "docs/demo.tape").toBe(true);
    expect(read("docs/demo.tape")).toMatch(/Output\s+docs\/demo\.gif/);
    expect(readme).toMatch(/!\[[^\]]+\]\(\.\/docs\/demo\.gif\)/);
    expect(readme).toContain("./docs/demo.tape");
    expect(readme).toContain("CI= vhs docs/demo.tape");
  });

  it("has an OS support matrix and a published Status box", () => {
    expect(readme).toMatch(/### OS support/);
    expect(readme).toMatch(/\| Piece/);
    expect(readme).toMatch(/Presence agent/);
    expect(readme).toMatch(/SwiftBar/);
    expect(readme).toMatch(/\*\*Status: v0\.1\.3 is on npm\.\*\*/);
    expect(readme).toContain("https://img.shields.io/npm/v/ebbgate.svg");
    expect(readme).toContain("https://patilswapnilv.github.io/ebbgate/");
    expect(readme).toContain("npx ebbgate demo");
    expect(readme).toContain("npx ebbgate try");
    expect(readme).toContain("TODO(verify-paperclip)");
    expect(readme).toMatch(/ebbgate admit.*\*\*experimental\*\*/);
    expect(readme).toContain("https://github.com/paperclipai/paperclip/pull/17402");
    expect(readme).not.toMatch(/not published to npm yet/);
    expect(readme).not.toMatch(/Until the npm package is published/);
  });
});

describe("experimental ebbgate admit docs and help", () => {
  it("marks admit experimental in CLI help, admission doc, and getting started", () => {
    const help = read("packages/cli/src/cli.ts");
    expect(help).toMatch(/ebbgate admit[\s\S]*experimental admission probe for paperclip#17402/);
    const admission = read("docs/paperclip-admission.md");
    expect(admission).toMatch(/\*\*Experimental\.\*\*/);
    expect(admission).toContain("https://github.com/paperclipai/paperclip/pull/17402");
    expect(admission).toMatch(/13 Dec 2026/);
    expect(admission).toMatch(/no drift/i);
    expect(read("docs/getting-started.md")).toMatch(
      /ebbgate admit.*\*\*experimental\*\*.*paperclip#17402/,
    );
  });
});

describe("troubleshooting guide", () => {
  const page = read("docs/troubleshooting.md");

  it("quotes the onboarding-audit §3 error strings with cause and fix", () => {
    for (const exact of [
      "npm error 404 Not Found - GET https://registry.npmjs.org/ebbgate - Not found",
      "Cannot read properties of undefined (reading 'trim')",
      "Invalid Ebbgate config: - paperclip.apiKey: environment variable PAPERCLIP_API_KEY is not set",
      '{"error":"local runner unreachable"}',
      '{"error":"gateway unreachable"}',
      "Endpoint probe returned HTTP 404",
      "NODE_MODULE_VERSION 127",
      "wakeAgent failed; will retry",
      "set EBBGATE_NODE or write ~/.ebbgate/node (ebbgate agent install --node <id>)",
    ]) {
      expect(page).toContain(exact);
    }
    expect(page).toMatch(/\*\*Cause:\*\*/);
    expect(page).toMatch(/\*\*Fix:\*\*/);
  });

  it("is linked from doctor output and getting-started", () => {
    const doctor = read("packages/cli/src/doctor.ts");
    expect(doctor).toContain("docs/troubleshooting.md");
    expect(doctor).toContain("TROUBLESHOOTING_URL");
    expect(read("docs/getting-started.md")).toContain("./troubleshooting.md");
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

  it("does not claim the package is unreleased (#25, #43)", () => {
    for (const path of ["AGENTS.md", ".cursor/rules/ebbgate.mdc"]) {
      const text = read(path);
      expect(text, path).not.toMatch(/not tagged or published/);
      expect(text, path).not.toMatch(/in preparation \(not tagged/);
      expect(text, path).not.toMatch(/not published to npm yet/);
      expect(text, path).toMatch(/ebbgate@0\.1\.\d+.*(?:published|on npm)/i);
      expect(text, path).toContain("develop");
    }
    expect(read("AGENTS.md")).toMatch(/default branch is `develop`/);
    expect(read(".cursor/rules/ebbgate.mdc")).toMatch(/default branch/);
  });

  it("points contributors at changesets after the first release", () => {
    expect(read("README.md")).not.toContain("User-visible change? Add a changeset");
    expect(read("CONTRIBUTING.md")).toContain("pnpm changeset");
    expect(read(".changeset/README.md")).toContain("pnpm changeset");
    expect(read(".changeset/README.md")).not.toContain("Until `v0.1.0` is tagged");
  });
});

describe("getting-started (D-3)", () => {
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
    expect(table).toMatch(/Platform/);
    expect(table).toMatch(/ebbgate try/);
    expect(table).toMatch(/--systemd/);
    expect(table).toMatch(/--schtasks|Win32/);
  });
});
