import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EbbgateConfig, parseConfig, resolveTier } from "@ebbgate/core";
import { createApp } from "./app.js";
import { type Db, openDb } from "./db/index.js";
import {
  createDemoPaperclip,
  DEMO_NODE_TOKEN,
  DEMO_PAPERCLIP_KEY,
  DEMO_SECRET,
} from "./demo-scenario.js";
import { createLogger } from "./logger.js";
import type { PaperclipClient } from "./paperclip/types.js";
import { listen } from "./serve.js";
import type { Notifier } from "./services/notifier.js";

/**
 * `ebbgate try`: playground mode. Real dispatcher on loopback, mock Paperclip
 * (demo fake), a local runner (Ollama when reachable, else a labelled echo), a
 * cloud echo for non-private work, and in-process presence. No config files or
 * real credentials required. Secrets go to a mode-600 env file and are never
 * printed.
 */

export const TRY_ECHO_LABEL = "ebbgate-try echo";
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_PRESENCE_MS = 2_000;
const OLLAMA_TIMEOUT_MS = 60_000;
const OLLAMA_PROBE_MS = 800;

export type TryRunnerKind = "ollama" | "echo";

export interface TryOptions {
  write?: (line: string) => void;
  host?: string;
  /** Dispatcher listen port; 0 = ephemeral (default). */
  port?: number;
  /** Force the labelled echo runner even when Ollama answers. */
  forceEcho?: boolean;
  ollamaUrl?: string;
  fetch?: typeof fetch;
  /** Directory for the ephemeral .env (created if missing). */
  stateDir?: string;
  presenceIntervalMs?: number;
  /** Models reported in the in-process presence heartbeat. */
  models?: string[];
}

export interface TryHandle {
  dispatcherUrl: string;
  runnerKind: TryRunnerKind;
  /** Absolute path to the mode-600 .env (EG_PAPERCLIP_SECRET). Never print its contents. */
  envPath: string;
  localHits: number;
  cloudHits: number;
  privateToCloud: number;
  waitUntilAvailable(timeoutMs?: number): Promise<void>;
  shutdown(): Promise<void>;
}

function listenUrl(server: Server, fallbackHost: string): string {
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") return `http://${fallbackHost}`;
  const host = addr.address === "::" || addr.address === "0.0.0.0" ? fallbackHost : addr.address;
  const formatted = host.includes(":") ? `[${host}]` : host;
  return `http://${formatted}:${addr.port}`;
}

function tryConfig(args: {
  host: string;
  port: number;
  publicUrl: string;
  localRunner: string;
  cloudRunner: string;
}): EbbgateConfig {
  return parseConfig(
    {
      server: { port: args.port, host: args.host, publicUrl: args.publicUrl },
      nodes: { mini: { runner: args.localRunner, token: DEMO_NODE_TOKEN, prefer: true } },
      cloud: { runner: args.cloudRunner },
      paperclip: {
        apiUrl: "http://paperclip.demo.invalid",
        apiKey: DEMO_PAPERCLIP_KEY,
        sharedSecret: DEMO_SECRET,
        labelDeferred: true,
      },
      agents: {
        agent_inbox: { tier: "private" },
        agent_ops: { tier: "internal" },
        agent_research: { tier: "public" },
      },
      policies: [
        { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
        { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
        { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
      ],
      presence: { offlineAfterSeconds: 90, drainConcurrency: 2, deferredMaxAgeHours: 72 },
    },
    {},
  );
}

function extractPrompt(body: unknown): string {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "";
  const o = body as Record<string, unknown>;
  for (const key of ["prompt", "input", "message", "text"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return JSON.stringify(body);
}

async function probeOllama(
  baseUrl: string,
  fetchFn: typeof fetch,
): Promise<{ ok: true; model: string } | { ok: false }> {
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/api/tags`, {
      method: "GET",
      signal: AbortSignal.timeout(OLLAMA_PROBE_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false };
    }
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    const model = body.models?.find((m) => typeof m.name === "string" && m.name)?.name;
    return model ? { ok: true, model } : { ok: false };
  } catch {
    return { ok: false };
  }
}

interface RunnerStats {
  localHits: number;
  cloudHits: number;
  privateToCloud: number;
}

function startEchoRunner(
  kind: "local" | "cloud",
  host: string,
  stats: RunnerStats,
  config: () => EbbgateConfig,
): Promise<Server> {
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      try {
        if (incoming.method === "GET" && incoming.url === "/healthz") {
          outgoing.statusCode = 200;
          outgoing.setHeader("content-type", "application/json");
          outgoing.end(JSON.stringify({ ok: true, runner: kind }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        let body: unknown = {};
        const raw = chunks.length ? Buffer.concat(chunks).toString("utf8") : "{}";
        try {
          body = JSON.parse(raw);
        } catch {
          body = { raw };
        }
        const agentId =
          body !== null && typeof body === "object" && !Array.isArray(body)
            ? String((body as { agentId?: unknown }).agentId ?? "")
            : "";
        if (kind === "local") stats.localHits += 1;
        else {
          stats.cloudHits += 1;
          if (resolveTier(agentId, config()) === "private") stats.privateToCloud += 1;
        }
        const prompt = extractPrompt(body);
        outgoing.statusCode = 200;
        outgoing.setHeader("content-type", "application/json");
        outgoing.end(
          JSON.stringify({
            ok: true,
            runner: kind,
            label: kind === "local" ? TRY_ECHO_LABEL : "ebbgate-try cloud-echo",
            prompt,
          }),
        );
      } catch {
        outgoing.statusCode = 500;
        outgoing.setHeader("content-type", "application/json");
        outgoing.end(JSON.stringify({ error: "echo runner failed" }));
      }
    })();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve(server));
  });
}

function startOllamaRunner(
  host: string,
  ollamaUrl: string,
  model: string,
  fetchFn: typeof fetch,
  stats: RunnerStats,
): Promise<Server> {
  const base = ollamaUrl.replace(/\/+$/, "");
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      try {
        if (incoming.method === "GET" && incoming.url === "/healthz") {
          outgoing.statusCode = 200;
          outgoing.setHeader("content-type", "application/json");
          outgoing.end(JSON.stringify({ ok: true, runner: "ollama", model }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        let body: unknown = {};
        const raw = chunks.length ? Buffer.concat(chunks).toString("utf8") : "{}";
        try {
          body = JSON.parse(raw);
        } catch {
          body = { raw };
        }
        stats.localHits += 1;
        const prompt = extractPrompt(body);
        const res = await fetchFn(`${base}/api/generate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, prompt, stream: false }),
          signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
        });
        const text = await res.text();
        outgoing.statusCode = res.ok ? 200 : 502;
        outgoing.setHeader("content-type", "application/json");
        if (!res.ok) {
          outgoing.end(JSON.stringify({ error: "ollama generate failed", status: res.status }));
          return;
        }
        let reply = text;
        try {
          const parsed = JSON.parse(text) as { response?: string };
          if (typeof parsed.response === "string") reply = parsed.response;
        } catch {
          // keep raw
        }
        outgoing.end(
          JSON.stringify({
            ok: true,
            runner: "ollama",
            model,
            prompt,
            response: reply,
          }),
        );
      } catch (err) {
        const timedOut = (err as Error)?.name === "TimeoutError";
        outgoing.statusCode = timedOut ? 504 : 502;
        outgoing.setHeader("content-type", "application/json");
        outgoing.end(JSON.stringify({ error: timedOut ? "ollama timeout" : "ollama unreachable" }));
      }
    })();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve(server));
  });
}

/**
 * Demo Paperclip fake plus the missing link for the playground: when drain
 * wakes an agent, re-POST the held payload to `/run` (new run id, same issue)
 * so away → task add → back actually runs the deferred prompt locally.
 */
function createTryPaperclip(
  db: Db,
  dispatcherRef: { url: string },
  fetchFn: typeof fetch,
  write: (line: string) => void,
): PaperclipClient & { wakes: Array<{ agentId: string; issueId?: string }> } {
  const base = createDemoPaperclip(write);
  return {
    ...base,
    async wakeAgent(args) {
      await base.wakeAgent(args);
      const url = dispatcherRef.url;
      if (!url) return;
      // Prefer the covering deferred row for this issue (payload still readable
      // after succeed() marks it done — same row, terminal status).
      const row = (
        args.issueId
          ? db
              .prepare(
                `SELECT payload_json, agent_id FROM deferred
                 WHERE issue_id = ? ORDER BY id DESC LIMIT 1`,
              )
              .get(args.issueId)
          : db
              .prepare(
                `SELECT payload_json, agent_id FROM deferred
                 WHERE agent_id = ? ORDER BY id DESC LIMIT 1`,
              )
              .get(args.agentId)
      ) as { payload_json: string; agent_id: string } | undefined;
      if (!row) return;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        return;
      }
      const resumeId = `run-try-resume-${randomUUID().slice(0, 8)}`;
      const body = {
        ...payload,
        runId: resumeId,
        agentId: args.agentId || row.agent_id,
      };
      // Fire after the drain marks the row done (microtask), matching runDemo.
      queueMicrotask(() => {
        void fetchFn(`${url}/run`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${DEMO_SECRET}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        })
          .then(async (res) => {
            await res.arrayBuffer();
            write(
              `  ↻ try: re-ran deferred ${args.issueId ?? args.agentId} as ${resumeId} (HTTP ${res.status})`,
            );
          })
          .catch((err) => {
            write(`  ↻ try: re-run failed: ${String(err).slice(0, 120)}`);
          });
      });
    },
  };
}

function writeEnvFile(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true });
  const envPath = join(stateDir, ".env");
  writeFileSync(
    envPath,
    [
      "# Written by `ebbgate try`. Playground-only; not a real Paperclip secret.",
      `EG_PAPERCLIP_SECRET=${DEMO_SECRET}`,
      `EG_NODE_MINI_TOKEN=${DEMO_NODE_TOKEN}`,

      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(envPath, 0o600);
  const secretPath = join(stateDir, "shared-secret");
  writeFileSync(secretPath, `${DEMO_SECRET}\n`, { mode: 0o600 });
  chmodSync(secretPath, 0o600);
  return envPath;
}

function presenceBody(models: string[]): string {
  return JSON.stringify({
    node: "mini",
    mode: "auto",
    freeRamGb: 16,
    onBattery: false,
    userIdleSeconds: 60,
    modelsLoaded: models,
    modelsInstalled: models,
    agentVersion: "try",
    sentAt: new Date().toISOString(),
  });
}

/**
 * Start the playground. Resolves once the dispatcher is listening and the first
 * presence heartbeat has been accepted (or scheduled). Call `waitUntilAvailable`
 * before submitting a local task in tests.
 */
export async function startTry(opts: TryOptions = {}): Promise<TryHandle> {
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const host = opts.host ?? "127.0.0.1";
  const fetchFn = opts.fetch ?? fetch;
  const ollamaUrl = opts.ollamaUrl ?? DEFAULT_OLLAMA_URL;
  const stateDir =
    opts.stateDir ?? join(tmpdir(), `ebbgate-try-${process.pid}-${Date.now().toString(36)}`);
  const presenceIntervalMs = opts.presenceIntervalMs ?? DEFAULT_PRESENCE_MS;

  const stats: RunnerStats = { localHits: 0, cloudHits: 0, privateToCloud: 0 };
  let configRef: EbbgateConfig | undefined;
  const configOf = () => {
    if (!configRef) throw new Error("config not ready");
    return configRef;
  };

  const ollama = opts.forceEcho ? { ok: false as const } : await probeOllama(ollamaUrl, fetchFn);
  const runnerKind: TryRunnerKind = ollama.ok ? "ollama" : "echo";
  const models = opts.models ?? (ollama.ok ? [ollama.model] : []);

  const cloudServer = await startEchoRunner("cloud", host, stats, configOf);
  const localServer = ollama.ok
    ? await startOllamaRunner(host, ollamaUrl, ollama.model, fetchFn, stats)
    : await startEchoRunner("local", host, stats, configOf);

  const localRunner = `${listenUrl(localServer, host)}/run`;
  const cloudRunner = `${listenUrl(cloudServer, host)}/run`;

  // Bind dispatcher on the requested port (0 = ephemeral), then rewrite publicUrl.
  const port = opts.port ?? 0;
  configRef = tryConfig({
    host,
    port: port === 0 ? 8790 : port,
    publicUrl: `http://${host}:${port === 0 ? 8790 : port}`,
    localRunner,
    cloudRunner,
  });

  const envPath = writeEnvFile(stateDir);
  const db = openDb(":memory:");
  // Dispatcher URL is filled in after listen; wake re-submits need it.
  const dispatcherRef: { url: string } = { url: "" };
  const paperclip = createTryPaperclip(db, dispatcherRef, fetchFn, write);
  const notifier: Notifier = { notify: async () => {} };
  const { app, tick, presence } = createApp({
    config: configRef,
    db,
    paperclip,
    notifier,
    logger: createLogger("silent"),
    fetch: fetchFn,
    demo: true,
    playground: true,
    demoWrite: write,
  });

  const dispatcher = await listen(app, {
    port,
    host,
    maxBodyBytes: configRef.server.maxBodyBytes,
  });
  const dispatcherUrl = listenUrl(dispatcher, host);
  dispatcherRef.url = dispatcherUrl;

  const sendPresence = async () => {
    const res = await fetchFn(`${dispatcherUrl}/presence`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${DEMO_NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: presenceBody(models),
      signal: AbortSignal.timeout(2_000),
    });
    await res.arrayBuffer();
  };

  await sendPresence();
  const presenceTimer = setInterval(() => {
    void sendPresence().catch(() => {});
    void tick().catch(() => {});
  }, presenceIntervalMs);
  presenceTimer.unref?.();

  write("ebbgate try: playground (no Paperclip, no OpenClaw, no config file)");
  write(`  dispatcher  ${dispatcherUrl}`);
  write(
    runnerKind === "ollama"
      ? `  runner      ollama (${ollamaUrl}, model ${(ollama as { model: string }).model})`
      : `  runner      ${TRY_ECHO_LABEL} (Ollama not found at ${ollamaUrl})`,
  );
  write("  presence    in-process → mini available (any OS)");
  write("  paperclip   mock (demo fake)");
  write("");
  write("Next:");
  write(`  ebbgate task add "say hello" --dispatcher ${dispatcherUrl} --env ${envPath}`);
  write(`  ebbgate away --dispatcher ${dispatcherUrl} --env ${envPath}`);
  write(`  ebbgate back --dispatcher ${dispatcherUrl} --env ${envPath}`);

  write(
    `  ebbgate status --dispatcher ${dispatcherUrl} --secret-file ${join(stateDir, "shared-secret")}`,
  );
  write("  Ctrl-C to stop. Secrets stay in the env file (mode 600) and are never printed.");

  let shuttingDown: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    shuttingDown ??= (async () => {
      clearInterval(presenceTimer);
      await presence.shutdown({ graceMs: 1_000 }).catch(() => {});
      await Promise.all([
        new Promise<void>((done) => dispatcher.close(() => done())),
        new Promise<void>((done) => localServer.close(() => done())),
        new Promise<void>((done) => cloudServer.close(() => done())),
      ]);
      dispatcher.closeAllConnections();
      localServer.closeAllConnections();
      cloudServer.closeAllConnections();
      db.close();
    })();
    return shuttingDown;
  };

  const waitUntilAvailable = async (timeoutMs = 5_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sendPresence();
      const res = await fetchFn(`${dispatcherUrl}/status`, {
        headers: { authorization: `Bearer ${DEMO_SECRET}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          nodes?: Array<{ node?: string; state?: string }>;
        };
        const mini = body.nodes?.find((n) => n.node === "mini");
        if (mini?.state === "available") return;
      } else {
        await res.body?.cancel();
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("ebbgate try: node mini did not become available in time");
  };

  return {
    dispatcherUrl,
    runnerKind,
    envPath,
    get localHits() {
      return stats.localHits;
    },
    get cloudHits() {
      return stats.cloudHits;
    },
    get privateToCloud() {
      return stats.privateToCloud;
    },
    waitUntilAvailable,
    shutdown,
  };
}
