import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_TOKEN,
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  OPENAI_KEY,
  recordingFetch,
} from "./helpers.js";

describe("proxy: non-streaming chat completions", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("forwards JSON and records provider usage and cost", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices: unknown[] };
    expect(json.choices).toHaveLength(1);

    expect(net.sent).toHaveLength(1);
    expect(net.sent[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(net.sent[0]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    // The client token is never forwarded upstream.
    expect(JSON.stringify(net.sent[0]?.headers)).not.toContain(CLIENT_TOKEN);
    const sentBody = net.sent[0]?.body as { model?: string } | undefined;
    expect(sentBody?.model).toBe("gpt-4o-mini");

    const rows = proxy.db.prepare("SELECT * FROM proxy_requests").all() as Array<{
      outcome: string;
      tokens_in: number;
      tokens_out: number;
      usage_source: string;
      cost_source: string;
      cost_micro_usd: number;
      location: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("ok");
    expect(rows[0]?.tokens_in).toBe(10);
    expect(rows[0]?.tokens_out).toBe(5);
    expect(rows[0]?.usage_source).toBe("provider");
    expect(rows[0]?.cost_source).toBe("table");
    expect(rows[0]?.location).toBe("hosted");
    // 10 * 0.15 + 5 * 0.6 per 1M tokens = 4.5e-6 USD = 4.5 micro rounded to 5.
    expect(rows[0]?.cost_micro_usd).toBe(5);
  });

  it("rejects non-object bodies and missing model/messages with an OpenAI error", async () => {
    const proxy = makeProxy({ fetch: recordingFetch().fn });
    closers.push(() => proxy.db.close());
    for (const body of ["null", "[]", "42", "not-json"]) {
      const res = await proxy.app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { type: string } };
      expect(json.error.type).toBe("invalid_request_error");
    }
    expect((await callChat(proxy, { messages: [] })).status).toBe(400);
    expect((await callChat(proxy, { model: "gpt-4o-mini" })).status).toBe(400);
  });

  it("returns model_not_found for an unknown model", async () => {
    const net = recordingFetch();
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ model: "nope/nope" }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("model_not_found");
    expect(net.sent).toHaveLength(0);
  });

  it("relays an upstream error status and body and records it", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ error: { message: "bad", type: "invalid_request_error" } }, 400),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(400);
    const rows = proxy.db.prepare("SELECT outcome FROM proxy_requests").all() as Array<{
      outcome: string;
    }>;
    expect(rows[0]?.outcome).toBe("upstream_error");
  });

  it("estimates usage when a local server omits it", async () => {
    const net = recordingFetch(() => jsonUpstream({ choices: [{ index: 0 }] }));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ model: "llama3.2" }));
    expect(res.status).toBe(200);
    const rows = proxy.db
      .prepare("SELECT usage_source, location, cost_micro_usd FROM proxy_requests")
      .all() as Array<{
      usage_source: string;
      location: string;
      cost_micro_usd: number;
    }>;
    expect(rows[0]?.usage_source).toBe("estimated");
    expect(rows[0]?.location).toBe("local");
    expect(rows[0]?.cost_micro_usd).toBe(0);
  });
});
