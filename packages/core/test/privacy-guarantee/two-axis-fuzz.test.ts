/**
 * Privacy guarantee for two-axis routing (I5–I6, I8–I9 surface), fuzzed with
 * fast-check. Mutant-visible: path contains "privacy".
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fits, INTENSITY_RANK } from "../../src/capability.js";
import { type EbbgateConfig, type PolicyRule, parseConfig } from "../../src/config.js";
import {
  applyIntensityHint,
  decide,
  mayRunInCloud,
  resolveIntensity,
  resolveTier,
} from "../../src/policy.js";
import type { Intensity, NodeStatus, TaskContext } from "../../src/types.js";
import { node } from "../helpers.js";

const NODE_IDS = ["n1", "n2"] as const;
const LABELS = ["local-files", "urgent"];
const INTENSITIES: Intensity[] = ["light", "medium", "heavy"];
const actionArb = fc.constantFrom("local", "local-low", "cloud", "defer" as const);
const offlineArb = fc.constantFrom("cloud", "defer" as const);
const actionsArb = fc.record({ available: actionArb, busy: actionArb, offline: offlineArb });

const matchRuleArb = fc
  .record({
    tier: fc.option(fc.constantFrom("private", "internal", "public"), { nil: undefined }),
    label: fc.option(fc.constantFrom(...LABELS), { nil: undefined }),
    notify: fc.boolean(),
  })
  .filter((m) => m.tier !== undefined || m.label !== undefined)
  .chain((m) =>
    actionsArb.map((a) => ({
      match: {
        ...(m.tier ? { tier: m.tier } : {}),
        ...(m.label ? { label: m.label } : {}),
      },
      ...a,
      notify: m.notify,
    })),
  );

const policiesArb = fc
  .tuple(fc.array(matchRuleArb, { maxLength: 4 }), actionsArb)
  .map(([rules, d]) => [...rules, { default: { ...d, notify: false } }] as PolicyRule[]);

const capabilityArb = fc.record({
  maxIntensity: fc.constantFrom(...INTENSITIES),
  models: fc.array(fc.constantFrom("m-light", "m-medium", "m-heavy"), { maxLength: 3 }),
});

const nodeCfgArb = fc.record({
  prefer: fc.boolean(),
  tiers: fc.option(
    fc.uniqueArray(fc.constantFrom("private", "internal", "public"), {
      minLength: 1,
      maxLength: 3,
    }),
    {
      nil: undefined,
    },
  ),
  capability: fc.option(capabilityArb, { nil: undefined }),
});

function tryConfig(
  policies: PolicyRule[],
  nodes: Record<string, unknown>,
  agents: Record<string, unknown>,
): EbbgateConfig | null {
  try {
    return parseConfig({
      server: { publicUrl: "http://cloud:8790" },
      routing: { mode: "two-axis" },
      nodes: Object.fromEntries(
        Object.entries(nodes).map(([id, n]) => [
          id,
          {
            runner: `http://${id}:8787`,
            token: `token-${id}-0123456789`,
            ...(n as object),
          },
        ]),
      ),
      cloud: { runner: "http://cloud:18789" },
      paperclip: { apiUrl: "http://p:3100", apiKey: "k", sharedSecret: "s".repeat(32) },
      agents,
      policies,
    });
  } catch {
    return null;
  }
}

const statesArb = fc.array(fc.constantFrom("available", "busy", "offline" as const), {
  minLength: NODE_IDS.length,
  maxLength: NODE_IDS.length,
});

function nodesFrom(states: readonly string[]): NodeStatus[] {
  return NODE_IDS.map((id, i) => node(id, states[i] as "available" | "busy" | "offline"));
}

describe("privacy guarantee: two-axis fuzz", () => {
  it("P1 never-cloud for private/unknown (validated + unvalidated) and garbage tiers/intensities", () => {
    let accepted = 0;
    fc.assert(
      fc.property(
        policiesArb,
        fc.tuple(nodeCfgArb, nodeCfgArb),
        fc.constantFrom("private", "internal", "public", "unknown", "constructor", "__proto__"),
        fc.constantFrom(...INTENSITIES),
        labelsArb(),
        statesArb,
        (policies, [n1, n2], agentKey, intensity, labels, states) => {
          const agents =
            agentKey === "private" || agentKey === "internal" || agentKey === "public"
              ? { a: { tier: agentKey, intensity } }
              : { a: { tier: "private", intensity } };
          const config = tryConfig(policies, { n1, n2 }, agents);
          if (!config) return;
          accepted++;
          const agentId =
            agentKey === "private" || agentKey === "internal" || agentKey === "public"
              ? "a"
              : agentKey;
          const tier = resolveTier(agentId, config);
          const task: TaskContext = {
            runId: "r",
            agentId,
            companyId: "c",
            tier,
            intensity: resolveIntensity(agentId, config),
            labels,
          };
          const d = decide(task, nodesFrom(states), config);
          if (!mayRunInCloud(tier)) expect(d.action).not.toBe("cloud");
        },
      ),
      { numRuns: 3000 },
    );
    expect(accepted).toBeGreaterThan(100);

    // Unvalidated configs: runtime guard alone.
    fc.assert(
      fc.property(
        policiesArb,
        fc.oneof(fc.constantFrom("private", undefined, null, "", "PRIVATE", 0), fc.anything()),
        fc.constantFrom(...INTENSITIES),
        statesArb,
        (policies, tier, intensity, states) => {
          const config = {
            routing: { mode: "two-axis" as const },
            nodes: Object.fromEntries(
              NODE_IDS.map((id) => [
                id,
                {
                  runner: `http://${id}`,
                  token: "t".repeat(16),
                  prefer: false,
                  capability: { maxIntensity: "light" as const, models: [], runtimes: [] },
                },
              ]),
            ),
            policies,
          } as unknown as EbbgateConfig;
          const task = {
            runId: "r",
            agentId: "x",
            companyId: "c",
            tier,
            intensity,
            labels: [],
          } as unknown as TaskContext;
          let action: string;
          try {
            action = decide(task, nodesFrom(states), config).action;
          } catch {
            return;
          }
          if (!mayRunInCloud(tier)) expect(action).not.toBe("cloud");
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("P2 placement soundness (I5): local(n) ⇒ tier-ok ∧ capable ∧ acceptable presence", () => {
    fc.assert(
      fc.property(
        policiesArb,
        fc.tuple(nodeCfgArb, nodeCfgArb),
        fc.constantFrom("private", "internal", "public"),
        fc.constantFrom(...INTENSITIES),
        statesArb,
        (policies, [n1, n2], tier, intensity, states) => {
          const config = tryConfig(
            policies,
            { n1, n2 },
            { a: { tier, intensity, models: { local: `m-${intensity}` } } },
          );
          if (!config) return;
          const d = decide(
            {
              runId: "r",
              agentId: "a",
              companyId: "c",
              tier,
              intensity,
              models: { local: `m-${intensity}` },
              labels: [],
            },
            nodesFrom(states),
            config,
          );
          if (d.action !== "local") return;
          const n = config.nodes[d.node];
          expect(n).toBeDefined();
          expect(!n?.tiers || n.tiers.includes(tier)).toBe(true);
          expect(fits(n?.capability, { intensity, models: { local: `m-${intensity}` } })).toBe(
            true,
          );
          const status = nodesFrom(states).find((s) => s.node === d.node);
          expect(status?.state === "available" || status?.state === "busy").toBe(true);
          if (d.priority === "normal") expect(status?.state).toBe("available");
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("P3 liveness: capable available tier-accepting node ⇒ local when the rule says local", () => {
    const config = tryConfig(
      [
        {
          match: { tier: "private" },
          available: "local",
          busy: "local-low",
          offline: "defer",
          notify: false,
        },
        { default: { available: "local", busy: "cloud", offline: "cloud", notify: false } },
      ],
      {
        n1: {
          prefer: true,
          capability: { maxIntensity: "heavy", models: ["m-heavy"] },
        },
        n2: { prefer: false, capability: { maxIntensity: "light", models: ["m-light"] } },
      },
      { a: { tier: "private", intensity: "heavy", models: { local: "m-heavy" } } },
    );
    expect(config).not.toBeNull();
    const d = decide(
      {
        runId: "r",
        agentId: "a",
        companyId: "c",
        tier: "private",
        intensity: "heavy",
        models: { local: "m-heavy" },
        labels: [],
      },
      [node("n1", "available"), node("n2", "available")],
      config as EbbgateConfig,
    );
    expect(d).toMatchObject({ action: "local", node: "n1" });
  });

  it("P4 monotonicity: adding a node never turns private into cloud; local stays local under local-first rules", () => {
    // Policies where available is local/local-low: adding a capable available node
    // cannot turn a private local placement into defer. (A rule with available:defer
    // and busy:local-low can intentionally change when overallState flips to available.)
    const localFirstPolicies: PolicyRule[] = [
      {
        match: { tier: "private" },
        available: "local",
        busy: "local-low",
        offline: "defer",
        notify: false,
      },
      { default: { available: "local", busy: "defer", offline: "defer", notify: false } },
    ];
    fc.assert(
      fc.property(fc.constantFrom(...INTENSITIES), statesArb, (intensity, states) => {
        const base = tryConfig(
          localFirstPolicies,
          {
            n1: {
              prefer: true,
              capability: { maxIntensity: intensity, models: [`m-${intensity}`] },
            },
          },
          { a: { tier: "private", intensity, models: { local: `m-${intensity}` } } },
        );
        if (!base) return;
        const task: TaskContext = {
          runId: "r",
          agentId: "a",
          companyId: "c",
          tier: "private",
          intensity,
          models: { local: `m-${intensity}` },
          labels: [],
        };
        const before = decide(
          task,
          [node("n1", states[0] as "available" | "busy" | "offline")],
          base,
        );
        expect(before.action).not.toBe("cloud");
        const richer = {
          ...base,
          nodes: {
            ...base.nodes,
            n2: {
              runner: "http://n2:8787",
              token: "token-n2-0123456789ab",
              prefer: false,
              capability: {
                maxIntensity: "heavy" as const,
                models: ["m-light", "m-medium", "m-heavy"],
                runtimes: [] as Array<"ollama">,
              },
            },
          },
        };
        const after = decide(
          task,
          [node("n1", states[0] as "available" | "busy" | "offline"), node("n2", "available")],
          richer,
        );
        expect(after.action).not.toBe("cloud");
        if (before.action === "local") expect(after.action).toBe("local");
      }),
      { numRuns: 500 },
    );

    // Broader: for any validated two-axis config, private never becomes cloud when a node is added.
    fc.assert(
      fc.property(
        policiesArb,
        fc.constantFrom(...INTENSITIES),
        statesArb,
        (policies, intensity, states) => {
          const base = tryConfig(
            policies,
            {
              n1: {
                prefer: true,
                capability: { maxIntensity: intensity, models: [`m-${intensity}`] },
              },
            },
            { a: { tier: "private", intensity, models: { local: `m-${intensity}` } } },
          );
          if (!base) return;
          const task: TaskContext = {
            runId: "r",
            agentId: "a",
            companyId: "c",
            tier: "private",
            intensity,
            models: { local: `m-${intensity}` },
            labels: [],
          };
          const before = decide(
            task,
            [node("n1", states[0] as "available" | "busy" | "offline")],
            base,
          );
          expect(before.action).not.toBe("cloud");
          const richer = {
            ...base,
            nodes: {
              ...base.nodes,
              n2: {
                runner: "http://n2:8787",
                token: "token-n2-0123456789ab",
                prefer: false,
                capability: {
                  maxIntensity: "heavy" as const,
                  models: ["m-light", "m-medium", "m-heavy"],
                  runtimes: [] as Array<"ollama">,
                },
              },
            },
          };
          const after = decide(
            task,
            [node("n1", states[0] as "available" | "busy" | "offline"), node("n2", "available")],
            richer,
          );
          expect(after.action).not.toBe("cloud");
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("P5/P7 reason code ⇔ action consistency; P8 determinism and order independence", () => {
    fc.assert(
      fc.property(
        policiesArb,
        fc.tuple(nodeCfgArb, nodeCfgArb),
        fc.constantFrom("private", "internal", "public"),
        fc.constantFrom(...INTENSITIES),
        statesArb,
        (policies, [n1, n2], tier, intensity, states) => {
          const config = tryConfig(policies, { n1, n2 }, { a: { tier, intensity } });
          if (!config) return;
          const task: TaskContext = {
            runId: "r",
            agentId: "a",
            companyId: "c",
            tier,
            intensity,
            labels: [],
          };
          const nodes = nodesFrom(states);
          const a = decide(task, nodes, config);
          const b = decide(task, [...nodes].reverse(), config);
          expect(a).toEqual(b);
          if (a.action === "defer") expect(a.why.code.startsWith("HELD_")).toBe(true);
          if (a.action === "cloud") expect(a.why.code.startsWith("RUN_CLOUD")).toBe(true);
          if (a.action === "local") expect(a.why.code.startsWith("RUN_LOCAL")).toBe(true);
          if (tier === "private") expect(a.action).not.toBe("cloud");
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("I8: intensity hint may only raise; over-capacity still passes guard()", () => {
    expect(applyIntensityHint("light", "heavy")).toBe("heavy");
    expect(applyIntensityHint("heavy", "light")).toBe("heavy");
    expect(applyIntensityHint("medium", "nope")).toBe("medium");

    // Unvalidated: private + offline:cloud + no capable node → guard rewrites cloud.
    const leaky = {
      routing: { mode: "two-axis" as const },
      nodes: {
        n1: {
          runner: "http://n1",
          token: "t".repeat(16),
          prefer: false,
          capability: { maxIntensity: "light" as const, models: [], runtimes: [] },
        },
      },
      policies: [
        {
          match: { tier: "private" as const },
          available: "local" as const,
          busy: "local" as const,
          offline: "cloud" as const,
          notify: false,
        },
        {
          default: {
            available: "defer" as const,
            busy: "defer" as const,
            offline: "defer" as const,
            notify: false,
          },
        },
      ],
    };
    const d = decide(
      {
        runId: "r",
        agentId: "a",
        companyId: "c",
        tier: "private",
        intensity: "heavy",
        labels: [],
      },
      [node("n1", "available")],
      leaky,
    );
    expect(d.action).toBe("defer");
    expect(d.why.code).toBe("HELD_PRIVATE_CLOUD_BLOCKED");
  });

  it("capability rank is total and fits is monotonic in maxIntensity", () => {
    for (const a of INTENSITIES) {
      for (const b of INTENSITIES) {
        expect(
          INTENSITY_RANK[a] >= INTENSITY_RANK[b] || INTENSITY_RANK[b] > INTENSITY_RANK[a],
        ).toBe(true);
        if (fits({ maxIntensity: a }, { intensity: b })) {
          expect(fits({ maxIntensity: "heavy" }, { intensity: b })).toBe(true);
        }
      }
    }
  });
});

function labelsArb() {
  return fc.array(fc.constantFrom(...LABELS), { maxLength: 2 });
}
