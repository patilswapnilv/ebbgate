import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  rawProxyConfig,
  recordingFetch,
} from "./helpers.js";

function configWithOllamaPrice() {
  const raw = rawProxyConfig();
  raw.pricing = { models: { "ollama/llama3.2": { inputPerMTok: 1, outputPerMTok: 1 } } };
  return parseConfig(raw);
}

function sseStatus(status: number): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"error":"nope"}\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

describe("proxy: local cost accounting and streaming outcome", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("records a local model priced in the table as cost 0 / source local", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ choices: [{ index: 0 }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    );
    const proxy = makeProxy({ fetch: net.fn, config: configWithOllamaPrice() });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ model: "llama3.2" }));
    expect(res.status).toBe(200);

    const row = proxy.db
      .prepare("SELECT cost_micro_usd, cost_source, location FROM proxy_requests")
      .get() as { cost_micro_usd: number; cost_source: string; location: string };
    expect(row.location).toBe("local");
    expect(row.cost_micro_usd).toBe(0);
    expect(row.cost_source).toBe("local");

    const actual = proxy.db
      .prepare("SELECT cost_micro_usd FROM spend_ledger WHERE kind = 'actual'")
      .get() as { cost_micro_usd: number };
    expect(actual.cost_micro_usd).toBe(0);
  });

  it("records a streaming upstream 500 as upstream_error", async () => {
    const net = recordingFetch(() => sseStatus(500));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ stream: true }));
    expect(res.status).toBe(500);
    await res.text().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));

    const row = proxy.db.prepare("SELECT outcome, status FROM proxy_requests").get() as {
      outcome: string;
      status: number;
    };
    expect(row.status).toBe(500);
    expect(row.outcome).toBe("upstream_error");
  });
});
