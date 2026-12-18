/**
 * Model resolution and listing for the proxy.
 *
 * Resolution (in order): `proxy.routes[name]` → `providerId/model` prefix → a
 * unique match in some provider's `models[]`. Listing is filtered by the
 * caller's effective tier (private callers see local models only).
 */

import {
  isLocalProviderHost,
  mayUseProvider,
  type ProviderLocation,
  type ResolvedProvider,
  resolveProviderModel,
  type Tier,
} from "@ebbgate/core";

export interface ResolvedTarget {
  provider: ResolvedProvider;
  model: string;
}

export type ResolveOutcome =
  | { ok: true; target: ResolvedTarget }
  | { ok: false; reason: "not_found" | "ambiguous" };

export function resolveTarget(
  requested: string,
  providers: readonly ResolvedProvider[],
  routes: Record<string, { provider: string; model: string }>,
): ResolveOutcome {
  const resolution = resolveProviderModel(requested, providers, routes);
  if (!resolution.ok) return { ok: false, reason: resolution.reason };
  return { ok: true, target: { provider: resolution.provider, model: resolution.model } };
}

export interface ListedModel {
  id: string;
  owned_by: string;
}

/**
 * True when a provider's baseUrl host is a local host. A provider mislabelled
 * `location: local` must not be offered to a private tier. Shared with the gate.
 */
export function isLocalProviderUpstream(provider: ResolvedProvider): boolean {
  if (!provider.baseUrl) return false;
  try {
    return isLocalProviderHost(new URL(provider.baseUrl).hostname);
  } catch {
    return false;
  }
}

/** Models the tier may use: route aliases plus eligible providers' models. */
export function listModelsForTier(
  tier: Tier,
  providers: readonly ResolvedProvider[],
  routes: Record<string, { provider: string; model: string }>,
): ListedModel[] {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const out: ListedModel[] = [];

  const eligible = (provider: ResolvedProvider): boolean => {
    if (!mayUseProvider(tier, provider)) return false;
    // For a private tier, also require a genuinely local upstream host — the
    // same rule gate.ts applies, so a mislabelled provider's models are hidden.
    if (tier === "private" && !isLocalProviderUpstream(provider)) return false;
    return true;
  };

  const push = (id: string, owner: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, owned_by: owner });
  };

  for (const [name, route] of Object.entries(routes)) {
    const provider = byId.get(route.provider);
    if (provider && eligible(provider)) push(name, provider.id);
  }
  for (const provider of providers) {
    if (!eligible(provider)) continue;
    for (const model of provider.models) {
      for (const id of [model, `${provider.id}/${model}`]) {
        const resolved = resolveProviderModel(id, providers, routes);
        if (
          resolved.ok &&
          resolved.provider.id === provider.id &&
          resolved.model === model
        ) {
          push(id, provider.id);
          break;
        }
      }
    }
  }
  return out;
}

export function locationOf(provider: ResolvedProvider): ProviderLocation {
  return provider.location;
}
