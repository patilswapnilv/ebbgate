import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_GATEWAY_URL,
  loadAgentRuntime,
  loadEnvFile,
  parseRunnerTimeoutMs,
  runDaemon,
  startRunnerShim,
} from "@ebbgate/agent";
import { type EbbgateConfig, loadConfig } from "@ebbgate/core";
// The side-effect-free entry: "@ebbgate/dispatcher" itself starts a server when it
// is the program being run, and the CLI bundle inlines it, so import /start only.
import { createPrettyDestination, type DispatcherServer, runMain } from "@ebbgate/dispatcher/start";
import { SECRETS_FILE } from "./generate/secrets-file.js";

/**
 * `ebbgate serve`: start the dispatcher in this process, the one-command
 * replacement for `node --env-file=.env …/dispatcher/dist/index.js`.
 */

export const SERVE_EXIT = { OK: 0, ERROR: 1, USAGE: 2 } as const;

export interface ServeArgs {
  config?: string;
  envFile?: string;
  /** Also run the runner shim in this process (one-machine setups). */
  withRunner?: boolean;
  /** Also run the presence agent in this process (one-machine / Linux). */
  withAgent?: boolean;
  /** OpenClaw gateway the in-process runner forwards to. */
  gateway?: string;
  /** Which node in ebbgate.yaml this machine is, when there are several. */
  node?: string;
  /** Force pino JSON logs even in a terminal. */
  jsonLogs?: boolean;
}

export const SERVE_USAGE =
  "usage: ebbgate serve [--config PATH] [--env PATH] [--with-runner [--gateway URL]] [--with-agent] [--node ID] [--json-logs]";

export function parseServeArgs(args: string[]): ServeArgs {
  const out: ServeArgs = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = args[i + 1];
    const takeValue = (): string => {
      if (!next || next.startsWith("--")) throw new Error(`${a} needs a value`);
      i++;
      return next;
    };
    if (a === "--config" || a === "-c") out.config = takeValue();
    else if (a === "--env" || a === "--env-file") out.envFile = takeValue();
    else if (a === "--with-runner") out.withRunner = true;
    else if (a === "--with-agent") out.withAgent = true;
    else if (a === "--gateway") out.gateway = takeValue();
    else if (a === "--node") out.node = takeValue();
    else if (a === "--json-logs") out.jsonLogs = true;
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

export interface ResolvedServe {
  configPath: string;
  /** Absolute env-file path when one was found or given. */
  envFile?: string;
}

/**
 * Same lookup as `ebbgate doctor`: --config -> EBBGATE_CONFIG -> ./ebbgate.yaml ->
 * ~/.ebbgate/ebbgate.yaml; the env file: --env -> EBBGATE_ENV_FILE -> .env next to
 * the config. Explicit paths must exist; the implicit .env is optional.
 */
export function resolveServePaths(
  args: ServeArgs,
  env: NodeJS.ProcessEnv,
  cwd: string,
): ResolvedServe {
  let configPath: string | undefined;
  if (args.config) configPath = resolve(cwd, args.config);
  else if (env.EBBGATE_CONFIG) configPath = resolve(cwd, env.EBBGATE_CONFIG);
  else {
    const local = resolve(cwd, "ebbgate.yaml");
    const home = env.HOME ? resolve(env.HOME, ".ebbgate", "ebbgate.yaml") : undefined;
    configPath = existsSync(local) ? local : home && existsSync(home) ? home : undefined;
  }
  if (!configPath) {
    throw new Error("no ebbgate.yaml in this directory; run `ebbgate init` or pass --config");
  }
  if (!existsSync(configPath)) {
    throw new Error(`config not found: ${configPath}; run \`ebbgate init\` or fix --config`);
  }

  const explicitEnv = args.envFile ?? env.EBBGATE_ENV_FILE;
  if (explicitEnv) {
    const envFile = resolve(cwd, explicitEnv);
    if (!existsSync(envFile)) throw new Error(`env file not found: ${envFile}`);
    return { configPath, envFile };
  }
  const candidate = resolve(dirname(configPath), SECRETS_FILE);
  return existsSync(candidate) ? { configPath, envFile: candidate } : { configPath };
}

/** The URL the server actually listens on (port 0 resolves to the bound port). */
export function listenUrl(server: Pick<Server, "address">): string {
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string") return String(addr ?? "");
  const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  return `http://${host}:${addr.port}`;
}

export interface ServeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Human-readable lines (stderr by default, so stdout stays pino JSON logs). */
  write?: (line: string) => void;
  /** Signals that stop the server. Injectable so tests never touch the real process. */
  signals?: Pick<NodeJS.Process, "once" | "off">;
  /** Whether stdout is a terminal (pretty logs). Defaults to process.stdout.isTTY. */
  isTTY?: boolean;
  /** For the gateway reachability check. */
  fetch?: typeof fetch;
}

export interface ServeHandle {
  code: number;
  server?: DispatcherServer;
  /** Resolves with the exit code once the server has shut down. */
  done: Promise<number>;
}

/**
 * Load the env file and config, start the dispatcher, print where it listens, and
 * stop it cleanly on SIGINT/SIGTERM. Never prints a secret value: only paths and URLs.
 */
export async function startServe(args: string[], opts: ServeOptions = {}): Promise<ServeHandle> {
  const write = opts.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const baseEnv = opts.env ?? process.env;
  const cwd = resolve(opts.cwd ?? process.cwd());
  const fail = (code: number, message: string): ServeHandle => {
    write(`ebbgate serve: ${message}`);
    return { code, done: Promise.resolve(code) };
  };

  let parsed: ServeArgs;
  try {
    parsed = parseServeArgs(args);
  } catch (err) {
    return fail(SERVE_EXIT.USAGE, `${(err as Error).message}\n${SERVE_USAGE}`);
  }
  if (parsed.gateway && !parsed.withRunner) {
    return fail(SERVE_EXIT.USAGE, `--gateway needs --with-runner\n${SERVE_USAGE}`);
  }
  if (parsed.node && !parsed.withRunner && !parsed.withAgent) {
    return fail(SERVE_EXIT.USAGE, `--node needs --with-runner or --with-agent\n${SERVE_USAGE}`);
  }

  let paths: ResolvedServe;
  let fileVars: Record<string, string> = {};
  try {
    paths = resolveServePaths(parsed, baseEnv, cwd);
    if (paths.envFile) {
      const loaded = loadEnvFile(paths.envFile);
      if (loaded.warning) write(`warning: ${loaded.warning}`);
      fileVars = loaded.vars;
    }
  } catch (err) {
    return fail(SERVE_EXIT.ERROR, (err as Error).message);
  }

  // Like `node --env-file`: variables already in the environment win over the file.
  const env: NodeJS.ProcessEnv = { ...fileVars, ...baseEnv, EBBGATE_CONFIG: paths.configPath };
  // Relative EBBGATE_DB (default ./data/ebbgate.db) resolves against cwd, as before.
  if (env.EBBGATE_DB && !env.EBBGATE_DB.startsWith("file:") && env.EBBGATE_DB !== ":memory:") {
    env.EBBGATE_DB = resolve(cwd, env.EBBGATE_DB);
  } else if (!env.EBBGATE_DB) {
    env.EBBGATE_DB = resolve(cwd, "data", "ebbgate.db");
  }

  // Pretty logs share the terminal with the lines below; pipes and --json-logs get JSON.
  const pretty = !parsed.jsonLogs && (opts.isTTY ?? Boolean(process.stdout.isTTY));
  const result = await runMain(
    env,
    write,
    pretty ? { logDestination: createPrettyDestination(write) } : {},
  );
  if (result.code !== 0) return { code: SERVE_EXIT.ERROR, done: Promise.resolve(SERVE_EXIT.ERROR) };
  const { server } = result;

  let runner: { server: Server; plan: RunnerPlan } | undefined;
  if (parsed.withRunner) {
    try {
      const plan = planRunner(loadConfig(readFileSync(paths.configPath, "utf8"), env), parsed, env);
      for (const warning of plan.warnings) write(`warning: ${warning}`);
      const shim = await startRunnerShim({
        port: plan.port,
        host: plan.host,
        gatewayUrl: plan.gatewayUrl,
        timeoutMs: plan.timeoutMs,
        log: write,
      });
      runner = { server: shim, plan };
    } catch (err) {
      await server.shutdown();
      return fail(SERVE_EXIT.ERROR, `runner: ${(err as Error).message}`);
    }
  }

  const url = listenUrl(server);
  let agent: { node: string; abort: AbortController; done: Promise<void> } | undefined;
  if (parsed.withAgent) {
    try {
      const agentEnv: NodeJS.ProcessEnv = {
        ...env,
        // Heartbeats must reach this process, not a remote publicUrl.
        EBBGATE_DISPATCHER_URL: url,
        ...(parsed.node ? { EBBGATE_NODE: parsed.node } : {}),
      };
      const runtime = loadAgentRuntime(agentEnv, {
        onWarning: (m) => write(`warning: ${m}`),
      });
      const abort = new AbortController();
      const done = runDaemon({
        config: runtime,
        signal: abort.signal,
        fetch: opts.fetch ?? fetch,
        log: (msg, err) =>
          write(err !== undefined ? `${msg}: ${(err as Error)?.message ?? String(err)}` : msg),
      });
      agent = { node: runtime.node, abort, done };
    } catch (err) {
      if (runner) {
        await new Promise<void>((closed) => {
          runner?.server.close(() => closed());
          runner?.server.closeAllConnections();
        });
      }
      await server.shutdown();
      return fail(SERVE_EXIT.ERROR, `agent: ${(err as Error).message}`);
    }
  }

  write(`ebbgate dispatcher listening on ${url}`);
  write(`  config: ${paths.configPath}`);
  write(`  env:    ${paths.envFile ?? "(process environment only)"}`);
  write(`  Paperclip http adapter → ${url}/run`);
  if (runner) {
    write(
      `  runner (node ${runner.plan.node}) listening on ${listenUrl(runner.server)} → ${runner.plan.gatewayUrl}`,
    );
  }
  if (agent) {
    write(`  presence agent (node ${agent.node}) posting to ${url}/presence`);
  }
  for (const warning of server.warnings) write(`WARN ${warning}`);
  write("  stop with Ctrl-C");
  if (runner) {
    const gatewayDown = await probeGateway(runner.plan.gatewayUrl, opts.fetch ?? fetch);
    if (gatewayDown) {
      write(
        `warning: no OpenClaw gateway answers at ${runner.plan.gatewayUrl} (${gatewayDown}); ` +
          "local runs fail with 502 until it is up. Start OpenClaw, or pass --gateway URL.",
      );
    }
  }

  const signals = opts.signals ?? process;
  const done = new Promise<number>((settle) => {
    const stop = (signal: NodeJS.Signals) => {
      for (const s of ["SIGINT", "SIGTERM"] as const) signals.off(s, stop);
      write(`ebbgate serve: ${signal} received, shutting down`);
      // Stop presence first, then the dispatcher (draining runs may need the runner).
      if (agent) agent.abort.abort();
      const closeRunner = () =>
        new Promise<void>((closed) => {
          if (!runner) return closed();
          runner.server.close(() => closed());
          runner.server.closeAllConnections();
        });
      const waitAgent = () => (agent ? agent.done.catch(() => undefined) : Promise.resolve());
      waitAgent()
        .then(() => server.shutdown())
        .then(closeRunner)
        .then(
          () => settle(SERVE_EXIT.OK),
          (err: unknown) => {
            write(`ebbgate serve: shutdown failed: ${(err as Error)?.message ?? String(err)}`);
            settle(SERVE_EXIT.ERROR);
          },
        );
    };
    signals.once("SIGINT", stop);
    signals.once("SIGTERM", stop);
  });
  return { code: SERVE_EXIT.OK, server, done };
}

/** CLI entry: resolves with the exit code once the server has stopped. */
export async function runServeCommand(args: string[], opts: ServeOptions = {}): Promise<number> {
  const handle = await startServe(args, opts);
  return handle.done;
}

export interface RunnerPlan {
  node: string;
  host: string;
  port: number;
  gatewayUrl: string;
  timeoutMs: number;
  warnings: string[];
}

const isLoopbackHost = (host: string) =>
  host === "localhost" || host === "[::1]" || host === "::1" || host.startsWith("127.");

/**
 * Where the in-process runner listens: on the host and port of this node's
 * `runner` URL in ebbgate.yaml, so the dispatcher reaches it without other config.
 * The forward is bounded by the dispatcher's own `server.runnerTimeoutMs`.
 */
export function planRunner(
  config: EbbgateConfig,
  args: Pick<ServeArgs, "node" | "gateway">,
  env: NodeJS.ProcessEnv,
): RunnerPlan {
  const ids = Object.keys(config.nodes);
  const node = args.node ?? (ids.length === 1 ? ids[0] : undefined);
  if (!node) {
    throw new Error(
      ids.length === 0
        ? "ebbgate.yaml has no nodes; add this machine under `nodes`"
        : `ebbgate.yaml has several nodes (${ids.join(", ")}); pass --node <id> for this machine`,
    );
  }
  const entry = config.nodes[node];
  if (!entry) throw new Error(`node "${node}" is not in ebbgate.yaml (nodes: ${ids.join(", ")})`);

  let url: URL;
  try {
    url = new URL(entry.runner);
  } catch {
    throw new Error(`nodes.${node}.runner is not a valid URL`);
  }
  const warnings: string[] = [];
  const loopback = isLoopbackHost(url.hostname);
  if (!loopback && !env.EBBGATE_RUNNER_HOST) {
    warnings.push(
      `nodes.${node}.runner is not a loopback URL, but the runner listens on 127.0.0.1. ` +
        `For one machine set it to http://127.0.0.1:${url.port || 8787}, or set EBBGATE_RUNNER_HOST.`,
    );
  }
  const host =
    env.EBBGATE_RUNNER_HOST ??
    (loopback
      ? url.hostname === "localhost"
        ? "127.0.0.1"
        : url.hostname.replace(/^\[|\]$/g, "")
      : "127.0.0.1");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const timeoutMs = env.EBBGATE_RUNNER_TIMEOUT_MS
    ? parseRunnerTimeoutMs(env.EBBGATE_RUNNER_TIMEOUT_MS)
    : config.server.runnerTimeoutMs;
  return {
    node,
    host,
    port,
    gatewayUrl: args.gateway ?? env.EBBGATE_GATEWAY_URL ?? DEFAULT_GATEWAY_URL,
    timeoutMs,
    warnings,
  };
}

/** Undefined when something answers HTTP at the gateway; otherwise why not. */
export async function probeGateway(
  gatewayUrl: string,
  fetchFn: typeof fetch,
  timeoutMs = 2_000,
): Promise<string | undefined> {
  try {
    const res = await fetchFn(gatewayUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    return undefined;
  } catch (err) {
    return (err as Error)?.name === "TimeoutError" ? "timed out" : "connection failed";
  }
}
