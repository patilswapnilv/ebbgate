/**
 * Regression tests for PR #130 review fixes that are not covered by the
 * existing proxy suites: SSE frame classification, refusal byte counting and
 * the tier-specific provider-denial message.
 */

import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { tapUsageStream } from "../../src/proxy/stream-usage.js";
import { callChat, chatBody, makeProxy, rawProxyConfig } from "./helpers.js";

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
