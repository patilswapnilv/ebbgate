import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const path = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(path(p), "utf8");

describe("community files", () => {
  it("has CONTRIBUTING, SECURITY and CODE_OF_CONDUCT, linked from the README", () => {
    for (const f of ["CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md"]) {
      expect(existsSync(path(f)), f).toBe(true);
      expect(read("README.md")).toContain(`(./${f})`);
    }
    expect(read("CODE_OF_CONDUCT.md")).not.toContain("[INSERT CONTACT METHOD]");
  });

  it("CONTRIBUTING carries the workflow rules", () => {
    const c = read("CONTRIBUTING.md");
    expect(c).toContain("open your PR against `develop`");
    expect(c).toContain(
      "rm -rf packages/*/dist && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm smoke",
    );
    expect(c).toContain("One change per PR");
    expect(c).toContain("pnpm changeset");
    expect(c).not.toMatch(/Until `v0\.1\.0` is tagged/);
  });

  it("the bug form requires doctor --json, OS and Node", () => {
    const form = parse(read(".github/ISSUE_TEMPLATE/bug_report.yml")) as {
      body: Array<{
        id?: string;
        attributes: { label?: string };
        validations?: { required?: boolean };
      }>;
    };
    const required = form.body.filter((f) => f.validations?.required).map((f) => f.id);
    expect(required).toEqual(expect.arrayContaining(["doctor", "os", "node", "version"]));
    expect(form.body.find((f) => f.id === "doctor")?.attributes.label).toContain(
      "ebbgate doctor --json",
    );
    for (const f of ["feature_request.yml", "config.yml"]) {
      expect(() => parse(read(`.github/ISSUE_TEMPLATE/${f}`))).not.toThrow();
    }
  });

  it("the PR template asks for develop, the checks and the changelog line", () => {
    const t = read(".github/pull_request_template.md");
    expect(t).toContain("Targets `develop`");
    expect(t).toContain("CHANGELOG.md");
    expect(t).toContain("changeset");
  });
});
