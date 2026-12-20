/**
 * Proxy cost accounting. All costs are integer micro-USD (1e-6 USD).
 *
 * Hosted cost priority: provider-reported `usage.cost` → `pricing.models`
 * table → `pricing.unknownModelUsdPerMTok` → unpriced (0, flagged).
 * Local cost depends on `pricing.local.mode` (zero | gpu-hour | electricity).
 */

import type { PricingConfig } from "@ebbgate/core";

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

function tableCostUsd(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  tokensIn: number,
  tokensOut: number,
): number | null {
  const entry = pricing.models[`${providerId}/${model}`];
  if (!entry) return null;
  return (tokensIn * entry.inputPerMTok + tokensOut * entry.outputPerMTok) / 1_000_000;
}

/**
 * Upper-bound USD estimate for a hosted request, used to reserve against caps.
 * The prompt part is priced at the input rate and the completion reserve
 * (`max_tokens`) at the output rate, so an expensive-output model is not
 * under-reserved.
 */
export function estimateRequestCostUsd(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const table = tableCostUsd(pricing, providerId, model, promptTokens, completionTokens);
  if (table !== null) return table;
  if (pricing.unknownModelUsdPerMTok !== null) {
    return ((promptTokens + completionTokens) * pricing.unknownModelUsdPerMTok) / 1_000_000;
  }
  return 0;
}

/** True when a hosted model has a table entry or a fallback unknown-model price. */
export function isModelPriced(pricing: PricingConfig, providerId: string, model: string): boolean {
  return (
    pricing.models[`${providerId}/${model}`] !== undefined ||
    pricing.unknownModelUsdPerMTok !== null
  );
}

export interface HostedCost {
  costMicroUsd: number;
  costSource: CostSource;
}

export function hostedCost(
  pricing: PricingConfig,
  providerId: string,
  model: string,
  usage: { promptTokens: number; completionTokens: number; costUsd?: number | undefined },
): HostedCost {
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    return { costMicroUsd: toMicroUsd(usage.costUsd), costSource: "provider" };
  }
  const table = tableCostUsd(
    pricing,
    providerId,
    model,
    usage.promptTokens,
    usage.completionTokens,
  );
  if (table !== null) return { costMicroUsd: toMicroUsd(table), costSource: "table" };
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
