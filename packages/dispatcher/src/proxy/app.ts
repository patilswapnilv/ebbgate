/**
 * The localhost OpenAI-compatible proxy app (Hono). Endpoints:
 *   GET  /healthz
 *   GET  /v1/models
 *   POST /v1/chat/completions  (JSON and SSE)
 *
 * It shares the dispatcher's SQLite database, config and logger, and enforces
 * the privacy, pause and budget gates before anything is forwarded.
 */

import { randomUUID } from "node:crypto";
import {
  type EbbgateConfig,
  type ResolvedProvider,
  resolveProviders,
  type Tier,
} from "@ebbgate/core";
import { Hono } from "hono";
import type { Db } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { EventBus } from "../services/events.js";
import { identifyCaller } from "./auth.js";
import { errors } from "./errors.js";
import { emitProxyRequestBlocked, emitProxyRequestStarted } from "./events.js";
import { forwardChat, settleProxyRun } from "./forward.js";
import { type GateBlock, runGates } from "./gate.js";
import { createKeyResolver, type KeyResolver } from "./keys.js";
import { agentTier, parseDeclaredTier, resolveEffectiveTier } from "./privacy.js";
import { listModelsForTier } from "./routing.js";
import { AbortRegistry } from "./state.js";
import { insertProxyRequest } from "./store.js";

const DEFAULT_MAX_TOKENS = 1024;
const MAX_MAX_TOKENS = 1_000_000;

export interface ProxyOptions {
  config: EbbgateConfig;
  db: Db;
  logger: Logger;
  fetch?: typeof fetch;
  now?: () => Date;
  keyResolver?: KeyResolver;
  providers?: readonly ResolvedProvider[];
  /** Shared in-flight abort registry (the dispatcher control plane also uses it). */
  aborts?: AbortRegistry;
  /** Shared event bus so proxy events join the dispatcher SSE stream. */
  events?: EventBus | undefined;
}

export interface ProxyAppHandle {
  app: Hono;
  providers: readonly ResolvedProvider[];
  keyResolver: KeyResolver;
  aborts: AbortRegistry;
  /** Stop admitting new reservations and abort all in-flight upstream requests. */
  close(): void;
}

export function createProxyApp(opts: ProxyOptions): ProxyAppHandle {
  const logger = opts.logger;
  const now = opts.now ?? (() => new Date());
  const fetchFn = opts.fetch ?? fetch;
  const providers = opts.providers ?? resolveProviders(opts.config);
  const keyResolver = opts.keyResolver ?? createKeyResolver();
  const aborts = opts.aborts ?? new AbortRegistry();
  const events = opts.events;
  const routes = opts.config.proxy?.routes ?? {};
  let closing = false;

  const app = new Hono();
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      return errors.unauthorized("Invalid proxy host.");
    }
    const origin = c.req.header("origin");
    if (origin && origin !== url.origin) {
      return errors.unauthorized("Cross-origin proxy requests are not allowed.");
    }
    if (
      c.req.method === "POST" &&
      c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return errors.invalidRequest("Content-Type must be application/json.");
    }
    await next();
  });

  app.get("/healthz", (c) => c.json({ ok: true, proxy: true }));

  app.get("/v1/models", (c) => {
    const identified = identifyCaller(c.req.header("authorization"), opts.config);
    if (!identified.ok) return errors.unauthorized(identified.message);
    const tier = effectiveTierForRequest(opts.config, {
      callerTier: identified.caller.tier,
      callerMatched: identified.caller.matched,
      project: identified.caller.project,
      headerPrivacy: c.req.header("x-ebbgate-privacy"),
      agentHeader: c.req.header("x-ebbgate-agent"),
      bodyPrivacy: undefined,
    });
    const data = listModelsForTier(tier, providers, routes).map((m) => ({
      id: m.id,
      object: "model" as const,
      owned_by: m.owned_by,
    }));
    return c.json({ object: "list", data });
  });

  app.post("/v1/chat/completions", async (c) => {
    const raw = await c.req.text();
    const requestBytes = Buffer.byteLength(raw);

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return errors.invalidRequest("The request body must be a JSON object.");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return errors.invalidRequest("The request body must be valid JSON.");
    }

    const model = body.model;
    if (typeof model !== "string" || model.length === 0) {
      return errors.invalidRequest("'model' is required and must be a string.");
    }
    if (!Array.isArray(body.messages)) {
      return errors.invalidRequest("'messages' is required and must be an array.");
    }
    const stream = body.stream === true;

    const identified = identifyCaller(c.req.header("authorization"), opts.config);
    if (!identified.ok) return errors.unauthorized(identified.message);

    const tier = effectiveTierForRequest(opts.config, {
      callerTier: identified.caller.tier,
      callerMatched: identified.caller.matched,
      project: identified.caller.project,
      headerPrivacy: c.req.header("x-ebbgate-privacy"),
      agentHeader: c.req.header("x-ebbgate-agent"),
      bodyPrivacy:
        body.privacy === undefined
          ? undefined
          : typeof body.privacy === "string"
            ? body.privacy
            : "",
    });

    const runId = `proxy:${randomUUID()}`;
    const maxTokens = clampMaxTokens(pickMaxTokens(body));
    const choices = body.n === undefined ? 1 : body.n;
    if (
      typeof choices !== "number" ||
      !Number.isSafeInteger(choices) ||
      choices < 1 ||
      !Number.isSafeInteger(maxTokens * choices)
    ) {
      return errors.invalidRequest("'n' must be a positive integer with a safe total token limit.");
    }

    const reqSignal = c.req.raw.signal;
    if (closing || reqSignal.aborted) {
      return errors.upstreamError(
        closing ? "Ebbgate proxy is shutting down." : "Client disconnected.",
      );
    }

    const gated = runGates({
      requestedModel: model,
      tier,
      project: identified.caller.project,
      providers,
      config: opts.config,
      db: opts.db,
      now: now(),
      bodyBytes: requestBytes,
      maxTokens: maxTokens * choices,
      runId,
    });

    if (!gated.ok) {
      recordBlock(opts.db, gated, {
        id: runId,
        project: identified.caller.project,
        tier,
        stream,
        requestedModel: model,
        createdAt: now().toISOString(),
        events,
        logger,
      });
      return gated.response;
    }

    const abort = new AbortController();
    const onReqAbort = (): void => {
      abort.abort();
    };
    const detachReqAbort = (): void => {
      reqSignal.removeEventListener("abort", onReqAbort);
    };
    if (reqSignal.aborted) {
      abort.abort();
    } else {
      reqSignal.addEventListener("abort", onReqAbort, { once: true });
    }
    aborts.register(runId, abort, identified.caller.project);
    emitProxyRequestStarted(
      events,
      {
        requestId: runId,
        project: identified.caller.project,
        tier,
        provider: gated.provider.id,
        model: gated.model,
        requestedModel: gated.requestedModel,
        location: gated.location,
        stream,
        reroutedLocal: gated.reroutedLocal,
      },
      logger,
    );
    let settled = false;
    const onSettled = (): void => {
      settled = true;
      detachReqAbort();
      aborts.release(runId);
    };
    const settleEarly = (outcome: "client_abort" | "upstream_error", status: number): void => {
      if (!settled) {
        settled = true;
        detachReqAbort();
        settleProxyRun(
          {
            db: opts.db,
            now,
            provider: gated.provider,
            model: gated.model,
            requestedModel: gated.requestedModel,
            tier,
            project: identified.caller.project,
            runId,
            stream,
            reroutedLocal: gated.reroutedLocal,
            events,
            logger,
          },
          {
            outcome,
            status,
            tokensIn: 0,
            tokensOut: 0,
            usageSource: "none",
            costMicroUsd: 0,
            localCostMicroUsd: 0,
            costSource: "unpriced",
            latencyMs: null,
            ttfbMs: null,
          },
        );
      } else {
        detachReqAbort();
      }
      aborts.release(runId);
    };

    // Send the same per-completion limit the gate reserved against, so the
    // provider cannot generate more tokens than the reservation covers.
    normalizeCompletionLimit(body, maxTokens, gated.provider, gated.model);

    try {
      const apiKey = await raceWithAbort(keyResolver.resolve(gated.provider), abort.signal);
      if (abort.signal.aborted) {
        settleEarly("client_abort", 499);
        return errors.upstreamError("Client disconnected.");
      }
      return await forwardChat({
        provider: gated.provider,
        model: gated.model,
        requestedModel: gated.requestedModel,
        tier,
        project: identified.caller.project,
        runId,
        stream,
        body,
        requestBytes,
        config: opts.config,
        db: opts.db,
        logger,
        fetchFn,
        now,
        apiKey,
        abort,
        reroutedLocal: gated.reroutedLocal,
        clientAuthorization: c.req.header("authorization") ?? null,
        onSettled,
        events,
      });
    } catch {
      // Key resolution or forwarding failed before settling: settle the
      // reservation (actual 0) so it cannot leak against the caps.
      if (abort.signal.aborted) {
        settleEarly("client_abort", 499);
        return errors.upstreamError("Client disconnected.");
      }
      settleEarly("upstream_error", 502);
      return errors.upstreamError("Ebbgate could not forward the request.");
    }
  });

  return {
    app,
    providers,
    keyResolver,
    aborts,
    close() {
      closing = true;
      aborts.abortAll();
    },
  };
}

interface EffectiveTierInput {
  callerTier: Tier;
  callerMatched: boolean;
  project: string;
  headerPrivacy: string | undefined;
  agentHeader: string | undefined;
  bodyPrivacy: string | undefined;
}

function effectiveTierForRequest(config: EbbgateConfig, input: EffectiveTierInput): Tier {
  const proxy = config.proxy;
  const defaultTier: Tier = proxy?.defaultTier ?? "private";
  // Apply configured project policy to matched and default-project callers.
  const projectTier: Tier =
    proxy?.projects[input.project]?.tier ?? (input.callerMatched ? defaultTier : input.callerTier);
  const declared = mostOf(
    parseDeclaredTier(input.headerPrivacy),
    parseDeclaredTier(input.bodyPrivacy),
  );
  const agent = agentTier(config.agents, input.agentHeader);
  return resolveEffectiveTier(declared, input.callerTier, projectTier, agent);
}

function mostOf(...tiers: Array<Tier | undefined>): Tier | undefined {
  let best: Tier | undefined;
  for (const t of tiers) {
    if (t === undefined) continue;
    if (best === undefined || rank(t) < rank(best)) best = t;
  }
  return best;
}

function rank(tier: Tier): number {
  return tier === "private" ? 0 : tier === "internal" ? 1 : 2;
}

function clampMaxTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return DEFAULT_MAX_TOKENS;
  return Math.min(Math.floor(value), MAX_MAX_TOKENS);
}

/** `max_completion_tokens` (OpenAI's newer field) wins over `max_tokens`. */
function pickMaxTokens(body: Record<string, unknown>): unknown {
  const maxCompletion = body.max_completion_tokens;
  if (typeof maxCompletion === "number" && Number.isFinite(maxCompletion) && maxCompletion > 0) {
    return maxCompletion;
  }
  return body.max_tokens;
}

/** Models on OpenAI-compatible gateways that reject legacy `max_tokens`. */
const COMPLETION_TOKENS_ONLY_MODEL = /^(?:openai\/)?(?:o\d|gpt-5)(?:$|[._-])/i;

function prefersMaxCompletionTokens(provider: ResolvedProvider, model: string): boolean {
  if (provider.kind === "openai") return true;
  if (provider.kind === "openai-compat") return COMPLETION_TOKENS_ONLY_MODEL.test(model);
  return false;
}

/**
 * Write the normalized per-completion limit into the outbound body so the
 * provider enforces the same bound the budget gate reserved. Preserves the
 * caller's chosen field when provided, and picks the provider/model-compatible
 * field (`max_completion_tokens` for OpenAI, including o-series models;
 * `max_tokens` for Ollama and other providers) when both are absent.
 */
function normalizeCompletionLimit(
  body: Record<string, unknown>,
  maxTokens: number,
  provider: ResolvedProvider,
  model: string,
): void {
  const maxCompletion = body.max_completion_tokens;
  if (typeof maxCompletion === "number" && Number.isFinite(maxCompletion) && maxCompletion > 0) {
    body.max_completion_tokens = maxTokens;
    return;
  }
  const legacyMax = body.max_tokens;
  if (typeof legacyMax === "number" && Number.isFinite(legacyMax) && legacyMax > 0) {
    body.max_tokens = maxTokens;
    return;
  }
  if (prefersMaxCompletionTokens(provider, model)) {
    body.max_completion_tokens = maxTokens;
    delete body.max_tokens;
    return;
  }
  body.max_tokens = maxTokens;
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return null;
  }
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([promise, aborted]);
    if (signal.aborted) {
      void promise.catch(() => {});
      return null;
    }
    return result;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function recordBlock(
  db: Db,
  block: GateBlock,
  meta: {
    id: string;
    project: string;
    tier: Tier;
    stream: boolean;
    requestedModel: string;
    createdAt: string;
    events?: EventBus | undefined;
    logger?: Logger | undefined;
  },
): void {
  const provider = block.provider?.id ?? "unknown";
  const model = block.model ?? meta.requestedModel;
  const requestedModel = block.requestedModel ?? meta.requestedModel;
  const location = block.location ?? "hosted";
  const reason =
    block.outcome === "blocked_budget"
      ? "budget"
      : block.outcome === "blocked_paused"
        ? "paused"
        : block.outcome === "blocked_privacy"
          ? "privacy"
          : block.blockReason === "unknown_model"
            ? "unknown_model"
            : null;
  if (!block.outcome) {
    if (reason) {
      emitProxyRequestBlocked(
        meta.events,
        {
          requestId: meta.id,
          project: meta.project,
          tier: meta.tier,
          provider,
          model,
          requestedModel,
          location,
          reason,
          status: block.response.status,
        },
        meta.logger,
      );
    }
    return;
  }
  insertProxyRequest(db, {
    id: meta.id,
    project: meta.project,
    tier: meta.tier,
    provider,
    model,
    requestedModel,
    location,
    stream: meta.stream,
    status: block.response.status,
    outcome: block.outcome,
    blockReason: block.blockReason ?? null,
    reroutedLocal: false,
    tokensIn: 0,
    tokensOut: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    usageSource: "none",
    costMicroUsd: 0,
    localCostMicroUsd: 0,
    costSource: "unpriced",
    latencyMs: null,
    ttfbMs: null,
    createdAt: meta.createdAt,
  });
  if (reason) {
    emitProxyRequestBlocked(
      meta.events,
      {
        requestId: meta.id,
        project: meta.project,
        tier: meta.tier,
        provider,
        model,
        requestedModel,
        location,
        reason,
        status: block.response.status,
      },
      meta.logger,
    );
  }
}
