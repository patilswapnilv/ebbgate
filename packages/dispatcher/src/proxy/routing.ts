/**
 * Model resolution and listing for the proxy.
 *
 * Resolution (in order): `proxy.routes[name]` → `providerId/model` prefix → a
 * unique match in some provider's `models[]`. Listing is filtered by the
 * caller's effective tier (private callers see local models only).
 */

import {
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

/** Models the tier may use: route aliases plus eligible providers' models. */
export function listModelsForTier(
  tier: Tier,
  providers: readonly ResolvedProvider[],
  routes: Record<string, { provider: string; model: string }>,
): ListedModel[] {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const out: ListedModel[] = [];

  const push = (id: string, owner: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, owned_by: owner });
  };

  for (const [name, route] of Object.entries(routes)) {
    const provider = byId.get(route.provider);
    if (provider && mayUseProvider(tier, provider)) push(name, provider.id);
  }
  for (const provider of providers) {
    if (!mayUseProvider(tier, provider)) continue;
    for (const model of provider.models) push(model, provider.id);
  }
  return out;
}

export function locationOf(provider: ResolvedProvider): ProviderLocation {
  return provider.location;
}
