/**
 * Regression tests for propagating client disconnects before upstream headers
 * arrive, during key resolution, and during non-streaming JSON body reads
 * (PR #130 comment 4982118299).
 */

import { createServer } from "node:http";
import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import type { KeyResolver } from "../../src/proxy/keys.js";
import { startProxy } from "../../src/proxy/server.js";
import {
  CLIENT_TOKEN,
  chatBody,
  jsonUpstream,
  makeProxy,
  rawProxyConfig,
  recordingFetch,
} from "./helpers.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") return reject(new Error("no port"));
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function orphanedReservations(db: ReturnType<typeof openDb>): string[] {
  const rows = db
    .prepare(
      `SELECT run_id FROM spend_ledger WHERE kind='estimated' AND run_id LIKE 'proxy:%'
       EXCEPT SELECT run_id FROM spend_ledger WHERE kind='actual'`,
    )
    .all() as Array<{ run_id: string }>;
  return rows.map((r) => r.run_id);
}

describe("proxy: client disconnect propagation", () => {
  const closers: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  for (const stream of [false, true]) {
    it(`aborts upstream and records client_abort when an HTTP client disconnects before ${stream ? "SSE" : "JSON"} headers`, async () => {
      const port = await freePort();
      const raw = rawProxyConfig();
      (raw.proxy as Record<string, unknown>).port = port;
      const config = parseConfig(raw);
      const db = openDb(":memory:");

      let upstreamStarted = false;
      let upstreamAborted = false;
      const hangingFetch: typeof fetch = (_input, init) => {
        upstreamStarted = true;
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = (): void => {
            upstreamAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      };

      const started = await startProxy({
        config,
        db,
        logger: createLogger("silent"),
        fetch: hangingFetch,
      });
      closers.push(async () => {
        started.server.closeAllConnections();
        await new Promise<void>((r) => started.server.close(() => r()));
        db.close();
      });

      const clientAbort = new AbortController();
      const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(chatBody({ stream })),
        signal: clientAbort.signal,
      }).catch(() => null);

      await waitFor(() => upstreamStarted);
      clientAbort.abort();
      await pending;
      await waitFor(() => upstreamAborted && started.handle.aborts.size === 0);

      expect(upstreamAborted).toBe(true);
      expect(orphanedReservations(db)).toHaveLength(0);
      const rows = db
        .prepare("SELECT outcome, status, tokens_in, cost_micro_usd FROM proxy_requests")
        .all() as Array<{
        outcome: string;
        status: number;
        tokens_in: number;
        cost_micro_usd: number;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        outcome: "client_abort",
        status: 499,
        tokens_in: 0,
        cost_micro_usd: 0,
      });
    });
  }

  it("checks for an aborted signal after key resolution and does not call upstream", async () => {
    let releaseKey: (key: string | null) => void = () => {};
    const keyResolver: KeyResolver = {
      resolve: () =>
        new Promise<string | null>((resolve) => {
          releaseKey = resolve;
        }),
      clearCache: () => {},
    };
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn, keyResolver });
    closers.push(() => proxy.db.close());

    const clientAbort = new AbortController();
    const pending = proxy.app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody()),
      signal: clientAbort.signal,
    });

    await new Promise((r) => setTimeout(r, 15));
    clientAbort.abort();
    releaseKey("sk-late-key");
    await pending;

    expect(net.sent).toHaveLength(0);
    expect(proxy.handle.aborts.size).toBe(0);
    expect(orphanedReservations(proxy.db)).toHaveLength(0);
    const rows = proxy.db
      .prepare("SELECT outcome, status, cost_micro_usd FROM proxy_requests")
      .all() as Array<{ outcome: string; status: number; cost_micro_usd: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ outcome: "client_abort", status: 499, cost_micro_usd: 0 });
  });

  it("classifies a client disconnect during a JSON response body read as client_abort", async () => {
    const encoder = new TextEncoder();
    let streamStarted = false;
    let streamCancelled = false;
    const slowJsonFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamStarted = true;
            controller.enqueue(encoder.encode('{"id":"c1","choices":['));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const proxy = makeProxy({ fetch: slowJsonFetch });
    closers.push(() => proxy.db.close());

    const clientAbort = new AbortController();
    const pending = proxy.app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody()),
      signal: clientAbort.signal,
    });

    await waitFor(() => streamStarted);
    clientAbort.abort();
    await pending;

    expect(streamCancelled).toBe(true);
    expect(proxy.handle.aborts.size).toBe(0);
    expect(orphanedReservations(proxy.db)).toHaveLength(0);
    const rows = proxy.db
      .prepare("SELECT outcome, status, tokens_in, usage_source FROM proxy_requests")
      .all() as Array<{
      outcome: string;
      status: number;
      tokens_in: number;
      usage_source: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("client_abort");
    expect(rows[0]?.status).toBe(499);
    expect(rows[0]?.tokens_in).toBeGreaterThan(0);
    expect(rows[0]?.usage_source).toBe("estimated");
  });

  it("detaches the request abort listener when the request settles", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const clientAbort = new AbortController();
    const req = new Request("http://127.0.0.1:8791/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody()),
      signal: clientAbort.signal,
    });

    let added = 0;
    let removed = 0;
    const origAdd = req.signal.addEventListener.bind(req.signal);
    const origRemove = req.signal.removeEventListener.bind(req.signal);
    req.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      if (args[0] === "abort") added += 1;
      return origAdd(...args);
    }) as AbortSignal["addEventListener"];
    req.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      if (args[0] === "abort") removed += 1;
      return origRemove(...args);
    }) as AbortSignal["removeEventListener"];

    const res = await proxy.app.fetch(req);
    expect(res.status).toBe(200);
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });
});
