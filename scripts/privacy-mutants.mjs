#!/usr/bin/env node
// Test the tests: deliberately break each privacy defence in the source, one at
// a time, and check that the privacy-guarantee suite fails. A mutant that
// survives means a defence is no longer covered. Every file is restored, even
// on Ctrl-C or a crash.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MUTANTS = [
  {
    name: "runtime guard only blocks the literal 'private' tier",
    file: "packages/core/src/policy.ts",
    from: 'if (decision.action === "cloud" && !mayRunInCloud(task.tier)) {',
    to: 'if (decision.action === "cloud" && task.tier === "private") {',
  },
  {
    name: "runtime guard removed",
    file: "packages/core/src/policy.ts",
    from: 'if (decision.action === "cloud" && !mayRunInCloud(task.tier)) {',
    to: "if (false) {",
  },
  {
    name: "config privacy validation removed",
    file: "packages/core/src/config.ts",
    from: "    ...validatePrivacy(result.data.policies),",
    to: "",
  },
  {
    name: "node runner may equal the cloud runner",
    file: "packages/core/src/config.ts",
    from: "    ...validateRunnerSeparation(result.data),",
    to: "",
  },
  {
    name: "unknown agents default to public",
    file: "packages/core/src/policy.ts",
    from: 'if (typeof agentId !== "string" || !Object.hasOwn(config.agents, agentId)) return "private";',
    to: 'if (typeof agentId !== "string" || !Object.hasOwn(config.agents, agentId)) return "public";',
  },
  {
    name: "future-dated heartbeats count as fresh",
    file: "packages/core/src/policy.ts",
    from: 'if (ageMs < -windowMs) return "offline";',
    to: "",
  },
  {
    name: "issue-level private flag ignored by admission",
    file: "packages/core/src/admission.ts",
    from: '  if (input.issuePrivate) return "private";',
    to: "",
  },
  {
    name: "missing agent id admitted with the configured default",
    file: "packages/core/src/admission.ts",
    from: '  if (!input.agentId) return "private";',
    to: '  if (!input.agentId) return "public";',
  },
  {
    name: "ebbgate admit trusts the dispatcher's remote admit blindly",
    file: "packages/cli/src/admit.ts",
    from: 'r.admit === true &&\n      args.target.kind === "remote"',
    to: 'false &&\n      args.target.kind === "remote"',
  },
  {
    name: "recovery keeps the agent's tier when the stored payload cannot be parsed",
    file: "packages/dispatcher/src/services/presence.ts",
    // N4 added parseFailed beside the tier override; still kill the private fallback.
    from: '      tier = "private";\n      parseFailed = true;',
    to: "      parseFailed = true;",
  },
  {
    name: "cloud forwards carry the dispatcher's shared secret",
    file: "packages/dispatcher/src/services/runner.ts",
    from: 'if (auth && opts.forwardAuthorization !== false) out.set("authorization", auth);',
    to: 'if (auth) out.set("authorization", auth);',
  },
  {
    name: "drain without a Paperclip key spends attempts (and dead-letters held tasks)",
    file: "packages/dispatcher/src/services/queue.ts",
    from: "  if (paperclip.unavailable) {\n    // Wake rows need Paperclip",
    to: "  if (false) {\n    // Wake rows need Paperclip",
  },
  // --- two-axis routing (PR A): mutants 1–5 ---
  {
    name: "over-capacity branch returns cloud before guard()",
    file: "packages/core/src/policy.ts",
    from: '    if (offline === "cloud") {\n      const model = cloudModel(task, config);\n      return guard(task, overCapacityState, providers, {\n        action: "cloud",',
    to: '    if (offline === "cloud") {\n      const model = cloudModel(task, config);\n      return {\n        action: "cloud" as const,\n        reason: "mutant over-capacity cloud",\n        rule: ref,\n        why: reasonFor("RUN_CLOUD_OVER_CAPACITY", {\n          tier: task.tier,\n          presence: overCapacityState,\n          rule: ref,\n        }),\n      };\n      return guard(task, overCapacityState, providers, {\n        action: "cloud",',
  },
  {
    name: "guard() removed from over-capacity defer path (forced cloud)",
    file: "packages/core/src/policy.ts",
    from:
      '    return guard(task, overCapacityState, providers, {\n      action: "defer",\n      notify,\n      reason: `' +
      "${" +
      "describe} -> defer (no capable node, needs ${" +
      "need})`,",
    to:
      '    return {\n      action: "cloud" as const,\n      reason: "mutant over-capacity forced cloud",\n      rule: ref,\n      why: reasonFor("RUN_CLOUD_OVER_CAPACITY", {\n        tier: task.tier,\n        presence: overCapacityState,\n        rule: ref,\n      }),\n    };\n    return guard(task, overCapacityState, providers, {\n      action: "defer",\n      notify,\n      reason: `' +
      "${" +
      "describe} -> defer (no capable node, needs ${" +
      "need})`,",
  },
  {
    name: "tiers filter dropped (private placed on a node that excludes private)",
    file: "packages/core/src/policy.ts",
    from: "  const tierOk = known.filter((n) => acceptsTier(config.nodes[n.node]?.tiers, task.tier));",
    to: "  const tierOk = known;",
  },
  {
    name: "capability filter dropped (intensity ignored)",
    file: "packages/core/src/policy.ts",
    from: `  const capable = isTwoAxisMode(config.routing)
    ? tierOk.filter((n) =>
        fits(config.nodes[n.node]?.capability, {
          intensity,
          ...(task.models !== undefined ? { models: task.models } : {}),
        }),
      )
    : tierOk;`,
    to: "  const capable = tierOk;",
  },
  {
    name: "validateAgentModels removed (private agent naming a cloud model)",
    file: "packages/core/src/config.ts",
    from: "    ...validateAgentModels(result.data),",
    to: "",
  },
  {
    name: "hosted providers may serve private tasks",
    file: "packages/core/src/providers.ts",
    from: '  if (tier === "private" && provider.location !== "local") return false;',
    to: '  if (false && tier === "private" && provider.location !== "local") return false;',
  },
  {
    name: "provider registry gate removed from decide() guard",
    file: "packages/core/src/policy.ts",
    from: '  if (decision.action === "local" || decision.action === "cloud") {\n    const check = assertRouteProvidersAllowed(task.tier, decision.action, providers);',
    to: '  if (false && (decision.action === "local" || decision.action === "cloud")) {\n    const check = assertRouteProvidersAllowed(task.tier, decision.action, providers);',
  },
  // --- two-axis routing (PR B): mutants 8–10 ---
  {
    name: "payload intensity hint allowed to lower the configured intensity",
    file: "packages/dispatcher/src/services/task-capability.ts",
    from: "  const fields = capabilityFields(agentId, config);\n  return { ...fields, intensity: applyIntensityHint(fields.intensity, hint) };",
    to: "  const fields = capabilityFields(agentId, config);\n  return { ...fields, intensity: (hint as never) ?? fields.intensity };",
  },
  {
    name: "recovery resolves intensity from the stored payload instead of config",
    file: "packages/dispatcher/src/services/presence.ts",
    from: "      labels,\n      // Intensity/role/models always come from config, never from the stored\n      // payload — same rule as tier (I8 / mutant 9). The stored intensity hint\n      // is re-applied raise-only (D9 / mutant 8), so a task held for a stronger\n      // node is not silently downgraded when it is replayed or recovered.\n      ...capabilityFieldsWithHint(run.agent_id, config, storedIntensityHint(run.payload_json)),",
    to: "      labels,\n      // Intensity/role/models always come from config, never from the stored\n      // payload — same rule as tier (I8 / mutant 9). The stored intensity hint\n      // is re-applied raise-only (D9 / mutant 8), so a task held for a stronger\n      // node is not silently downgraded when it is replayed or recovered.\n      ...capabilityFieldsWithHint(run.agent_id, config, undefined),\n      ...((JSON.parse(run.payload_json) as { intensity?: never })?.intensity !== undefined\n        ? { intensity: (JSON.parse(run.payload_json) as { intensity?: never }).intensity }\n        : {}),",
  },
  {
    name: "drain pre-check treats a still-defer decision as placeable",
    file: "packages/dispatcher/src/services/presence.ts",
    from: '    return decide(task, listNodeStatuses(), config).action !== "defer";',
    to: "    return decide(task, listNodeStatuses(), config) !== undefined;",
  },
  {
    name: "recovery drops the persisted inherited_intensity (raised need lost)",
    file: "packages/dispatcher/src/services/presence.ts",
    from: "      const combined = strongestIntensityHint(\n        storedIntensityHint(run.payload_json),\n        run.inherited_intensity,\n      );",
    to: "      const combined = strongestIntensityHint(\n        storedIntensityHint(run.payload_json),\n      );",
  },
  // --- localhost proxy (PR 1): mutants 24–27 ---
  {
    name: "proxy privacy gate drops the mayUseProvider check",
    file: "packages/dispatcher/src/proxy/gate.ts",
    from: "  if (!mayUseProvider(tier, provider)) {",
    to: "  if (false) {",
  },
  {
    name: "x-ebbgate-privacy is allowed to lower the effective tier",
    file: "packages/dispatcher/src/proxy/privacy.ts",
    from: "  return mostRestrictive(declaredTier, callerTier, projectTier, agentTier);",
    to: "  return declaredTier ?? mostRestrictive(callerTier, projectTier, agentTier);",
  },
  {
    name: "unknown proxy caller defaults to public",
    file: "packages/dispatcher/src/proxy/auth.ts",
    from: '  return { ok: true, caller: { project: "default", tier: defaultTier, matched: false } };',
    to: '  return { ok: true, caller: { project: "default", tier: "public", matched: false } };',
  },
  {
    name: "proxy forwards the client Authorization upstream",
    file: "packages/dispatcher/src/proxy/forward.ts",
    from:
      '  if (needsKey(provider) && args.apiKey) headers.set("authorization", `Bearer ' +
      "${" +
      "args.apiKey}`);",
    to:
      '  if (needsKey(provider) && args.apiKey) headers.set("authorization", args.clientAuthorization ?? `Bearer ' +
      "${" +
      "args.apiKey}`);",
  },
  // --- localhost proxy control plane (PR 2): mutants 30–31 ---
  {
    name: "proxy control read scope check dropped on GET /api/proxy/spend",
    file: "packages/dispatcher/src/routes/proxy-control.ts",
    from:
      '  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");\n' +
      "  if (!auth.ok) return c.json({ error: auth.error }, auth.status);\n" +
      '\n  const db = c.get("db");',
    to:
      '  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");\n' +
      '\n  const db = c.get("db");',
  },
  {
    name: "proxy spend summary leaks the provider API key",
    file: "packages/dispatcher/src/routes/proxy-control.ts",
    from:
      "  return c.json({\n" +
      "    generatedAt: now.toISOString(),\n" +
      "    proxy: proxyStatus(db, config, runtime, project),",
    to:
      "  return c.json({\n" +
      "    generatedAt: now.toISOString(),\n" +
      "    providerKey: config.providers.openai?.apiKey,\n" +
      "    proxy: proxyStatus(db, config, runtime, project),",
  },
];

const originals = new Map();
function restoreAll() {
  for (const [file, text] of originals) writeFileSync(file, text);
}
process.on("SIGINT", () => {
  restoreAll();
  process.exit(130);
});

let survived = 0;
try {
  for (const m of MUTANTS) {
    const text = originals.get(m.file) ?? readFileSync(m.file, "utf8");
    originals.set(m.file, text);
    if (!text.includes(m.from)) {
      console.error(`✗ mutant "${m.name}": anchor not found in ${m.file} (update this script)`);
      survived++;
      continue;
    }
    writeFileSync(m.file, text.replace(m.from, m.to));
    const run = spawnSync("pnpm", ["exec", "vitest", "run", "privacy"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    writeFileSync(m.file, text);
    if (run.status === 0) {
      console.error(`✗ mutant survived: ${m.name}`);
      survived++;
    } else {
      console.log(`✓ mutant killed: ${m.name}`);
    }
  }
} finally {
  restoreAll();
}

if (survived > 0) {
  console.error(
    `\n${survived} of ${MUTANTS.length} mutants survived: the privacy suite has a gap.`,
  );
  process.exit(1);
}
console.log(`\nAll ${MUTANTS.length} mutants killed: every privacy defence is covered by a test.`);
