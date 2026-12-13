import { describe, expect, it } from "vitest";
import { type EbbgateConfig, parseConfig } from "../src/config.js";
import { decide, resolveAgentMeta, resolveIntensity, resolveTier } from "../src/policy.js";
import type { Intensity, PresenceState, TaskContext, Tier } from "../src/types.js";
import { node } from "./helpers.js";

/**
 * Exhaustive matrix for two-axis routing (docs/two-axis-routing.md §3.4),
 * covering the orchestra example topologies.
 */

function orchestraConfig(): EbbgateConfig {
  return parseConfig({
    server: { publicUrl: "http://127.0.0.1:8790" },
    routing: { mode: "two-axis" },
    nodes: {
      laptop: {
        runner: "http://laptop:8787",
        token: "laptop-token-012345",
        prefer: true,
        capability: {
          maxIntensity: "medium",
          models: ["qwen2.5:7b", "qwen2.5:14b"],
          runtimes: ["ollama"],
        },
      },
      "mac-studio": {
        runner: "http://studio:8787",
        token: "studio-token-012345",
        tiers: ["private"],
        capability: {
          maxIntensity: "heavy",
          models: ["qwen2.5:7b", "qwen2.5:14b", "qwen2.5:72b"],
          runtimes: ["ollama"],
        },
      },
    },
    cloud: {
      runner: "http://cloud:18789",
      models: { light: "gpt-4o-mini", medium: "gpt-4o", heavy: "claude-sonnet" },
    },
    paperclip: {
      apiUrl: "http://paperclip:3100",
      apiKey: "k",
      sharedSecret: "shared-secret-0123456789abcdef",
    },
    agents: {
      "triage-agent": {
        tier: "public",
        intensity: "light",
        role: "triage",
        models: { local: "qwen2.5:7b", cloud: "gpt-4o-mini" },
      },
      "deep-research-agent": {
        tier: "public",
        intensity: "heavy",
        role: "research",
        models: { local: "qwen2.5:72b", cloud: "claude-sonnet" },
      },
      "payroll-agent": {
        tier: "private",
        intensity: "heavy",
        role: "finance",
        models: { local: "qwen2.5:72b" },
      },
      "inbox-drafter": {
        tier: "private",
        intensity: "medium",
        role: "drafting",
        models: { local: "qwen2.5:14b" },
      },
    },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
      { match: { tier: "public" }, available: "local", busy: "cloud", offline: "cloud" },
      { default: { available: "defer", busy: "defer", offline: "defer" } },
    ],
  });
}

function taskFor(agentId: string, config: EbbgateConfig): TaskContext {
  return {
    runId: `run_${agentId}`,
    agentId,
    companyId: "c",
    tier: resolveTier(agentId, config),
    intensity: resolveIntensity(agentId, config),
    ...resolveAgentMeta(agentId, config),
    labels: [],
  };
}

type Expect = {
  action: "local" | "cloud" | "defer";
  node?: string;
  code: string;
  model?: string;
};

const SCENARIOS: Array<{
  name: string;
  presence: Record<string, PresenceState>;
  /** When set, only these node ids are reported (others absent from the topology). */
  nodes?: string[];
  expect: Record<string, Expect>;
}> = [
  {
    name: "laptop awake (medium), studio offline",
    presence: { laptop: "available", "mac-studio": "offline" },
    expect: {
      "triage-agent": { action: "local", node: "laptop", code: "RUN_LOCAL", model: "qwen2.5:7b" },
      "deep-research-agent": {
        action: "cloud",
        code: "RUN_CLOUD_OVER_CAPACITY",
        model: "claude-sonnet",
      },
      "inbox-drafter": {
        action: "local",
        node: "laptop",
        code: "RUN_LOCAL",
        model: "qwen2.5:14b",
      },
      // Studio is capable of heavy but offline → presence hold, not over-capacity.
      "payroll-agent": { action: "defer", code: "HELD_PRIVATE_MAC_OFFLINE" },
    },
  },
  {
    name: "laptop asleep, studio offline",
    presence: { laptop: "offline", "mac-studio": "offline" },
    expect: {
      "triage-agent": { action: "cloud", code: "RUN_CLOUD_MAC_OFFLINE", model: "gpt-4o-mini" },
      "deep-research-agent": {
        action: "cloud",
        code: "RUN_CLOUD_OVER_CAPACITY",
        model: "claude-sonnet",
      },
      "inbox-drafter": { action: "defer", code: "HELD_PRIVATE_MAC_OFFLINE" },
      "payroll-agent": { action: "defer", code: "HELD_PRIVATE_MAC_OFFLINE" },
    },
  },
  {
    name: "laptop awake + mac-studio up (studio reserved private)",
    presence: { laptop: "available", "mac-studio": "available" },
    expect: {
      "triage-agent": { action: "local", node: "laptop", code: "RUN_LOCAL", model: "qwen2.5:7b" },
      "deep-research-agent": {
        action: "cloud",
        code: "RUN_CLOUD_OVER_CAPACITY",
        model: "claude-sonnet",
      },
      "inbox-drafter": {
        action: "local",
        node: "laptop",
        code: "RUN_LOCAL",
        model: "qwen2.5:14b",
      },
      "payroll-agent": {
        action: "local",
        node: "mac-studio",
        code: "RUN_LOCAL_SPILLOVER",
        model: "qwen2.5:72b",
      },
    },
  },
  {
    name: "no capable node at all (laptop-only topology)",
    presence: { laptop: "available" },
    nodes: ["laptop"],
    expect: {
      "triage-agent": { action: "local", node: "laptop", code: "RUN_LOCAL" },
      "deep-research-agent": { action: "cloud", code: "RUN_CLOUD_OVER_CAPACITY" },
      "inbox-drafter": { action: "local", node: "laptop", code: "RUN_LOCAL" },
      "payroll-agent": { action: "defer", code: "HELD_PRIVATE_NO_CAPABLE_NODE" },
    },
  },
];

describe("two-axis matrix (orchestra scenarios)", () => {
  const config = orchestraConfig();

  for (const scenario of SCENARIOS) {
    for (const [agentId, expected] of Object.entries(scenario.expect)) {
      it(`${scenario.name}: ${agentId} -> ${expected.action}/${expected.code}`, () => {
        const ids = scenario.nodes ?? Object.keys(scenario.presence);
        const nodes = ids.map((id) => node(id, scenario.presence[id] ?? "offline"));
        // Laptop-only topology: drop studio from the config so capable is truly empty.
        const cfg =
          scenario.nodes && !scenario.nodes.includes("mac-studio")
            ? ({
                ...config,
                nodes: { laptop: config.nodes.laptop },
              } as EbbgateConfig)
            : config;
        const d = decide(taskFor(agentId, cfg), nodes, cfg);
        expect(d.action).toBe(expected.action);
        expect(d.why.code).toBe(expected.code);
        if (expected.node && d.action === "local") expect(d.node).toBe(expected.node);
        if (expected.model && (d.action === "local" || d.action === "cloud")) {
          expect(d.model).toBe(expected.model);
        }
        if (resolveTier(agentId, cfg) === "private") expect(d.action).not.toBe("cloud");
      });
    }
  }
});

describe("two-axis matrix (tier × intensity × presence × reserve)", () => {
  const TIERS: Tier[] = ["private", "internal", "public"];
  const INTENS: Intensity[] = ["light", "medium", "heavy"];
  const STATES: PresenceState[] = ["available", "busy", "offline"];

  function cfg(reserveStudio: boolean): EbbgateConfig {
    return parseConfig({
      server: { publicUrl: "http://127.0.0.1:8790" },
      routing: { mode: "two-axis" },
      nodes: {
        laptop: {
          runner: "http://laptop:8787",
          token: "laptop-token-012345",
          prefer: true,
          capability: { maxIntensity: "medium", models: ["m-light", "m-medium"] },
        },
        studio: {
          runner: "http://studio:8787",
          token: "studio-token-012345",
          ...(reserveStudio ? { tiers: ["private"] } : {}),
          capability: { maxIntensity: "heavy", models: ["m-light", "m-medium", "m-heavy"] },
        },
      },
      cloud: { runner: "http://cloud:18789" },
      paperclip: {
        apiUrl: "http://p:3100",
        apiKey: "k",
        sharedSecret: "shared-secret-0123456789abcdef",
      },
      agents: Object.fromEntries(
        TIERS.flatMap((tier) =>
          INTENS.map((intensity) => [
            `${tier}-${intensity}`,
            {
              tier,
              intensity,
              models: { local: `m-${intensity}`, ...(tier === "private" ? {} : { cloud: "c" }) },
            },
          ]),
        ),
      ),
      policies: [
        { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
        { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
        { match: { tier: "public" }, available: "local", busy: "cloud", offline: "cloud" },
        { default: { available: "defer", busy: "defer", offline: "defer" } },
      ],
    });
  }

  for (const reserve of [false, true]) {
    for (const tier of TIERS) {
      for (const intensity of INTENS) {
        for (const laptop of STATES) {
          for (const studio of STATES) {
            it(`reserve=${reserve} ${tier}/${intensity} laptop=${laptop} studio=${studio}`, () => {
              const config = cfg(reserve);
              const agentId = `${tier}-${intensity}`;
              const d = decide(
                taskFor(agentId, config),
                [node("laptop", laptop), node("studio", studio)],
                config,
              );
              if (tier === "private") expect(d.action).not.toBe("cloud");
              if (d.action === "local") {
                expect(["laptop", "studio"]).toContain(d.node);
                const n = config.nodes[d.node];
                expect(n?.capability).toBeDefined();
                expect(
                  ["light", "medium", "heavy"].indexOf(n?.capability?.maxIntensity ?? "light"),
                ).toBeGreaterThanOrEqual(["light", "medium", "heavy"].indexOf(intensity));
                if (n?.tiers) expect(n.tiers).toContain(tier);
              }
              if (d.action === "defer") expect(d.why.code.startsWith("HELD_")).toBe(true);
              if (d.action === "cloud") expect(d.why.code.startsWith("RUN_CLOUD")).toBe(true);
            });
          }
        }
      }
    }
  }
});
