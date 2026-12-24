/**
 * Bundled, versioned offline price snapshot. Hosted models are priced from this
 * static table when `pricing.models` has no entry and `pricing.useBundledTable`
 * is true (the default). No network call is ever made.
 *
 * Lookup keys are `vendor/model` (e.g. `anthropic/claude-sonnet-5.6`). A
 * `null` cache rate means "no separate cache rate" (fall back to the input
 * rate). Only hosted providers consult this table.
 */

import type { ProviderKind } from "@ebbgate/core";
import bundled from "./pricing-bundled.json" with { type: "json" };

export interface BundledRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

interface RawEntry {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number | null;
  cacheWritePerMTok?: number | null;
}

const MODELS = bundled.models as Record<string, RawEntry>;

/** Snapshot date of the bundled table (surfaced by GET /api/proxy/spend). */
export const BUNDLED_PRICING_UPDATED_AT: string = bundled.updatedAt;
export const BUNDLED_PRICING_SCHEMA_VERSION: number = bundled.schemaVersion;

/** `-YYYY-MM-DD` or `-YYYYMMDD` trailing date suffix. */
const DATE_SUFFIX = /-(\d{4}-\d{2}-\d{2}|\d{8})$/;

function normalize(entry: RawEntry): BundledRates | null {
  if (!Number.isFinite(entry.inputPerMTok) || !Number.isFinite(entry.outputPerMTok)) return null;
  if (entry.inputPerMTok < 0 || entry.outputPerMTok < 0) return null;
  const out: BundledRates = {
    inputPerMTok: entry.inputPerMTok,
    outputPerMTok: entry.outputPerMTok,
  };
  if (typeof entry.cacheReadPerMTok === "number" && Number.isFinite(entry.cacheReadPerMTok)) {
    out.cacheReadPerMTok = entry.cacheReadPerMTok;
  }
  if (typeof entry.cacheWritePerMTok === "number" && Number.isFinite(entry.cacheWritePerMTok)) {
    out.cacheWritePerMTok = entry.cacheWritePerMTok;
  }
  return out;
}

/** Infer the bundled-table vendor from a base URL host, only when trivial. */
function vendorFromHost(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "api.openai.com") return "openai";
  if (host === "api.anthropic.com") return "anthropic";
  if (host === "api.x.ai") return "x-ai";
  if (host === "openrouter.ai") return "openrouter";
  return null;
}

function vendorForProvider(kind: ProviderKind, baseUrl: string | undefined): string | null {
  switch (kind) {
    case "openai":
      return "openai";
    case "anthropic":
      return "anthropic";
    case "xai":
      return "x-ai";
    case "openrouter":
      return "openrouter";
    case "openai-compat":
      return vendorFromHost(baseUrl);
    default:
      return null;
  }
}

/**
 * Resolve bundled rates for a hosted model:
 *  (a) the model id itself (OpenRouter style, contains `/`);
 *  (b) `<vendor>/<model>` using the provider kind (or a trivial base-URL host);
 *  (c) the same two after stripping a trailing date suffix, once.
 * Returns null when the model is not in the snapshot.
 */
export function resolveBundledRates(
  providerKind: ProviderKind,
  model: string,
  baseUrl?: string,
): BundledRates | null {
  const direct = MODELS[model];
  if (direct) return normalize(direct);

  const vendor = vendorForProvider(providerKind, baseUrl);
  if (vendor) {
    const keyed = MODELS[`${vendor}/${model}`];
    if (keyed) return normalize(keyed);
  }

  const stripped = model.replace(DATE_SUFFIX, "");
  if (stripped !== model && stripped.length > 0) {
    const s = MODELS[stripped];
    if (s) return normalize(s);
    if (vendor) {
      const sv = MODELS[`${vendor}/${stripped}`];
      if (sv) return normalize(sv);
    }
  }

  return null;
}
