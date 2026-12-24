import { readFileSync } from "node:fs";
import {
  EXPLAIN_EXIT,
  type ExplainDeps,
  ExplainUsageError,
  resolveExplainSecret,
} from "./explain.js";

/**
 * Proxy control commands against the dispatcher (AgentBar control plane):
 *   ebbgate proxy [status] [--project NAME] [--json]   proxy + spend + pace
 *   ebbgate proxy spend [--project NAME] [--since ISO] [--limit N] [--json]
 *   ebbgate proxy events [--project NAME] [--json]     live SSE (NDJSON with --json)
 *   ebbgate proxy pause  [--project NAME] [--json]     refuse new forwards
 *   ebbgate proxy stop   [--project NAME] [--abort] [--json]
 *   ebbgate proxy resume [--project NAME] [--json]
 *   ebbgate budget [--json]                            GET /budgets (+ proxy pace)
 *
 * These call the Pass 1 control routes on the dispatcher listener
 * (`GET /api/proxy/spend`, `GET /api/proxy/events`, `POST /api/proxy/{stop,pause,resume}`)
 * and the existing `GET /budgets`. The dispatcher token resolves like
 * `ebbgate status`: EG_PAPERCLIP_SECRET from the process environment or ./.env
 * (environment wins), or `--secret-file` / `--env`. Never argv, never printed.
 */

export interface ProxyDeps extends ExplainDeps {
  /** Abort streaming `proxy events` (tests / Ctrl-C). */
  signal?: AbortSignal;
}

const TIMEOUT_MS = 5_000;
const MAX_LIMIT = 500;
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const COMMON_VALUES = ["--dispatcher", "--secret-file", "--env", "--env-file"] as const;
const COMMON_BOOLEANS = ["--json", "--help", "-h"] as const;

const NO_SECRET =
  "no EG_PAPERCLIP_SECRET in the environment or .env; run this in the folder with ebbgate.yaml and .env, or pass --env PATH / --secret-file";

const PROXY_USAGE = `ebbgate proxy — inspect and steer the localhost proxy (dispatcher control plane)

Usage:
  ebbgate proxy [status] [--project NAME] [--oneline] [--json]
                                 proxy state, today/month spend and budget pace;
                                 --oneline prints one plain-ASCII statusline
                                 (daily pace, exhaustion, in-flight) for hooks
  ebbgate proxy spend [--project NAME] [--since ISO] [--limit N] [--json]
                                 spend breakdowns (project, provider, model, local vs
                                 hosted) and the recent requests list
  ebbgate proxy events [--project NAME] [--json]
                                 follow live proxy events (SSE) until Ctrl-C; --json
                                 prints one event per line (NDJSON)
  ebbgate proxy pause [--project NAME] [--json]
                                 refuse new requests (all projects, or one with --project)
  ebbgate proxy stop [--project NAME] [--abort] [--json]
                                 pause; --abort also aborts in-flight requests
  ebbgate proxy resume [--project NAME] [--json]
                                 clear the pause for the scope

Common flags: --dispatcher URL, --secret-file PATH, --env PATH, --json
The dispatcher token comes from EG_PAPERCLIP_SECRET (./.env or the environment).`;

const BUDGET_USAGE = `ebbgate budget — show spend caps and current spend

Usage:
  ebbgate budget [--json]

Reads GET /budgets (daily/monthly spent and cap, warnAt, applyToLocal, per-provider
and per-agent caps) and, when available, the proxy budget pace.

Common flags: --dispatcher URL, --secret-file PATH, --env PATH, --json
The dispatcher token comes from EG_PAPERCLIP_SECRET (./.env or the environment).`;

interface Parsed {
  dispatcher: string;
  secret: string | null;
  json: boolean;
  help: boolean;
  project: string | null;
  since: string | null;
  limit: number | null;
  abort: boolean;
  oneline: boolean;
  rest: string[];
}

function parseArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  readFile: (path: string) => string,
  warn: (line: string) => void,
  spec: { values: readonly string[]; booleans: readonly string[] },
): Parsed {
  const values = new Set([...COMMON_VALUES, ...spec.values]);
  const booleans = new Set([...COMMON_BOOLEANS, ...spec.booleans]);
  const flags = new Map<string, string>();
  const rest: string[] = [];
  let json = false;
  let help = false;
  let abort = false;
  let oneline = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith("-")) {
      rest.push(a);
      continue;
    }
    const [name, inline] = a.split(/=(.*)/s, 2) as [string, string | undefined];
    if (!values.has(name) && !booleans.has(name)) {
      throw new ExplainUsageError(`unknown flag ${name}`);
    }
    if (booleans.has(name) && inline !== undefined) {
      throw new ExplainUsageError(`${name} does not accept a value`);
    }
    if (name === "--json") {
      json = true;
      continue;
    }
    if (name === "--help" || name === "-h") {
      help = true;
      continue;
    }
    if (name === "--abort") {
      abort = true;
      continue;
    }
    if (name === "--oneline") {
      oneline = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith("--"))
      throw new ExplainUsageError(`${name} needs a value`);
    flags.set(name, value);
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

  const project = flags.get("--project") ?? null;
  if (project !== null && !PROJECT_NAME.test(project)) {
    throw new ExplainUsageError("--project must match [a-z0-9][a-z0-9_-]{0,63}");
  }

  const since = flags.get("--since") ?? null;
  if (since !== null && Number.isNaN(Date.parse(since))) {
    throw new ExplainUsageError("--since must be an ISO-8601 timestamp");
  }

  let limit: number | null = null;
  const limitRaw = flags.get("--limit");
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ExplainUsageError(`--limit must be an integer 1..${MAX_LIMIT}`);
    }
  }

  const secret = resolveExplainSecret(flags, env, cwd, readFile, warn);
  return {
    dispatcher,
    secret: secret || null,
    json,
    help,
    project,
    since,
    limit,
    abort,
    oneline,
    rest,
  };
}

function resolveDeps(deps: ProxyDeps) {
  return {
    env: deps.env ?? process.env,
    cwd: deps.cwd ?? process.cwd(),
    fetchFn: deps.fetch ?? fetch,
    out: deps.out ?? ((l: string) => process.stdout.write(`${l}\n`)),
    err: deps.err ?? ((l: string) => process.stderr.write(`${l}\n`)),
    readFile: deps.readFile ?? ((p: string) => readFileSync(p, "utf8")),
    now: deps.now ?? (() => new Date()),
    signal: deps.signal,
  };
}

type RequestResult = { ok: true; status: number; body: unknown } | { ok: false; message: string };

/** Read a JSON `{ "error": "..." }` body without ever printing non-JSON content. */
async function readErrorString(res: Response, signal?: AbortSignal): Promise<string | null> {
  let onAbort: (() => void) | null = null;
  try {
    const text = signal
      ? await new Promise<string>((resolve, reject) => {
          onAbort = () => {
            void res.body?.cancel().catch(() => {});
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          void res.text().then(resolve, reject);
        })
      : await res.text();
    if (text.length === 0) return null;
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const err = (parsed as { error?: unknown }).error;
      if (typeof err === "string" && err.length > 0 && err.length <= 200 && !err.includes("\n")) {
        return err;
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    /* not a JSON error object */
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  return null;
}

function httpMessage(status: number, serverError: string | null, control: boolean): string {
  if (status === 401) {
    return "unauthorized — check the dispatcher token (EG_PAPERCLIP_SECRET, --secret-file or --env)";
  }
  if (status === 403 && control) return "forbidden — this token needs the `control` scope";
  if (status === 404 && control) {
    return "this dispatcher does not have the proxy control API (needs a newer Ebbgate)";
  }
  if (serverError) return `HTTP ${status}: ${serverError}`;
  return `HTTP ${status}`;
}

async function request(
  c: Parsed,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; control?: boolean },
  fetchFn: typeof fetch,
): Promise<RequestResult> {
  if (!c.secret) return { ok: false, message: NO_SECRET };
  const headers: Record<string, string> = { authorization: `Bearer ${c.secret}` };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  try {
    const res = await fetchFn(`${c.dispatcher}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const serverError = await readErrorString(res);
      return { ok: false, message: httpMessage(res.status, serverError, init.control ?? false) };
    }
    return { ok: true, status: res.status, body: await res.json() };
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

function money(n: number | null | undefined): string {
  if (n === null || n === undefined) return "no cap";
  return `$${n.toFixed(4)}`;
}

/** Compact USD for the one-line statusline. */
function money2(n: number): string {
  return `$${n.toFixed(2)}`;
}

function pct(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

interface SpendProxy {
  enabled: boolean;
  port: number;
  paused: boolean;
  pausedScopes: string[];
  inFlight: number;
}

interface SpendTotals {
  requests: number;
  ok: number;
  blocked: number;
  errors: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  localCostUsd: number;
}

interface PaceExhaustion {
  burnUsdPerHour: number;
  secondsUntilReset: number;
  projectedExhaustionSeconds: number | null;
  willLastUntilReset: boolean;
  label: string;
}

interface PaceEntry {
  spentUsd: number;
  capUsd: number | null;
  ratio: number | null;
  projectedUsd: number;
  status: string;
  exhaustion?: PaceExhaustion | undefined;
}

interface Tokens {
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
}

interface SpendBody {
  generatedAt: string;
  proxy: SpendProxy;
  filter: { project: string | null; since: string | null };
  today: SpendTotals;
  month: SpendTotals;
  pace: { daily: PaceEntry; monthly: PaceEntry };
  tokens?: { today: Tokens; month: Tokens } | undefined;
  reserve?: { reservePct: number; appliesTo: string; backgroundProjects: string[] } | undefined;
  pricing?: { useBundledTable: boolean; bundledUpdatedAt: string } | undefined;
  projects: Array<{
    project: string;
    todayUsd: number;
    monthUsd: number;
    dailyCapUsd: number | null;
    monthlyCapUsd: number | null;
    requestsToday: number;
    paused: boolean;
  }>;
  byProvider: Array<{ provider: string; location: string; requests: number; costUsd: number }>;
  byModel: Array<{
    provider: string;
    model: string;
    requests: number;
    tokensIn: number;
    tokensOut: number;
    tokensCacheRead?: number | undefined;
    tokensCacheWrite?: number | undefined;
    costUsd: number;
  }>;
  byLocation: {
    local: { requests: number; costUsd: number };
    hosted: { requests: number; costUsd: number };
  };
  recent: Array<{
    id: string;
    project: string;
    provider: string;
    model: string;
    location: string;
    stream: boolean;
    status: number;
    outcome: string;
    blockReason: string | null;
    tokensIn: number;
    tokensOut: number;
    tokensCacheRead?: number | undefined;
    tokensCacheWrite?: number | undefined;
    costUsd: number;
    createdAt: string;
  }>;
}

function spendQuery(c: Parsed): string {
  const q = new URLSearchParams();
  if (c.project) q.set("project", c.project);
  if (c.since) q.set("since", c.since);
  if (c.limit !== null) q.set("limit", String(c.limit));
  const s = q.toString();
  return s.length > 0 ? `?${s}` : "";
}

function scopeOf(c: Parsed): "all" | { project: string } {
  return c.project ? { project: c.project } : "all";
}

function paceLine(label: string, p: PaceEntry): string {
  return `pace ${label}: ${p.status} ${money(p.spentUsd)} / ${money(p.capUsd)} (projected ${money(p.projectedUsd)})`;
}

/** `exhaustion daily: <label>` when the dispatcher reports it. */
function exhaustionLine(label: string, p: PaceEntry): string | null {
  if (!p.exhaustion) return null;
  return `exhaustion ${label}: ${p.exhaustion.label}`;
}

/** `cache today: read N write M (in T)` from the additive tokens object. */
function cacheLine(body: SpendBody): string | null {
  const t = body.tokens?.today;
  if (!t) return null;
  return `cache today: read ${t.tokensCacheRead} write ${t.tokensCacheWrite} (in ${t.tokensIn})`;
}

/** `reserve: N% reserved for interactive projects (background: ...)` when set. */
function reserveLine(body: SpendBody): string | null {
  const r = body.reserve;
  if (!r || r.reservePct <= 0) return null;
  const bg =
    r.backgroundProjects.length > 0 ? ` (background: ${r.backgroundProjects.join(", ")})` : "";
  return `reserve: ${r.reservePct}% reserved for interactive projects${bg}`;
}

/** One-line, plain-ASCII, no-colour statusline for shell prompts / hooks. */
function formatOneline(body: SpendBody): string {
  const p = body.proxy;
  const prefix = body.filter.project ? `ebbgate[${body.filter.project}]` : "ebbgate";
  const daily = body.pace.daily;
  const label = (
    daily.exhaustion?.label ?? (daily.capUsd === null ? "No cap" : "unknown")
  ).toLowerCase();
  const spentCap =
    daily.capUsd === null
      ? money2(daily.spentUsd)
      : `${money2(daily.spentUsd)}/${money2(daily.capUsd)} (${Math.round((daily.ratio ?? 0) * 100)}%)`;
  const parts: string[] = [];
  if (!p.enabled) parts.push("proxy disabled");
  if (p.paused) parts.push("PAUSED");
  parts.push(spentCap);
  parts.push(label);
  parts.push(`${p.inFlight} in-flight`);
  return `${prefix}: ${parts.join(" | ")}`;
}

function formatProxyStatus(body: SpendBody): string[] {
  const p = body.proxy;
  const scopeNote = p.pausedScopes.length > 0 ? ` (scopes: ${p.pausedScopes.join(", ")})` : "";
  const lines = [
    `proxy: ${p.enabled ? "enabled" : "disabled"} (port ${p.port})`,
    `paused: ${p.paused ? "yes" : "no"}${scopeNote}`,
    `in-flight: ${p.inFlight}`,
  ];
  if (body.filter.project) lines.push(`project: ${body.filter.project}`);
  lines.push(
    `today: ${body.today.requests} requests (${body.today.ok} ok, ${body.today.blocked} blocked, ${body.today.errors} errors), ${money(body.today.costUsd)}`,
  );
  lines.push(`month: ${body.month.requests} requests, ${money(body.month.costUsd)}`);
  lines.push(paceLine("daily", body.pace.daily));
  lines.push(paceLine("monthly", body.pace.monthly));
  for (const l of [
    exhaustionLine("daily", body.pace.daily),
    exhaustionLine("monthly", body.pace.monthly),
    cacheLine(body),
    reserveLine(body),
  ]) {
    if (l) lines.push(l);
  }
  return lines;
}

/** `cache r/w N/M` when the row reports cache tokens. */
function cacheSuffix(row: {
  tokensCacheRead?: number | undefined;
  tokensCacheWrite?: number | undefined;
}): string {
  const read = row.tokensCacheRead ?? 0;
  const write = row.tokensCacheWrite ?? 0;
  if (read === 0 && write === 0) return "";
  return `  cache r/w ${read}/${write}`;
}

function formatSpend(body: SpendBody): string[] {
  const lines: string[] = [`proxy spend (${body.generatedAt})`];
  if (body.filter.project) lines.push(`project: ${body.filter.project}`);
  lines.push(
    `today: ${body.today.requests} requests (${body.today.ok} ok, ${body.today.blocked} blocked, ${body.today.errors} errors), ${money(body.today.costUsd)}`,
  );
  lines.push(`month: ${body.month.requests} requests, ${money(body.month.costUsd)}`);
  lines.push(paceLine("daily", body.pace.daily));
  lines.push(paceLine("monthly", body.pace.monthly));
  for (const l of [
    exhaustionLine("daily", body.pace.daily),
    exhaustionLine("monthly", body.pace.monthly),
    cacheLine(body),
    reserveLine(body),
  ]) {
    if (l) lines.push(l);
  }

  if (body.projects.length > 0) {
    lines.push("by project:");
    for (const p of body.projects) {
      lines.push(
        `  ${p.project}  today ${money(p.todayUsd)}  month ${money(p.monthUsd)}  ` +
          `cap daily ${money(p.dailyCapUsd)} / monthly ${money(p.monthlyCapUsd)}  ` +
          `requests ${p.requestsToday}  paused ${p.paused ? "yes" : "no"}`,
      );
    }
  }
  if (body.byProvider.length > 0) {
    lines.push("by provider:");
    for (const p of body.byProvider) {
      lines.push(`  ${p.provider} (${p.location})  ${p.requests} requests  ${money(p.costUsd)}`);
    }
  }
  if (body.byModel.length > 0) {
    lines.push("by model:");
    for (const m of body.byModel) {
      lines.push(
        `  ${m.provider}/${m.model}  ${m.requests} requests  in ${m.tokensIn} out ${m.tokensOut}${cacheSuffix(m)}  ${money(m.costUsd)}`,
      );
    }
  }
  lines.push("by location:");
  lines.push(
    `  local   ${body.byLocation.local.requests} requests  ${money(body.byLocation.local.costUsd)}`,
  );
  lines.push(
    `  hosted  ${body.byLocation.hosted.requests} requests  ${money(body.byLocation.hosted.costUsd)}`,
  );

  lines.push(`recent (${body.recent.length}):`);
  for (const r of body.recent) {
    const status = r.status > 0 ? ` ${r.status}` : "";
    lines.push(
      `  ${r.createdAt}  ${r.project}  ${r.provider}/${r.model}  ${r.outcome}${status}  ` +
        `in ${r.tokensIn} out ${r.tokensOut}${cacheSuffix(r)}  ${money(r.costUsd)}`,
    );
  }
  return lines;
}

function formatStateChange(
  verb: string,
  body: {
    scope: string;
    mode?: string;
    state: string;
    abortedInFlight?: number;
    changed: boolean;
    proxy: { paused: boolean; pausedScopes: string[] };
  },
): string[] {
  const lines = [`proxy ${verb}: scope ${body.scope}, state ${body.state}`];
  if (body.mode) lines[lines.length - 1] += `, mode ${body.mode}`;
  if (body.abortedInFlight !== undefined) {
    lines.push(`aborted in-flight: ${body.abortedInFlight}`);
  }
  lines.push(`changed: ${body.changed ? "yes" : "no"}`);
  if (verb === "resume" && body.proxy.paused) {
    const scopes = body.proxy.pausedScopes.join(", ") || "all";
    lines.push(`note: the proxy is still paused (scopes: ${scopes})`);
  }
  return lines;
}

function formatEventLine(raw: unknown): string {
  const event = (raw ?? {}) as Record<string, unknown>;
  const type = typeof event.type === "string" ? event.type : "event";
  const ts = typeof event.ts === "string" ? event.ts : "";
  const data = (event.data ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
  let summary = "";
  switch (type) {
    case "proxy.request.started":
      summary = `${str(data.project)} ${str(data.provider)}/${str(data.model)}${data.stream ? " stream" : ""}`;
      break;
    case "proxy.request.completed":
      summary =
        `${str(data.project)} ${str(data.provider)}/${str(data.model)} ${str(data.outcome)}` +
        ` in ${str(data.tokensIn)} out ${str(data.tokensOut)} ${money(data.costUsd as number)}`;
      break;
    case "proxy.request.blocked":
      summary = `${str(data.project)} ${str(data.reason)} ${str(data.status)}`;
      break;
    case "proxy.state.changed":
      summary = `${str(data.scope)} ${str(data.state)} (${str(data.mode)}) aborted ${str(data.abortedInFlight)}`;
      break;
    case "budget.warning":
    case "budget.exceeded":
      summary = `${str(data.scope)} ${money(data.spentUsd as number)} / ${money(data.capUsd as number)}`;
      break;
    default:
      break;
  }
  return `${ts} ${type}${summary ? ` ${summary}` : ""}`.trim();
}

/** Parse SSE frames from a stream; ignore comments and tolerate chunk splitting. */
function emitFrame(frame: string, json: boolean, out: (line: string) => void): void {
  if (frame.trim().length === 0) return;
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      let v = line.slice(5);
      if (v.startsWith(" ")) v = v.slice(1);
      dataLines.push(v);
    }
  }
  if (dataLines.length === 0) return;
  let event: unknown;
  try {
    event = JSON.parse(dataLines.join("\n"));
  } catch {
    return;
  }
  if (json) out(JSON.stringify(event));
  else out(formatEventLine(event));
}

async function consumeSse(
  res: Response,
  json: boolean,
  out: (line: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const body = res.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        emitFrame(frame, json, out);
        idx = buffer.indexOf("\n\n");
      }
    }
  } catch (err) {
    if (!signal.aborted) throw err;
    /* explicit cancellation is a clean stop */
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function runEvents(c: Parsed, d: ReturnType<typeof resolveDeps>): Promise<number> {
  if (!c.secret) {
    d.err(`ebbgate proxy events: ${NO_SECRET}`);
    return EXPLAIN_EXIT.error;
  }
  const controller = new AbortController();
  let removeSignals: (() => void) | null = null;
  if (d.signal) {
    if (d.signal.aborted) controller.abort();
    else d.signal.addEventListener("abort", () => controller.abort(), { once: true });
  } else {
    const onSignal = (): void => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    removeSignals = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };
  }
  const path = `/api/proxy/events${spendQuery(c)}`;
  const setupAbort = new AbortController();
  const setupTimer = setTimeout(() => setupAbort.abort(), TIMEOUT_MS);
  const setupSignal = AbortSignal.any([controller.signal, setupAbort.signal]);
  try {
    const res = await d.fetchFn(`${c.dispatcher}${path}`, {
      headers: { authorization: `Bearer ${c.secret}` },
      signal: setupSignal,
    });
    if (!res.ok) {
      const serverError = await readErrorString(res, setupSignal);
      d.err(`ebbgate proxy events: ${httpMessage(res.status, serverError, false)}`);
      return EXPLAIN_EXIT.error;
    }
    clearTimeout(setupTimer);
    await consumeSse(res, c.json, d.out, controller.signal);
    return EXPLAIN_EXIT.ok;
  } catch (err) {
    if (controller.signal.aborted) return EXPLAIN_EXIT.ok;
    const timedOut =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    d.err(
      `ebbgate proxy events: ${timedOut ? "dispatcher did not answer in time" : "dispatcher unreachable"}`,
    );
    return EXPLAIN_EXIT.error;
  } finally {
    clearTimeout(setupTimer);
    removeSignals?.();
  }
}

const PROXY_SPECS: Record<string, { values: readonly string[]; booleans: readonly string[] }> = {
  status: { values: ["--project"], booleans: ["--oneline"] },
  spend: { values: ["--project", "--since", "--limit"], booleans: [] },
  events: { values: ["--project"], booleans: [] },
  pause: { values: ["--project"], booleans: [] },
  stop: { values: ["--project"], booleans: ["--abort"] },
  resume: { values: ["--project"], booleans: [] },
};

export async function runProxyCommand(argv: string[], deps: ProxyDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  const first = argv[0];
  const sub = first !== undefined && !first.startsWith("-") ? first : "status";
  const rest = first !== undefined && !first.startsWith("-") ? argv.slice(1) : argv;

  const spec = PROXY_SPECS[sub];
  if (!spec) {
    d.err(`ebbgate proxy: unknown subcommand ${sub}`);
    return EXPLAIN_EXIT.error;
  }

  let c: Parsed;
  try {
    c = parseArgs(rest, d.env, d.cwd, d.readFile, d.err, spec);
  } catch (e) {
    d.err(`ebbgate proxy ${sub}: ${(e as Error).message}`);
    return EXPLAIN_EXIT.error;
  }
  if (c.help) {
    d.out(PROXY_USAGE);
    return EXPLAIN_EXIT.ok;
  }
  if (c.rest.length > 0) {
    d.err(`ebbgate proxy ${sub}: unexpected argument ${c.rest[0]}`);
    return EXPLAIN_EXIT.error;
  }
  if (c.oneline && c.json) {
    d.err(`ebbgate proxy ${sub}: --oneline cannot be combined with --json`);
    return EXPLAIN_EXIT.error;
  }
  if (c.oneline && sub !== "status") {
    d.err(`ebbgate proxy ${sub}: --oneline is only valid on status`);
    return EXPLAIN_EXIT.error;
  }

  if (sub === "events") return runEvents(c, d);

  if (sub === "pause") {
    const r = await request(
      c,
      "/api/proxy/pause",
      { method: "POST", body: { scope: scopeOf(c) }, control: true },
      d.fetchFn,
    );
    return finishStateChange("pause", r, c, d);
  }
  if (sub === "stop") {
    const mode = c.abort ? "abort" : "pause";
    const r = await request(
      c,
      "/api/proxy/stop",
      { method: "POST", body: { scope: scopeOf(c), mode }, control: true },
      d.fetchFn,
    );
    return finishStateChange("stop", r, c, d);
  }
  if (sub === "resume") {
    const r = await request(
      c,
      "/api/proxy/resume",
      { method: "POST", body: { scope: scopeOf(c) }, control: true },
      d.fetchFn,
    );
    return finishStateChange("resume", r, c, d);
  }

  const r = await request(c, `/api/proxy/spend${spendQuery(c)}`, {}, d.fetchFn);
  if (!r.ok) {
    d.err(`ebbgate proxy ${sub}: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  const body = r.body as SpendBody;
  if (c.json) d.out(JSON.stringify(body, null, 2));
  else if (sub === "status" && c.oneline) d.out(formatOneline(body));
  else d.out((sub === "spend" ? formatSpend(body) : formatProxyStatus(body)).join("\n"));
  return EXPLAIN_EXIT.ok;
}

function finishStateChange(
  verb: string,
  r: RequestResult,
  c: Parsed,
  d: ReturnType<typeof resolveDeps>,
): number {
  if (!r.ok) {
    d.err(`ebbgate proxy ${verb}: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  if (c.json) d.out(JSON.stringify(r.body, null, 2));
  else {
    d.out(formatStateChange(verb, r.body as Parameters<typeof formatStateChange>[1]).join("\n"));
  }
  return EXPLAIN_EXIT.ok;
}

interface BudgetBody {
  generatedAt: string;
  budgets: {
    daily: { spentUsd: number; capUsd: number | null; ratio: number | null };
    monthly: { spentUsd: number; capUsd: number | null; ratio: number | null };
    warnAt: number;
    applyToLocal: boolean;
    providers: Array<{ key: string; spentUsd: number; capUsd: number }>;
    agents: Array<{ key: string; spentUsd: number; capUsd: number }>;
  };
}

function formatBudget(body: BudgetBody, proxySpend: SpendBody | null): string[] {
  const b = body.budgets;
  const lines = [`budgets (${body.generatedAt})`];
  lines.push(
    `daily:   spent ${money(b.daily.spentUsd)} / ${money(b.daily.capUsd)}  (${pct(b.daily.ratio)})`,
  );
  lines.push(
    `monthly: spent ${money(b.monthly.spentUsd)} / ${money(b.monthly.capUsd)}  (${pct(b.monthly.ratio)})`,
  );
  lines.push(`warnAt: ${pct(b.warnAt)}`);
  lines.push(`applyToLocal: ${b.applyToLocal ? "yes" : "no"}`);
  if (b.providers.length > 0) {
    lines.push("by provider:");
    for (const p of b.providers)
      lines.push(`  ${p.key}  ${money(p.spentUsd)} / ${money(p.capUsd)}`);
  }
  if (b.agents.length > 0) {
    lines.push("by agent:");
    for (const a of b.agents) lines.push(`  ${a.key}  ${money(a.spentUsd)} / ${money(a.capUsd)}`);
  }
  if (proxySpend) {
    lines.push(paceLine("daily", proxySpend.pace.daily));
    lines.push(paceLine("monthly", proxySpend.pace.monthly));
    for (const l of [
      exhaustionLine("daily", proxySpend.pace.daily),
      exhaustionLine("monthly", proxySpend.pace.monthly),
      reserveLine(proxySpend),
    ]) {
      if (l) lines.push(l);
    }
  }
  return lines;
}

export async function runBudgetCommand(argv: string[], deps: ProxyDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  let c: Parsed;
  try {
    c = parseArgs(argv, d.env, d.cwd, d.readFile, d.err, { values: [], booleans: [] });
  } catch (e) {
    d.err(`ebbgate budget: ${(e as Error).message}`);
    return EXPLAIN_EXIT.error;
  }
  if (c.help) {
    d.out(BUDGET_USAGE);
    return EXPLAIN_EXIT.ok;
  }
  if (c.rest.length > 0) {
    d.err(`ebbgate budget: unexpected argument ${c.rest[0]}`);
    return EXPLAIN_EXIT.error;
  }

  const r = await request(c, "/budgets", {}, d.fetchFn);
  if (!r.ok) {
    d.err(`ebbgate budget: ${r.message}`);
    return EXPLAIN_EXIT.error;
  }
  const body = r.body as BudgetBody;

  // Proxy pace is optional: an older dispatcher without the route still shows budgets.
  let proxySpend: SpendBody | null = null;
  const spend = await request(c, "/api/proxy/spend", {}, d.fetchFn);
  if (spend.ok) {
    const body2 = spend.body as SpendBody;
    if (body2.pace) proxySpend = body2;
  }

  if (c.json) d.out(JSON.stringify(body, null, 2));
  else d.out(formatBudget(body, proxySpend).join("\n"));
  return EXPLAIN_EXIT.ok;
}
