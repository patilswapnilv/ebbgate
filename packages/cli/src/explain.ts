import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatDecisionLine,
  formatDispatcherStatus,
  formatSwiftBarMenu,
  formatWhy,
  loadEnvFile,
  printStatus,
  readMode,
  readNodeId,
  type StatusDecision,
  type SwiftBarDispatcherState,
} from "@ebbgate/agent";
import { SECRETS_FILE } from "./generate/secrets-file.js";

/**
 * Explainability commands against the dispatcher (all read-only, all behind the
 * shared secret):
 *   ebbgate status [--json|--swiftbar] presence, queue counts, why each task waits
 *   ebbgate why <taskId> [--json]      every decision for one task, and why
 *   ebbgate decisions [filters] [--json]  the audit log, newest first
 *
 * The secret is resolved like `ebbgate serve` / `task add`: EG_PAPERCLIP_SECRET
 * from the process environment or ./.env (environment wins), or `--secret-file`
 * / `--env`. Never argv, never printed.
 *
 * `--swiftbar` prints a SwiftBar / xbar plugin document and always exits 0 so a
 * missing dispatcher never crashes the menu bar.
 */

export const EXPLAIN_EXIT = { ok: 0, notFound: 1, error: 2 } as const;
const TIMEOUT_MS = 5_000;

export interface ExplainDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
  readFile?: (path: string) => string;
  now?: () => Date;
  /** Fallback for `ebbgate status` when no dispatcher secret is available. */
  localStatus?: () => Promise<string>;
}

export class ExplainUsageError extends Error {}

interface Common {
  dispatcher: string;
  secret: string | null;
  json: boolean;
  swiftbar: boolean;
  rest: string[];
  flags: Map<string, string>;
}

const VALUE_FLAGS = new Set([
  "--dispatcher",
  "--secret-file",
  "--env",
  "--env-file",
  "--task",
  "--agent",
  "--kind",
  "--limit",
]);

/**
 * Resolve EG_PAPERCLIP_SECRET the way `serve` / `task add` do: --secret-file
 * wins, else process env over --env / EBBGATE_ENV_FILE / ./.env.
 */
export function resolveExplainSecret(
  flags: Map<string, string>,
  env: NodeJS.ProcessEnv,
  cwd: string,
  readFile: (path: string) => string,
  warn: (line: string) => void,
): string | null {
  const secretFile = flags.get("--secret-file") ?? env.EBBGATE_SECRET_FILE;
  if (secretFile) return readFile(resolve(cwd, secretFile)).trim() || null;

  // Process env wins over the file when the variable is actually set (including
  // empty). An explicit `undefined` in a test deps object must not wipe ./.env.
  const fromProcess = env.EG_PAPERCLIP_SECRET;
  if (fromProcess !== undefined) return fromProcess.trim() || null;

  const explicitEnv = flags.get("--env") ?? flags.get("--env-file") ?? env.EBBGATE_ENV_FILE;
  const envPath = explicitEnv ? resolve(cwd, explicitEnv) : resolve(cwd, SECRETS_FILE);
  if (!explicitEnv && !existsSync(envPath)) return null;
  try {
    const loaded = loadEnvFile(envPath);
    if (loaded.warning) warn(`warning: ${loaded.warning}`);
    return loaded.vars.EG_PAPERCLIP_SECRET?.trim() || null;
  } catch (err) {
    if (explicitEnv) throw new ExplainUsageError((err as Error).message);
    return null;
  }
}

/** Split argv into value flags, boolean flags and positionals. Unknown flags are errors. */
export function parseExplainArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string,
  allowed: readonly string[],
  opts: { cwd?: string; warn?: (line: string) => void } = {},
): Common {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  let json = false;
  let swiftbar = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const [name, inline] = a.split(/=(.*)/s, 2) as [string, string | undefined];
    if (name === "--json") {
      json = true;
      continue;
    }
    if (name === "--swiftbar") {
      if (!allowed.includes("--swiftbar")) {
        throw new ExplainUsageError(`unknown flag ${name}`);
      }
      swiftbar = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name) || !allowed.includes(name)) {
      throw new ExplainUsageError(`unknown flag ${name}`);
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith("--"))
      throw new ExplainUsageError(`${name} needs a value`);
    flags.set(name, value);
  }
  if (json && swiftbar) {
    throw new ExplainUsageError("use either --json or --swiftbar, not both");
  }
  const dispatcher = (
    flags.get("--dispatcher") ??
    env.EBBGATE_DISPATCHER_URL ??
    "http://127.0.0.1:8790"
  ).replace(/\/+$/, "");
  try {
    new URL(dispatcher);
  } catch {
    throw new ExplainUsageError("--dispatcher must be a URL");
  }
  const cwd = opts.cwd ?? process.cwd();
  const warn = opts.warn ?? (() => {});
  const secret = resolveExplainSecret(flags, env, cwd, readFile, warn);
  return { dispatcher, secret: secret || null, json, swiftbar, rest, flags };
}

async function getJson(
  c: Common,
  path: string,
  fetchFn: typeof fetch,
): Promise<{ ok: true; body: unknown } | { ok: false; message: string }> {
  if (!c.secret) {
    return {
      ok: false,
      message:
        "no EG_PAPERCLIP_SECRET in the environment or .env; run this in the folder with ebbgate.yaml and .env, or pass --env PATH / --secret-file",
    };
  }
  try {
    const res = await fetchFn(`${c.dispatcher}${path}`, {
      headers: { authorization: `Bearer ${c.secret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, message: `dispatcher answered HTTP ${res.status}` };
    }
    return { ok: true, body: await res.json() };
  } catch (err) {
    const timedOut =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      message: timedOut
        ? `dispatcher did not answer within ${TIMEOUT_MS} ms`
        : "dispatcher unreachable",
    };
  }
}

function resolveDeps(deps: ExplainDeps) {
  return {
    env: deps.env ?? process.env,
    cwd: deps.cwd ?? process.cwd(),
    fetchFn: deps.fetch ?? fetch,
    out: deps.out ?? ((l: string) => process.stdout.write(`${l}\n`)),
    err: deps.err ?? ((l: string) => process.stderr.write(`${l}\n`)),
    readFile: deps.readFile ?? ((p: string) => readFileSync(p, "utf8")),
    now: deps.now ?? (() => new Date()),
  };
}

const SECRET_FLAGS = ["--dispatcher", "--secret-file", "--env", "--env-file"] as const;

function readLocalMode(): string {
  try {
    return readMode();
  } catch {
    return "auto";
  }
}

function emitSwiftBar(
  out: (line: string) => void,
  env: NodeJS.ProcessEnv,
  dispatcher: SwiftBarDispatcherState,
  now: Date,
): number {
  const menu = formatSwiftBarMenu({
    localMode: readLocalMode(),
    nodeId: readNodeId(env) ?? null,
    ebbgateBin: env.EBBGATE_BIN?.trim() || "ebbgate",
    dispatcher,
    now,
  });
  // formatSwiftBarMenu already ends with a newline; write once without an extra blank line.
  out(menu.endsWith("\n") ? menu.slice(0, -1) : menu);
  return EXPLAIN_EXIT.ok;
}

function classifyStatusFailure(message: string): SwiftBarDispatcherState {
  if (/no EG_PAPERCLIP_SECRET/i.test(message)) return { kind: "no-secret" };
  if (/HTTP 401/.test(message)) return { kind: "unauthorized" };
  if (/unreachable|did not answer/i.test(message)) return { kind: "stopped" };
  return { kind: "error", message };
}

/**
 * Compact proxy summary for `status --json`. Returns null when the dispatcher
 * has no proxy control route (404) or the request fails, so the status output is
 * unchanged on older dispatchers. Never throws.
 */
async function fetchProxySummary(
  c: Common,
  fetchFn: typeof fetch,
): Promise<Record<string, unknown> | null> {
  const r = await getJson(c, "/api/proxy/spend", fetchFn);
  if (!r.ok) return null;
  const body = r.body as {
    proxy?: { enabled?: unknown; paused?: unknown; pausedScopes?: unknown; inFlight?: unknown };
    today?: { costUsd?: unknown };
    pace?: { daily?: { status?: unknown }; monthly?: { status?: unknown } };
  };
  if (body === null || typeof body !== "object" || !body.proxy) return null;
  return {
    enabled: body.proxy.enabled === true,
    paused: body.proxy.paused === true,
    pausedScopes: Array.isArray(body.proxy.pausedScopes) ? body.proxy.pausedScopes : [],
    inFlight: typeof body.proxy.inFlight === "number" ? body.proxy.inFlight : 0,
    todayCostUsd: typeof body.today?.costUsd === "number" ? body.today.costUsd : 0,
    pace: {
      daily: body.pace?.daily?.status ?? null,
      monthly: body.pace?.monthly?.status ?? null,
    },
  };
}

/** `ebbgate status`. Without a dispatcher secret, falls back to the node-local view. */
export async function runStatusCommand(argv: string[], deps: ExplainDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  let c: Common;
  try {
    c = parseExplainArgs(argv, d.env, d.readFile, [...SECRET_FLAGS, "--swiftbar"], {
      cwd: d.cwd,
      warn: d.err,
    });
  } catch (e) {
    // SwiftBar must never crash the menu bar on a bad flag / path.
    if (argv.includes("--swiftbar")) {
      return emitSwiftBar(d.out, d.env, { kind: "error", message: (e as Error).message }, d.now());
    }
    d.err(`ebbgate status: ${(e as Error).message}`);
    return EXPLAIN_EXIT.error;
  }

  if (c.swiftbar) {
    if (!c.secret) {
      return emitSwiftBar(d.out, d.env, { kind: "no-secret" }, d.now());
    }
    const r = await getJson(c, "/status", d.fetchFn);
    if (!r.ok) {
      return emitSwiftBar(d.out, d.env, classifyStatusFailure(r.message), d.now());
    }
    return emitSwiftBar(d.out, d.env, { kind: "ok", body: r.body }, d.now());
  }

  if (!c.secret && !c.json) {
    d.out(await (deps.localStatus ?? (() => printStatus(d.env)))());
    return EXPLAIN_EXIT.ok;
  }
  const r = await getJson(c, "/status", d.fetchFn);
  if (!r.ok) {
    d.err(`ebbgate status: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  if (c.json) {
    const body = r.body as Record<string, unknown>;
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      const proxy = await fetchProxySummary(c, d.fetchFn);
      if (proxy) body.proxy = proxy;
    }
    d.out(JSON.stringify(r.body, null, 2));
    return EXPLAIN_EXIT.ok;
  }
  d.out(
    [
      `dispatcher: ${c.dispatcher}`,
      `local mode: ${readLocalMode()}`,
      ...formatDispatcherStatus(r.body, d.now()),
    ].join("\n"),
  );
  return EXPLAIN_EXIT.ok;
}

const TASK_ID = /^[A-Za-z0-9._:-]{1,160}$/;

/** `ebbgate why <taskId>`: exit 0 found, 1 no decisions recorded, 2 error. */
export async function runWhy(argv: string[], deps: ExplainDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  let c: Common;
  try {
    c = parseExplainArgs(argv, d.env, d.readFile, SECRET_FLAGS, {
      cwd: d.cwd,
      warn: d.err,
    });
  } catch (e) {
    d.err(`ebbgate why: ${(e as Error).message}`);
    return EXPLAIN_EXIT.error;
  }
  const taskId = c.rest[0];
  if (!taskId || c.rest.length > 1 || !TASK_ID.test(taskId)) {
    d.err("usage: ebbgate why <taskId> [--json]");
    return EXPLAIN_EXIT.error;
  }
  const r = await getJson(c, `/decisions?taskId=${encodeURIComponent(taskId)}&limit=50`, d.fetchFn);
  if (!r.ok) {
    d.err(`ebbgate why: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  const body = r.body as { decisions?: unknown[]; waiting?: unknown; outcome?: unknown };
  const found =
    (Array.isArray(body.decisions) && body.decisions.length > 0) ||
    !!body.waiting ||
    !!body.outcome;
  if (c.json) d.out(JSON.stringify({ taskId, ...body }, null, 2));
  else d.out(formatWhy(taskId, body, d.now()).join("\n"));
  return found ? EXPLAIN_EXIT.ok : EXPLAIN_EXIT.notFound;
}

/** `ebbgate decisions [--task ID] [--agent ID] [--kind route|admission] [--limit N]`. */
export async function runDecisions(argv: string[], deps: ExplainDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  let c: Common;
  try {
    c = parseExplainArgs(
      argv,
      d.env,
      d.readFile,
      [...SECRET_FLAGS, "--task", "--agent", "--kind", "--limit"],
      { cwd: d.cwd, warn: d.err },
    );
    if (c.rest.length > 0) throw new ExplainUsageError(`unexpected argument ${c.rest[0]}`);
  } catch (e) {
    d.err(`ebbgate decisions: ${(e as Error).message}`);
    return EXPLAIN_EXIT.error;
  }
  const q = new URLSearchParams();
  const task = c.flags.get("--task");
  const agent = c.flags.get("--agent");
  const kind = c.flags.get("--kind");
  if (task) q.set("taskId", task);
  if (agent) q.set("agentId", agent);
  if (kind) q.set("kind", kind);
  q.set("limit", c.flags.get("--limit") ?? "20");
  const r = await getJson(c, `/decisions?${q}`, d.fetchFn);
  if (!r.ok) {
    d.err(`ebbgate decisions: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  const decisions = (r.body as { decisions?: unknown }).decisions;
  const list = Array.isArray(decisions) ? (decisions as StatusDecision[]) : [];
  if (c.json) d.out(JSON.stringify(list, null, 2));
  else if (list.length === 0) d.out("no decisions recorded");
  else for (const entry of list) d.out(formatDecisionLine(entry));
  return EXPLAIN_EXIT.ok;
}
