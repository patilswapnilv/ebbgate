import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import type { KeyResolver } from "../../src/proxy/keys.js";
import {
  CLIENT_TOKEN,
  callChat,
  jsonUpstream,
  makeProxy,
  rawProxyConfig,
  recordingFetch,
} from "./helpers.js";

const noKeys: KeyResolver = { resolve: async () => null, clearCache: () => {} };

function config() {
  const raw = rawProxyConfig();
  raw.providers = {
    lmstudio: {
      kind: "openai-compat",
      baseUrl: "http://127.0.0.1:1234/v1",
      models: ["local-model"],
    },
    cloud: { kind: "openai", models: ["cloud-model"] },
  };
  raw.proxy = {
    enabled: true,
    port: 8791,
    defaultTier: "private",
    requireClientToken: false,
    clients: [{ token: CLIENT_TOKEN, project: "agentbar", tier: "internal" }],
    projects: { agentbar: { tier: "internal" } },
    routes: {
      "local-model": { provider: "lmstudio", model: "local-model" },
      "cloud-model": { provider: "cloud", model: "cloud-model" },
    },
  };
  return parseConfig(raw);
}

describe("proxy: provider keys", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("forwards to a local openai-compat provider with no key and no Authorization header", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn, keyResolver: noKeys, config: config() });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, {
      model: "local-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0]?.headers.authorization).toBeUndefined();
  });

  it("still returns 503 for a hosted provider with no key", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn, keyResolver: noKeys, config: config() });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, {
      model: "cloud-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(503);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ebbgate_provider_key_missing");
    expect(net.sent).toHaveLength(0);
  });
});
