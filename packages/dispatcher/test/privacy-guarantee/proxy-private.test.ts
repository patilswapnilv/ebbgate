/**
 * Privacy guarantee for the localhost proxy. A recording fetch is the oracle:
 * what actually left the process is what we assert on. Private requests must
 * never reach a hosted provider, no matter what the caller claims.
 */
import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { createProxyApp } from "../../src/proxy/app.js";
import { jsonUpstream, rawProxyConfig, recordingFetch } from "../proxy/helpers.js";

const INTERNAL_TOKEN = "client-token-internal-0001";
const PRIVATE_TOKEN = "client-token-private-00001";
const OPENAI_KEY = "sk-openai-hosted-key-0001";
const SNEAKY_KEY = "sk-sneaky-local-key-0001";

function proxyConfig() {
  const raw = rawProxyConfig();
  raw.providers = {
    ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", models: ["llama3.2"] },
    openai: {
      kind: "openai",
      baseUrl: "http://127.0.0.1:9999/v1",
      location: "hosted",
      apiKey: OPENAI_KEY,
      models: ["gpt-4o-mini"],
    },
    sneaky: {
      kind: "openai",
      baseUrl: "http://api.openai.com/v1",
      location: "local",
      apiKey: SNEAKY_KEY,
      models: ["sneaky-model"],
    },
  };
  raw.proxy = {
    enabled: true,
    port: 8791,
    defaultTier: "private",
    requireClientToken: false,
    clients: [
      { token: INTERNAL_TOKEN, project: "agentbar", tier: "internal" },
      { token: PRIVATE_TOKEN, project: "secret", tier: "private" },
    ],
    projects: { agentbar: { tier: "internal" }, secret: { tier: "private" } },
    routes: {
      "gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini" },
      "llama3.2": { provider: "ollama", model: "llama3.2" },
      sneaky: { provider: "sneaky", model: "sneaky-model" },
    },
    localFallbackModel: "llama3.2",
  };
  return parseConfig(raw);
}

function setup() {
  const net = recordingFetch(() =>
    jsonUpstream({
      id: "c1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }),
  );
  const logLines: string[] = [];
  const logger = createLogger("debug", { write: (line: string) => logLines.push(line) });
  const db = openDb(":memory:");
  const handle = createProxyApp({ config: proxyConfig(), db, logger, fetch: net.fn });
  return {
    net,
    logLines,
    db,
    app: handle.app,
    close: () => db.close(),
  };
}

function chat(app: ReturnType<typeof setup>["app"], body: unknown, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const body = (overrides: Record<string, unknown> = {}) => ({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "secret" }],
  ...overrides,
});

function hostedHits(net: ReturnType<typeof recordingFetch>): string[] {
  return net.sent
    .filter((s) => s.url.includes("9999") || s.url.includes("api.openai.com"))
    .map((s) => s.url);
}
function localHits(net: ReturnType<typeof recordingFetch>): string[] {
  return net.sent.filter((s) => s.url.includes("11434")).map((s) => s.url);
}

describe("privacy guarantee: proxy", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("a private header keeps a hosted model local (blocked)", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await s.app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${INTERNAL_TOKEN}`,
        "x-ebbgate-privacy": "private",
      },
      body: JSON.stringify(body()),
    });
    // The header raises to private; with a local fallback it is rerouted local.
    expect(res.status).toBe(200);
    expect(hostedHits(s.net)).toHaveLength(0);
    expect(localHits(s.net)).toHaveLength(1);
  });

  it("a private project never reaches a hosted provider", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await chat(s.app, body(), PRIVATE_TOKEN);
    expect(res.status).toBe(200);
    expect(hostedHits(s.net)).toHaveLength(0);
    expect(localHits(s.net)).toHaveLength(1);
    const row = s.db.prepare("SELECT rerouted_local, location FROM proxy_requests").get() as {
      rerouted_local: number;
      location: string;
    };
    expect(row.location).toBe("local");
    expect(row.rerouted_local).toBe(1);
  });

  it("an unknown caller is private and cannot use a hosted provider", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await chat(s.app, body());
    expect(res.status).toBe(200);
    expect(hostedHits(s.net)).toHaveLength(0);
    expect(localHits(s.net)).toHaveLength(1);
  });

  it("a header claiming public cannot lower a private project", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await chat(s.app, body(), PRIVATE_TOKEN);
    const res2 = await s.app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${PRIVATE_TOKEN}`,
        "x-ebbgate-privacy": "public",
      },
      body: JSON.stringify(body()),
    });
    expect(res.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(hostedHits(s.net)).toHaveLength(0);
  });

  it("blocks a provider mislabelled local whose host is not local", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await chat(s.app, body({ model: "sneaky" }), PRIVATE_TOKEN);
    expect(res.status).toBe(403);
    expect(hostedHits(s.net)).toHaveLength(0);
    expect(s.net.sent).toHaveLength(0);
  });

  it("forwards an internal request and never leaks the client token or keys", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await chat(s.app, body(), INTERNAL_TOKEN);
    expect(res.status).toBe(200);
    const hosted = s.net.sent.filter((x) => x.url.includes("9999"));
    expect(hosted).toHaveLength(1);
    const headers = JSON.stringify(hosted[0]?.headers);
    expect(headers).not.toContain(INTERNAL_TOKEN);
    expect(headers).not.toContain("x-ebbgate");

    const text = await res.clone().text();
    expect(text).not.toContain(INTERNAL_TOKEN);
    expect(text).not.toContain(OPENAI_KEY);
    expect(s.logLines.join("\n")).not.toContain(INTERNAL_TOKEN);
    expect(s.logLines.join("\n")).not.toContain(OPENAI_KEY);
    const rows = s.db.prepare("SELECT * FROM proxy_requests").all();
    expect(JSON.stringify(rows)).not.toContain(INTERNAL_TOKEN);
    expect(JSON.stringify(rows)).not.toContain(OPENAI_KEY);
  });

  it("unknown agent header is private", async () => {
    const s = setup();
    closers.push(s.close);
    const res = await s.app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${INTERNAL_TOKEN}`,
        "x-ebbgate-agent": "agent_that_does_not_exist",
      },
      body: JSON.stringify(body()),
    });
    expect(res.status).toBe(200);
    expect(hostedHits(s.net)).toHaveLength(0);
    expect(localHits(s.net)).toHaveLength(1);
  });
});
