import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@ebbgate/core";
import { createApp, listen, openDb } from "@ebbgate/dispatcher";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXPLAIN_EXIT, runStatusCommand } from "../src/explain.js";
import { runBudgetCommand, runProxyCommand } from "../src/proxy.js";

const SECRET = "shared-secret-0123456789abcdef";
const READ_TOKEN = "proxy-read-token-0123456789";
const CONTROL_TOKEN = "proxy-control-token-0123456";
const OPENAI_KEY = "sk-openai-test-key-0001";

function config() {
  return parseConfig({
    server: { port: 8790, publicUrl: "http://127.0.0.1:8790" },
    nodes: { mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" } },
    paperclip: { apiUrl: "http://127.0.0.1:3100", apiKey: "pc-test-key", sharedSecret: SECRET },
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
    budgets: {
      dailyUsd: 10,
      monthlyUsd: 100,
      warnAt: 0.8,
      perProviderUsd: { openai: 5 },
      perAgentUsd: { agent_ops: 10 },
    },
    proxy: {
      enabled: true,
      port: 8791,
      clients: [],
      projects: {
        agentbar: { tier: "internal", dailyUsd: 2, monthlyUsd: 20 },
        other: { tier: "public" },
      },
      routes: { "gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini" } },
    },
    pricing: { models: { "openai/gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6 } } },
  });
}

const now = new Date("2026-11-23T10:05:00.000Z");

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("ebbgate proxy / budget against the real dispatcher", () => {
  let db: ReturnType<typeof openDb>;
  let handle: ReturnType<typeof createApp>;
  let out: string[];
  let err: string[];
  let servers: Server[];

  const fetchViaApp: typeof fetch = async (input, init) =>
    handle.app.fetch(new Request(String(input), init));
  const env = { EG_PAPERCLIP_SECRET: SECRET, EBBGATE_DISPATCHER_URL: "http://dispatcher.test" };
  const deps = (
    extraEnv: Record<string, string | undefined> = {},
    extra: { cwd?: string; fetch?: typeof fetch } = {},
  ) => ({
    env: { ...env, ...extraEnv },
    fetch: extra.fetch ?? fetchViaApp,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    now: () => now,
    readFile: () => `${SECRET}\n`,
    ...(extra.cwd ? { cwd: extra.cwd } : {}),
  });

  async function getJson(path: string): Promise<unknown> {
    const res = await handle.app.request(path, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    return res.json();
  }

  beforeEach(() => {
    out = [];
    err = [];
    servers = [];
    db = openDb(":memory:");
    handle = createApp({
      config: config(),
      db,
      paperclip: {
        parseRun: (body: unknown) => {
          const b = body as { runId: string; agentId: string; context: { taskId: string } };
          return {
            runId: b.runId,
            agentId: b.agentId,
            companyId: "co",
            issueId: b.context.taskId,
            labels: [],
          };
        },
        commentOnIssue: async () => {},
        addLabel: async () => {},
        wakeAgent: async () => {},
        // biome-ignore lint/suspicious/noExplicitAny: minimal fake for the client interface
      } as any,
      now: () => new Date("2026-11-23T10:00:00.000Z"),
      demo: false,
    });
  });

  afterEach(async () => {
    const text = [...out, ...err].join("\n");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(READ_TOKEN);
    expect(text).not.toContain(CONTROL_TOKEN);
    expect(text).not.toContain(OPENAI_KEY);
    for (const server of servers) await new Promise((r) => server.close(r));
    db.close();
  });

  describe("usage and help", () => {
    it("help lists proxy and budget and exits 0", async () => {
      expect(await runProxyCommand(["--help"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(out.join("\n")).toContain("ebbgate proxy");
      out = [];
      expect(await runProxyCommand(["stop", "--help"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(out.join("\n")).toContain("ebbgate proxy stop");
      out = [];
      expect(await runBudgetCommand(["--help"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(out.join("\n")).toContain("ebbgate budget");
    });

    it("rejects unknown subcommands and flags with exit 2", async () => {
      expect(await runProxyCommand(["frobnicate"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("unknown subcommand");
      expect(await runProxyCommand(["status", "--bogus"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("unknown flag --bogus");
      // --abort is only valid on `stop`.
      expect(await runProxyCommand(["status", "--abort"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["stop", "--abort=false"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["status", "--json=false"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["status", "--help=false"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["status", "extra"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runBudgetCommand(["extra"], deps())).toBe(EXPLAIN_EXIT.error);
    });

    it("validates --limit and --project", async () => {
      expect(await runProxyCommand(["spend", "--limit", "0"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("--limit");
      expect(await runProxyCommand(["spend", "--limit", "abc"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["spend", "--limit", "501"], deps())).toBe(EXPLAIN_EXIT.error);
      expect(await runProxyCommand(["status", "--project", "BAD"], deps())).toBe(
        EXPLAIN_EXIT.error,
      );
      expect(err.at(-1)).toContain("--project");
      expect(await runProxyCommand(["spend", "--limit", "1"], deps())).toBe(EXPLAIN_EXIT.ok);
    });
  });

  describe("proxy status / spend", () => {
    it("prints proxy status and matches the route with --json", async () => {
      expect(await runProxyCommand([], deps())).toBe(EXPLAIN_EXIT.ok);
      const text = out.join("\n");
      expect(text).toContain("proxy: enabled (port 8791)");
      expect(text).toContain("paused: no");
      expect(text).toContain("in-flight: 0");
      expect(text).toContain("pace daily:");

      out = [];
      expect(await runProxyCommand(["status", "--json"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(JSON.parse(out.join("\n"))).toEqual(await getJson("/api/proxy/spend"));
    });

    it("spend shows breakdowns and passes --project and --limit through", async () => {
      expect(await runProxyCommand(["spend"], deps())).toBe(EXPLAIN_EXIT.ok);
      const text = out.join("\n");
      expect(text).toContain("by project:");
      expect(text).toContain("by location:");
      expect(text).toContain("recent (0):");

      out = [];
      expect(
        await runProxyCommand(["spend", "--project", "agentbar", "--limit", "1", "--json"], deps()),
      ).toBe(EXPLAIN_EXIT.ok);
      const body = JSON.parse(out.join("\n")) as { filter: { project: string } };
      expect(body.filter.project).toBe("agentbar");
      expect(body).toEqual(await getJson("/api/proxy/spend?project=agentbar&limit=1"));
    });

    it("prints a one-line statusline for hooks", async () => {
      expect(await runProxyCommand(["status", "--oneline"], deps())).toBe(EXPLAIN_EXIT.ok);
      const line = out.join("\n");
      expect(line).toMatch(/^ebbgate: /);
      expect(line).toContain("in-flight");
      // One line only, plain ASCII, no colour escapes.
      expect(line.includes("\n")).toBe(false);
      expect([...line].every((ch) => (ch.codePointAt(0) ?? 0) < 0x80)).toBe(true);

      out = [];
      expect(await runProxyCommand(["status", "--oneline", "--project", "agentbar"], deps())).toBe(
        EXPLAIN_EXIT.ok,
      );
      expect(out.join("\n")).toMatch(/^ebbgate\[agentbar\]: /);

      // --oneline is invalid with --json (usage error, exit 2).
      out = [];
      expect(await runProxyCommand(["status", "--oneline", "--json"], deps())).toBe(
        EXPLAIN_EXIT.error,
      );
      expect(err.at(-1)).toContain("--oneline");
    });

    it("formats an older dispatcher response without the new fields", async () => {
      const legacy = {
        generatedAt: now.toISOString(),
        proxy: { enabled: true, port: 8791, paused: false, pausedScopes: [], inFlight: 0 },
        filter: { project: null, since: null },
        today: {
          requests: 0,
          ok: 0,
          blocked: 0,
          errors: 0,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0.12,
          localCostUsd: 0,
        },
        month: {
          requests: 0,
          ok: 0,
          blocked: 0,
          errors: 0,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0.12,
          localCostUsd: 0,
        },
        pace: {
          daily: { spentUsd: 0.12, capUsd: null, ratio: null, projectedUsd: 0, status: "no_cap" },
          monthly: { spentUsd: 0.12, capUsd: null, ratio: null, projectedUsd: 0, status: "no_cap" },
        },
        projects: [],
        byProvider: [],
        byModel: [],
        byLocation: { local: { requests: 0, costUsd: 0 }, hosted: { requests: 0, costUsd: 0 } },
        recent: [],
      };
      const fakeFetch: typeof fetch = async () =>
        new Response(JSON.stringify(legacy), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      expect(await runProxyCommand(["status"], deps({}, { fetch: fakeFetch }))).toBe(
        EXPLAIN_EXIT.ok,
      );
      expect(out.join("\n")).toContain("pace daily:");
      out = [];
      expect(await runProxyCommand(["status", "--oneline"], deps({}, { fetch: fakeFetch }))).toBe(
        EXPLAIN_EXIT.ok,
      );
      expect(out.join("\n")).toMatch(/^ebbgate: /);
      expect(out.join("\n")).toContain("no cap");
    });
  });

  describe("proxy pause / stop / resume", () => {
    async function pausedScopes(): Promise<string[]> {
      const body = (await getJson("/api/proxy/spend")) as {
        proxy: { pausedScopes: string[] };
      };
      return body.proxy.pausedScopes;
    }

    it("pause, stop --abort and resume change proxy_state", async () => {
      expect(await runProxyCommand(["pause"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(await pausedScopes()).toContain("all");
      expect(out.join("\n")).toContain("state paused");

      out = [];
      expect(await runProxyCommand(["stop", "--abort", "--json"], deps())).toBe(EXPLAIN_EXIT.ok);
      const body = JSON.parse(out.join("\n")) as { mode: string; abortedInFlight: number };
      expect(body.mode).toBe("abort");
      expect(body.abortedInFlight).toBe(0);

      out = [];
      expect(await runProxyCommand(["resume"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(await pausedScopes()).not.toContain("all");
    });

    it("project scope only affects that project", async () => {
      expect(await runProxyCommand(["pause", "--project", "agentbar"], deps())).toBe(
        EXPLAIN_EXIT.ok,
      );
      const scopes = await pausedScopes();
      expect(scopes).toContain("project:agentbar");
      expect(scopes).not.toContain("all");

      out = [];
      expect(await runProxyCommand(["resume", "--project", "agentbar"], deps())).toBe(
        EXPLAIN_EXIT.ok,
      );
      expect(await pausedScopes()).not.toContain("project:agentbar");
    });

    it("a read-only token cannot pause (needs control scope)", async () => {
      expect(await runProxyCommand(["pause"], deps({ EG_PAPERCLIP_SECRET: READ_TOKEN }))).toBe(
        EXPLAIN_EXIT.error,
      );
      expect(err.join("\n")).toContain("control");
    });
  });

  describe("proxy events", () => {
    it("streams live events as NDJSON and exits 0 on abort", async () => {
      const server = await listen(handle.app, { port: 0 });
      servers.push(server);
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const eventOut: string[] = [];
      const controller = new AbortController();
      const promise = runProxyCommand(["events", "--json"], {
        env: { EG_PAPERCLIP_SECRET: SECRET, EBBGATE_DISPATCHER_URL: url },
        out: (l) => eventOut.push(l),
        err: (l) => err.push(l),
        readFile: () => `${SECRET}\n`,
        signal: controller.signal,
      });

      await delay(80);
      await runProxyCommand(["stop", "--abort"], deps());
      await runProxyCommand(["resume"], deps());
      await waitFor(() => eventOut.some((l) => l.includes("proxy.state.changed")));
      controller.abort();
      expect(await promise).toBe(EXPLAIN_EXIT.ok);
      out = eventOut;

      const events = out.map((l) => JSON.parse(l) as { type: string; schemaVersion: string });
      expect(events.some((e) => e.type === "proxy.state.changed")).toBe(true);
      expect(events.every((e) => e.schemaVersion === "1")).toBe(true);
    });

    it("prints one human line per event", async () => {
      const server = await listen(handle.app, { port: 0 });
      servers.push(server);
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;

      const eventOut: string[] = [];
      const controller = new AbortController();
      const promise = runProxyCommand(["events"], {
        env: { EG_PAPERCLIP_SECRET: SECRET, EBBGATE_DISPATCHER_URL: url },
        out: (l) => eventOut.push(l),
        err: (l) => err.push(l),
        readFile: () => `${SECRET}\n`,
        signal: controller.signal,
      });

      await delay(80);
      await runProxyCommand(["stop", "--project", "agentbar"], deps());
      await waitFor(() => eventOut.some((l) => l.includes("proxy.state.changed")));
      controller.abort();
      expect(await promise).toBe(EXPLAIN_EXIT.ok);
      out = eventOut;
      expect(out.some((l) => /proxy\.state\.changed project:agentbar paused/.test(l))).toBe(true);
    });

    it("fails when the live SSE stream ends with an unexpected read error", async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": connected\n\n"));
          controller.error(new Error("stream failed"));
        },
      });
      const result = await runProxyCommand(["events"], {
        env: { EG_PAPERCLIP_SECRET: SECRET, EBBGATE_DISPATCHER_URL: "http://dispatcher.test" },
        fetch: async () =>
          new Response(stream, { headers: { "content-type": "text/event-stream" } }),
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        readFile: () => `${SECRET}\n`,
      });
      expect(result).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("dispatcher unreachable");
    });
  });

  describe("budget", () => {
    it("prints daily/monthly caps, warnAt and provider/agent lines", async () => {
      expect(await runBudgetCommand([], deps())).toBe(EXPLAIN_EXIT.ok);
      const text = out.join("\n");
      expect(text).toContain("daily:");
      expect(text).toContain("monthly:");
      expect(text).toContain("warnAt: 80.0%");
      expect(text).toContain("applyToLocal: no");
      expect(text).toContain("by provider:");
      expect(text).toContain("openai");
      expect(text).toContain("by agent:");
      expect(text).toContain("agent_ops");
      expect(text).toContain("pace daily:");
    });

    it("--json prints the /budgets response unchanged", async () => {
      expect(await runBudgetCommand(["--json"], deps())).toBe(EXPLAIN_EXIT.ok);
      expect(JSON.parse(out.join("\n"))).toEqual(await getJson("/budgets"));
    });
  });

  describe("status --json proxy summary", () => {
    it("adds a compact proxy object when the route is available", async () => {
      expect(await runStatusCommand(["--json"], deps())).toBe(EXPLAIN_EXIT.ok);
      const body = JSON.parse(out.join("\n")) as { proxy: Record<string, unknown> };
      expect(body.proxy).toMatchObject({
        enabled: true,
        paused: false,
        pausedScopes: [],
        inFlight: 0,
        pace: { daily: "on_track", monthly: "on_track" },
      });
    });

    it("is unchanged when the proxy route is missing", async () => {
      const fetchNoProxy: typeof fetch = async (input, init) => {
        if (String(input).includes("/api/proxy/spend")) {
          return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        }
        return handle.app.fetch(new Request(String(input), init));
      };
      expect(await runStatusCommand(["--json"], deps({}, { fetch: fetchNoProxy }))).toBe(
        EXPLAIN_EXIT.ok,
      );
      const body = JSON.parse(out.join("\n")) as Record<string, unknown>;
      expect("proxy" in body).toBe(false);
    });
  });

  describe("errors", () => {
    it("explains where to set the token when none is found", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "ebbgate-proxy-notoken-"));
      expect(
        await runProxyCommand(["status"], deps({ EG_PAPERCLIP_SECRET: undefined }, { cwd })),
      ).toBe(EXPLAIN_EXIT.error);
      expect(err.join("\n")).toContain("EG_PAPERCLIP_SECRET");
    });

    it("hints on 401 and reports an unreachable dispatcher", async () => {
      expect(
        await runProxyCommand(["status"], deps({ EG_PAPERCLIP_SECRET: "wrong-secret-0123456789" })),
      ).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("unauthorized");
      expect(err.join("\n")).not.toContain("wrong-secret");

      const unreachable = {
        ...deps(),
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
      };
      expect(await runProxyCommand(["spend"], unreachable)).toBe(EXPLAIN_EXIT.error);
      expect(err.at(-1)).toContain("dispatcher unreachable");
      expect(await runBudgetCommand([], unreachable)).toBe(EXPLAIN_EXIT.error);
    });
  });
});
