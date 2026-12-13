import { timingSafeEqual } from "node:crypto";
import type { ApiScope, EbbgateConfig } from "@ebbgate/core";

/** Compare bearer tokens in constant time. Accepts `Bearer <token>` or raw token. */
export function extractBearer(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

export function tokenEquals(got: string, expected: string): boolean {
  if (typeof expected !== "string" || expected.length === 0) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function bearerMatches(header: string | undefined | null, expected: string): boolean {
  const got = extractBearer(header);
  if (got === null) return false;
  return tokenEquals(got, expected);
}

export type AuthDenial = { ok: false; status: 401 | 403; error: string };
export type AuthOk = { ok: true; scopes: readonly ApiScope[] };
export type AuthResult = AuthOk | AuthDenial;

/** Effective scopes for a configured API token entry. `control` implies `read`. */
export function expandScopes(scopes: readonly ApiScope[]): ApiScope[] {
  const set = new Set<ApiScope>(scopes);
  if (set.has("control")) set.add("read");
  return [...set];
}

function scopesSatisfy(have: readonly ApiScope[], need: ApiScope): boolean {
  const expanded = expandScopes(have);
  return expanded.includes(need);
}

/**
 * Authorize a dispatcher API request.
 *
 * - Missing / unknown bearer → 401
 * - Known token without the required scope → 403
 * - `paperclip.sharedSecret` (legacy admin) always grants `read` + `control`
 * - Optional `api.tokens[]` entries grant the scopes listed (control ⇒ read)
 */
export function authorizeApi(
  header: string | undefined | null,
  config: Pick<EbbgateConfig, "paperclip" | "api">,
  need: ApiScope,
): AuthResult {
  const got = extractBearer(header);
  if (got === null) return { ok: false, status: 401, error: "unauthorized" };

  let matched: ApiScope[] | null = null;

  // Legacy admin credential first: full access, and it wins if the same value
  // is also listed under api.tokens (upgrade path / misconfiguration).
  if (tokenEquals(got, config.paperclip.sharedSecret)) {
    matched = ["read", "control"];
  } else {
    for (const entry of config.api?.tokens ?? []) {
      if (tokenEquals(got, entry.token)) {
        matched = expandScopes(entry.scopes);
        break;
      }
    }
  }

  if (matched === null) return { ok: false, status: 401, error: "unauthorized" };
  if (!scopesSatisfy(matched, need)) {
    return { ok: false, status: 403, error: "forbidden: insufficient scope" };
  }
  return { ok: true, scopes: matched };
}
