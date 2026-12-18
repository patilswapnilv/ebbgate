import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { CLIENT_TOKEN, makeProxy, rawProxyConfig } from "./helpers.js";

describe("proxy: /v1/models tier filtering", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("lists local and hosted models for an internal caller", async () => {
    const proxy = makeProxy({ fetch: fetch });
    closers.push(() => proxy.db.close());
    const res = await proxy.app.request("/v1/models", {
      headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      object: string;
      data: Array<{ id: string; object: string; owned_by: string }>;
    };
    expect(json.object).toBe("list");
    const ids = json.data.map((m) => m.id);
    expect(ids).toContain("gpt-4o-mini");
    expect(ids).toContain("llama3.2");
    expect(json.data.every((m) => m.object === "model")).toBe(true);
  });

  it("shows private callers local models only", async () => {
    const proxy = makeProxy({ fetch: fetch });
    closers.push(() => proxy.db.close());
    const res = await proxy.app.request("/v1/models");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
    const ids = json.data.map((m) => m.id);
    expect(ids).toContain("llama3.2");
    expect(ids).not.toContain("gpt-4o-mini");
    expect(json.data.every((m) => m.owned_by === "ollama")).toBe(true);
  });

  it("returns 401 for /v1/models when a client token is required", async () => {
    const raw = rawProxyConfig();
    (raw.proxy as Record<string, unknown>).requireClientToken = true;
    const proxy = makeProxy({ fetch: fetch, config: parseConfig(raw) });
    closers.push(() => proxy.db.close());
    const res = await proxy.app.request("/v1/models");
    expect(res.status).toBe(401);
  });

  it("healthz is unauthenticated", async () => {
    const proxy = makeProxy({ fetch: fetch });
    closers.push(() => proxy.db.close());
    const res = await proxy.app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, proxy: true });
  });
});
