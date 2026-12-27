import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../src/config.js";
import { deriveState } from "../src/policy.js";
import { EXAMPLE_YAML, exampleConfig, report, TEST_ENV } from "./helpers.js";

function baseRaw(policies: unknown) {
  return {
    server: { publicUrl: "http://cloud:8790" },
    nodes: { mini: { runner: "http://mini:8787", token: "t".repeat(16) } },
    cloud: { runner: "http://openclaw:18789/paperclip" },
    paperclip: { apiUrl: "http://paperclip:3100", apiKey: "k", sharedSecret: "s".repeat(16) },
    policies,
  };
}

function issuesOf(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    if (err instanceof ConfigError) return err.issues;
    throw err;
  }
  throw new Error("expected a ConfigError");
}

const privateLocal = {
  match: { tier: "private" },
  available: "local",
  busy: "local-low",
  offline: "defer",
};
const defaultCloud = { default: { available: "cloud", busy: "cloud", offline: "cloud" } };

describe("loading the example config", () => {
  it("accepts ebbgate.example.yaml", () => {
    const config = exampleConfig();
    expect(Object.keys(config.nodes)).toEqual(["mini", "mbp"]);
    expect(config.policies).toHaveLength(4);
    expect(config.presence.offlineAfterSeconds).toBe(90);
  });

  it("interpolates env vars into string values", () => {
    expect(exampleConfig().nodes.mini?.token).toBe(TEST_ENV.EG_NODE_MINI_TOKEN);
  });

  it("reports every missing env var at once, with paths", () => {
    const issues = issuesOf(() => loadConfig(EXAMPLE_YAML, {}));
    expect(issues.length).toBeGreaterThanOrEqual(5);
    expect(issues.map((i) => i.message).join("\n")).toMatch(/EG_NODE_MINI_TOKEN/);
    expect(issues.some((i) => i.path === "nodes.mini.token")).toBe(true);
  });

  it("loads without PAPERCLIP_API_KEY: paperclip.apiKey is left unset (degraded mode)", () => {
    const { PAPERCLIP_API_KEY: _unset, ...env } = TEST_ENV;
    const config = loadConfig(EXAMPLE_YAML, env);
    expect(config.paperclip.apiKey).toBeUndefined();
    expect(config.paperclip.sharedSecret).toBe(TEST_ENV.EG_PAPERCLIP_SECRET);
    expect(loadConfig(EXAMPLE_YAML, { ...env, PAPERCLIP_API_KEY: "" }).paperclip.apiKey).toBe(
      undefined,
    );
  });

  it("still requires every other referenced variable when PAPERCLIP_API_KEY is unset", () => {
    const { PAPERCLIP_API_KEY: _a, EG_PAPERCLIP_SECRET: _b, ...env } = TEST_ENV;
    const issues = issuesOf(() => loadConfig(EXAMPLE_YAML, env));
    expect(issues.map((i) => i.path)).toEqual(["paperclip.sharedSecret"]);
  });

  it("rejects an apiKey that is set but empty in the file itself", () => {
    const raw = baseRaw([privateLocal, defaultCloud]);
    raw.paperclip.apiKey = "";
    expect(issuesOf(() => parseConfig(raw)).map((i) => i.path)).toEqual(["paperclip.apiKey"]);
  });

  it("accepts optional scoped api.tokens", () => {
    const config = parseConfig({
      ...baseRaw([privateLocal, defaultCloud]),
      api: {
        tokens: [
          { token: "r".repeat(16), scopes: ["read"] },
          { token: "c".repeat(16), scopes: ["control"] },
        ],
      },
    });
    expect(config.api?.tokens).toHaveLength(2);
    expect(config.api?.tokens[0]?.scopes).toEqual(["read"]);
  });

  it("applies defaults", () => {
    const config = parseConfig(baseRaw([privateLocal, defaultCloud]));
    expect(config.server.port).toBe(8790);
    expect(config.agents).toEqual({});
    expect(config.paperclip.labelDeferred).toBe(false);
    expect(config.api).toBeUndefined();
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.server.maxBodyBytes).toBe(1024 * 1024);
    expect(config.presence).toEqual({
      offlineAfterSeconds: 90,
      drainConcurrency: 2,
      deferredMaxAgeHours: 72,
    });
  });

  it("returns a readable error for invalid YAML", () => {
    const issues = issuesOf(() => loadConfig("nodes: [unclosed", {}));
    expect(issues[0]?.message).toMatch(/YAML parse error/);
  });
});

describe("privacy validation", () => {
  it("rejects a private rule that uses cloud", () => {
    const issues = issuesOf(() =>
      parseConfig(baseRaw([{ ...privateLocal, offline: "cloud" }, defaultCloud])),
    );
    expect(issues).toContainEqual(expect.objectContaining({ path: "policies.0.offline" }));
  });

  it("rejects a cloud default when no earlier rule captures private tasks", () => {
    const issues = issuesOf(() =>
      parseConfig(
        baseRaw([
          { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
          defaultCloud,
        ]),
      ),
    );
    expect(issues.map((i) => i.path)).toEqual(
      expect.arrayContaining(["policies.1.default.available", "policies.1.default.offline"]),
    );
  });

  it("rejects a label-only rule with cloud placed before the private rule", () => {
    const issues = issuesOf(() =>
      parseConfig(
        baseRaw([
          { match: { label: "urgent" }, available: "cloud", busy: "cloud", offline: "cloud" },
          privateLocal,
          defaultCloud,
        ]),
      ),
    );
    expect(issues.some((i) => i.path.startsWith("policies.0"))).toBe(true);
  });

  it("allows a label-only cloud rule after private tasks are captured", () => {
    expect(() =>
      parseConfig(
        baseRaw([
          privateLocal,
          { match: { label: "urgent" }, available: "cloud", busy: "cloud", offline: "cloud" },
          defaultCloud,
        ]),
      ),
    ).not.toThrow();
  });

  it("does not treat a private+label rule as capturing all private tasks", () => {
    const issues = issuesOf(() =>
      parseConfig(
        baseRaw([
          {
            match: { tier: "private", label: "local-files" },
            available: "local",
            busy: "local-low",
            offline: "defer",
          },
          defaultCloud,
        ]),
      ),
    );
    expect(issues.some((i) => i.path.startsWith("policies.1.default"))).toBe(true);
  });
});

describe("agent role header safety", () => {
  function rawWithRole(role: string) {
    return {
      ...baseRaw([privateLocal, defaultCloud]),
      agents: { agent_inbox: { tier: "private", role } },
    };
  }

  it("rejects roles that are unsafe in an HTTP header value", () => {
    for (const role of ["财务", "finance\nteam", "a\rb", "a\0b"]) {
      const issues = issuesOf(() => parseConfig(rawWithRole(role)));
      expect(issues.map((i) => i.path)).toContain("agents.agent_inbox.role");
    }
  });

  it("accepts header-safe roles (ASCII and Latin-1)", () => {
    expect(parseConfig(rawWithRole("finance")).agents.agent_inbox?.role).toBe("finance");
    expect(parseConfig(rawWithRole("café")).agents.agent_inbox?.role).toBe("café");
  });

  it("still enforces the 1-64 length rule", () => {
    expect(issuesOf(() => parseConfig(rawWithRole(""))).map((i) => i.path)).toContain(
      "agents.agent_inbox.role",
    );
    const tooLong = issuesOf(() => parseConfig(rawWithRole("a".repeat(65))));
    expect(tooLong.map((i) => i.path)).toContain("agents.agent_inbox.role");
  });
});

describe("structural validation", () => {
  it("requires a default rule", () => {
    const issues = issuesOf(() => parseConfig(baseRaw([privateLocal])));
    expect(issues[0]?.message).toMatch(/default/);
  });

  it("requires the default rule to be last", () => {
    const issues = issuesOf(() => parseConfig(baseRaw([defaultCloud, privateLocal])));
    expect(issues.some((i) => /must be the last rule/.test(i.message))).toBe(true);
  });

  it("rejects a local action for the offline state", () => {
    const issues = issuesOf(() =>
      parseConfig(baseRaw([{ ...privateLocal, offline: "local" }, defaultCloud])),
    );
    expect(issues.some((i) => i.path === "policies.0.offline" || i.path === "policies.0")).toBe(
      true,
    );
  });

  it("rejects a match with neither tier nor label", () => {
    expect(() =>
      parseConfig(
        baseRaw([{ match: {}, available: "local", busy: "local", offline: "defer" }, defaultCloud]),
      ),
    ).toThrow(ConfigError);
  });

  it("rejects unknown keys (typos)", () => {
    expect(() => parseConfig({ ...baseRaw([privateLocal, defaultCloud]), nodez: {} })).toThrow(
      ConfigError,
    );
  });

  it("rejects short tokens", () => {
    const raw = baseRaw([privateLocal, defaultCloud]);
    raw.nodes.mini.token = "short";
    expect(() => parseConfig(raw)).toThrow(/at least 16 characters/);
  });

  it("never echoes secret values in error messages", () => {
    const raw = baseRaw([{ ...privateLocal, offline: "cloud" }, defaultCloud]);
    try {
      parseConfig(raw);
    } catch (err) {
      expect((err as Error).message).not.toContain("t".repeat(16));
      expect((err as Error).message).not.toContain("s".repeat(16));
    }
  });
});

describe("proxy port validation", () => {
  it("rejects a proxy port equal to the dispatcher port when enabled", () => {
    const raw = { ...baseRaw([privateLocal, defaultCloud]), proxy: { enabled: true, port: 8790 } };
    const issues = issuesOf(() => parseConfig(raw));
    expect(issues.some((i) => i.path === "proxy.port")).toBe(true);
  });

  it("allows a disabled proxy to reuse the dispatcher port", () => {
    const raw = { ...baseRaw([privateLocal, defaultCloud]), proxy: { enabled: false, port: 8790 } };
    expect(() => parseConfig(raw)).not.toThrow();
  });
});

describe("deriveState", () => {
  const now = new Date("2026-11-16T10:01:00.000Z");
  const seen = "2026-11-16T10:00:30.000Z"; // 30 s ago

  it("is offline with no report", () => {
    expect(deriveState(null, null, now, 90)).toBe("offline");
  });

  it("is offline once the report is older than the threshold", () => {
    expect(deriveState(report("mini"), "2026-11-16T09:59:00.000Z", now, 90)).toBe("offline");
  });

  it("is available in auto mode on mains power", () => {
    expect(deriveState(report("mini"), seen, now, 90)).toBe("available");
  });

  it("is busy in auto mode on battery", () => {
    expect(deriveState(report("mini", { onBattery: true }), seen, now, 90)).toBe("busy");
  });

  it("respects a manual busy override", () => {
    expect(deriveState(report("mini", { mode: "busy" }), seen, now, 90)).toBe("busy");
  });

  it("respects a manual available override even on battery", () => {
    expect(deriveState(report("mini", { mode: "available", onBattery: true }), seen, now, 90)).toBe(
      "available",
    );
  });
});

describe("budgets and control config", () => {
  it("accepts optional budgets and control sections with defaults", () => {
    const config = parseConfig(
      {
        ...baseRaw([privateLocal, defaultCloud]),
        budgets: {
          dailyUsd: 25,
          monthlyUsd: 400,
          perProviderUsd: { openai: 100 },
          perAgentUsd: { agent_research: 50 },
        },
        control: {},
      },
      {},
    );
    expect(config.budgets?.dailyUsd).toBe(25);
    expect(config.budgets?.warnAt).toBe(0.8);
    expect(config.budgets?.applyToLocal).toBe(false);
    expect(config.control?.stopGraceMs).toBe(5_000);
  });
});

describe("YAML syntax errors", () => {
  it("never quote the offending source (which may hold a secret)", () => {
    const secret = "sk-live-SUPER-SECRET-0123456789";
    const yaml = `server:\n  port: 8790\npaperclip:\n  apiKey: "${secret}\n  broken: [\n`;
    try {
      loadConfig(yaml, {});
      throw new Error("expected a ConfigError");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const text = `${(err as Error).message}\n${(err as Error).stack ?? ""}\n${JSON.stringify(
        (err as ConfigError).issues,
      )}`;
      expect(text).not.toContain(secret);
      expect(text).not.toContain("SUPER-SECRET");
      expect((err as ConfigError).issues[0]?.message).toMatch(/^YAML parse error \(\w+\)/);
    }
  });
});
