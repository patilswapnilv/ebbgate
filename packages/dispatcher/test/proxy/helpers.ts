/**
 * Shared helpers for the proxy unit tests: a config with one local and one
 * hosted provider, an in-memory database, and fake upstream fetches.
 */

import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import { type Db, openDb } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { createProxyApp, type ProxyOptions } from "../../src/proxy/app.js";

export const CLIENT_TOKEN = "client-token-agentbar-0001";
export const OPENAI_KEY = "sk-openai-test-key-0001";

export function rawProxyConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server: { port: 8790, publicUrl: "http://127.0.0.1:8790" },
    nodes: { mini: { runner: "http://mini.invalid:8787", token: "mini-token-0123456789ab" } },
    paperclip: {
      apiUrl: "http://paperclip.invalid:3100",
      sharedSecret: "shared-secret-0123456789ab",
    },
    agents: { agent_inbox: { tier: "private" }, agent_ops: { tier: "internal" } },
    policies: [{ default: { available: "local", busy: "local", offline: "defer" } }],
    providers: {
      ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", models: ["llama3.2"] },
      openai: { kind: "openai", apiKey: OPENAI_KEY, models: ["gpt-4o-mini"] },
    },
    proxy: {
      enabled: true,
      port: 8791,
      clients: [{ token: CLIENT_TOKEN, project: "agentbar", tier: "internal" }],
      projects: { agentbar: { tier: "internal" } },
      routes: {
        "gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini" },
        "llama3.2": { provider: "ollama", model: "llama3.2" },
      },
      localFallbackModel: "llama3.2",
    },
    pricing: {
      models: { "openai/gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
    },
    ...overrides,
  };
}

export function proxyConfig(overrides: Record<string, unknown> = {}): EbbgateConfig {
  return parseConfig(rawProxyConfig(overrides));
}

export interface SentRequest {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

export function recordingFetch(
  responder: (url: string, body: unknown) => Response | Promise<Response> = () =>
    Response.json({ ok: true }),
): { fn: typeof fetch; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = typeof init?.body === "string" ? init.body : null;
    let body: unknown = raw;
    try {
      body = raw === null ? null : JSON.parse(raw);
    } catch {
      /* keep raw */
    }
    sent.push({ url, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return responder(url, body);
  };
  return { fn, sent };
}

export function jsonUpstream(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface TestProxy {
  app: ReturnType<typeof createProxyApp>["app"];
  handle: ReturnType<typeof createProxyApp>;
  db: Db;
  config: EbbgateConfig;
}

export function makeProxy(opts: Partial<ProxyOptions> = {}): TestProxy {
  const config = opts.config ?? proxyConfig();
  const db = opts.db ?? openDb(":memory:");
  const handle = createProxyApp({
    config,
    db,
    logger: createLogger("silent"),
    ...opts,
  });
  return { app: handle.app, handle, db, config };
}

export function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

export function callChat(
  proxy: TestProxy,
  body: Record<string, unknown>,
  headers: Record<string, string> = { authorization: `Bearer ${CLIENT_TOKEN}` },
): Promise<Response> {
  return Promise.resolve(
    proxy.app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}
