/**
 * Multi-provider registry (local runtimes + hosted LLM APIs).
 *
 * Discovery and eligibility for AgentBar / local subscribers. Cursor and
 * GitHub Copilot are agents, not proxyable LLM backends — they are not
 * provider kinds here.
 *
 * Secrets: API keys may live in config but must never appear in public views,
 * `/status`, `/decisions`, `/events`, or logs.
 */

import { z } from "zod";
import {
  estimateLocalModel,
  type FilterLocalModelsOptions,
  filterLocalModels,
  type HardwareProfile,
  type LocalModelEstimate,
} from "./hardware.js";
import { TIERS, type Tier } from "./types.js";

/** Built-in provider kinds. `openai-compat` covers LM Studio, llama.cpp, vLLM, Groq, Together, etc. */
export const PROVIDER_KINDS = [
  "ollama",
  "openai-compat",
  "anthropic",
  "openai",
  "xai",
  "openrouter",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export type ProviderLocation = "local" | "hosted";

const modelNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/, "invalid model name");

const tierSchema = z.enum(TIERS as unknown as ["private", "internal", "public"]);

const providerKindSchema = z.enum(PROVIDER_KINDS);

/**
 * One configured provider. `location` defaults from `kind` (ollama + typical
 * loopback openai-compat → local; Anthropic/OpenAI/xAI/OpenRouter → hosted).
 */
export const providerConfigSchema = z
  .object({
    kind: providerKindSchema,
    /** Base URL (Ollama root, OpenAI-compatible `/v1`, or vendor API root). */
    baseUrl: z.url().optional(),
    /** Provider API key. Never returned from read APIs or events. */
    apiKey: z.string().min(1).optional(),
    /**
     * Where this provider runs. Omit to use the kind default. Hosted providers
     * are never eligible for `private` tasks.
     */
    location: z.enum(["local", "hosted"]).optional(),
    /** Optional static model ids when live discovery is unavailable. */
    models: z.array(modelNameSchema).max(512).default([]),
    /**
     * Tiers that may use this provider. Default: local → all tiers;
     * hosted → `internal` + `public` only.
     */
    allowedFor: z.array(tierSchema).min(1).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

export type ProviderConfig = z.infer<typeof providerConfigSchema>;

/** Map of provider id → config (ids are lowercase slug-like). */
export const providersRecordSchema = z
  .record(
    z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "provider ids must be lowercase"),
    providerConfigSchema,
  )
  .default({});

export type ProvidersConfig = z.infer<typeof providersRecordSchema>;

/** Kinds that are hosted by default (API keys talk to a vendor). */
export const HOSTED_PROVIDER_KINDS: ReadonlySet<ProviderKind> = new Set([
  "anthropic",
  "openai",
  "xai",
  "openrouter",
]);

/** Default base URLs for well-known providers (discovery / docs). */
export const DEFAULT_PROVIDER_BASE_URLS: Readonly<Partial<Record<ProviderKind, string>>> = {
  ollama: "http://127.0.0.1:11434",
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

/** Common local OpenAI-compatible ports to auto-probe. */
export const LOCAL_OPENAI_COMPAT_CANDIDATES = [
  { id: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" },
  { id: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { id: "vllm", baseUrl: "http://127.0.0.1:8000/v1" },
] as const;

/** True for loopback / .local hosts — not public names that merely start with `127.`. */
export function isLocalProviderHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  if (host.endsWith(".local")) return true;
  // IPv4 loopback 127.0.0.0/8 as dotted-quad only (rejects `127.models.example.com`).
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return m.slice(1).every((p) => {
    const n = Number(p);
    return n >= 0 && n <= 255;
  });
}

export function defaultProviderLocation(
  kind: ProviderKind,
  baseUrl?: string,
  explicit?: ProviderLocation,
): ProviderLocation {
  if (explicit) return explicit;
  if (HOSTED_PROVIDER_KINDS.has(kind)) return "hosted";
  if (kind === "ollama") return "local";
  // openai-compat: loopback / .local → local; otherwise hosted (Groq, Together, …).
  if (baseUrl) {
    try {
      if (isLocalProviderHost(new URL(baseUrl).hostname)) return "local";
    } catch {
      // fall through
    }
  }
  return "hosted";
}

/**
 * OpenAI-compatible `/models` URL: append to the pathname, keep query/hash as-is
 * so `?api_key=` auth is not corrupted into `api_key=…/models`.
 */
export function modelsListUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  const path = u.pathname.replace(/\/+$/, "") || "";
  if (!path.endsWith("/models")) {
    u.pathname = `${path}/models`;
  }
  return u.toString();
}

export function defaultAllowedTiers(location: ProviderLocation): readonly Tier[] {
  return location === "local" ? TIERS : (["internal", "public"] as const);
}

export interface ResolvedProvider {
  id: string;
  kind: ProviderKind;
  location: ProviderLocation;
  baseUrl?: string;
  apiKey?: string;
  models: string[];
  allowedFor: Tier[];
  enabled: boolean;
}

/**
 * Resolve configured providers, synthesizing a legacy Ollama entry from
 * `local.ollamaUrl` when `providers` has no ollama-kind entry.
 */
export function resolveProviders(config: {
  providers?: ProvidersConfig | undefined;
  local?: { ollamaUrl?: string | undefined; model?: string | undefined } | undefined;
}): ResolvedProvider[] {
  const out: ResolvedProvider[] = [];
  const configured = config.providers ?? {};
  for (const [id, raw] of Object.entries(configured)) {
    if (!Object.hasOwn(configured, id)) continue;
    const location = defaultProviderLocation(raw.kind, raw.baseUrl, raw.location);
    const allowedFor = raw.allowedFor ?? [...defaultAllowedTiers(location)];
    const resolved: ResolvedProvider = {
      id,
      kind: raw.kind,
      location,
      models: [...raw.models],
      allowedFor,
      enabled: raw.enabled,
    };
    if (raw.baseUrl) resolved.baseUrl = raw.baseUrl;
    else {
      const fallback = DEFAULT_PROVIDER_BASE_URLS[raw.kind];
      if (fallback) resolved.baseUrl = fallback;
    }
    if (raw.apiKey) resolved.apiKey = raw.apiKey;
    out.push(resolved);
  }

  const hasOllamaKind = out.some((p) => p.kind === "ollama");
  if (!hasOllamaKind && config.local?.ollamaUrl) {
    const models = config.local.model ? [config.local.model] : [];
    // Avoid colliding with an existing provider id (e.g. openai-compat named "ollama").
    let id = "ollama";
    if (out.some((p) => p.id === id)) {
      id = "ollama-local";
      let n = 2;
      while (out.some((p) => p.id === id)) {
        id = `ollama-local-${n}`;
        n += 1;
      }
    }
    out.push({
      id,
      kind: "ollama",
      location: "local",
      baseUrl: config.local.ollamaUrl,
      models,
      allowedFor: [...TIERS],
      enabled: true,
    });
  }

  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fail-closed eligibility: a provider may serve a tier only when enabled,
 * the tier is in `allowedFor`, and hosted providers never serve `private`.
 */
export function mayUseProvider(tier: Tier, provider: ResolvedProvider): boolean {
  if (!provider.enabled) return false;
  if (!provider.allowedFor.includes(tier)) return false;
  // Private tasks: local providers only. Unknown / garbage location → treat as hosted.
  if (tier === "private" && provider.location !== "local") return false;
  if (provider.location !== "local" && provider.location !== "hosted") return false;
  return true;
}

/** Providers eligible for a data-classification tier (privacy gate). */
export function providersForTier(
  tier: Tier,
  providers: readonly ResolvedProvider[],
): ResolvedProvider[] {
  return providers.filter((p) => mayUseProvider(tier, p));
}

/** A provider + upstream model id resolved for one request. */
export interface ResolvedModel {
  provider: ResolvedProvider;
  model: string;
}

export type ModelResolution =
  | ({ ok: true } & ResolvedModel)
  | { ok: false; reason: "not_found" | "ambiguous" };

/**
 * Resolve a client-facing model name to a provider and upstream model id.
 *
 * Order: explicit `routes[name]` → `providerId/model` prefix → a unique match
 * in some provider's `models[]`. No match is `not_found`; a tie is `ambiguous`.
 */
export function resolveProviderModel(
  requested: string,
  providers: readonly ResolvedProvider[],
  routes?: Record<string, { provider: string; model: string }>,
): ModelResolution {
  const byId = new Map(providers.map((p) => [p.id, p]));

  const route = routes && Object.hasOwn(routes, requested) ? routes[requested] : undefined;
  if (route) {
    const provider = byId.get(route.provider);
    if (provider) return { ok: true, provider, model: route.model };
    return { ok: false, reason: "not_found" };
  }

  if (requested.includes("/")) {
    const idx = requested.indexOf("/");
    const pid = requested.slice(0, idx);
    const model = requested.slice(idx + 1);
    const provider = byId.get(pid);
    if (provider && model) return { ok: true, provider, model };
  }

  const matches: ResolvedModel[] = [];
  for (const provider of providers) {
    if (provider.models.includes(requested)) matches.push({ provider, model: requested });
  }
  if (matches.length === 1) {
    const only = matches[0];
    if (only) return { ok: true, provider: only.provider, model: only.model };
  }
  if (matches.length === 0) return { ok: false, reason: "not_found" };
  return { ok: false, reason: "ambiguous" };
}

/**
 * Local-first ordering for `internal` / `public`. Private only ever sees local.
 * Returns [] when nothing is eligible (caller must fail closed / defer).
 */
export function selectProvidersForTier(
  tier: Tier,
  providers: readonly ResolvedProvider[],
): { local: ResolvedProvider[]; hosted: ResolvedProvider[]; eligible: ResolvedProvider[] } {
  const eligible = providersForTier(tier, providers);
  const local = eligible.filter((p) => p.location === "local");
  const hosted = eligible.filter((p) => p.location === "hosted");
  if (tier === "private") {
    return { local, hosted: [], eligible: local };
  }
  // internal / public: local first, then permitted hosted
  return { local, hosted, eligible: [...local, ...hosted] };
}

/**
 * Whether a routing target is allowed for the tier given the provider registry.
 *
 * Legacy configs with zero resolved providers keep today's behaviour.
 * When providers are configured:
 * - `cloud` for `private` is always blocked (hosted path).
 * - `local` for `private` requires at least one eligible local provider
 *   (fail closed / defer — never fall back to hosted).
 * - `internal` / `public` keep first-match policy + `mayRunInCloud`; the
 *   registry only narrows which providers AgentBar may offer.
 */
export function assertRouteProvidersAllowed(
  tier: Tier,
  action: "local" | "cloud" | "defer",
  providers: readonly ResolvedProvider[],
):
  | { ok: true }
  | { ok: false; code: "HELD_PRIVATE_NO_LOCAL_PROVIDER" | "HELD_PRIVATE_HOSTED_BLOCKED" } {
  if (action === "defer") return { ok: true };
  if (providers.length === 0) return { ok: true };

  if (action === "cloud") {
    if (tier === "private") return { ok: false, code: "HELD_PRIVATE_HOSTED_BLOCKED" };
    return { ok: true };
  }

  // local — private must have a local provider when a registry is in use
  if (tier === "private") {
    const { local } = selectProvidersForTier(tier, providers);
    if (local.length === 0) return { ok: false, code: "HELD_PRIVATE_NO_LOCAL_PROVIDER" };
  }
  return { ok: true };
}

/** Public provider view: never includes apiKey or other secrets. */
export interface ProviderPublic {
  id: string;
  kind: ProviderKind;
  location: ProviderLocation;
  /** Safe to show: local URLs and vendor API roots (no credentials). */
  baseUrl?: string;
  hasApiKey: boolean;
  models: string[];
  allowedFor: Tier[];
  enabled: boolean;
}

/**
 * Strip userinfo and credential-like query params from a URL for public views.
 * Returns undefined when the URL cannot be parsed.
 */
export function publicBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const u = new URL(baseUrl);
    u.username = "";
    u.password = "";
    const drop = new Set([
      "api_key",
      "api-key",
      "apikey",
      "key",
      "token",
      "access_token",
      "auth",
      "authorization",
      "secret",
    ]);
    for (const name of [...u.searchParams.keys()]) {
      if (drop.has(name.toLowerCase())) u.searchParams.delete(name);
    }
    // Prefer origin+pathname; keep non-secret query if any remain. Never emit fragments
    // (they can hold credentials and are unused for HTTP).
    const q = u.searchParams.toString();
    return `${u.origin}${u.pathname}${q ? `?${q}` : ""}`;
  } catch {
    return undefined;
  }
}

export function toPublicProvider(provider: ResolvedProvider): ProviderPublic {
  const baseUrl = publicBaseUrl(provider.baseUrl);
  return {
    id: provider.id,
    kind: provider.kind,
    location: provider.location,
    ...(baseUrl ? { baseUrl } : {}),
    hasApiKey: Boolean(provider.apiKey),
    models: [...provider.models],
    allowedFor: [...provider.allowedFor],
    enabled: provider.enabled,
  };
}

export function redactProviders(providers: readonly ResolvedProvider[]): ProviderPublic[] {
  return providers.map(toPublicProvider);
}

/** Validate that no private-capable rule can force a hosted-only path via config. */
export function validateProviderPrivacy(providers: ProvidersConfig | undefined): {
  path: string;
  message: string;
}[] {
  const issues: { path: string; message: string }[] = [];
  if (!providers) return issues;
  for (const [id, p] of Object.entries(providers)) {
    if (!Object.hasOwn(providers, id)) continue;
    const location = defaultProviderLocation(p.kind, p.baseUrl, p.location);
    if (location === "hosted" && p.allowedFor?.includes("private")) {
      issues.push({
        path: `providers.${id}.allowedFor`,
        message:
          "hosted providers cannot include 'private' in allowedFor (private tasks stay on local models only)",
      });
    }
    if (p.location === "local" && HOSTED_PROVIDER_KINDS.has(p.kind) && !p.baseUrl) {
      // Anthropic marked local without a base URL is almost certainly a mistake.
      issues.push({
        path: `providers.${id}.location`,
        message: `provider kind '${p.kind}' is a hosted API; set location: hosted or provide a local baseUrl`,
      });
    }
  }
  return issues;
}

/** Attach fit/speed estimates for local provider models against a hardware profile. */
export function estimateProviderModels(
  providers: readonly ResolvedProvider[],
  profile: HardwareProfile,
  opts: FilterLocalModelsOptions = {},
): LocalModelEstimate[] {
  const estimates: LocalModelEstimate[] = [];
  for (const p of providers) {
    if (p.location !== "local" || !p.enabled) continue;
    for (const modelId of p.models) {
      estimates.push(estimateLocalModel(modelId, p.id, profile));
    }
  }
  return filterLocalModels(estimates, opts);
}

/** True when a string looks like it could be a secret (used in leak tests). */
export function looksLikeSecretKeyName(key: string): boolean {
  const k = key.toLowerCase();
  // Public boolean flags like hasApiKey are fine — only real secret fields.
  if (k === "hasapikey" || k.startsWith("has")) return false;
  return (
    k === "apikey" ||
    k === "api_key" ||
    k === "authorization" ||
    k === "token" ||
    k === "sharedsecret" ||
    k === "bearer" ||
    k.endsWith("apikey") ||
    k.endsWith("_key")
  );
}
