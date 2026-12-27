/**
 * Harness for the proxy control-plane tests: a dispatcher app plus a proxy app
 * that share one DB, one event bus and one abort registry, wired exactly like
 * `start.ts` wires them at runtime.
 */

import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import { createApp } from "../../src/app.js";
import { type Db, openDb } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { createProxyApp, type ProxyAppHandle } from "../../src/proxy/app.js";
import type { ProxyRuntime } from "../../src/proxy/runtime.js";
import { createFakePaperclip } from "../helpers/fake-paperclip.js";

export const READ_TOKEN = "proxy-read-token-0123456789";
export const CONTROL_TOKEN = "proxy-control-token-0123456";
export const SHARED_SECRET = "shared-secret-0123456789ab";
export const CLIENT_TOKEN = "client-token-agentbar-0001";
export const CLIENT_TOKEN_B = "client-token-other-000001";
export const OPENAI_KEY = "sk-openai-test-key-0001";
export const LOCAL_KEY = "sk-local-test-key-000001";

export interface ControlConfigOverrides {
  proxyEnabled?: boolean;
  projectCaps?: boolean;
  zeroProjectCaps?: boolean;
  backgroundProject?: boolean;
}

export function rawControlConfig(o: ControlConfigOverrides = {}): Record<string, unknown> {
  const proxy: Record<string, unknown> = {
    enabled: o.proxyEnabled ?? true,
    port: 8791,
    clients: [
      { token: CLIENT_TOKEN, project: "agentbar", tier: "internal" },
      { token: CLIENT_TOKEN_B, project: "other", tier: "public" },
    ],
    projects: {
      agentbar: {
        tier: "internal",
        ...(o.backgroundProject ? { priority: "background" } : {}),
        ...(o.projectCaps
          ? { dailyUsd: o.zeroProjectCaps ? 0 : 2, monthlyUsd: o.zeroProjectCaps ? 0 : 20 }
          : {}),
      },
      other: { tier: "public" },
    },
    routes: {
      "gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini" },
      "llama3.2": { provider: "ollama", model: "llama3.2" },
    },
    localFallbackModel: "llama3.2",
  };
  return {
    server: { port: 8790, publicUrl: "http://127.0.0.1:8790" },
    nodes: { mini: { runner: "http://mini.invalid:8787", token: "mini-token-0123456789ab" } },
    paperclip: {
      apiUrl: "http://paperclip.invalid:3100",
      sharedSecret: SHARED_SECRET,
    },
    api: {
      tokens: [
        { token: READ_TOKEN, scopes: ["read"] },
        { token: CONTROL_TOKEN, scopes: ["control"] },
      ],
    },
    agents: { agent_inbox: { tier: "private" }, agent_ops: { tier: "internal" } },
    policies: [{ default: { available: "local", busy: "local", offline: "defer" } }],
    providers: {
      ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", models: ["llama3.2"] },
      openai: { kind: "openai", apiKey: OPENAI_KEY, models: ["gpt-4o-mini"] },
    },
    budgets: o.projectCaps
      ? {
          dailyUsd: 10,
          monthlyUsd: 100,
          warnAt: 0.8,
          ...(o.backgroundProject ? { reservePct: 10 } : {}),
        }
      : undefined,
    proxy,
    pricing: {
      models: { "openai/gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
    },
  };
}

export interface ControlHarness {
  config: EbbgateConfig;
  db: Db;
  runtime: ProxyRuntime;
  handle: ReturnType<typeof createApp>;
  proxy: ProxyAppHandle;
  fetch: typeof fetch;
  sent: Array<{ url: string; body: unknown }>;
  close(): void;
}

export function controlHarness(
  opts: ControlConfigOverrides & {
    now?: () => Date;
    responder?: (url: string, body: unknown) => Response | Promise<Response>;
  } = {},
): ControlHarness {
  const config = parseConfig(rawControlConfig(opts));
  const db = openDb(":memory:");
  const now = opts.now ?? (() => new Date());
  const logger = createLogger("silent");

  const sent: Array<{ url: string; body: unknown }> = [];
  const upstream: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = typeof init?.body === "string" ? init.body : null;
    let body: unknown = raw;
    try {
      body = raw === null ? null : JSON.parse(raw);
    } catch {
      /* raw */
    }
    sent.push({ url, body });
    if (opts.responder) return opts.responder(url, body);
    return new Response(
      JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ message: { role: "assistant", content: "hi" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const handle = createApp({
    config,
    db,
    paperclip: createFakePaperclip(),
    logger,
    now,
    fetch: upstream,
    demo: false,
  });
  const proxy = createProxyApp({
    config,
    db,
    logger,
    now,
    fetch: upstream,
    events: handle.events,
  });
  handle.proxyRuntime.aborts = proxy.aborts;

  return {
    config,
    db,
    runtime: handle.proxyRuntime,
    handle,
    proxy,
    fetch: upstream,
    sent,
    close() {
      proxy.close();
      db.close();
    },
  };
}

export function chatPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

export function postChat(
  h: ControlHarness,
  body: Record<string, unknown>,
  token = CLIENT_TOKEN,
  extra: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    h.proxy.app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
      body: JSON.stringify(body),
    }),
  );
}

export function jsonRequest(
  h: ControlHarness,
  method: "GET" | "POST",
  path: string,
  opts: { token?: string | null; body?: unknown; contentType?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  const token =
    opts.token === undefined ? (method === "POST" ? CONTROL_TOKEN : READ_TOKEN) : opts.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = opts.contentType ?? "application/json";
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  return Promise.resolve(
    h.handle.app.request(path, { method, headers, ...(body !== undefined ? { body } : {}) }),
  );
}

/** Read SSE text until `predicate` matches or the stream ends. */
export async function readSse(
  res: Response,
  predicate: (text: string) => boolean = () => true,
  timeoutMs = 4_000,
): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await Promise.race([
      reader.read(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), remaining)),
    ]);
    if (!result || result.done) break;
    text += decoder.decode(result.value, { stream: true });
    if (predicate(text)) break;
  }
  await reader.cancel().catch(() => {});
  return text;
}

export function sseEvents(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const frame of text.split("\n\n")) {
    if (!frame.trim() || frame.startsWith(":")) continue;
    const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    out.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
  }
  return out;
}
