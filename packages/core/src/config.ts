import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { PRESENCE_LIMITS } from "./presence.js";
import {
  providersRecordSchema,
  resolveProviderModel,
  resolveProviders,
  validateProviderPrivacy,
} from "./providers.js";
import { INTENSITIES, TIERS } from "./types.js";

/* ------------------------------------------------------------------ */
/* Schema                                                              */
/* ------------------------------------------------------------------ */

const nodeIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "node ids must be lowercase letters, digits or dashes");

const tierSchema = z.enum(TIERS as unknown as ["private", "internal", "public"]);
const intensitySchema = z.enum(INTENSITIES as unknown as ["light", "medium", "heavy"]);

/**
 * True when `value` is safe to place in an HTTP header value: no CR, LF or NUL
 * and no code point above U+00FF. Node's `Headers.set` accepts exactly this
 * range and throws a `TypeError` outside it (e.g. `财务` or `finance\nteam`).
 * Header construction must never throw, so this is validated at config load
 * and re-checked before the `x-ebbgate-role` header is set.
 */
export function isHeaderSafe(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x00 || code === 0x0a || code === 0x0d || code > 0xff) return false;
  }
  return true;
}

/** A role label may be sent as an HTTP header value, so it must be header-safe. */
const roleSchema = z.string().min(1).max(64).refine(isHeaderSafe, {
  message: "must be safe in an HTTP header value (no CR, LF, NUL or characters above U+00FF)",
});

/** Model names: same shape as `local.model`, capped like presence reports. */
const modelNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/, "invalid model name");

const capabilitySchema = z
  .object({
    ramGb: z.number().finite().nonnegative().optional(),
    vramGb: z.number().finite().nonnegative().optional(),
    memory: z.enum(["unified", "discrete", "system"]).optional(),
    gpu: z.string().min(1).max(128).optional(),
    modelBudgetGb: z.number().finite().nonnegative().optional(),
    /** Required inside `capability`: max intensity this node can run. */
    maxIntensity: intensitySchema,
    runtimes: z
      .array(z.enum(["ollama", "lmstudio", "llamacpp", "openai-compat"]))
      .max(16)
      .default([]),
    models: z.array(modelNameSchema).max(PRESENCE_LIMITS.maxModels).default([]),
  })
  .strict();

const actionSchema = z.enum(["local", "local-low", "cloud", "defer"]);
const offlineActionSchema = z.enum(["cloud", "defer"], {
  message: "the offline action must be 'cloud' or 'defer' (no local node is reachable)",
});

const actionsSchema = z.object({
  available: actionSchema,
  busy: actionSchema,
  offline: offlineActionSchema,
});

const matchRuleSchema = actionsSchema
  .extend({
    match: z
      .object({
        tier: tierSchema.optional(),
        label: z.string().min(1).optional(),
      })
      .strict()
      .refine((m) => m.tier !== undefined || m.label !== undefined, {
        message: "a match needs at least a tier or a label",
      }),
    notify: z.boolean().default(false),
  })
  .strict();

const defaultRuleSchema = z
  .object({
    default: actionsSchema.extend({ notify: z.boolean().default(false) }).strict(),
  })
  .strict();

const ruleSchema = z.union([matchRuleSchema, defaultRuleSchema]);

const secretSchema = z.string().min(16, "secrets and tokens must be at least 16 characters");

/** API token scopes for the dispatcher HTTP surface. `control` implies `read`. */
export const API_SCOPES = ["read", "control"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

const apiScopeSchema = z.enum(API_SCOPES);

const apiTokenSchema = z
  .object({
    /** Opaque bearer token (≥16 chars). Prefer `${ENV}` interpolation. */
    token: secretSchema,
    /**
     * Scopes this token grants. `read` covers status, decisions and the live
     * event stream; `control` is required for mutating / dispatch endpoints.
     * Listing `control` alone is enough — it implies `read`.
     */
    scopes: z.array(apiScopeSchema).min(1),
  })
  .strict();

/** Simple identifier for a proxy project (used as the spend `agent_id`). */
const projectNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "project names must be lowercase letters, digits, _ or -");

const proxyClientSchema = z
  .object({
    /** Bearer token a client presents. Prefer `${ENV}` interpolation. */
    token: secretSchema,
    /** Project this token belongs to. */
    project: projectNameSchema,
    /** Data tier for this client. Defaults to the project / `proxy.defaultTier`. */
    tier: tierSchema.optional(),
  })
  .strict();

const proxyRouteSchema = z
  .object({
    /** Provider id (must exist in `providers`, or be a synthesized local ollama). */
    provider: z.string().min(1),
    /** Upstream model id to send. */
    model: modelNameSchema,
  })
  .strict();

const proxyProjectSchema = z
  .object({
    /** Tier for every request in this project. */
    tier: tierSchema.optional(),
    /** Per-project daily USD cap (UTC day). */
    dailyUsd: z.number().nonnegative().optional(),
    /** Per-project monthly USD cap (UTC month). */
    monthlyUsd: z.number().nonnegative().optional(),
    /**
     * Request priority. `background` projects have `budgets.reservePct` held
     * back from every cap that applies to them; `interactive` (default) keeps
     * the full caps. Config-only — a client can never set this.
     */
    priority: z.enum(["interactive", "background"]).default("interactive"),
  })
  .strict();

const proxySchema = z
  .object({
    /** Off by default: every existing config behaves exactly as before. */
    enabled: z.boolean().default(false),
    /** Always bound to 127.0.0.1; must differ from `server.port`. */
    port: z.number().int().min(1).max(65535).default(8791),
    /** Largest request body the proxy will read, in bytes. */
    maxBodyBytes: z
      .number()
      .int()
      .min(1024)
      .max(64 * 1024 * 1024)
      .default(8 * 1024 * 1024),
    /** Tier for requests without a recognised client/project. Default private. */
    defaultTier: tierSchema.default("private"),
    /** When true, an unmatched Authorization header is rejected with 401. */
    requireClientToken: z.boolean().default(false),
    /** Token → project mapping. */
    clients: z.array(proxyClientSchema).default([]),
    /** Per-project policy. Unknown project → `defaultTier`. */
    projects: z.record(projectNameSchema, proxyProjectSchema).default({}),
    /** Model name → provider/model. `providerId/model` prefix also works. */
    routes: z.record(z.string().min(1), proxyRouteSchema).default({}),
    /** Local model used for private requests to hosted-only models. */
    localFallbackModel: modelNameSchema.optional(),
    /** Bound for one upstream forward, body included. */
    upstreamTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(24 * 3600 * 1000)
      .default(600_000),
  })
  .strict()
  .optional();

const pricingModelSchema = z
  .object({
    inputPerMTok: z.number().nonnegative(),
    outputPerMTok: z.number().nonnegative(),
    /** Optional cache-read rate (USD / 1M tokens); falls back to `inputPerMTok`. */
    cacheReadPerMTok: z.number().nonnegative().optional(),
    /** Optional cache-write rate (USD / 1M tokens); falls back to `inputPerMTok`. */
    cacheWritePerMTok: z.number().nonnegative().optional(),
  })
  .strict();

const pricingSchema = z
  .object({
    /** USD per 1M tokens, keyed `providerId/model`. */
    models: z.record(z.string().min(1), pricingModelSchema).default({}),
    /** USD per 1M tokens for a hosted model with no table entry. null = unpriced. */
    unknownModelUsdPerMTok: z.number().nonnegative().nullable().default(null),
    /**
     * Use the bundled, versioned offline price snapshot for hosted models with
     * no `models` entry. No network call is ever made. Default true.
     */
    useBundledTable: z.boolean().default(true),
    /** How to cost local inference. */
    local: z
      .object({
        mode: z.enum(["zero", "gpu-hour", "electricity"]).default("zero"),
        usdPerGpuHour: z.number().nonnegative().default(0),
        usdPerKwh: z.number().nonnegative().default(0),
        avgWatts: z.number().nonnegative().default(0),
      })
      .strict()
      .default({ mode: "zero", usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 }),
  })
  .strict()
  .optional();

export const configSchema = z
  .object({
    server: z
      .object({
        port: z.number().int().min(1).max(65535).default(8790),
        /** Bind address. Loopback by default; use 0.0.0.0 inside a container. */
        host: z.string().min(1).default("127.0.0.1"),
        publicUrl: z.url(),
        /**
         * Upper bound for one forward to a runner, including reading its response
         * body. A runner that stalls is treated as failed after this long.
         */
        runnerTimeoutMs: z
          .number()
          .int()
          .min(1_000)
          .max(24 * 3600 * 1000)
          .default(10 * 60 * 1000),
        /** Largest request body the dispatcher will read, in bytes. */
        maxBodyBytes: z
          .number()
          .int()
          .min(1024)
          .max(16 * 1024 * 1024)
          .default(1024 * 1024),
      })
      .strict(),
    /**
     * Optional scoped API tokens for local subscribers (status, decisions, SSE)
     * and operators. When omitted, `paperclip.sharedSecret` remains the sole
     * admin credential and grants full `read` + `control` (backwards compatible).
     */
    api: z
      .object({
        tokens: z.array(apiTokenSchema).default([]),
      })
      .strict()
      .optional(),
    nodes: z
      .record(
        nodeIdSchema,
        z
          .object({
            runner: z.url(),
            token: secretSchema,
            prefer: z.boolean().default(false),
            /**
             * Optional. Tiers this node accepts. Omitted means every tier.
             * Use e.g. `tiers: [private]` to reserve a strong node for spillover.
             */
            tiers: z.array(tierSchema).min(1).optional(),
            /**
             * Optional static hardware / model profile. Absent means unbounded
             * (legacy single-node assumption). Only consulted when
             * `routing.mode` is `two-axis`.
             */
            capability: capabilitySchema.optional(),
          })
          .strict(),
      )
      .refine((n) => Object.keys(n).length > 0, { message: "configure at least one node" }),
    /**
     * Optional. Without a cloud runner nothing ever leaves your machines: every rule
     * must use local actions or `defer` (checked at load time).
     */
    cloud: z
      .object({
        runner: z.url(),
        /**
         * Optional provider id for budget accounting (`budgets.perProviderUsd`).
         * Trusted config only — never taken from task payloads.
         */
        provider: z.string().min(1).max(64).optional(),
        /** Optional per-intensity model hints for cloud runners (placement only). */
        models: z
          .object({
            light: modelNameSchema.optional(),
            medium: modelNameSchema.optional(),
            heavy: modelNameSchema.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Optional. Omitted (or `presence-only`) keeps today's single-axis behaviour.
     * Set `mode: two-axis` to filter candidates by capability / intensity.
     */
    routing: z
      .object({
        mode: z.enum(["presence-only", "two-axis"]).default("presence-only"),
      })
      .strict()
      .optional(),
    paperclip: z
      .object({
        apiUrl: z.url(),
        /**
         * Optional at load time (see `OPTIONAL_ENV_PATHS`). Without it the
         * dispatcher runs degraded: deferrals still persist, but comments, labels
         * and wakes are skipped with a recorded reason until a key is configured.
         */
        apiKey: z.string().min(1).optional(),
        sharedSecret: secretSchema,
        /**
         * Also add a `waiting-for-local` label to deferred issues. Off by default:
         * Paperclip can only replace an issue's whole label set and offers no
         * conditional update, so a label written by someone else at the same moment
         * could be lost. The deferral comment (append-only) is always posted.
         */
        labelDeferred: z.boolean().default(false),
      })
      .strict(),
    agents: z
      .record(
        z.string().min(1),
        z
          .object({
            tier: tierSchema,
            /**
             * Optional time-to-live for this agent's deferred tasks, in hours. A task
             * still queued after this long ends as `expired` (it is never re-routed,
             * so a private task cannot fall back to the cloud). Defaults to
             * `presence.deferredMaxAgeHours`.
             */
            deferTtlHours: z
              .number()
              .positive()
              .max(24 * 365)
              .optional(),
            /**
             * Task intensity for two-axis routing. Default when omitted: `medium`
             * (`resolveIntensity`). A payload hint may only raise it.
             */
            intensity: intensitySchema.optional(),
            /**
             * Informational role label, sent as `x-ebbgate-role` when set. Must
             * be header-safe: no CR, LF, NUL or characters above U+00FF.
             */
            role: roleSchema.optional(),
            /**
             * Model hints for local / cloud placement. A private agent may not
             * set `cloud` (rejected by `validateAgentModels`).
             */
            models: z
              .object({
                local: modelNameSchema.optional(),
                cloud: modelNameSchema.optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .default({}),
    policies: z.array(ruleSchema).min(1),
    presence: z
      .object({
        offlineAfterSeconds: z.number().int().min(10).default(90),
        drainConcurrency: z.number().int().min(1).max(32).default(2),
        deferredMaxAgeHours: z.number().int().min(1).default(72),
      })
      .strict()
      .default({ offlineAfterSeconds: 90, drainConcurrency: 2, deferredMaxAgeHours: 72 }),
    /**
     * Append-only audit log of routing and admission decisions (no payloads).
     * Optional: defaults are applied by the dispatcher (see `AUDIT_DEFAULTS`).
     */
    audit: z
      .object({
        /** Delete audit rows older than this many days. */
        retentionDays: z.number().int().min(1).max(3650).optional(),
        /** Keep at most this many rows (newest kept). */
        maxRows: z.number().int().min(1000).max(10_000_000).optional(),
      })
      .strict()
      .optional(),
    /**
     * Spend budgets for paid / hosted runs. Soft warning emits a v1 SSE event;
     * hard cap blocks or defers cloud/paid runs. Local free runs are not blocked
     * unless `applyToLocal` is true. Caps are optional — omitted means unlimited.
     */
    budgets: z
      .object({
        /** Daily USD hard cap across all paid spend. */
        dailyUsd: z.number().nonnegative().optional(),
        /** Monthly USD hard cap across all paid spend. */
        monthlyUsd: z.number().nonnegative().optional(),
        /** Optional per-provider USD caps (provider id → USD). */
        perProviderUsd: z.record(z.string().min(1), z.number().nonnegative()).optional(),
        /** Optional per-agent USD caps (agent id → USD). */
        perAgentUsd: z.record(z.string().min(1), z.number().nonnegative()).optional(),
        /**
         * Soft-warning threshold as a fraction of the applicable hard cap
         * (default 0.8 = 80%). Emits `budget.warning` without blocking.
         */
        warnAt: z.number().gt(0).max(1).default(0.8),
        /**
         * When true, hard caps also block local runs. Default false: a cloud
         * spend cap must not stall free local work.
         */
        applyToLocal: z.boolean().default(false),
        /**
         * Percentage (0–50) of every cap held back for `interactive` projects.
         * `background` projects (see `proxy.projects.<name>.priority`) are
         * enforced against `cap × (1 - reservePct/100)`; interactive projects
         * keep the full cap. Default 0: behaviour is unchanged.
         */
        reservePct: z.number().min(0).max(50).default(0),
      })
      .strict()
      .optional(),
    /**
     * Operator control-plane knobs (safe stop). Optional; defaults below.
     */
    control: z
      .object({
        /**
         * How long to wait after SIGINT before escalating to SIGTERM when
         * stopping a verified local process. Never auto-escalates to SIGKILL.
         */
        stopGraceMs: z
          .number()
          .int()
          .min(0)
          .max(10 * 60 * 1000)
          .default(5_000),
      })
      .strict()
      .optional(),
    /**
     * Durability knobs for the deferred queue. Every wake is retried with
     * exponential backoff (`retryBaseSeconds * 2^(attempt-1)`, capped at
     * `retryMaxSeconds`) and dead-lettered after `maxAttempts`. A claim not
     * confirmed within `leaseSeconds` (for example after a crash) is reclaimed.
     */
    queue: z
      .object({
        maxAttempts: z.number().int().min(1).max(1000).default(10),
        retryBaseSeconds: z.number().int().min(1).default(5),
        retryMaxSeconds: z.number().int().min(1).default(900),
        leaseSeconds: z.number().int().min(10).default(300),
        shutdownGraceSeconds: z.number().int().min(0).max(600).default(10),
      })
      .strict()
      .default({
        maxAttempts: 10,
        retryBaseSeconds: 5,
        retryMaxSeconds: 900,
        leaseSeconds: 300,
        shutdownGraceSeconds: 10,
      }),
    /**
     * Optional. The local model setup written by `ebbgate init`. Informational for
     * the dispatcher; `ebbgate doctor` uses it to check Ollama and the model.
     * When `providers` omits an Ollama entry, `local.ollamaUrl` still synthesizes
     * a local `ollama` provider (backwards compatible).
     */
    local: z
      .object({
        ollamaUrl: z.url().optional(),
        model: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/, "invalid model name")
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Optional multi-provider registry (local runtimes + hosted LLM APIs).
     * Secrets in `apiKey` never leave the process via /status, /decisions,
     * /events or logs. Cursor / GitHub Copilot are agents, not providers.
     */
    providers: providersRecordSchema.optional(),
    /**
     * Optional localhost OpenAI-compatible proxy. Off by default. Always bound
     * to 127.0.0.1; it shares the dispatcher's SQLite database and logger.
     */
    proxy: proxySchema,
    /** Pricing for proxy cost accounting (integer micro-USD on write). */
    pricing: pricingSchema,
    /**
     * Discovery defaults for local model listing (AgentBar / GET /providers).
     * Slow models (<10 tok/s) are hidden unless `includeSlowModels` is true.
     */
    discovery: z
      .object({
        includeSlowModels: z.boolean().default(false),
        /** Probe timeout for local OpenAI-compatible / Ollama discovery (ms). */
        probeTimeoutMs: z.number().int().min(200).max(30_000).default(2_000),
      })
      .strict()
      .optional(),
    notify: z
      .object({
        telegram: z.object({ botToken: z.string().min(1), chatId: z.string().min(1) }).strict(),
        webhook: z.object({ url: z.url() }).strict(),
      })
      .partial()
      .strict()
      .optional(),
  })
  .strict();

export type EbbgateConfig = z.infer<typeof configSchema>;

/** Audit retention used when `audit` is not configured. */
export const AUDIT_DEFAULTS = { retentionDays: 30, maxRows: 100_000 } as const;

/** Budget defaults when `budgets` is partially configured. */
export const BUDGET_DEFAULTS = { warnAt: 0.8, applyToLocal: false } as const;

/** Control-plane defaults when `control` is omitted. */
export const CONTROL_DEFAULTS = { stopGraceMs: 5_000 } as const;
export type PolicyRule = EbbgateConfig["policies"][number];
export type MatchRule = z.infer<typeof matchRuleSchema>;
export type DefaultRule = z.infer<typeof defaultRuleSchema>;
export type ProxyConfig = NonNullable<EbbgateConfig["proxy"]>;
export type ProxyClient = ProxyConfig["clients"][number];
export type ProxyRoute = ProxyConfig["routes"][string];
export type ProxyProject = ProxyConfig["projects"][string];
export type PricingConfig = NonNullable<EbbgateConfig["pricing"]>;

export function isDefaultRule(rule: PolicyRule): rule is DefaultRule {
  return "default" in rule;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export interface ConfigIssue {
  /** Dotted path into the config, e.g. `policies.2.offline`. */
  path: string;
  message: string;
}

export class ConfigError extends Error {
  readonly issues: ConfigIssue[];

  constructor(issues: ConfigIssue[]) {
    super(
      `Invalid Ebbgate config:\n${issues.map((i) => `  - ${i.path || "(root)"}: ${i.message}`).join("\n")}`,
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/* ------------------------------------------------------------------ */
/* Environment interpolation                                           */
/* ------------------------------------------------------------------ */

const ENV_REF = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

/**
 * Replace `${VAR}` references inside string values with values from `env`.
 * Interpolation happens after YAML parsing, so env values can never change
 * the structure of the config. All missing variables are reported at once.
 */
export function interpolateEnv(
  value: unknown,
  env: Record<string, string | undefined>,
  path: string[] = [],
  missing: ConfigIssue[] = [],
): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_REF, (_, name: string) => {
      const v = env[name];
      if (v === undefined || v === "") {
        missing.push({
          path: path.join("."),
          message: `environment variable ${name} is not set`,
        });
        return "";
      }
      return v;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => interpolateEnv(v, env, [...path, String(i)], missing));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateEnv(v, env, [...path, k], missing);
    }
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Privacy validation                                                  */
/* ------------------------------------------------------------------ */

/**
 * Reject any rule that could route a `private` task to the cloud.
 *
 * Rules are first-match. A rule can see private tasks unless an earlier rule
 * matches *every* private task (`match: { tier: private }` with no label).
 * Label-only rules, `tier: private` rules and the default rule can all see
 * private tasks until that point, so none of them may use `cloud`.
 */
export function validatePrivacy(policies: readonly PolicyRule[]): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  let privateCaptured = false;

  policies.forEach((rule, i) => {
    const actions = isDefaultRule(rule) ? rule.default : rule;
    const canSeePrivate =
      !privateCaptured &&
      (isDefaultRule(rule) || rule.match.tier === undefined || rule.match.tier === "private");

    if (canSeePrivate) {
      for (const state of ["available", "busy", "offline"] as const) {
        if (actions[state] === "cloud") {
          issues.push({
            path: `policies.${i}${isDefaultRule(rule) ? ".default" : ""}.${state}`,
            message:
              "this rule can match private tasks, which must never run in the cloud. " +
              "Use 'defer' or a local action, or add an earlier rule `match: { tier: private }`.",
          });
        }
      }
    }

    if (!isDefaultRule(rule) && rule.match.tier === "private" && rule.match.label === undefined) {
      privateCaptured = true;
    }
  });

  return issues;
}

/** Compare runner URLs the way fetch() would resolve them. */
function sameEndpoint(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (
      ua.origin === ub.origin && ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "")
    );
  } catch {
    return a === b;
  }
}

/**
 * A node whose runner is the cloud runner would send "local" (including private)
 * work to the cloud. Reject it: the local/cloud split must be real.
 */
export function validateRunnerSeparation(
  config: Pick<EbbgateConfig, "nodes" | "cloud">,
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const cloudRunner = config.cloud?.runner;
  if (!cloudRunner) return issues; // no cloud runner: nothing to collide with
  for (const [id, n] of Object.entries(config.nodes)) {
    if (sameEndpoint(n.runner, cloudRunner)) {
      issues.push({
        path: `nodes.${id}.runner`,
        message:
          "this node's runner is the cloud runner, so private work sent to it would run in the cloud. " +
          "Point the node at its own runner on that machine.",
      });
    }
  }
  return issues;
}

/**
 * I9: a private agent may not name a cloud model. Capability never weakens
 * `validatePrivacy`; this check is independent of routing mode.
 */
export function validateAgentModels(config: Pick<EbbgateConfig, "agents">): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const [id, agent] of Object.entries(config.agents)) {
    if (agent.tier === "private" && agent.models?.cloud !== undefined) {
      issues.push({
        path: `agents.${id}.models.cloud`,
        message: "a private agent may not name a cloud model",
      });
    }
  }
  return issues;
}

/**
 * Proxy config validation. All optional; a config without `proxy` is valid.
 * Checks that the proxy port differs from the dispatcher port, that every route
 * references a known provider, and that `localFallbackModel` resolves to a local
 * provider.
 */
export function validateProxy(
  config: Pick<EbbgateConfig, "proxy" | "server" | "providers" | "local">,
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const proxy = config.proxy;
  if (!proxy) return issues;

  if (proxy.enabled && proxy.port === config.server.port) {
    issues.push({
      path: "proxy.port",
      message: "proxy.port must differ from server.port (they are separate listeners)",
    });
  }

  const providers = resolveProviders(config);
  const ids = new Set(providers.map((p) => p.id));
  for (const [name, route] of Object.entries(proxy.routes)) {
    if (!ids.has(route.provider)) {
      issues.push({
        path: `proxy.routes.${name}.provider`,
        message: `unknown provider '${route.provider}' (add it to providers, or use a synthesized local ollama)`,
      });
    }
  }

  if (proxy.localFallbackModel) {
    const resolved = resolveProviderModel(proxy.localFallbackModel, providers, proxy.routes);
    if (!resolved.ok || resolved.provider.location !== "local") {
      issues.push({
        path: "proxy.localFallbackModel",
        message: "localFallbackModel must resolve to a local provider model",
      });
    }
  }

  return issues;
}

/**
 * At least one node must accept `private` (`tiers` omitted or includes it),
 * otherwise every private task is held forever. Pinned `models.local` that are
 * not yet installed are a doctor warning, not a load error.
 */
export function validateCapability(config: Pick<EbbgateConfig, "nodes">): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const acceptsPrivate = Object.values(config.nodes).some(
    (n) => !n.tiers || n.tiers.includes("private"),
  );
  if (!acceptsPrivate) {
    issues.push({
      path: "nodes",
      message:
        "no node accepts private tasks (every node sets tiers that exclude private), so they could never run",
    });
  }
  return issues;
}

function validateStructure(config: EbbgateConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const defaults = config.policies.map((r, i) => ({ r, i })).filter(({ r }) => isDefaultRule(r));

  if (defaults.length === 0) {
    issues.push({ path: "policies", message: "add a final `default` rule" });
  } else if (defaults.length > 1) {
    issues.push({ path: "policies", message: "only one `default` rule is allowed" });
  } else if (defaults[0] && defaults[0].i !== config.policies.length - 1) {
    issues.push({
      path: `policies.${defaults[0].i}`,
      message: "the `default` rule must be the last rule (rules after it can never match)",
    });
  }
  if (!config.cloud) issues.push(...validateNoCloudRunner(config.policies));
  return issues;
}

/** With no `cloud.runner` configured, no rule may send work to the cloud. */
function validateNoCloudRunner(policies: readonly PolicyRule[]): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  policies.forEach((rule, i) => {
    const actions = isDefaultRule(rule) ? rule.default : rule;
    for (const state of ["available", "busy", "offline"] as const) {
      if (actions[state] === "cloud") {
        issues.push({
          path: `policies.${i}${isDefaultRule(rule) ? ".default" : ""}.${state}`,
          message:
            "no cloud runner is configured; use 'defer' or a local action, or add `cloud: { runner: <url> }`",
        });
      }
    }
  });
  return issues;
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

/**
 * Config keys whose `${VAR}` may be unset: the key is then left out instead of
 * failing the load. Only keys the dispatcher can run without belong here.
 */
export const OPTIONAL_ENV_PATHS: ReadonlySet<string> = new Set(["paperclip.apiKey"]);

/** True when a missing `${VAR}` may be left unset instead of failing the load. */
export function isOptionalEnvPath(path: string): boolean {
  if (OPTIONAL_ENV_PATHS.has(path)) return true;
  // providers.<id>.apiKey — hosted keys may be absent in degraded / local-only setups.
  return /^providers\.[^.]+\.apiKey$/.test(path);
}

function unsetPath(value: unknown, path: string): void {
  const keys = path.split(".");
  const last = keys.pop();
  let cur: unknown = value;
  for (const k of keys) {
    if (cur === null || typeof cur !== "object") return;
    cur = (cur as Record<string, unknown>)[k];
  }
  if (last && cur !== null && typeof cur === "object") {
    delete (cur as Record<string, unknown>)[last];
  }
}

/** Validate an already-parsed config object. Throws `ConfigError`. */
export function parseConfig(
  raw: unknown,
  env: Record<string, string | undefined> = {},
): EbbgateConfig {
  const missing: ConfigIssue[] = [];
  const interpolated = interpolateEnv(raw, env, [], missing);
  const required = missing.filter((i) => !isOptionalEnvPath(i.path));
  if (required.length > 0) throw new ConfigError(required);
  for (const i of missing) unsetPath(interpolated, i.path);

  const result = configSchema.safeParse(interpolated);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => ({
        path: i.path.map(String).join("."),
        message: i.message,
      })),
    );
  }

  const issues = [
    ...validateStructure(result.data),
    ...validatePrivacy(result.data.policies),
    ...validateRunnerSeparation(result.data),
    ...validateAgentModels(result.data),
    ...validateCapability(result.data),
    ...validateProxy(result.data),
    ...validateProviderPrivacy(result.data.providers),
  ];
  if (issues.length > 0) throw new ConfigError(issues);

  return result.data;
}

/**
 * Describe a YAML syntax error by code and position only. The parser's own
 * message quotes the offending source line, which may hold a secret, so it is
 * never passed through.
 */
function describeYamlError(err: unknown): string {
  const e = err as { code?: unknown; linePos?: Array<{ line?: number; col?: number }> };
  const code = typeof e?.code === "string" ? e.code : "SYNTAX_ERROR";
  const pos = Array.isArray(e?.linePos) ? e.linePos[0] : undefined;
  const where =
    pos && typeof pos.line === "number" && typeof pos.col === "number"
      ? ` at line ${pos.line}, column ${pos.col}`
      : "";
  return `YAML parse error (${code})${where}`;
}

/** Parse and validate a YAML config string. Throws `ConfigError`. */
export function loadConfig(
  yamlText: string,
  env: Record<string, string | undefined> = {},
): EbbgateConfig {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText, { prettyErrors: false });
  } catch (err) {
    throw new ConfigError([{ path: "", message: describeYamlError(err) }]);
  }
  return parseConfig(raw, env);
}
