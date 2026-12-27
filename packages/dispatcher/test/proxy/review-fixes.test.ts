/**
 * Regression tests for PR #130 review fixes that are not covered by the
 * existing proxy suites: SSE frame classification, refusal byte counting and
 * the tier-specific provider-denial message.
 */

import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_ERROR_BODY_BYTES } from "../../src/proxy/forward.js";
import { MAX_SSE_LINE_BYTES, tapUsageStream } from "../../src/proxy/stream-usage.js";
import {
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  OPENAI_KEY,
  rawProxyConfig,
  recordingFetch,
} from "./helpers.js";

function streamOf(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(encoder.encode(frames[i++] ?? ""));
        return;
      }
      controller.close();
    },
  });
}

async function drained(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
}

describe("stream-usage: frame classification", () => {
  it("keeps a choice-empty frame whose usage is null", async () => {
    const frame = 'data: {"id":"c","choices":[],"usage":null,"note":"keep"}\n\n';
    const tap = tapUsageStream(streamOf([frame]), false);
    const text = await drained(tap.stream);
    expect(text).toContain('"note":"keep"');
    await tap.usage;
  });

  it("still strips a choice-empty frame that carries real usage", async () => {
    const frame =
      'data: {"id":"c","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n';
    const tap = tapUsageStream(streamOf([frame]), false);
    const text = await drained(tap.stream);
    expect(text).not.toContain("prompt_tokens");
    await tap.usage;
  });

  it("counts refusal deltas in the fallback byte estimate", async () => {
    const frame = 'data: {"id":"c","choices":[{"delta":{"refusal":"I cannot"}}]}\n\n';
    const tap = tapUsageStream(streamOf([frame]), false);
    await drained(tap.stream);
    await tap.usage;
    expect(tap.byteLength()).toBe(Buffer.byteLength("I cannot"));
  });

  it("fails the tap when a single SSE line exceeds the maximum length", async () => {
    const huge = `data: ${"a".repeat(MAX_SSE_LINE_BYTES + 1)}`;
    const tap = tapUsageStream(streamOf([huge]), false);
    await expect(drained(tap.stream)).rejects.toThrow();
  });

  it("fails the tap when a complete newline-terminated SSE line exceeds the maximum length", async () => {
    const huge = `data: ${"a".repeat(MAX_SSE_LINE_BYTES + 1)}\n`;
    const tap = tapUsageStream(streamOf([huge]), false);
    await expect(drained(tap.stream)).rejects.toThrow();
  });
});

describe("proxy: provider denial message by tier", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("uses a provider-tier message for a non-private caller denied a public-only provider", async () => {
    const raw = rawProxyConfig();
    (raw.providers as Record<string, unknown>).pubonly = {
      kind: "openai",
      apiKey: "sk-pub-only-000000000000",
      location: "hosted",
      allowedFor: ["public"],
      models: ["pub-model"],
    };
    const proxy = raw.proxy as Record<string, unknown>;
    proxy.routes = { "pub-model": { provider: "pubonly", model: "pub-model" } };
    delete proxy.localFallbackModel;
    const config = parseConfig(raw);
    const test = makeProxy({ fetch: fetch, config });
    closers.push(() => test.db.close());
    const res = await callChat(test, chatBody({ model: "pub-model" }));
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { message: string; code: string } };
    expect(json.error.code).toBe("ebbgate_provider_not_allowed");
    expect(json.error.message).not.toMatch(/private/);
  });
});

describe("proxy: outbound completion limit matches the reservation", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  function upstreamBody(net: ReturnType<typeof recordingFetch>): Record<string, unknown> {
    return net.sent[0]?.body as Record<string, unknown>;
  }

  it("uses max_completion_tokens for OpenAI models (including o-series) when both fields are omitted", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const raw = rawProxyConfig();
    ((raw.providers as Record<string, unknown>).openai as { models: string[] }).models.push(
      "o3-mini",
    );
    const proxy = makeProxy({ fetch: net.fn, config: parseConfig(raw) });
    closers.push(() => proxy.db.close());

    await callChat(proxy, chatBody({ model: "openai/o3-mini" }));
    const o3Body = net.sent[0]?.body as Record<string, unknown>;
    expect(o3Body.max_completion_tokens).toBe(1024);
    expect(o3Body.max_tokens).toBeUndefined();

    const reservation = proxy.db
      .prepare("SELECT tokens_out FROM spend_ledger WHERE kind = 'estimated'")
      .get() as { tokens_out: number };
    expect(reservation.tokens_out).toBe(1024);

    await callChat(proxy, chatBody());
    const gptBody = net.sent[1]?.body as Record<string, unknown>;
    expect(gptBody.max_completion_tokens).toBe(1024);
    expect(gptBody.max_tokens).toBeUndefined();
  });

  it("uses max_tokens for non-OpenAI providers when both fields are omitted", async () => {
    const net = recordingFetch(() => jsonUpstream({ choices: [{ index: 0 }] }));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    await callChat(proxy, chatBody({ model: "llama3.2" }));
    const body = upstreamBody(net);
    expect(body.max_tokens).toBe(1024);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it("preserves caller-supplied max_tokens when max_completion_tokens is absent", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    await callChat(proxy, chatBody({ max_tokens: 256 }));
    const body = upstreamBody(net);
    expect(body.max_tokens).toBe(256);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it("sends a clamped limit and keeps max_completion_tokens precedence", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    await callChat(proxy, chatBody({ max_completion_tokens: 5_000_000, max_tokens: 12 }));
    const body = upstreamBody(net);
    expect(body.max_completion_tokens).toBe(1_000_000);
    expect(body.max_tokens).toBe(12);
  });
});

describe("proxy: cancellation and upstream errors", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  function sse(body: string, status = 200): Response {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      }),
      { status, headers: { "content-type": "text/event-stream" } },
    );
  }

  it("settles captured usage when a stream is cancelled", async () => {
    const encoder = new TextEncoder();
    const frames = [
      'data: {"id":"c","choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"id":"c","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n',
    ];
    const net = recordingFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(frames.join("")));
              /* keep open */
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ stream: true }));
    const reader = res.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await new Promise((r) => setTimeout(r, 20));
    const rows = proxy.db
      .prepare("SELECT outcome, status, tokens_in, tokens_out FROM proxy_requests")
      .all() as Array<{ outcome: string; status: number; tokens_in: number; tokens_out: number }>;
    expect(rows[0]?.outcome).toBe("client_abort");
    expect(rows[0]?.status).toBe(499);
    expect(rows[0]?.tokens_in).toBe(7);
    expect(rows[0]?.tokens_out).toBe(3);
  });

  it("never leaks a provider key in a non-2xx SSE error body", async () => {
    const secret = "sk-should-not-leak-supersecret";
    const net = recordingFetch(() =>
      sse(
        `data: {"error":{"message":"bad key ${secret}","type":"invalid_request_error","code":"invalid_api_key"}}\n\n`,
        400,
      ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ stream: true }));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(secret);
  });

  it("settles client aborts after SSE headers but before any content delta at estimated prompt cost", async () => {
    const net = recordingFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              /* 200 headers sent, no content deltas yet */
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const raw = rawProxyConfig();
    raw.pricing = {
      models: { "openai/gpt-4o-mini": { inputPerMTok: 1000, outputPerMTok: 1000 } },
    };
    const proxy = makeProxy({ fetch: net.fn, config: parseConfig(raw) });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ stream: true }));
    expect(res.status).toBe(200);
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, 20));

    const rows = proxy.db
      .prepare(
        "SELECT outcome, status, tokens_in, tokens_out, usage_source, cost_micro_usd FROM proxy_requests",
      )
      .all() as Array<{
      outcome: string;
      status: number;
      tokens_in: number;
      tokens_out: number;
      usage_source: string;
      cost_micro_usd: number;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("client_abort");
    expect(rows[0]?.status).toBe(499);
    expect(rows[0]?.tokens_in).toBeGreaterThan(0);
    expect(rows[0]?.tokens_out).toBe(0);
    expect(rows[0]?.usage_source).toBe("estimated");
    expect(rows[0]?.cost_micro_usd).toBeGreaterThan(0);

    const actual = proxy.db
      .prepare("SELECT cost_micro_usd FROM spend_ledger WHERE kind = 'actual'")
      .get() as { cost_micro_usd: number };
    expect(actual.cost_micro_usd).toBe(rows[0]?.cost_micro_usd);
  });

  it("relays allowlisted type/code from a non-stream JSON error", async () => {
    const secret = "sk-should-not-leak-supersecret";
    const net = recordingFetch(() =>
      jsonUpstream(
        {
          error: {
            message: `bad key ${secret}`,
            type: "invalid_request_error",
            code: "context_length_exceeded",
          },
        },
        400,
      ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(secret);
    const json = JSON.parse(text) as { error: { type: string; code: string | null } };
    expect(json.error.type).toBe("invalid_request_error");
    expect(json.error.code).toBe("context_length_exceeded");
  });

  it("never echoes secrets or unknown identifiers placed in upstream error.type or error.code", async () => {
    const net = recordingFetch(() =>
      jsonUpstream(
        {
          error: {
            message: `invalid ${OPENAI_KEY}`,
            type: OPENAI_KEY,
            code: OPENAI_KEY,
          },
        },
        401,
      ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(OPENAI_KEY);
    const json = JSON.parse(text) as { error: { type: string; code: string | null } };
    expect(json.error.type).toBe("api_error");
    expect(json.error.code).toBeNull();
  });

  it("cancels an open non-2xx SSE error body immediately without waiting for EOF", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    const net = recordingFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"error":{"message":"still open"}}\n\n'));
              /* intentionally never closes */
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 503, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ stream: true }));
    expect(res.status).toBe(503);
    expect(cancelled).toBe(true);
    const json = (await res.json()) as { error: { type: string; code: string | null } };
    expect(json.error.type).toBe("api_error");
    expect(json.error.code).toBeNull();

    const rows = proxy.db.prepare("SELECT outcome, status FROM proxy_requests").all() as Array<{
      outcome: string;
      status: number;
    }>;
    expect(rows).toEqual([{ outcome: "upstream_error", status: 503 }]);
  });

  it("bounds non-2xx JSON error body reads and cancels oversized streams", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let pulled = 0;
    const net = recordingFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(encoder.encode("x".repeat(4096)));
              /* keeps sending until cancelled */
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 502, headers: { "content-type": "application/json" } },
        ),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(502);
    expect(cancelled).toBe(true);
    expect(pulled * 4096).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 8192);
    const json = (await res.json()) as { error: { type: string; code: string | null } };
    expect(json.error.type).toBe("api_error");
    expect(json.error.code).toBeNull();

    const rows = proxy.db.prepare("SELECT outcome, status FROM proxy_requests").all() as Array<{
      outcome: string;
      status: number;
    }>;
    expect(rows).toEqual([{ outcome: "upstream_error", status: 502 }]);
  });

  it("rejects an unpriced hosted model when a budget cap applies", async () => {
    const raw = rawProxyConfig();
    delete (raw as Record<string, unknown>).pricing;
    (raw as Record<string, unknown>).budgets = { dailyUsd: 1 };
    // A model the bundled snapshot does not price, so the unpriced block applies.
    const routes = (raw.proxy as Record<string, unknown>).routes as Record<string, unknown>;
    routes.mystery = { provider: "openai", model: "mystery-model" };
    const config = parseConfig(raw);
    const proxy = makeProxy({ fetch: fetch, config });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ model: "mystery" }));
    expect(res.status).toBe(429);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ebbgate_budget_exceeded");
  });
});
