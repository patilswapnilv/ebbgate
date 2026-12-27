import { afterEach, describe, expect, it } from "vitest";
import { callChat, chatBody, makeProxy, recordingFetch } from "./helpers.js";

function sseResponse(
  frames: string[],
  opts: { splitEvery?: number; holdOpen?: boolean } = {},
): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < frames.length) {
        const frame = frames[i++] ?? "";
        if (opts.splitEvery) {
          for (let p = 0; p < frame.length; p += opts.splitEvery) {
            controller.enqueue(encoder.encode(frame.slice(p, p + opts.splitEvery)));
          }
        } else {
          controller.enqueue(encoder.encode(frame));
        }
        return;
      }
      if (opts.holdOpen) return;
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const CONTENT =
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"delta":{"content":"hi"}}]}\n\n';
const USAGE_ONLY =
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n';
const DONE = "data: [DONE]\n\n";

async function collect(res: Response): Promise<string> {
  return res.text();
}

describe("proxy: streaming chat completions", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("injects stream_options.include_usage upstream and captures usage", async () => {
    const net = recordingFetch(() => sseResponse([CONTENT, USAGE_ONLY, DONE]));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ stream: true }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await collect(res);
    await new Promise((r) => setTimeout(r, 10));

    const sent = net.sent[0]?.body as {
      stream: boolean;
      stream_options?: { include_usage?: boolean };
    };
    expect(sent.stream).toBe(true);
    expect(sent.stream_options?.include_usage).toBe(true);

    const rows = proxy.db
      .prepare("SELECT tokens_in, tokens_out, usage_source, outcome FROM proxy_requests")
      .all() as Array<{
      tokens_in: number;
      tokens_out: number;
      usage_source: string;
      outcome: string;
    }>;
    expect(rows[0]?.tokens_in).toBe(7);
    expect(rows[0]?.tokens_out).toBe(3);
    expect(rows[0]?.usage_source).toBe("provider");
    expect(rows[0]?.outcome).toBe("ok");
  });

  it("strips the usage-only chunk when the client did not ask for usage", async () => {
    const net = recordingFetch(() => sseResponse([CONTENT, USAGE_ONLY, DONE]));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const text = await collect(await callChat(proxy, chatBody({ stream: true })));
    expect(text).toContain("hi");
    expect(text).not.toContain('"usage"');
    expect(text).toContain("[DONE]");
  });

  it("keeps the usage-only chunk when the client asked for usage", async () => {
    const net = recordingFetch(() => sseResponse([CONTENT, USAGE_ONLY, DONE]));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const text = await collect(
      await callChat(proxy, chatBody({ stream: true, stream_options: { include_usage: true } })),
    );
    expect(text).toContain('"usage"');
    expect(text).toContain('"prompt_tokens":7');
  });

  it("handles SSE lines split across chunks", async () => {
    const net = recordingFetch(() => sseResponse([CONTENT, USAGE_ONLY, DONE], { splitEvery: 7 }));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const text = await collect(await callChat(proxy, chatBody({ stream: true })));
    expect(text).toContain("hi");
    await new Promise((r) => setTimeout(r, 10));
    const rows = proxy.db.prepare("SELECT tokens_in FROM proxy_requests").all() as Array<{
      tokens_in: number;
    }>;
    expect(rows[0]?.tokens_in).toBe(7);
  });

  it("records client_abort when the client disconnects", async () => {
    const net = recordingFetch(() => sseResponse([CONTENT], { holdOpen: true }));
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ stream: true }));
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    await reader?.cancel();
    await new Promise((r) => setTimeout(r, 20));
    const rows = proxy.db.prepare("SELECT outcome FROM proxy_requests").all() as Array<{
      outcome: string;
    }>;
    expect(rows[0]?.outcome).toBe("client_abort");
  });
});
