import { describe, expect, it } from "vitest";
import { isProxyPaused, PROXY_SCOPE_ALL } from "../../src/proxy/state.js";
import {
  CLIENT_TOKEN_B,
  chatPayload,
  controlHarness,
  jsonRequest,
  postChat,
} from "./control-helpers.js";

function hangingJson(): Response {
  return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function hangingSse(): Response {
  return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("proxy control stop/resume", () => {
  it("stop all pauses the proxy and records blocked_paused", async () => {
    const h = controlHarness();
    try {
      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", { body: { scope: "all" } });
      const body = (await stop.json()) as {
        state: string;
        changed: boolean;
        proxy: { paused: boolean };
      };
      expect(body.state).toBe("paused");
      expect(body.changed).toBe(true);
      expect(body.proxy.paused).toBe(true);
      expect(isProxyPaused(h.db, "agentbar")).toEqual({ paused: true, scope: PROXY_SCOPE_ALL });

      const res = await postChat(h, chatPayload());
      expect(res.status).toBe(429);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("ebbgate_proxy_paused");
      const row = h.db.prepare("SELECT outcome FROM proxy_requests").get() as { outcome: string };
      expect(row.outcome).toBe("blocked_paused");
    } finally {
      h.close();
    }
  });

  it("a project stop only pauses that project", async () => {
    const h = controlHarness();
    try {
      await jsonRequest(h, "POST", "/api/proxy/stop", { body: { scope: { project: "agentbar" } } });
      expect(isProxyPaused(h.db, "agentbar").paused).toBe(true);
      expect(isProxyPaused(h.db, "other").paused).toBe(false);
      expect((await postChat(h, chatPayload())).status).toBe(429);
      expect((await postChat(h, chatPayload(), CLIENT_TOKEN_B)).status).toBe(200);
    } finally {
      h.close();
    }
  });

  it("pause state persists and resume clears it", async () => {
    const h = controlHarness();
    try {
      await jsonRequest(h, "POST", "/api/proxy/stop", { body: {} });
      const rows = h.db.prepare("SELECT scope, state FROM proxy_state").all() as Array<{
        scope: string;
        state: string;
      }>;
      expect(rows).toEqual([{ scope: PROXY_SCOPE_ALL, state: "paused" }]);

      const resume = await jsonRequest(h, "POST", "/api/proxy/resume", { body: { scope: "all" } });
      expect(resume.status).toBe(200);
      expect(isProxyPaused(h.db, "agentbar").paused).toBe(false);
      expect((await postChat(h, chatPayload())).status).toBe(200);
    } finally {
      h.close();
    }
  });

  it("rejects invalid scope, mode, JSON and missing content-type", async () => {
    const h = controlHarness();
    try {
      const badScope = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: { project: "BAD NAME" } },
      });
      expect(badScope.status).toBe(400);
      expect(await badScope.json()).toEqual({ error: "invalid scope" });

      const badMode = await jsonRequest(h, "POST", "/api/proxy/stop", { body: { mode: "nuke" } });
      expect(badMode.status).toBe(400);
      expect(await badMode.json()).toEqual({ error: "invalid mode" });

      const badJson = await jsonRequest(h, "POST", "/api/proxy/stop", { body: "{not json" });
      expect(badJson.status).toBe(400);
      expect(await badJson.json()).toEqual({ error: "invalid JSON body" });

      const nonObject = await jsonRequest(h, "POST", "/api/proxy/stop", { body: "[1,2,3]" });
      expect(nonObject.status).toBe(400);

      const wrongType = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: "all" },
        contentType: "text/plain",
      });
      expect(wrongType.status).toBe(415);
    } finally {
      h.close();
    }
  });

  it("pause alias refuses abort mode", async () => {
    const h = controlHarness();
    try {
      const res = await jsonRequest(h, "POST", "/api/proxy/pause", { body: { mode: "abort" } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid mode" });
    } finally {
      h.close();
    }
  });

  it("abort mode aborts an in-flight request and settles it exactly once", async () => {
    const h = controlHarness({ responder: () => hangingJson() });
    try {
      const pending = postChat(h, chatPayload());
      await delay(30);
      expect(h.proxy.aborts.size).toBe(1);

      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: "all", mode: "abort" },
      });
      const body = (await stop.json()) as { abortedInFlight: number; mode: string };
      expect(body.abortedInFlight).toBe(1);
      expect(body.mode).toBe("abort");

      await pending;
      await h.proxy.aborts.whenSettled(2_000);
      expect(h.proxy.aborts.size).toBe(0);

      const rows = h.db.prepare("SELECT outcome, status FROM proxy_requests").all() as Array<{
        outcome: string;
        status: number;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.outcome).toBe("client_abort");

      const completed = h.handle.events
        .recent(null)
        .filter((e) => e.type === "proxy.request.completed");
      expect(completed).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("abort mode aborts an in-flight streaming request", async () => {
    const h = controlHarness({ responder: () => hangingSse() });
    try {
      const pending = await postChat(h, chatPayload({ stream: true }));
      await delay(30);
      expect(h.proxy.aborts.size).toBe(1);

      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: "all", mode: "abort" },
      });
      expect(((await stop.json()) as { abortedInFlight: number }).abortedInFlight).toBe(1);

      await h.proxy.aborts.whenSettled(2_000);
      await pending.body?.cancel().catch(() => {});
      const rows = h.db.prepare("SELECT outcome FROM proxy_requests").all() as Array<{
        outcome: string;
      }>;
      expect(rows.map((r) => r.outcome)).toEqual(["client_abort"]);
    } finally {
      h.close();
    }
  });

  it("a project abort leaves other projects' requests running", async () => {
    const h = controlHarness({ responder: () => hangingJson() });
    try {
      const agentbar = postChat(h, chatPayload());
      const other = postChat(h, chatPayload(), CLIENT_TOKEN_B);
      await delay(30);
      expect(h.proxy.aborts.size).toBe(2);

      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: { project: "agentbar" }, mode: "abort" },
      });
      expect(((await stop.json()) as { abortedInFlight: number }).abortedInFlight).toBe(1);
      expect(h.proxy.aborts.count("other")).toBe(1);

      await agentbar;
      h.proxy.aborts.abortAll();
      await other;
      await h.proxy.aborts.whenSettled(2_000);
    } finally {
      h.close();
    }
  });

  it("works when the proxy is disabled (state still persists, abort is a no-op)", async () => {
    const h = controlHarness({ proxyEnabled: false });
    try {
      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", {
        body: { scope: "all", mode: "abort" },
      });
      const body = (await stop.json()) as {
        abortedInFlight: number;
        changed: boolean;
        proxy: { enabled: boolean };
      };
      expect(body.abortedInFlight).toBe(0);
      expect(body.changed).toBe(true);
      expect(body.proxy.enabled).toBe(false);
      expect(isProxyPaused(h.db, "agentbar")).toEqual({ paused: true, scope: PROXY_SCOPE_ALL });

      const spend = await jsonRequest(h, "GET", "/api/proxy/spend");
      expect(((await spend.json()) as { proxy: { enabled: boolean } }).proxy.enabled).toBe(false);
    } finally {
      h.close();
    }
  });
});
