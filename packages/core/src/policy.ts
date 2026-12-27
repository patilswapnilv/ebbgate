import { acceptsTier, fits, isIntensity, isTwoAxisMode, raiseIntensity } from "./capability.js";
import { type EbbgateConfig, isDefaultRule, type PolicyRule } from "./config.js";
import {
  assertRouteProvidersAllowed,
  type ResolvedProvider,
  resolveProviders,
} from "./providers.js";
import { type DecisionReason, describeRule, reasonFor } from "./reasons.js";
import type {
  Decision,
  Intensity,
  NodeId,
  NodeStatus,
  PolicyAction,
  PresenceReport,
  PresenceState,
  RuleRef,
  TaskContext,
  Tier,
} from "./types.js";

/**
 * Resolve a task's tier from config. The tier is never taken from the
 * incoming payload. Unknown agents are treated as `private` (fail closed).
 */
export function resolveTier(agentId: string, config: Pick<EbbgateConfig, "agents">): Tier {
  // Own keys only: an agent id such as "constructor" or "__proto__" must not pick up
  // something from Object.prototype. Anything that is not a known tier fails closed.
  if (typeof agentId !== "string" || !Object.hasOwn(config.agents, agentId)) return "private";
  const tier = config.agents[agentId]?.tier;
  return isTier(tier) ? tier : "private";
}

function isTier(value: unknown): value is Tier {
  return value === "private" || value === "internal" || value === "public";
}

/**
 * Resolve a task's intensity from config. Own keys only; unknown agents and
 * missing / invalid values default to `medium` (D3). Never read from the payload.
 */
export function resolveIntensity(
  agentId: string,
  config: Pick<EbbgateConfig, "agents">,
): Intensity {
  if (typeof agentId !== "string" || !Object.hasOwn(config.agents, agentId)) return "medium";
  const intensity = config.agents[agentId]?.intensity;
  return isIntensity(intensity) ? intensity : "medium";
}

/**
 * Role and model hints from config. Own keys only; never taken from the payload.
 */
export function resolveAgentMeta(
  agentId: string,
  config: Pick<EbbgateConfig, "agents">,
): { role?: string; models?: { local?: string; cloud?: string } } {
  if (typeof agentId !== "string" || !Object.hasOwn(config.agents, agentId)) return {};
  const agent = config.agents[agentId];
  if (!agent) return {};
  const models =
    agent.models === undefined
      ? undefined
      : {
          ...(agent.models.local !== undefined ? { local: agent.models.local } : {}),
          ...(agent.models.cloud !== undefined ? { cloud: agent.models.cloud } : {}),
        };
  return {
    ...(agent.role !== undefined ? { role: agent.role } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

/**
 * Apply an optional payload intensity hint. Honoured only to raise (stricter);
 * never lowers the configured intensity and never touches tier.
 */
export function applyIntensityHint(configured: Intensity, hint: unknown): Intensity {
  if (!isIntensity(hint)) return configured;
  return raiseIntensity(configured, hint);
}

/**
 * The one question every cloud hand-off must ask. Only `internal` and `public`
 * may run in the cloud; `private`, and anything that is not a recognised tier
 * (undefined, a typo, a value from an untyped caller), may not.
 */
export function mayRunInCloud(tier: unknown): boolean {
  return tier === "internal" || tier === "public";
}

/**
 * Derive a node's presence state from its last report.
 * Pure: the caller passes `now`.
 */
export function deriveState(
  report: PresenceReport | null,
  lastSeenAt: string | null,
  now: Date,
  offlineAfterSeconds: number,
): PresenceState {
  if (!report || !lastSeenAt) return "offline";
  const ageMs = now.getTime() - new Date(lastSeenAt).getTime();
  const windowMs = offlineAfterSeconds * 1000;
  if (Number.isNaN(ageMs) || ageMs > windowMs) return "offline";
  // A heartbeat stamped further in the future than the freshness window means the
  // dispatcher's clock jumped backwards (or the row was tampered with). Do not let
  // it keep the node "fresh" for an unbounded time.
  if (ageMs < -windowMs) return "offline";
  if (report.mode === "busy") return "busy";
  if (report.mode === "available") return "available";
  return report.onBattery ? "busy" : "available";
}

function ruleMatches(rule: PolicyRule, task: TaskContext): boolean {
  if (isDefaultRule(rule)) return true;
  const { tier, label } = rule.match;
  if (tier !== undefined && tier !== task.tier) return false;
  if (label !== undefined && !task.labels.includes(label)) return false;
  return true;
}

/** Pick a node: preferred first, then most free RAM, then id (deterministic). */
function pickNode(
  candidates: readonly NodeStatus[],
  nodesConfig: EbbgateConfig["nodes"],
): NodeId | undefined {
  const sorted = [...candidates].sort((a, b) => {
    const pa = nodesConfig[a.node]?.prefer ? 1 : 0;
    const pb = nodesConfig[b.node]?.prefer ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ra = a.report?.freeRamGb ?? 0;
    const rb = b.report?.freeRamGb ?? 0;
    if (ra !== rb) return rb - ra;
    return a.node.localeCompare(b.node);
  });
  return sorted[0]?.node;
}

/** The single state the policy reacts to, across the given nodes. */
export function overallState(nodes: readonly NodeStatus[]): PresenceState {
  if (nodes.some((n) => n.state === "available")) return "available";
  if (nodes.some((n) => n.state === "busy")) return "busy";
  return "offline";
}

/** Why a task is held, given its tier and the presence state the policy saw. */
function heldReason(tier: Tier, state: PresenceState, rule: RuleRef): DecisionReason {
  const ctx = { tier, presence: state, rule, detail: describeRule(rule) };
  if (state === "offline")
    return reasonFor(tier === "private" ? "HELD_PRIVATE_MAC_OFFLINE" : "HELD_MAC_OFFLINE", ctx);
  if (state === "busy")
    return reasonFor(tier === "private" ? "HELD_PRIVATE_MAC_BUSY" : "HELD_MAC_BUSY", ctx);
  return reasonFor("HELD_POLICY", ctx);
}

/** Why a task went to the cloud, given the presence state the policy saw. */
function cloudReason(tier: Tier, state: PresenceState, rule: RuleRef): DecisionReason {
  const ctx = { tier, presence: state, rule, detail: describeRule(rule) };
  if (state === "offline") return reasonFor("RUN_CLOUD_MAC_OFFLINE", ctx);
  if (state === "busy") return reasonFor("RUN_CLOUD_MAC_BUSY", ctx);
  return reasonFor("RUN_CLOUD_POLICY", ctx);
}

type DecideConfig = Pick<EbbgateConfig, "nodes" | "policies"> &
  Partial<Pick<EbbgateConfig, "routing" | "cloud" | "providers" | "local">>;

function taskIntensity(task: TaskContext): Intensity {
  return isIntensity(task.intensity) ? task.intensity : "medium";
}

function localModel(task: TaskContext, node: NodeId, config: DecideConfig): string | undefined {
  return task.models?.local ?? config.nodes[node]?.capability?.models?.[0];
}

function cloudModel(task: TaskContext, config: DecideConfig): string | undefined {
  const intensity = taskIntensity(task);
  return task.models?.cloud ?? config.cloud?.models?.[intensity];
}

/**
 * Decide where a task runs. Pure function: no I/O, no clock.
 *
 * Invariant: a `private` task is never sent to the cloud. Config validation
 * already rejects such rules; this function enforces it again at runtime.
 * When a provider registry is configured, private work may only use local
 * providers (fail closed / defer — never hosted).
 *
 * With `routing.mode: two-axis`, capability filters the candidate set before
 * presence is evaluated. Otherwise (default / omitted) behaviour matches the
 * presence-only engine: `tiers` still apply when set, but absent capability
 * leaves every tier-accepting node unbounded.
 *
 * Every decision carries `why`: a stable reason code and a short sentence.
 */
export function decide(
  task: TaskContext,
  nodes: readonly NodeStatus[],
  config: DecideConfig,
): Decision {
  const known = nodes.filter((n) => Object.hasOwn(config.nodes, n.node));
  const intensity = taskIntensity(task);
  const tierOk = known.filter((n) => acceptsTier(config.nodes[n.node]?.tiers, task.tier));
  // Presence-only (default): skip intensity/model filter. Two-axis: absent
  // capability on a node still means unbounded for that node.
  const capable = isTwoAxisMode(config.routing)
    ? tierOk.filter((n) =>
        fits(config.nodes[n.node]?.capability, {
          intensity,
          ...(task.models !== undefined ? { models: task.models } : {}),
        }),
      )
    : tierOk;
  const providers = resolveProviders(config);

  const index = config.policies.findIndex((r) => ruleMatches(r, task));
  const rule = config.policies[index];

  if (!rule) {
    const state = overallState(capable.length > 0 ? capable : known);
    return guard(task, state, providers, {
      action: "defer",
      notify: true,
      reason: "no policy rule matched; deferring as a safe fallback",
      rule: "default",
      why: reasonFor("HELD_NO_RULE", { tier: task.tier, presence: state, rule: "default" }),
    });
  }

  const ref: RuleRef = isDefaultRule(rule) ? "default" : index;
  const actions = isDefaultRule(rule) ? rule.default : rule;
  const notify = isDefaultRule(rule) ? rule.default.notify : rule.notify;

  // Known nodes exist but none can ever take this task (tier reserve and/or
  // capability). Presence is irrelevant: the rule's offline action decides,
  // and every branch still passes guard(). When `known` is empty (ghosts only),
  // fall through to the classic offline path so legacy configs stay identical.
  if (known.length > 0 && capable.length === 0) {
    const need = intensity + (task.models?.local ? ` / ${task.models.local}` : "");
    const offline = actions.offline;
    const overCapacityState: PresenceState = "offline";
    const describe = `rule ${ref === "default" ? "default" : `#${ref}`}, tier=${task.tier}, intensity=${intensity}, nodes=none-capable`;
    if (offline === "cloud") {
      const model = cloudModel(task, config);
      return guard(task, overCapacityState, providers, {
        action: "cloud",
        ...(model !== undefined ? { model } : {}),
        reason: `${describe} -> cloud (over capacity, needs ${need})`,
        rule: ref,
        why: reasonFor("RUN_CLOUD_OVER_CAPACITY", {
          tier: task.tier,
          presence: overCapacityState,
          rule: ref,
          detail: `needs ${need}`,
          intensity,
        }),
      });
    }
    return guard(task, overCapacityState, providers, {
      action: "defer",
      notify,
      reason: `${describe} -> defer (no capable node, needs ${need})`,
      rule: ref,
      why: reasonFor("HELD_PRIVATE_NO_CAPABLE_NODE", {
        tier: task.tier,
        presence: overCapacityState,
        rule: ref,
        detail: `needs ${need}`,
        intensity,
      }),
    });
  }

  const state = overallState(capable.length > 0 ? capable : known);
  const action: PolicyAction = actions[state];
  const describe = `rule ${ref === "default" ? "default" : `#${ref}`}, tier=${task.tier}, nodes=${state}`;

  if (action === "local" || action === "local-low") {
    const acceptable =
      action === "local"
        ? capable.filter((n) => n.state === "available")
        : capable.filter((n) => n.state === "available" || n.state === "busy");
    const node = pickNode(acceptable, config.nodes);
    if (node) {
      const priority = action === "local" ? "normal" : "low";
      const nodeBusy = capable.find((n) => n.node === node)?.state === "busy";
      // Spillover: a tier-ok node that is up was passed over only for being too weak.
      const spill = tierOk.filter(
        (n) => !capable.some((c) => c.node === n.node) && n.state !== "offline",
      );
      // Keep legacy why objects free of intensity/node so presence-only
      // decisions stay deeply equal to the frozen v1 engine (P6).
      const twoAxis = isTwoAxisMode(config.routing);
      const ctx = {
        tier: task.tier,
        presence: state,
        rule: ref,
        ...(twoAxis ? { intensity, node } : {}),
      };
      const model = twoAxis ? localModel(task, node, config) : undefined;
      const why =
        priority === "low" && nodeBusy
          ? reasonFor("RUN_LOCAL_LOW_MAC_BUSY", { ...ctx, detail: node })
          : spill.length > 0
            ? reasonFor("RUN_LOCAL_SPILLOVER", {
                ...ctx,
                intensity,
                node,
                detail: `${spill.map((n) => n.node).join(",")} below ${intensity}`,
              })
            : reasonFor("RUN_LOCAL", {
                ...ctx,
                detail: priority === "low" ? `${node}, low priority` : node,
              });
      return guard(task, state, providers, {
        action: "local",
        node,
        priority,
        ...(model !== undefined ? { model } : {}),
        reason: `${describe} -> ${action} on ${node}`,
        rule: ref,
        why,
      });
    }
    // No node can take it: fall through to the rule's offline action.
    return toOffline(
      task,
      state,
      actions.offline,
      notify,
      ref,
      `${describe} -> ${action}, no node free`,
      config,
      providers,
    );
  }

  if (action === "cloud") {
    const model = isTwoAxisMode(config.routing) ? cloudModel(task, config) : undefined;
    return guard(task, state, providers, {
      action: "cloud",
      ...(model !== undefined ? { model } : {}),
      reason: `${describe} -> cloud`,
      rule: ref,
      why: cloudReason(task.tier, state, ref),
    });
  }

  return guard(task, state, providers, {
    action: "defer",
    notify,
    reason: `${describe} -> defer`,
    rule: ref,
    why: heldReason(task.tier, state, ref),
  });
}

function toOffline(
  task: TaskContext,
  state: PresenceState,
  action: "cloud" | "defer",
  notify: boolean,
  rule: RuleRef,
  why: string,
  config: DecideConfig,
  providers: readonly ResolvedProvider[],
): Decision {
  if (action === "cloud") {
    const model = isTwoAxisMode(config.routing) ? cloudModel(task, config) : undefined;
    return guard(task, state, providers, {
      action: "cloud",
      ...(model !== undefined ? { model } : {}),
      reason: `${why} -> cloud`,
      rule,
      why: cloudReason(task.tier, state, rule),
    });
  }
  return guard(task, state, providers, {
    action: "defer",
    notify,
    reason: `${why} -> defer`,
    rule,
    why: heldReason(task.tier, state, rule),
  });
}

/**
 * Defense in depth: never let a private task reach the cloud or a hosted LLM
 * provider. Fails closed: a task whose tier is not a recognised cloud-eligible
 * tier is treated as private.
 */
function guard(
  task: TaskContext,
  state: PresenceState,
  providers: readonly ResolvedProvider[],
  decision: Decision,
): Decision {
  if (decision.action === "cloud" && !mayRunInCloud(task.tier)) {
    return {
      action: "defer",
      notify: true,
      reason: `${decision.reason}; blocked: private tasks never run in the cloud`,
      rule: decision.rule,
      why: reasonFor("HELD_PRIVATE_CLOUD_BLOCKED", {
        tier: task.tier,
        presence: state,
        rule: decision.rule,
        detail: describeRule(decision.rule),
        ...(task.intensity !== undefined ? { intensity: task.intensity } : {}),
      }),
    };
  }

  if (decision.action === "local" || decision.action === "cloud") {
    const check = assertRouteProvidersAllowed(task.tier, decision.action, providers);
    if (!check.ok) {
      return {
        action: "defer",
        notify: true,
        reason: `${decision.reason}; blocked: ${check.code}`,
        rule: decision.rule,
        why: reasonFor(check.code, {
          tier: task.tier,
          presence: state,
          rule: decision.rule,
          detail: describeRule(decision.rule),
          ...(task.intensity !== undefined ? { intensity: task.intensity } : {}),
        }),
      };
    }
  }

  return decision;
}
