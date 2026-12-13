/**
 * P6 differential test: legacy configs (no capability / tiers / intensity /
 * routing / cloud.models) must produce deeply equal decisions from the frozen
 * v0.1 decide() and the live two-axis-aware decide().
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type EbbgateConfig, type PolicyRule, parseConfig } from "../../src/config.js";
import { decide } from "../../src/policy.js";
import type { NodeStatus, TaskContext } from "../../src/types.js";
import { decideV1 } from "../fixtures/decide-v1.js";
import { node } from "../helpers.js";

const NODE_IDS = ["n1", "n2", "n3"];
const LABELS = ["local-files", "urgent", "client-a"];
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
  .tuple(fc.array(matchRuleArb, { maxLength: 5 }), actionsArb)
  .map(([rules, d]) => [...rules, { default: { ...d, notify: false } }] as PolicyRule[]);

function configFor(policies: PolicyRule[]): EbbgateConfig | null {
  try {
    return parseConfig({
      server: { publicUrl: "http://cloud:8790" },
      nodes: Object.fromEntries(
        NODE_IDS.map((id, i) => [
          id,
          { runner: `http://${id}:8787`, token: `token-${id}-0123456789`, prefer: i === 0 },
        ]),
      ),
      cloud: { runner: "http://openclaw:18789/paperclip" },
      paperclip: { apiUrl: "http://p:3100", apiKey: "k", sharedSecret: "s".repeat(32) },
      agents: {
        a_priv: { tier: "private" },
        a_int: { tier: "internal" },
        a_pub: { tier: "public" },
      },
      policies,
    });
  } catch {
    return null;
  }
}

const agentArb = fc.constantFrom("a_priv", "a_int", "a_pub", "unknown", "constructor");
const labelsArb = fc.array(fc.constantFrom(...LABELS), { maxLength: 3 });
const statesArb = fc.array(fc.constantFrom("available", "busy", "offline" as const), {
  minLength: NODE_IDS.length,
  maxLength: NODE_IDS.length,
});

function nodesFrom(states: readonly string[]): NodeStatus[] {
  return NODE_IDS.map((id, i) => node(id, states[i] as "available" | "busy" | "offline", 4 + i));
}

describe("privacy guarantee: legacy equivalence (P6)", () => {
  it("live decide() matches frozen decideV1 on legacy configs", () => {
    let accepted = 0;
    fc.assert(
      fc.property(
        policiesArb,
        agentArb,
        labelsArb,
        statesArb,
        (policies, agentId, labels, states) => {
          const config = configFor(policies);
          if (!config) return;
          accepted++;
          const tier =
            agentId === "a_priv"
              ? "private"
              : agentId === "a_int"
                ? "internal"
                : agentId === "a_pub"
                  ? "public"
                  : "private";
          const task: TaskContext = { runId: "r", agentId, companyId: "c", tier, labels };
          const nodes = nodesFrom(states);
          const live = decide(task, nodes, config);
          const frozen = decideV1(task, nodes, config);
          expect(live).toEqual(frozen);
        },
      ),
      { numRuns: 5000 },
    );
    expect(accepted).toBeGreaterThan(500);
  });
});
