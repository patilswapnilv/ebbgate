/**
 * Caller identification for the proxy. A Bearer token is matched, in constant
 * time, against `proxy.clients[]` to learn the project and tier. No match means
 * the `default` project at `proxy.defaultTier` (private by default) — or 401 when
 * `proxy.requireClientToken` is set.
 */

import type { EbbgateConfig, Tier } from "@ebbgate/core";
import { extractBearer, tokenEquals } from "../auth.js";

export interface CallerIdentity {
  project: string;
  tier: Tier;
  /** True when the bearer matched a configured client. */
  matched: boolean;
}

export type IdentifyResult =
  | { ok: true; caller: CallerIdentity }
  | { ok: false; status: 401; message: string };

export function identifyCaller(
  authHeader: string | undefined | null,
  config: Pick<EbbgateConfig, "proxy">,
): IdentifyResult {
  const proxy = config.proxy;
  const defaultTier: Tier = proxy?.defaultTier ?? "private";
  const got = extractBearer(authHeader);

  if (proxy && (proxy.clients.length > 0 || proxy.requireClientToken)) {
    if (got !== null) {
      for (const client of proxy.clients) {
        if (tokenEquals(got, client.token)) {
          const projectTier = proxy.projects[client.project]?.tier;
          const tier: Tier = client.tier ?? projectTier ?? defaultTier;
          return { ok: true, caller: { project: client.project, tier, matched: true } };
        }
      }
    }
    if (proxy.requireClientToken) {
      return { ok: false, status: 401, message: "Missing or invalid API key." };
    }
  }

  return { ok: true, caller: { project: "default", tier: defaultTier, matched: false } };
}
