/**
 * Shared two-axis dispatcher config for the PR B tests.
 *
 * Reuses the privacy-guarantee harness defaults (paperclip, server, presence) and
 * the same node ids/runners, so `recordingFetch().toCloud()/toLocal()` and
 * `assertNoPrivateLeak()` keep working. Only capability/intensity/models differ.
 *
 * Nodes: `mini` (medium, preferred) and `mbp` (heavy, reserved for private).
 * Agents (harness ids, so `cloudEligible()` still classifies them):
 *   agent_inbox   private  medium  qwen2.5:14b
 *   agent_finance private  heavy   qwen2.5:72b
 *   agent_ops     internal medium
 *   agent_research public  light   qwen2.5:7b / gpt-4o-mini
 */
import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import { MBP_RUNNER, MINI_RUNNER, rawConfig } from "../privacy-guarantee/harness.js";

export { MBP_RUNNER, MINI_RUNNER };

export function twoAxisRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = rawConfig();
  return {
    ...base,
    routing: { mode: "two-axis" },
    nodes: {
      mini: {
        runner: MINI_RUNNER,
        token: "mini-token-0123456789abcdef",
        prefer: true,
        capability: { maxIntensity: "medium", models: ["qwen2.5:7b", "qwen2.5:14b"] },
      },
      mbp: {
        runner: MBP_RUNNER,
        token: "mbp-token-0123456789abcdef",
        tiers: ["private"],
        capability: { maxIntensity: "heavy", models: ["qwen2.5:7b", "qwen2.5:14b", "qwen2.5:72b"] },
      },
    },
    cloud: {
      runner: "http://cloud.invalid:18789/paperclip",
      models: { light: "gpt-4o-mini", medium: "gpt-4o", heavy: "claude-sonnet" },
    },
    agents: {
      agent_inbox: { tier: "private", intensity: "medium", models: { local: "qwen2.5:14b" } },
      agent_finance: { tier: "private", intensity: "heavy", models: { local: "qwen2.5:72b" } },
      agent_ops: { tier: "internal", intensity: "medium" },
      agent_research: {
        tier: "public",
        intensity: "light",
        models: { local: "qwen2.5:7b", cloud: "gpt-4o-mini" },
      },
    },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
      { match: { tier: "public" }, available: "local", busy: "cloud", offline: "cloud" },
      { default: { available: "local", busy: "cloud", offline: "cloud" } },
    ],
    ...overrides,
  };
}

export function twoAxisConfig(overrides: Record<string, unknown> = {}): EbbgateConfig {
  return parseConfig(twoAxisRaw(overrides));
}
