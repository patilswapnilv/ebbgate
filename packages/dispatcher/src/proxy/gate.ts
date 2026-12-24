/**
 * Pre-forward gates, in strict order: model resolution, the privacy gate, the
 * pause/stop gate, the budget gate, then a spend reservation. Every branch that
 * would send private work off-machine fails closed.
 */

import {
  type EbbgateConfig,
  mayUseProvider,
  type ResolvedProvider,
  resolveProviderModel,
  type Tier,
} from "@ebbgate/core";
import type { Db } from "../db/index.js";
import { evaluateBudgets, recordSpend } from "../services/budgets.js";
import { errors } from "./errors.js";
import { estimatePromptTokens, estimateRequestCostUsd, isModelPriced } from "./pricing.js";
import { isLocalProviderUpstream } from "./routing.js";
import { isProxyPaused } from "./state.js";
import {
  type ProxyOutcome,
  proxyPeriodStart,
  proxySpendAgentId,
  sumProjectSpendUsd,
} from "./store.js";

export interface GateSuccess {
  ok: true;
  provider: ResolvedProvider;
  model: string;
  requestedModel: string;
  tier: Tier;
  location: "local" | "hosted";
  reroutedLocal: boolean;
  runId: string;
  estimatedUsd: number;
}

export interface GateBlock {
  ok: false;
  response: Response;
  /** When set, the block is recorded in `proxy_requests` with this outcome. */
  outcome?: ProxyOutcome;
  blockReason?: string;
  provider?: ResolvedProvider;
  model?: string;
  requestedModel?: string;
  location?: "local" | "hosted";
}

export interface GateArgs {
  requestedModel: string;
  tier: Tier;
  project: string;
  providers: readonly ResolvedProvider[];
  config: EbbgateConfig;
  db: Db;
  now: Date;
  bodyBytes: number;
  maxTokens: number;
  runId: string;
}

export function runGates(args: GateArgs): GateSuccess | GateBlock {
  const { requestedModel, tier, project, providers, config, db, now } = args;
  const proxy = config.proxy;
  const routes = proxy?.routes ?? {};

  // a. Model resolution.
  const resolution = resolveProviderModel(requestedModel, providers, routes);
  if (!resolution.ok) {
    if (resolution.reason === "ambiguous") {
      return {
        ok: false,
        response: errors.ambiguousModel(requestedModel),
        blockReason: "unknown_model",
        requestedModel,
      };
    }
    return {
      ok: false,
      response: errors.modelNotFound(requestedModel),
      blockReason: "unknown_model",
      requestedModel,
    };
  }

  let provider = resolution.provider;
  let model = resolution.model;
  let reroutedLocal = false;

  // b. Privacy gate: the tier must be allowed to use this provider.
  if (!mayUseProvider(tier, provider)) {
    const fallback = proxy?.localFallbackModel;
    const fb = fallback ? resolveProviderModel(fallback, providers, routes) : null;
    if (fb?.ok && mayUseProvider(tier, fb.provider)) {
      provider = fb.provider;
      model = fb.model;
      reroutedLocal = true;
    } else {
      return {
        ok: false,
        response: tier === "private" ? errors.privateLocalOnly() : errors.providerNotAllowed(tier),
        outcome: "blocked_privacy",
        blockReason: "provider_not_allowed_for_tier",
        provider,
        model,
        requestedModel,
        location: provider.location,
      };
    }
  }

  // Defence in depth: a private request must never leave for a non-local host,
  // even if a provider is mislabelled `location: local`.
  if (tier === "private") {
    if (!isLocalProviderUpstream(provider)) {
      return {
        ok: false,
        response: errors.privateLocalOnly(),
        outcome: "blocked_privacy",
        blockReason: "non_local_upstream_host",
        provider,
        model,
        requestedModel,
        location: provider.location,
      };
    }
  }

  const location: "local" | "hosted" = provider.location === "local" ? "local" : "hosted";

  // c. Stop / pause gate (persisted).
  const pause = isProxyPaused(db, project);
  if (pause.paused) {
    return {
      ok: false,
      response: errors.paused(pause.scope ?? "all"),
      outcome: "blocked_paused",
      blockReason: `paused:${pause.scope ?? "all"}`,
      provider,
      model,
      requestedModel,
      location,
    };
  }

  const completionReserve = Math.max(0, args.maxTokens);
  const promptUpper = estimatePromptTokens(args.bodyBytes, args.maxTokens);
  const promptTokens = promptUpper - completionReserve;
  const pricing = config.pricing ?? EMPTY_PRICING;
  const pricingCtx = { kind: provider.kind, baseUrl: provider.baseUrl };
  const estimatedUsd =
    location === "hosted"
      ? estimateRequestCostUsd(
          pricing,
          provider.id,
          model,
          promptTokens,
          completionReserve,
          pricingCtx,
        )
      : 0;

  // d. Budget gate.
  const budget = checkProxyBudget({
    db,
    config,
    project,
    providerId: provider.id,
    location,
    estimateUsd: estimatedUsd,
    now,
  });
  if (budget.blocked) {
    return {
      ok: false,
      response: errors.budgetExceeded(budget.message),
      outcome: "blocked_budget",
      blockReason: budget.reason,
      provider,
      model,
      requestedModel,
      location,
    };
  }

  // A hard cap is meaningless for a hosted model with no price: the estimate and
  // the settled cost would both be $0, so paid requests could run unbounded.
  if (
    location === "hosted" &&
    !isModelPriced(pricing, provider.id, model, pricingCtx) &&
    hasBudgetCaps(config, project, provider.id)
  ) {
    return {
      ok: false,
      response: errors.budgetExceeded(
        `Hosted model '${provider.id}/${model}' has no configured price; refusing under a budget cap.`,
      ),
      outcome: "blocked_budget",
      blockReason: "budget:unpriced-hosted",
      provider,
      model,
      requestedModel,
      location,
    };
  }

  // e. Reserve: an estimated spend row that counts as an in-flight reservation
  // for concurrent requests, replaced by the actual row on settle.
  recordSpend(db, {
    runId: args.runId,
    agentId: proxySpendAgentId(project),
    provider: provider.id,
    target: location === "local" ? "local" : "paid",
    kind: "estimated",
    tokensIn: promptTokens,
    tokensOut: args.maxTokens,
    costUsd: estimatedUsd,
    createdAt: now.toISOString(),
  });

  return {
    ok: true,
    provider,
    model,
    requestedModel,
    tier,
    location,
    reroutedLocal,
    runId: args.runId,
    estimatedUsd,
  };
}

const EMPTY_PRICING = {
  models: {},
  unknownModelUsdPerMTok: null,
  useBundledTable: true,
  local: { mode: "zero" as const, usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 },
};

/** True when any configured budget cap applies to this project and provider. */
function hasBudgetCaps(config: EbbgateConfig, project: string, providerId: string): boolean {
  const b = config.budgets;
  const agentKey = proxySpendAgentId(project);
  const scoped =
    b !== undefined &&
    (b.dailyUsd !== undefined ||
      b.monthlyUsd !== undefined ||
      (b.perProviderUsd !== undefined &&
        Object.hasOwn(b.perProviderUsd, providerId) &&
        b.perProviderUsd[providerId] !== undefined) ||
      (b.perAgentUsd !== undefined &&
        Object.hasOwn(b.perAgentUsd, agentKey) &&
        b.perAgentUsd[agentKey] !== undefined));
  const p = config.proxy?.projects[project];
  return Boolean(scoped || p?.dailyUsd !== undefined || p?.monthlyUsd !== undefined);
}

export interface BudgetCheck {
  blocked: boolean;
  message: string;
  reason: string;
}

/** Enforce global/provider/agent caps plus per-project daily/monthly caps. */
export function checkProxyBudget(args: {
  db: Db;
  config: EbbgateConfig;
  project: string;
  providerId: string;
  location: "local" | "hosted";
  estimateUsd: number;
  now: Date;
}): BudgetCheck {
  const { db, config, project, providerId, location, estimateUsd, now } = args;
  const applyToLocal = config.budgets?.applyToLocal ?? false;
  const hosted = location === "hosted";
  if (!hosted && !applyToLocal) {
    return { blocked: false, message: "", reason: "" };
  }

  const hits = evaluateBudgets(db, config, {
    now,
    agentId: proxySpendAgentId(project),
    provider: providerId,
    proposedUsd: estimateUsd,
  });
  const exceeded = hits.find((h) => h.level === "exceeded");
  if (exceeded) {
    const key = exceeded.key ? `:${exceeded.key}` : "";
    return {
      blocked: true,
      message: `Ebbgate budget cap reached (${exceeded.scope}${key} ${exceeded.spentUsd.toFixed(2)}/${exceeded.capUsd.toFixed(2)} USD)`,
      reason: `budget:${exceeded.scope}${key}`,
    };
  }

  const projectPolicy = config.proxy?.projects[project];
  if (projectPolicy?.dailyUsd !== undefined) {
    const spent =
      sumProjectSpendUsd(db, project, proxyPeriodStart(now, "daily"), applyToLocal) + estimateUsd;
    if (spent >= projectPolicy.dailyUsd) {
      return {
        blocked: true,
        message: `Ebbgate budget cap reached (daily ${spent.toFixed(2)}/${projectPolicy.dailyUsd.toFixed(2)} USD)`,
        reason: "budget:project-daily",
      };
    }
  }
  if (projectPolicy?.monthlyUsd !== undefined) {
    const spent =
      sumProjectSpendUsd(db, project, proxyPeriodStart(now, "monthly"), applyToLocal) + estimateUsd;
    if (spent >= projectPolicy.monthlyUsd) {
      return {
        blocked: true,
        message: `Ebbgate budget cap reached (monthly ${spent.toFixed(2)}/${projectPolicy.monthlyUsd.toFixed(2)} USD)`,
        reason: "budget:project-monthly",
      };
    }
  }

  return { blocked: false, message: "", reason: "" };
}
