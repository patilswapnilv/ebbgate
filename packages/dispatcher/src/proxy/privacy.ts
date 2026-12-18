/**
 * Privacy tier resolution for the proxy. A request's tier is the *most
 * restrictive* of every signal: client, project, `x-ebbgate-privacy` header,
 * a body `privacy` field, and the `x-ebbgate-agent` tier. Signals can only
 * raise privacy to private, never lower it.
 */

import type { Tier } from "@ebbgate/core";

const RANK: Record<Tier, number> = { private: 0, internal: 1, public: 2 };

export function mostRestrictive(...tiers: Array<Tier | undefined>): Tier {
  let best: Tier = "public";
  let bestRank = RANK.public;
  for (const tier of tiers) {
    if (!tier) continue;
    const rank = RANK[tier];
    if (rank < bestRank) {
      best = tier;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Parse a declared privacy value. `undefined` when the signal is absent;
 * anything unrecognised (including empty) fails closed to `private`.
 */
export function parseDeclaredTier(value: string | undefined | null): Tier | undefined {
  if (value === undefined || value === null) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "private" || v === "internal" || v === "public") return v;
  return "private";
}

/**
 * Combine signals into the effective tier. `declaredTier` is the (raise-only)
 * value the request declared via header or body.
 */
export function resolveEffectiveTier(
  declaredTier: Tier | undefined,
  callerTier: Tier,
  projectTier: Tier,
  agentTier: Tier | undefined,
): Tier {
  return mostRestrictive(declaredTier, callerTier, projectTier, agentTier);
}

/** The agent's configured tier, or `private` when the agent is unknown. */
export function agentTier(
  agents: Record<string, { tier: Tier }>,
  agentId: string | undefined,
): Tier | undefined {
  if (agentId === undefined || agentId === "") return undefined;
  if (!Object.hasOwn(agents, agentId)) return "private";
  return agents[agentId]?.tier ?? "private";
}
