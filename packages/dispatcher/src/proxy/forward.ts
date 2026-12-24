/**
 * Forward one chat completion to the resolved upstream provider and settle it
 * (actual spend row + `proxy_requests` row). The client's Authorization and every
 * `x-ebbgate-*` header are stripped; upstream auth comes from the key resolver.
 */

import type { EbbgateConfig, ResolvedProvider, Tier } from "@ebbgate/core";
import { DEFAULT_PROVIDER_BASE_URLS } from "@ebbgate/core";
import type { Db } from "../db/index.js";
import type { Logger } from "../logger.js";
import { recordSpend } from "../services/budgets.js";
import type { EventBus } from "../services/events.js";
import { errors } from "./errors.js";
import { emitProxyRequestCompleted } from "./events.js";
import {
  estimateTokensFromBytes,
  hostedCost,
  localCostMicroUsd,
  MICRO_USD,
  type UsageSource,
} from "./pricing.js";
import { insertProxyRequest, type ProxyOutcome, proxySpendAgentId } from "./store.js";
import { type StreamUsage, tapUsageStream } from "./stream-usage.js";
import { parseCacheTokens } from "./usage.js";

const EMPTY_PRICING = {
  models: {},
  unknownModelUsdPerMTok: null,
  useBundledTable: true,
  local: { mode: "zero" as const, usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 },
};

/** Maximum non-2xx JSON error body read before cancelling the remainder. */
export const MAX_ERROR_BODY_BYTES = 16 * 1024;

const warnedUnpriced = new Set<string>();

function elapsedMs(now: () => Date, started: number): number {
  return Math.max(0, now().getTime() - started);
}

export interface ForwardArgs {
  provider: ResolvedProvider;
  model: string;
  requestedModel: string;
  tier: Tier;
  project: string;
  runId: string;
  stream: boolean;
  body: Record<string, unknown>;
  requestBytes: number;
  config: EbbgateConfig;
  db: Db;
  logger: Logger;
  fetchFn: typeof fetch;
  now: () => Date;
  apiKey: string | null;
  abort: AbortController;
  reroutedLocal: boolean;
  /**
   * The client's raw Authorization header, kept only so it can be explicitly
   * *dropped*. It is never forwarded upstream.
   */
  clientAuthorization?: string | null;
  /** Called once when the request is settled (release the abort registration). */
  onSettled?: () => void;
  /** Shared event bus; set by the proxy app so completions emit events. */
  events?: EventBus | undefined;
}

/**
 * Build the upstream `/chat/completions` URL from the provider base URL.
 *
 * Ollama's base URL is the server *root* (`http://127.0.0.1:11434`), but it only
 * serves the OpenAI-compatible endpoint at `/v1/chat/completions`, so add the
 * `/v1` prefix unless the base path already ends in it. Other kinds already
 * carry their vendor prefix (e.g. `https://openrouter.ai/api/v1`).
 */
export function chatCompletionsUrl(provider: ResolvedProvider): string {
  const base = provider.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider.kind] ?? "";
  const u = new URL(base);
  let path = u.pathname.replace(/\/+$/, "");
  if (provider.kind === "ollama" && !path.endsWith("/v1")) path = `${path}/v1`;
  u.pathname = `${path}/chat/completions`;
  return u.toString();
}

/**
 * Only hosted providers require a key. Local OpenAI-compatible servers
 * (LM Studio, llama.cpp, vLLM, Ollama) usually need none.
 */
export function needsKey(provider: ResolvedProvider): boolean {
  return provider.location === "hosted";
}

/** Anthropic's native API is not OpenAI-shaped. Only a custom base URL is usable. */
export function isAnthropicNative(provider: ResolvedProvider): boolean {
  if (provider.kind !== "anthropic") return false;
  if (!provider.baseUrl) return true;
  return provider.baseUrl.replace(/\/+$/, "") === DEFAULT_PROVIDER_BASE_URLS.anthropic;
}

function abortOnCancel(
  stream: ReadableStream<Uint8Array>,
  onCancel: () => void,
  onError: () => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        onError();
        controller.error(err);
      }
    },
    cancel(reason) {
      onCancel();
      return reader.cancel(reason);
    },
  });
}

export interface SettleFields {
  outcome: ProxyOutcome;
  status: number | null;
  tokensIn: number;
  tokensOut: number;
  /** Cache-read tokens, when the provider reported them (default 0). */
  tokensCacheRead?: number;
  /** Cache-write tokens, when the provider reported them (default 0). */
  tokensCacheWrite?: number;
  usageSource: UsageSource;
  costMicroUsd: number;
  localCostMicroUsd: number;
  costSource: string;
  latencyMs: number | null;
  ttfbMs: number | null;
  blockReason?: string | null;
}

export interface SettleRunArgs {
  db: Db;
  now: () => Date;
  provider: ResolvedProvider;
  model: string;
  requestedModel: string;
  tier: Tier;
  project: string;
  runId: string;
  stream: boolean;
  reroutedLocal: boolean;
  onSettled?: (() => void) | undefined;
  /** Shared event bus; a settled request emits exactly one completed event. */
  events?: EventBus | undefined;
  logger?: Logger | undefined;
}

/**
 * Write the actual spend row and the `proxy_requests` row for one forwarded
 * request. Shared with app.ts so a failure before/around forwardChat (e.g. key
 * resolution) can still settle the reservation.
 */
export function settleProxyRun(a: SettleRunArgs, fields: SettleFields): void {
  const createdAt = a.now().toISOString();
  const location: "local" | "hosted" = a.provider.location === "local" ? "local" : "hosted";
  const tokensCacheRead = fields.tokensCacheRead ?? 0;
  const tokensCacheWrite = fields.tokensCacheWrite ?? 0;
  recordSpend(a.db, {
    runId: a.runId,
    agentId: proxySpendAgentId(a.project),
    provider: a.provider.id,
    target: location === "local" ? "local" : "paid",
    kind: "actual",
    tokensIn: fields.tokensIn,
    tokensOut: fields.tokensOut,
    tokensCacheRead,
    tokensCacheWrite,
    costUsd: (location === "local" ? fields.localCostMicroUsd : fields.costMicroUsd) / MICRO_USD,
    createdAt,
  });
  insertProxyRequest(a.db, {
    id: a.runId,
    project: a.project,
    tier: a.tier,
    provider: a.provider.id,
    model: a.model,
    requestedModel: a.requestedModel,
    location,
    stream: a.stream,
    status: fields.status,
    outcome: fields.outcome,
    blockReason: fields.blockReason ?? null,
    reroutedLocal: a.reroutedLocal,
    tokensIn: fields.tokensIn,
    tokensOut: fields.tokensOut,
    tokensCacheRead,
    tokensCacheWrite,
    usageSource: fields.usageSource,
    costMicroUsd: fields.costMicroUsd,
    localCostMicroUsd: fields.localCostMicroUsd,
    costSource: fields.costSource,
    latencyMs: fields.latencyMs,
    ttfbMs: fields.ttfbMs,
    createdAt,
  });
  const completedOutcome =
    fields.outcome === "ok" ||
    fields.outcome === "upstream_error" ||
    fields.outcome === "client_abort"
      ? fields.outcome
      : "upstream_error";
  emitProxyRequestCompleted(
    a.events,
    {
      requestId: a.runId,
      project: a.project,
      tier: a.tier,
      provider: a.provider.id,
      model: a.model,
      location,
      stream: a.stream,
      outcome: completedOutcome,
      status: fields.status,
      tokensIn: fields.tokensIn,
      tokensOut: fields.tokensOut,
      costUsd: fields.costMicroUsd / MICRO_USD,
      localCostUsd: fields.localCostMicroUsd / MICRO_USD,
      costSource: fields.costSource,
      usageSource: fields.usageSource,
      latencyMs: fields.latencyMs,
      ttfbMs: fields.ttfbMs,
    },
    a.logger,
  );
  a.onSettled?.();
}

export async function forwardChat(args: ForwardArgs): Promise<Response> {
  const { provider, model, config, logger } = args;
  const pricing = config.pricing ?? EMPTY_PRICING;
  const pricingCtx = { kind: provider.kind, baseUrl: provider.baseUrl };
  const location: "local" | "hosted" = provider.location === "local" ? "local" : "hosted";
  const started = args.now().getTime();
  let settled = false;
  let cleanupAbort: (() => void) | null = null;

  const record = (fields: SettleFields): void => {
    if (settled) return;
    settled = true;
    cleanupAbort?.();
    cleanupAbort = null;
    settleProxyRun(
      {
        db: args.db,
        now: args.now,
        provider,
        model,
        requestedModel: args.requestedModel,
        tier: args.tier,
        project: args.project,
        runId: args.runId,
        stream: args.stream,
        reroutedLocal: args.reroutedLocal,
        onSettled: args.onSettled,
        events: args.events,
        logger,
      },
      fields,
    );
  };

  if (isAnthropicNative(provider)) {
    record({
      outcome: "upstream_error",
      status: 501,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: 0,
      ttfbMs: null,
    });
    return errors.notImplemented(
      "Anthropic's native API is not OpenAI-compatible; configure an OpenAI-compatible baseUrl.",
    );
  }

  if (needsKey(provider) && !args.apiKey) {
    record({
      outcome: "upstream_error",
      status: 503,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: 0,
      ttfbMs: null,
    });
    return errors.providerKeyMissing(provider.id);
  }

  const upstreamBody: Record<string, unknown> = { ...args.body, model };
  delete upstreamBody.privacy;
  const clientRequestedUsage =
    isRecord(args.body.stream_options) && args.body.stream_options.include_usage === true;
  if (args.stream) {
    upstreamBody.stream_options = {
      ...(asRecord(args.body.stream_options) ?? {}),
      include_usage: true,
    };
  }

  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  if (needsKey(provider) && args.apiKey) headers.set("authorization", `Bearer ${args.apiKey}`);
  // A local provider that *does* have a key still gets it, even though a key is
  // not required for local providers.
  if (provider.location === "local" && args.apiKey)
    headers.set("authorization", `Bearer ${args.apiKey}`);

  const timeout = AbortSignal.timeout(config.proxy?.upstreamTimeoutMs ?? 600_000);
  const signal = AbortSignal.any([args.abort.signal, timeout]);

  if (args.abort.signal.aborted) {
    record({
      outcome: "client_abort",
      status: 499,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: elapsedMs(args.now, started),
      ttfbMs: null,
    });
    return errors.upstreamError("Client disconnected.");
  }

  let upstream: Response;
  try {
    upstream = await args.fetchFn(chatCompletionsUrl(provider), {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
      signal,
      // Never follow a redirect: a local provider answering 3xx could otherwise
      // carry the prompt to another host, bypassing the privacy host check.
      redirect: "manual",
    });
  } catch (err) {
    const aborted = args.abort.signal.aborted;
    record({
      outcome: aborted ? "client_abort" : "upstream_error",
      status: aborted ? 499 : 502,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: elapsedMs(args.now, started),
      ttfbMs: null,
    });
    if (aborted) return errors.upstreamError("Client disconnected.");
    return errors.upstreamError(safeMessage(err));
  }

  const ttfbMs = elapsedMs(args.now, started);
  const contentType = upstream.headers.get("content-type") ?? "";

  // A redirect is never followed: the privacy re-check only validated the
  // configured baseUrl, so relaying a 3xx could re-send the body to another host.
  if (isRedirect(upstream)) {
    void upstream.body?.cancel().catch(() => {});
    record({
      outcome: "upstream_error",
      status: 502,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: elapsedMs(args.now, started),
      ttfbMs,
    });
    return errors.upstreamError("Upstream provider tried to redirect the request.");
  }

  if (!upstream.ok) {
    // Handle every non-2xx here, whether JSON or SSE, so an upstream error frame
    // containing the provider key can never be relayed. Cancel SSE and non-JSON
    // error bodies immediately without waiting for EOF; bound JSON error reads.
    let parsedError: Record<string, unknown> | null = null;
    if (isJsonContentType(contentType)) {
      const raw = await readBoundedText(upstream.body, MAX_ERROR_BODY_BYTES, signal);
      if (raw !== null && raw.length > 0) {
        try {
          const candidate = JSON.parse(raw) as unknown;
          if (isRecord(candidate)) parsedError = candidate;
        } catch {
          /* not JSON: nothing safe to relay */
        }
      }
    } else {
      await upstream.body?.cancel().catch(() => {});
    }
    if (args.abort.signal.aborted) {
      record({
        outcome: "client_abort",
        status: 499,
        tokensIn: 0,
        tokensOut: 0,
        usageSource: "none",
        costMicroUsd: 0,
        localCostMicroUsd: 0,
        costSource: "unpriced",
        latencyMs: elapsedMs(args.now, started),
        ttfbMs,
      });
      return errors.upstreamError("Client disconnected.");
    }
    record({
      outcome: "upstream_error",
      status: upstream.status,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: elapsedMs(args.now, started),
      ttfbMs,
    });
    return safeUpstreamErrorResponse(upstream.status, parsedError);
  }

  if (args.stream && contentType.includes("text/event-stream") && upstream.body) {
    const tapped = tapUsageStream(upstream.body, clientRequestedUsage);
    const settleStream = (
      usage: StreamUsage | null,
      outcome: ProxyOutcome,
      status: number = upstream.status,
    ): void => {
      const latencyMs = elapsedMs(args.now, started);
      if (usage) {
        const cost =
          location === "local"
            ? { costMicroUsd: 0, costSource: "local" as const }
            : hostedCost(
                pricing,
                provider.id,
                model,
                {
                  promptTokens: usage.promptTokens,
                  completionTokens: usage.completionTokens,
                  costUsd: usage.costUsd,
                  cacheReadTokens: usage.cacheReadTokens,
                  cacheWriteTokens: usage.cacheWriteTokens,
                },
                pricingCtx,
              );
        warnIfUnpriced(logger, provider.id, model, cost.costSource);
        record({
          outcome,
          status,
          tokensIn: usage.promptTokens,
          tokensOut: usage.completionTokens,
          tokensCacheRead: usage.cacheReadTokens,
          tokensCacheWrite: usage.cacheWriteTokens,
          usageSource: usage.source,
          costMicroUsd: cost.costMicroUsd,
          localCostMicroUsd: location === "local" ? localCostMicroUsd(pricing, latencyMs) : 0,
          costSource: cost.costSource,
          latencyMs,
          ttfbMs,
        });
      } else if (!upstream.ok) {
        record({
          outcome,
          status,
          tokensIn: 0,
          tokensOut: 0,
          usageSource: "none",
          costMicroUsd: 0,
          localCostMicroUsd: 0,
          costSource: "unpriced",
          latencyMs,
          ttfbMs,
        });
      } else {
        const tokensIn = estimateTokensFromBytes(args.requestBytes);
        const tokensOut = estimateTokensFromBytes(tapped.byteLength());
        const cost =
          location === "hosted"
            ? hostedCost(
                pricing,
                provider.id,
                model,
                {
                  promptTokens: tokensIn,
                  completionTokens: tokensOut,
                },
                pricingCtx,
              )
            : { costMicroUsd: 0, costSource: "local" as const };
        warnIfUnpriced(logger, provider.id, model, cost.costSource);
        record({
          outcome,
          status,
          tokensIn,
          tokensOut,
          usageSource: "estimated",
          costMicroUsd: cost.costMicroUsd,
          localCostMicroUsd: location === "local" ? localCostMicroUsd(pricing, latencyMs) : 0,
          costSource: cost.costSource,
          latencyMs,
          ttfbMs,
        });
      }
    };

    // A stream must always settle exactly once: on normal end, on client
    // cancel/abort, and on a mid-stream upstream error. `record` is idempotent.
    const normalOutcome: ProxyOutcome = upstream.ok ? "ok" : "upstream_error";
    void tapped.usage.then((usage) => settleStream(usage, normalOutcome));
    const onAbort = (): void => {
      // Upstream 2xx headers already arrived, so the provider has started
      // processing the prompt; settle captured usage or estimated prompt/output
      // cost rather than treating a pre-delta disconnect as free.
      settleStream(tapped.current(), "client_abort", 499);
    };
    if (args.abort.signal.aborted) {
      void upstream.body.cancel().catch(() => {});
      onAbort();
      return errors.upstreamError("Client disconnected.");
    }
    args.abort.signal.addEventListener("abort", onAbort, { once: true });
    cleanupAbort = () => args.abort.signal.removeEventListener("abort", onAbort);

    const outStream = abortOnCancel(
      tapped.stream,
      () => args.abort.abort(),
      () => settleStream(tapped.current(), "upstream_error"),
    );
    return new Response(outStream, {
      status: upstream.status,
      headers: streamHeaders(upstream),
    });
  }

  // Non-streaming (or an upstream that ignored stream: true).
  const bodyRead = await readResponseText(upstream, signal);
  if (args.abort.signal.aborted) {
    const latencyMs = elapsedMs(args.now, started);
    const tokensIn = estimateTokensFromBytes(args.requestBytes);
    const tokensOut = estimateTokensFromBytes(bodyRead.bytesRead);
    const cost =
      location === "hosted"
        ? hostedCost(
            pricing,
            provider.id,
            model,
            {
              promptTokens: tokensIn,
              completionTokens: tokensOut,
            },
            pricingCtx,
          )
        : { costMicroUsd: 0, costSource: "local" as const };
    warnIfUnpriced(logger, provider.id, model, cost.costSource);
    record({
      outcome: "client_abort",
      status: 499,
      tokensIn,
      tokensOut,
      usageSource: "estimated",
      costMicroUsd: cost.costMicroUsd,
      localCostMicroUsd: location === "local" ? localCostMicroUsd(pricing, latencyMs) : 0,
      costSource: cost.costSource,
      latencyMs,
      ttfbMs,
    });
    return errors.upstreamError("Client disconnected.");
  }
  if (!bodyRead.ok) {
    record({
      outcome: "upstream_error",
      status: 502,
      tokensIn: 0,
      tokensOut: 0,
      usageSource: "none",
      costMicroUsd: 0,
      localCostMicroUsd: 0,
      costSource: "unpriced",
      latencyMs: elapsedMs(args.now, started),
      ttfbMs,
    });
    return errors.upstreamError("Upstream provider response could not be read.");
  }
  const text = bodyRead.text;
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(text) as unknown;
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    /* relay the raw text */
  }

  const latencyMs = elapsedMs(args.now, started);

  // Build the downstream response first: status codes that forbid a body
  // (204/205) must not make response construction throw after we record `ok`.
  const noBodyStatus = upstream.status === 204 || upstream.status === 205;
  const downstream = new Response(noBodyStatus ? null : text, {
    status: upstream.status,
    headers: relayHeaders(upstream),
  });

  const usage = parsed ? extractUsage(parsed) : null;
  if (usage) {
    const cost =
      location === "local"
        ? { costMicroUsd: 0, costSource: "local" as const }
        : hostedCost(
            pricing,
            provider.id,
            model,
            {
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              costUsd: usage.costUsd,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
            },
            pricingCtx,
          );
    warnIfUnpriced(logger, provider.id, model, cost.costSource);
    record({
      outcome: "ok",
      status: upstream.status,
      tokensIn: usage.promptTokens,
      tokensOut: usage.completionTokens,
      tokensCacheRead: usage.cacheReadTokens,
      tokensCacheWrite: usage.cacheWriteTokens,
      usageSource: "provider",
      costMicroUsd: cost.costMicroUsd,
      localCostMicroUsd: location === "local" ? localCostMicroUsd(pricing, latencyMs) : 0,
      costSource: cost.costSource,
      latencyMs,
      ttfbMs,
    });
  } else {
    const tokensIn = estimateTokensFromBytes(args.requestBytes);
    const tokensOut = estimateTokensFromBytes(Buffer.byteLength(text));
    const cost =
      location === "hosted"
        ? hostedCost(
            pricing,
            provider.id,
            model,
            {
              promptTokens: tokensIn,
              completionTokens: tokensOut,
            },
            pricingCtx,
          )
        : { costMicroUsd: 0, costSource: "local" as const };
    warnIfUnpriced(logger, provider.id, model, cost.costSource);
    record({
      outcome: "ok",
      status: upstream.status,
      tokensIn,
      tokensOut,
      usageSource: "estimated",
      costMicroUsd: cost.costMicroUsd,
      localCostMicroUsd: location === "local" ? localCostMicroUsd(pricing, latencyMs) : 0,
      costSource: cost.costSource,
      latencyMs,
      ttfbMs,
    });
  }

  return downstream;
}

async function readResponseText(
  response: Response,
  signal: AbortSignal,
): Promise<{ ok: boolean; text: string; bytesRead: number }> {
  const body = response.body;
  if (!body) return { ok: !signal.aborted, text: "", bytesRead: 0 };
  if (signal.aborted) {
    void body.cancel().catch(() => {});
    return { ok: false, text: "", bytesRead: 0 };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return { ok: false, text: "", bytesRead };
      if (done) break;
      if (!value) continue;
      bytesRead += value.byteLength;
      chunks.push(value);
    }
    return { ok: true, text: Buffer.concat(chunks).toString("utf8"), bytesRead };
  } catch {
    return { ok: false, text: "", bytesRead };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function extractUsage(parsed: Record<string, unknown>): {
  promptTokens: number;
  completionTokens: number;
  costUsd?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
} | null {
  const usage = parsed.usage;
  if (!isRecord(usage)) return null;
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;
  if (
    typeof promptTokens !== "number" ||
    !Number.isSafeInteger(promptTokens) ||
    promptTokens < 0 ||
    typeof completionTokens !== "number" ||
    !Number.isSafeInteger(completionTokens) ||
    completionTokens < 0
  )
    return null;
  const cache = parseCacheTokens(usage);
  const out: {
    promptTokens: number;
    completionTokens: number;
    costUsd?: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  } = {
    promptTokens,
    completionTokens,
    cacheReadTokens: cache.cacheReadTokens,
    cacheWriteTokens: cache.cacheWriteTokens,
  };
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) out.costUsd = usage.cost;
  return out;
}

function streamHeaders(upstream: Response): Headers {
  const headers = relayHeaders(upstream);
  headers.set("content-type", "text/event-stream");
  headers.set("cache-control", "no-cache");
  headers.set("connection", "keep-alive");
  return headers;
}

function relayHeaders(upstream: Response): Headers {
  const headers = new Headers();
  const type = upstream.headers.get("content-type");
  if (type) headers.set("content-type", type);
  return headers;
}

async function readBoundedText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (!body) return "";
  if (signal.aborted) {
    await body.cancel().catch(() => {});
    return null;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return null;
      if (done) break;
      if (!value) continue;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function isJsonContentType(contentType: string): boolean {
  const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return media === "" || media === "application/json" || media.endsWith("+json");
}

/** Explicit allowlists of standard OpenAI error identifiers safe to relay. */
const ALLOWED_UPSTREAM_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "rate_limit_error",
  "insufficient_quota",
  "server_error",
  "api_error",
  "tokens",
  "requests",
]);

const ALLOWED_UPSTREAM_ERROR_CODES = new Set([
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "model_not_found",
  "context_length_exceeded",
  "max_tokens_exceeded",
  "content_filter",
  "invalid_request_error",
  "invalid_value",
  "missing_required_parameter",
  "unsupported_parameter",
  "unsupported_value",
  "string_above_max_length",
  "json_invalid",
  "server_error",
  "engine_overloaded",
  "service_unavailable",
]);

/**
 * Sanitized OpenAI-shaped error for a non-2xx upstream response. The message is
 * always proxy-generated; only allowlisted `type`/`code` identifiers are
 * relayed, so secrets or arbitrary upstream strings can never leak.
 */
function safeUpstreamErrorResponse(
  status: number,
  parsed: Record<string, unknown> | null,
): Response {
  let type = "api_error";
  let code: string | null = null;
  const err = parsed && isRecord(parsed.error) ? parsed.error : null;
  if (err) {
    if (typeof err.type === "string" && ALLOWED_UPSTREAM_ERROR_TYPES.has(err.type)) {
      type = err.type;
    }
    if (typeof err.code === "string" && ALLOWED_UPSTREAM_ERROR_CODES.has(err.code)) {
      code = err.code;
    }
  }
  return Response.json(
    { error: { message: "Upstream provider returned an error.", type, code } },
    { status },
  );
}

function warnIfUnpriced(
  logger: Logger,
  providerId: string,
  model: string,
  costSource: string,
): void {
  if (costSource !== "unpriced") return;
  const key = `${providerId}/${model}`;
  if (warnedUnpriced.has(key)) return;
  warnedUnpriced.add(key);
  logger.warn(
    { provider: providerId, model },
    "proxy: hosted model has no price (recorded unpriced)",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True for a redirect status or an opaque redirect response (manual mode). */
function isRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function safeMessage(err: unknown): string {
  if (err instanceof Error && err.name === "TimeoutError") return "Upstream provider timed out.";
  return "Upstream provider request failed.";
}
