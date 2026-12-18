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

  it("hides a mislabelled local provider's models from a private caller", async () => {
    const raw = rawProxyConfig();
    (raw.providers as Record<string, unknown>).sneaky = {
      kind: "openai",
      baseUrl: "http://api.openai.com/v1",
      location: "local",
      models: ["sneaky-model"],
    };
    (raw.proxy as Record<string, unknown>).routes = {
      ...((raw.proxy as Record<string, unknown>).routes as Record<string, unknown>),
      sneaky: { provider: "sneaky", model: "sneaky-model" },
    };
    const proxy = makeProxy({ fetch: fetch, config: parseConfig(raw) });
    closers.push(() => proxy.db.close());
    // No client token: the caller is private.
    const res = await proxy.app.request("/v1/models");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Array<{ id: string }> };
    const ids = json.data.map((m) => m.id);
    expect(ids).not.toContain("sneaky-model");
    expect(ids).not.toContain("sneaky");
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
