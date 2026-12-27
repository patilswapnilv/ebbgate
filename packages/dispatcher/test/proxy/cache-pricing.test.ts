import type { PricingConfig } from "@ebbgate/core";
import { describe, expect, it } from "vitest";
import {
  hostedCost,
  isModelPriced,
  MICRO_USD,
  resolveModelRates,
} from "../../src/proxy/pricing.js";
import {
  BUNDLED_PRICING_UPDATED_AT,
  resolveBundledRates,
} from "../../src/proxy/pricing-bundled.js";
import { cacheAwareUncachedInput, parseCacheTokens } from "../../src/proxy/usage.js";
import {
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  proxyConfig,
  recordingFetch,
} from "./helpers.js";

function pricing(overrides: Partial<PricingConfig> = {}): PricingConfig {
  return {
    models: {},
    unknownModelUsdPerMTok: null,
    useBundledTable: false,
    local: { mode: "zero", usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 },
    ...overrides,
  };
}

describe("proxy: cache token parsing", () => {
  it("reads OpenAI prompt_tokens_details.cached_tokens", () => {
    expect(parseCacheTokens({ prompt_tokens_details: { cached_tokens: 800 } })).toEqual({
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
    });
  });

  it("reads Anthropic-style cache_read_input_tokens / cache_creation_input_tokens", () => {
    expect(
      parseCacheTokens({ cache_read_input_tokens: 500, cache_creation_input_tokens: 250 }),
    ).toEqual({ cacheReadTokens: 500, cacheWriteTokens: 250 });
  });

  it("prefers the most specific cache-read field", () => {
    expect(
      parseCacheTokens({
        prompt_tokens_details: { cached_tokens: 10 },
        cache_read_input_tokens: 20,
        cached_tokens: 30,
      }).cacheReadTokens,
    ).toBe(10);
  });

  it("ignores invalid values and never throws", () => {
    expect(parseCacheTokens(undefined)).toEqual({ cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(parseCacheTokens({ prompt_tokens_details: { cached_tokens: -5 } })).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(parseCacheTokens({ cache_read_input_tokens: 1.5 })).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(parseCacheTokens("nope")).toEqual({ cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it("treats cache tokens as additional when they exceed the prompt count", () => {
    // Included case: prompt includes cache.
    expect(cacheAwareUncachedInput(1000, 800, 100)).toBe(100);
    // Additional case: cache > prompt -> prompt is the uncached part.
    expect(cacheAwareUncachedInput(100, 800, 100)).toBe(100);
  });
});

describe("proxy: cache-aware pricing", () => {
  it("prices cache read/write at their cache rates", () => {
    const p = pricing({
      models: {
        "openai/x": {
          inputPerMTok: 10,
          outputPerMTok: 30,
          cacheReadPerMTok: 1,
          cacheWritePerMTok: 12.5,
        },
      },
    });
    const cost = hostedCost(p, "openai", "x", {
      promptTokens: 1000,
      completionTokens: 500,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
    });
    // 100*10 + 800*1 + 100*12.5 + 500*30 = 18050 micro-USD.
    expect(cost.costSource).toBe("table");
    expect(cost.costMicroUsd).toBe(18050);
  });

  it("falls back to the input rate when cache rates are missing", () => {
    const p = pricing({ models: { "openai/x": { inputPerMTok: 10, outputPerMTok: 0 } } });
    const cost = hostedCost(p, "openai", "x", {
      promptTokens: 1000,
      completionTokens: 0,
      cacheReadTokens: 800,
    });
    // 200*10 + 800*10 = 10000 micro-USD, identical to prompt * input.
    expect(cost.costMicroUsd).toBe(10000);
  });

  it("still prefers provider-reported cost", () => {
    const p = pricing({
      models: { "openai/x": { inputPerMTok: 10, outputPerMTok: 10, cacheReadPerMTok: 1 } },
    });
    const cost = hostedCost(p, "openai", "x", {
      promptTokens: 1000,
      completionTokens: 0,
      cacheReadTokens: 800,
      costUsd: 0.5,
    });
    expect(cost.costSource).toBe("provider");
    expect(cost.costMicroUsd).toBe(0.5 * MICRO_USD);
  });
});

describe("proxy: bundled pricing table", () => {
  const ctx = { kind: "openai" as const };

  it("prices a known model from the bundled snapshot", () => {
    const p = pricing({ useBundledTable: true });
    const resolved = resolveModelRates(p, "openai", "gpt-4o-mini", ctx);
    expect(resolved?.source).toBe("bundled");
    expect(resolved?.rates.inputPerMTok).toBe(0.15);
    expect(resolved?.rates.cacheReadPerMTok).toBe(0.075);
    expect(isModelPriced(p, "openai", "gpt-4o-mini", ctx)).toBe(true);
  });

  it("resolves OpenRouter-style ids by the model id itself", () => {
    const rates = resolveBundledRates("openrouter", "anthropic/claude-sonnet-5.6");
    expect(rates?.inputPerMTok).toBe(2);
    expect(rates?.outputPerMTok).toBe(10);
  });

  it("strips a trailing date suffix and retries", () => {
    expect(resolveBundledRates("openai", "gpt-5.2-2026-01-01")?.inputPerMTok).toBe(1.75);
    expect(resolveBundledRates("openai", "gpt-5.2-20260101")?.inputPerMTok).toBe(1.75);
  });

  it("does not price an unknown model", () => {
    expect(resolveBundledRates("openai", "totally-unknown")).toBeNull();
    expect(
      isModelPriced(pricing({ useBundledTable: true }), "openai", "totally-unknown", ctx),
    ).toBe(false);
  });

  it("lets a user table entry override the bundled snapshot", () => {
    const p = pricing({
      useBundledTable: true,
      models: { "openai/gpt-4o-mini": { inputPerMTok: 99, outputPerMTok: 99 } },
    });
    const resolved = resolveModelRates(p, "openai", "gpt-4o-mini", ctx);
    expect(resolved?.source).toBe("config");
    expect(resolved?.rates.inputPerMTok).toBe(99);
  });

  it("disables the bundled table with useBundledTable: false", () => {
    expect(
      resolveModelRates(pricing({ useBundledTable: false }), "openai", "gpt-4o-mini", ctx),
    ).toBe(null);
  });

  it("snapshot has an updatedAt and non-negative rates", () => {
    expect(typeof BUNDLED_PRICING_UPDATED_AT).toBe("string");
    expect(BUNDLED_PRICING_UPDATED_AT.length).toBeGreaterThan(0);
    const rates = resolveBundledRates("openai", "gpt-4o-mini");
    expect(rates).not.toBeNull();
    expect(rates?.inputPerMTok).toBeGreaterThanOrEqual(0);
    expect(rates?.outputPerMTok).toBeGreaterThanOrEqual(0);
  });
});

describe("proxy: cache tokens stored end to end", () => {
  it("stores cache tokens on proxy_requests and the actual spend row (non-streaming)", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({
        choices: [{ message: { role: "assistant", content: "hi" } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 800 },
          cache_creation_input_tokens: 100,
        },
      }),
    );
    const config = proxyConfig({
      pricing: {
        models: {
          "openai/gpt-4o-mini": {
            inputPerMTok: 10,
            outputPerMTok: 30,
            cacheReadPerMTok: 1,
            cacheWritePerMTok: 12.5,
          },
        },
      },
    });
    const proxy = makeProxy({ fetch: net.fn, config });
    try {
      const res = await callChat(proxy, chatBody());
      expect(res.status).toBe(200);
      // The relayed body is unchanged.
      const relayed = (await res.json()) as { usage: { prompt_tokens: number } };
      expect(relayed.usage.prompt_tokens).toBe(1000);

      const row = proxy.db
        .prepare(
          "SELECT tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_micro_usd FROM proxy_requests",
        )
        .get() as {
        tokens_in: number;
        tokens_out: number;
        tokens_cache_read: number;
        tokens_cache_write: number;
        cost_micro_usd: number;
      };
      expect(row.tokens_in).toBe(1000);
      expect(row.tokens_cache_read).toBe(800);
      expect(row.tokens_cache_write).toBe(100);
      expect(row.cost_micro_usd).toBe(18050);

      const ledger = proxy.db
        .prepare(
          "SELECT tokens_cache_read, tokens_cache_write FROM spend_ledger WHERE kind = 'actual'",
        )
        .get() as { tokens_cache_read: number; tokens_cache_write: number };
      expect(ledger.tokens_cache_read).toBe(800);
      expect(ledger.tokens_cache_write).toBe(100);
    } finally {
      proxy.db.close();
    }
  });

  it("stores cache tokens from a streaming usage chunk", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const net = recordingFetch(
      () =>
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const config = proxyConfig({
      pricing: {
        models: {
          "openai/gpt-4o-mini": { inputPerMTok: 10, outputPerMTok: 30, cacheReadPerMTok: 1 },
        },
      },
    });
    const proxy = makeProxy({ fetch: net.fn, config });
    try {
      const res = await callChat(proxy, chatBody({ stream: true }));
      expect(res.status).toBe(200);
      await res.text();
      await new Promise((r) => setTimeout(r, 20));

      const row = proxy.db
        .prepare("SELECT tokens_cache_read, tokens_cache_write FROM proxy_requests")
        .get() as { tokens_cache_read: number; tokens_cache_write: number };
      expect(row.tokens_cache_read).toBe(900);
      expect(row.tokens_cache_write).toBe(50);
    } finally {
      proxy.db.close();
    }
  });
});
