/**
 * Privacy guarantee for two-axis config validation:
 * I9 (private agents cannot name a cloud model), no-private-node rejection,
 * tiers validation, and capability never weakening validatePrivacy.
 */
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  parseConfig,
  validateAgentModels,
  validateCapability,
  validatePrivacy,
} from "../../src/config.js";
import { decide } from "../../src/policy.js";
import { node } from "../helpers.js";

function base(overrides: Record<string, unknown> = {}) {
  return {
    server: { publicUrl: "http://cloud:8790" },
    nodes: {
      laptop: { runner: "http://laptop:8787", token: "t".repeat(16) },
    },
    cloud: { runner: "http://cloud:18789" },
    paperclip: { apiUrl: "http://p:3100", apiKey: "k", sharedSecret: "s".repeat(16) },
    agents: {},
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
    ],
    ...overrides,
  };
}

function issuesOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("expected ConfigError");
}

describe("privacy guarantee: capability config (I9 + no-private-node)", () => {
  it("rejects a private agent that names a cloud model (I9)", () => {
    const err = issuesOf(() =>
      parseConfig(
        base({
          agents: {
            payroll: { tier: "private", models: { local: "qwen2.5:72b", cloud: "gpt-4o" } },
          },
        }),
      ),
    );
    expect(err.issues.some((i) => i.path === "agents.payroll.models.cloud")).toBe(true);
    expect(
      validateAgentModels({ agents: { payroll: { tier: "private", models: { cloud: "x" } } } }),
    ).toEqual([
      {
        path: "agents.payroll.models.cloud",
        message: "a private agent may not name a cloud model",
      },
    ]);
  });

  it("allows a public agent to name a cloud model", () => {
    const cfg = parseConfig(
      base({
        agents: {
          research: { tier: "public", models: { local: "qwen2.5:7b", cloud: "gpt-4o" } },
        },
      }),
    );
    expect(cfg.agents.research?.models?.cloud).toBe("gpt-4o");
  });

  it("rejects a topology where no node accepts private", () => {
    const err = issuesOf(() =>
      parseConfig(
        base({
          nodes: {
            a: {
              runner: "http://a:8787",
              token: "t".repeat(16),
              tiers: ["public", "internal"],
            },
            b: {
              runner: "http://b:8787",
              token: "u".repeat(16),
              tiers: ["public"],
            },
          },
        }),
      ),
    );
    expect(err.issues.some((i) => i.path === "nodes")).toBe(true);
    expect(
      validateCapability({
        nodes: {
          a: {
            runner: "http://a:8787",
            token: "t".repeat(16),
            prefer: false,
            tiers: ["public"],
          },
        },
      }).length,
    ).toBe(1);
  });

  it("accepts tiers that include private, and omitted tiers", () => {
    expect(() =>
      parseConfig(
        base({
          nodes: {
            studio: {
              runner: "http://s:8787",
              token: "t".repeat(16),
              tiers: ["private"],
            },
          },
        }),
      ),
    ).not.toThrow();
    expect(() => parseConfig(base())).not.toThrow();
  });

  it("capability never weakens validatePrivacy: leaky rules stay rejected", () => {
    const leaky = [
      {
        default: {
          available: "local" as const,
          busy: "cloud" as const,
          offline: "defer" as const,
          notify: false,
        },
      },
    ];
    expect(validatePrivacy(leaky).length).toBeGreaterThan(0);
    expect(() =>
      parseConfig(
        base({
          routing: { mode: "two-axis" },
          nodes: {
            laptop: {
              runner: "http://laptop:8787",
              token: "t".repeat(16),
              capability: { maxIntensity: "heavy", models: ["m"] },
            },
          },
          policies: leaky,
        }),
      ),
    ).toThrow(/never run in the cloud/);
  });

  it("tiers reserve works at decide time without weakening the runtime guard", () => {
    const cfg = parseConfig(
      base({
        routing: { mode: "two-axis" },
        nodes: {
          publicbox: {
            runner: "http://p:8787",
            token: "t".repeat(16),
            tiers: ["public", "internal"],
            capability: { maxIntensity: "heavy" },
          },
          vault: {
            runner: "http://v:8787",
            token: "u".repeat(16),
            tiers: ["private"],
            capability: { maxIntensity: "heavy" },
          },
        },
        agents: { payroll: { tier: "private", intensity: "heavy" } },
      }),
    );
    const d = decide(
      {
        runId: "r",
        agentId: "payroll",
        companyId: "c",
        tier: "private",
        intensity: "heavy",
        labels: [],
      },
      [node("publicbox", "available"), node("vault", "available")],
      cfg,
    );
    expect(d).toMatchObject({ action: "local", node: "vault" });
    expect(d.action).not.toBe("cloud");
  });
});
