import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), "utf8");

describe("onboarding e2e CI (O9)", () => {
  it("runs on ubuntu and macOS against the packed tarball", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/^\s+onboarding:/m);
    expect(ci).toContain("ubuntu-latest");
    expect(ci).toContain("macos-latest");
    expect(ci).toContain("pnpm --filter ebbgate pack");
    expect(ci).toContain("scripts/onboarding-e2e.mjs");
  });

  it("enforces the documented time budgets", () => {
    const script = read("scripts/onboarding-e2e.mjs");
    expect(script).toContain("demo: 60_000");
    expect(script).toContain("tryTask: 5 * 60_000");
    expect(script).toContain("initDoctor: 5 * 60_000");
    expect(script).toMatch(/exceeded budget/);
    const guide = read("docs/getting-started.md");
    expect(guide).toMatch(/demo ≤60s/);
    expect(guide).toMatch(/try\+task ≤5 min/);
    expect(guide).toMatch(/init\+doctor ≤5 min/);
  });

  it("is wired as a root script", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["onboarding:e2e"]).toBe("node scripts/onboarding-e2e.mjs");
  });
});
