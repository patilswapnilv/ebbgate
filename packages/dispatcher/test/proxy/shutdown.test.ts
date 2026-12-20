/**
 * Regression tests for aborting and settling in-flight proxy requests before
 * SQLite closes during dispatcher shutdown (PR #130 comment 4982118488).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import { startDispatcher } from "../../src/start.js";
import { CLIENT_TOKEN, chatBody, OPENAI_KEY } from "./helpers.js";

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

describe("proxy: graceful shutdown settles in-flight requests before closing SQLite", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function startFixture(upstreamHandler: RequestListener) {
    const upstream: Server = createServer(upstreamHandler);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const dispatcherPort = await freePort();
    const proxyPort = await freePort();
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-proxy-shutdown-"));
    const dbPath = join(dir, "ebbgate.db");
    const configPath = join(dir, "ebbgate.yaml");

    writeFileSync(
      configPath,
      JSON.stringify({
        server: { port: dispatcherPort, publicUrl: `http://127.0.0.1:${dispatcherPort}` },
        nodes: { mini: { runner: "http://mini.invalid:8787", token: "mini-token-0123456789ab" } },
        paperclip: {
          apiUrl: "http://paperclip.invalid:3100",
          sharedSecret: "shared-secret-0123456789ab",
        },
        agents: { agent_ops: { tier: "internal" } },
        policies: [{ default: { available: "local", busy: "local", offline: "defer" } }],
        queue: { shutdownGraceSeconds: 0 },
        providers: {
          openai: {
            kind: "openai",
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            apiKey: OPENAI_KEY,
            location: "hosted",
            models: ["gpt-4o-mini"],
          },
        },
        proxy: {
          enabled: true,
          port: proxyPort,
          clients: [{ token: CLIENT_TOKEN, project: "agentbar", tier: "internal" }],
          projects: { agentbar: { tier: "internal" } },
          routes: { "gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini" } },
        },
        pricing: {
          models: { "openai/gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
        },
      }),
    );

    const dispatcher = await startDispatcher(
      {
        EBBGATE_CONFIG: configPath,
        EBBGATE_DB: dbPath,
        LOG_LEVEL: "silent",
      },
      { logDestination: { write: () => {} } },
    );

    cleanups.push(async () => {
      await dispatcher.shutdown();
      upstream.closeAllConnections();
      await new Promise<void>((r) => upstream.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    return { dispatcher, proxyPort, dbPath, upstream };
  }

  for (const stream of [false, true]) {
    it(`aborts and settles an in-flight ${stream ? "SSE" : "JSON"} request waiting for headers before db.close()`, async () => {
      let upstreamReceived = false;
      let upstreamClosed = false;
      const { dispatcher, proxyPort, dbPath } = await startFixture((req, res) => {
        upstreamReceived = true;
        req.on("close", () => {
          upstreamClosed = true;
        });
        res.on("close", () => {
          upstreamClosed = true;
        });
        // Hold open indefinitely without sending headers.
      });

      const pending = fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(chatBody({ stream })),
      }).catch(() => null);

      await waitFor(() => upstreamReceived);
      await dispatcher.shutdown();
      await pending;
      await waitFor(() => upstreamClosed);

      const reopened = openDb(dbPath);
      cleanups.push(() => reopened.close());
      expect(orphanedReservations(reopened)).toHaveLength(0);
      const rows = reopened.prepare("SELECT outcome, status FROM proxy_requests").all() as Array<{
        outcome: string;
        status: number;
      }>;
      expect(rows).toEqual([{ outcome: "client_abort", status: 499 }]);
    });
  }

  it("aborts and settles an open SSE stream before db.close()", async () => {
    let headersSent = false;
    const { dispatcher, proxyPort, dbPath } = await startFixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"id":"c1","choices":[{"delta":{"content":"hi"}}]}\n\n');
      headersSent = true;
      // Hold stream open until shutdown aborts it.
    });

    const responsePromise = fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody({ stream: true })),
    });

    await waitFor(() => headersSent);
    const res = await responsePromise;
    const reader = res.body?.getReader();
    await reader?.read();

    await dispatcher.shutdown();
    await reader?.cancel().catch(() => {});

    const reopened = openDb(dbPath);
    cleanups.push(() => reopened.close());
    expect(orphanedReservations(reopened)).toHaveLength(0);
    const rows = reopened
      .prepare("SELECT outcome, status, tokens_in FROM proxy_requests")
      .all() as Array<{ outcome: string; status: number; tokens_in: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("client_abort");
    expect(rows[0]?.status).toBe(499);
    expect(rows[0]?.tokens_in).toBeGreaterThan(0);
  });
});
