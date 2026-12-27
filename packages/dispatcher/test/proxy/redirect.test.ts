import { createServer, type Server } from "node:http";
import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { callChat, makeProxy, rawProxyConfig } from "./helpers.js";

const PRIVATE_TOKEN = "client-token-private-00001";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

describe("proxy: upstream redirects", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("does not follow an upstream redirect and settles the reservation", async () => {
    let targetHits = 0;
    let targetBody = "";
    const target = createServer((req, res) => {
      targetHits++;
      req.on("data", (c) => {
        targetBody += c;
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const targetPort = await listen(target);
    closers.push(() => target.close());

    const redirector = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        res.writeHead(307, {
          location: `http://127.0.0.1:${targetPort}/v1/chat/completions`,
        });
        res.end();
      });
    });
    const redirectorPort = await listen(redirector);
    closers.push(() => redirector.close());

    const raw = rawProxyConfig();
    raw.providers = {
      local: {
        kind: "openai-compat",
        baseUrl: `http://127.0.0.1:${redirectorPort}/v1`,
        models: ["m"],
      },
    };
    raw.proxy = {
      enabled: true,
      port: 8791,
      defaultTier: "private",
      requireClientToken: false,
      clients: [{ token: PRIVATE_TOKEN, project: "secret", tier: "private" }],
      projects: { secret: { tier: "private" } },
      routes: { m: { provider: "local", model: "m" } },
    };
    const proxy = makeProxy({ config: parseConfig(raw) });
    closers.push(() => proxy.db.close());

    const res = await callChat(
      proxy,
      { model: "m", messages: [{ role: "user", content: "private text" }] },
      { authorization: `Bearer ${PRIVATE_TOKEN}` },
    );
    expect(res.status).toBe(502);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ebbgate_upstream_error");

    // The redirect target is never contacted with the private body.
    expect(targetHits).toBe(0);
    expect(targetBody).toBe("");

    // The reservation is settled: no estimated row is left without an actual row.
    const orphans = proxy.db
      .prepare(
        `SELECT run_id FROM spend_ledger WHERE kind='estimated' AND run_id LIKE 'proxy:%'
         EXCEPT SELECT run_id FROM spend_ledger WHERE kind='actual'`,
      )
      .all();
    expect(orphans).toHaveLength(0);
  });
});
