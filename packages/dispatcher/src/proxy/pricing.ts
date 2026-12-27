/**
 * Proxy cost accounting. All costs are integer micro-USD (1e-6 USD).
 *
 * Hosted cost priority: provider-reported `usage.cost` → `pricing.models`
 * table → bundled offline snapshot (when `pricing.useBundledTable`) →
 * `pricing.unknownModelUsdPerMTok` → unpriced (0, flagged).
 * Local cost depends on `pricing.local.mode` (zero | gpu-hour | electricity).
 *
 * Cache-aware: cache-read and cache-write tokens are priced at their cache
 * rates when known, falling back to the input rate. See `./usage.ts` for the
 * `tokens_in` / cached-token semantics.
 */

import type { PricingConfig, ProviderKind } from "@ebbgate/core";
import { resolveBundledRates } from "./pricing-bundled.js";
import { cacheAwareUncachedInput } from "./usage.js";

export type CostSource = "provider" | "table" | "local" | "unpriced";
export type UsageSource = "provider" | "estimated" | "none";

export const MICRO_USD = 1_000_000;

/** Token estimate for a prompt: JSON byte length / 3, plus a completion reserve. */
export function estimatePromptTokens(bodyBytes: number, maxTokens: number): number {
  return Math.ceil(Math.max(0, bodyBytes) / 3) + Math.max(0, maxTokens);
}

/** Rough token count from a byte length (used when a local server omits usage). */
export function estimateTokensFromBytes(bytes: number): number {
  return Math.max(0, Math.ceil(Math.max(0, bytes) / 4));
}

export function toMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICRO_USD);
}

/** Per-model rates, from the user table or the bundled snapshot. */
export interface ModelRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number | undefined;
  cacheWritePerMTok?: number | undefined;
}

/** Provider context needed to resolve a bundled-table entry. */
export interface PricingLookupContext {
  kind?: ProviderKind | undefined;
  baseUrl?: string | undefined;
}

export interface ResolvedRates {
  rates: ModelRates;
  source: "config" | "bundled";
}

/**
 * Resolve per-model rates: the user `pricing.models["<providerId>/<model>"]`
 * entry wins; otherwise the bundled snapshot (when enabled) prices a hosted
 * model. A user entry that omits cache rates uses its own input rate for cache
 * tokens — bundled cache rates are never mixed in.
 */
export function resolveModelRates(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  ctx: PricingLookupContext = {},
): ResolvedRates | null {
  const entry = pricing.models[`${providerId}/${model}`];
  if (entry) {
    const rates: ModelRates = {
      inputPerMTok: entry.inputPerMTok,
      outputPerMTok: entry.outputPerMTok,
    };
    if (entry.cacheReadPerMTok !== undefined) rates.cacheReadPerMTok = entry.cacheReadPerMTok;
    if (entry.cacheWritePerMTok !== undefined) rates.cacheWritePerMTok = entry.cacheWritePerMTok;
    return { rates, source: "config" };
  }
  if (pricing.useBundledTable !== false && ctx.kind) {
    const bundled = resolveBundledRates(ctx.kind, model, ctx.baseUrl);
    if (bundled) return { rates: bundled, source: "bundled" };
  }
  return null;
}

export interface HostedUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
}

/**
 * Upper-bound USD estimate for a hosted request, used to reserve against caps.
 * Pre-flight reservations cannot know cache hits, so the prompt uses the
 * highest applicable input or cache rate (never below the input rate) and the
 * completion reserve (`max_tokens`) uses the output rate.
 */
export function estimateRequestCostUsd(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
  ctx: PricingLookupContext = {},
): number {
  const resolved = resolveModelRates(pricing, providerId, model, ctx);
  if (resolved) {
    const { inputPerMTok, cacheReadPerMTok, cacheWritePerMTok, outputPerMTok } = resolved.rates;
    const promptRate = Math.max(inputPerMTok, cacheReadPerMTok ?? 0, cacheWritePerMTok ?? 0);
    return (promptTokens * promptRate + completionTokens * outputPerMTok) / 1_000_000;
  }
  if (pricing.unknownModelUsdPerMTok !== null) {
    return ((promptTokens + completionTokens) * pricing.unknownModelUsdPerMTok) / 1_000_000;
  }
  return 0;
}

/** True when a hosted model is priced by the user table, bundled snapshot or fallback. */
export function isModelPriced(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  ctx: PricingLookupContext = {},
): boolean {
  if (pricing.models[`${providerId}/${model}`] !== undefined) return true;
  if (pricing.unknownModelUsdPerMTok !== null) return true;
  if (
    pricing.useBundledTable !== false &&
    ctx.kind &&
    resolveBundledRates(ctx.kind, model, ctx.baseUrl)
  ) {
    return true;
  }
  return false;
}

export interface HostedCost {
  costMicroUsd: number;
  costSource: CostSource;
}

export function hostedCost(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  usage: HostedUsage,
  ctx: PricingLookupContext = {},
): HostedCost {
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    return { costMicroUsd: toMicroUsd(usage.costUsd), costSource: "provider" };
  }
  const resolved = resolveModelRates(pricing, providerId, model, ctx);
  if (resolved) {
    const r = resolved.rates;
    const cacheRead = usage.cacheReadTokens ?? 0;
    const cacheWrite = usage.cacheWriteTokens ?? 0;
    const uncached = cacheAwareUncachedInput(usage.promptTokens, cacheRead, cacheWrite);
    const cacheReadRate = r.cacheReadPerMTok ?? r.inputPerMTok;
    const cacheWriteRate = r.cacheWritePerMTok ?? r.inputPerMTok;
    const cost =
      (uncached * r.inputPerMTok +
        cacheRead * cacheReadRate +
        cacheWrite * cacheWriteRate +
        usage.completionTokens * r.outputPerMTok) /
      1_000_000;
    return { costMicroUsd: toMicroUsd(cost), costSource: "table" };
  }
  if (pricing.unknownModelUsdPerMTok !== null) {
    const total = usage.promptTokens + usage.completionTokens;
    return {
      costMicroUsd: toMicroUsd((total * pricing.unknownModelUsdPerMTok) / 1_000_000),
      costSource: "table",
    };
  }
  return { costMicroUsd: 0, costSource: "unpriced" };
}

/** Local cost from latency, per `pricing.local.mode`. Never affects cloud caps. */
export function localCostMicroUsd(pricing: PricingConfig, latencyMs: number): number {
  const local = pricing.local;
  const hours = Math.max(0, latencyMs) / 3_600_000;
  if (local.mode === "gpu-hour") return toMicroUsd(hours * local.usdPerGpuHour);
  if (local.mode === "electricity") {
    return toMicroUsd(hours * (local.avgWatts / 1000) * local.usdPerKwh);
  }
  return 0;
}
