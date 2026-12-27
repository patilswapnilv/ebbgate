import type { EbbgateConfig, EbbgateEventV1 } from "@ebbgate/core";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import type { Db } from "../db/index.js";
import { emitProxyStateChanged } from "../proxy/events.js";
import { BUNDLED_PRICING_UPDATED_AT } from "../proxy/pricing-bundled.js";
import type { ProxyRuntime } from "../proxy/runtime.js";
import {
  clearProxyState,
  isProxyPaused,
  listProxyState,
  PROXY_SCOPE_ALL,
  projectScope,
  setProxyState,
} from "../proxy/state.js";
import {
  listProxyRequests,
  MAX_PROXY_REQUEST_LIMIT,
  type ProxyRequestRecord,
  proxyPeriodStart,
  sumProjectSpendUsd,
} from "../proxy/store.js";
import { budgetSnapshot, fromMicroUsd } from "../services/budgets.js";
import type { EventBus } from "../services/events.js";
import { createEventStream } from "../services/sse.js";

const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_PROXY_PORT = 8791;

interface ScopeOk {
  ok: true;
  scope: string;
  project: string | null;
}
type ScopeResult = ScopeOk | { ok: false };

function parseScope(raw: unknown): ScopeResult {
  if (raw === undefined || raw === "all")
    return { ok: true, scope: PROXY_SCOPE_ALL, project: null };
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const project = (raw as Record<string, unknown>).project;
    if (typeof project === "string" && PROJECT_NAME.test(project)) {
      return { ok: true, scope: projectScope(project), project };
    }
  }
  return { ok: false };
}

function proxyEnabled(config: EbbgateConfig): boolean {
  return config.proxy?.enabled ?? false;
}

function proxyPort(config: EbbgateConfig): number {
  return config.proxy?.port ?? DEFAULT_PROXY_PORT;
}

function pausedScopes(db: Db): string[] {
  return listProxyState(db)
    .filter((s) => s.state === "paused")
    .map((s) => s.scope);
}

/** Snapshot of the proxy's live/persisted state shared by the control routes. */
function proxyStatus(
  db: Db,
  config: EbbgateConfig,
  runtime: ProxyRuntime,
  project: string | null,
): { enabled: boolean; port: number; paused: boolean; pausedScopes: string[]; inFlight: number } {
  const globalPaused = pausedScopes(db).includes(PROXY_SCOPE_ALL);
  const paused = globalPaused || (project !== null && isProxyPaused(db, project).paused);
  return {
    enabled: proxyEnabled(config),
    port: proxyPort(config),
    paused,
    pausedScopes: pausedScopes(db),
    inFlight: runtime.aborts?.count(project ?? undefined) ?? 0,
  };
}

interface Totals {
  requests: number;
  ok: number;
  blocked: number;
  errors: number;
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  costUsd: number;
  localCostUsd: number;
}

function proxyTotals(db: Db, opts: { since: string; project?: string }): Totals {
  const where = ["created_at >= ?"];
  const params: unknown[] = [opts.since];
  if (opts.project) {
    where.push("project = ?");
    params.push(opts.project);
  }
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS requests,
         COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok,
         COALESCE(SUM(CASE WHEN outcome LIKE 'blocked_%' THEN 1 ELSE 0 END), 0) AS blocked,
         COALESCE(SUM(CASE WHEN outcome IN ('upstream_error', 'client_abort') THEN 1 ELSE 0 END), 0) AS errors,
         COALESCE(SUM(tokens_in), 0) AS tokens_in,
         COALESCE(SUM(tokens_out), 0) AS tokens_out,
         COALESCE(SUM(tokens_cache_read), 0) AS tokens_cache_read,
         COALESCE(SUM(tokens_cache_write), 0) AS tokens_cache_write,
         COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd,
         COALESCE(SUM(local_cost_micro_usd), 0) AS local_cost_micro_usd
       FROM proxy_requests WHERE ${where.join(" AND ")}`,
    )
    .get(...params) as {
    requests: number;
    ok: number;
    blocked: number;
    errors: number;
    tokens_in: number;
    tokens_out: number;
    tokens_cache_read: number;
    tokens_cache_write: number;
    cost_micro_usd: number;
    local_cost_micro_usd: number;
  };
  return {
    requests: Number(row.requests),
    ok: Number(row.ok),
    blocked: Number(row.blocked),
    errors: Number(row.errors),
    tokensIn: Number(row.tokens_in),
    tokensOut: Number(row.tokens_out),
    tokensCacheRead: Number(row.tokens_cache_read),
    tokensCacheWrite: Number(row.tokens_cache_write),
    costUsd: fromMicroUsd(Number(row.cost_micro_usd)),
    localCostUsd: fromMicroUsd(Number(row.local_cost_micro_usd)),
  };
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/** Fraction of the UTC day/month elapsed so far, clamped to (0, 1]. */
function elapsedFraction(now: Date, kind: "daily" | "monthly"): number {
  const start = new Date(proxyPeriodStart(now, kind)).getTime();
  const end =
    kind === "daily"
      ? start + 24 * 60 * 60 * 1000
      : Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const frac = (now.getTime() - start) / (end - start);
  return Math.min(Math.max(frac, 1e-9), 1);
}

/** Seconds until the end of the UTC day / UTC month. */
function secondsUntilReset(now: Date, kind: "daily" | "monthly"): number {
  const start = new Date(proxyPeriodStart(now, kind)).getTime();
  const end =
    kind === "daily"
      ? start + 24 * 60 * 60 * 1000
      : Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max(0, Math.round((end - now.getTime()) / 1000));
}

/** Elapsed seconds in the period, floored at 60 to avoid wild rates after reset. */
function elapsedSeconds(now: Date, kind: "daily" | "monthly"): number {
  const start = new Date(proxyPeriodStart(now, kind)).getTime();
  return Math.max(60, Math.round((now.getTime() - start) / 1000));
}

/** ASCII human duration: `<1m`, `42m`, `4h 20m`, `3d 4h`. */
function humanDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return "<1m";
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${String(mins).padStart(2, "0")}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

interface Exhaustion {
  burnUsdPerHour: number;
  secondsUntilReset: number;
  projectedExhaustionSeconds: number | null;
  willLastUntilReset: boolean;
  label: string;
}

/**
 * "Will this budget last until reset?" — a decision on top of the existing
 * pace numbers. `spentUsd` includes reservations (same as the pace).
 */
function exhaustionEntry(
  now: Date,
  kind: "daily" | "monthly",
  spentUsd: number,
  capUsd: number | null,
): Exhaustion {
  const reset = secondsUntilReset(now, kind);
  const burnUsdPerHour = round6((spentUsd / elapsedSeconds(now, kind)) * 3600);
  if (capUsd === null) {
    return {
      burnUsdPerHour,
      secondsUntilReset: reset,
      projectedExhaustionSeconds: null,
      willLastUntilReset: true,
      label: "No cap",
    };
  }
  if (spentUsd >= capUsd) {
    return {
      burnUsdPerHour,
      secondsUntilReset: reset,
      projectedExhaustionSeconds: 0,
      willLastUntilReset: false,
      label: "Cap reached",
    };
  }
  if (burnUsdPerHour === 0) {
    return {
      burnUsdPerHour,
      secondsUntilReset: reset,
      projectedExhaustionSeconds: null,
      willLastUntilReset: true,
      label: "Lasts until reset",
    };
  }
  const projectedExhaustionSeconds = Math.round(((capUsd - spentUsd) / burnUsdPerHour) * 3600);
  const willLastUntilReset = projectedExhaustionSeconds >= reset;
  return {
    burnUsdPerHour,
    secondsUntilReset: reset,
    projectedExhaustionSeconds,
    willLastUntilReset,
    label: willLastUntilReset
      ? "Lasts until reset"
      : `Runs out in ${humanDuration(projectedExhaustionSeconds)}`,
  };
}

interface PaceEntry {
  spentUsd: number;
  capUsd: number | null;
  ratio: number | null;
  elapsedFraction: number;
  projectedUsd: number;
  status: "no_cap" | "exceeded" | "ahead" | "on_track";
  exhaustion: Exhaustion;
}

function paceEntry(
  now: Date,
  kind: "daily" | "monthly",
  spentUsd: number,
  capUsd: number | null,
  exhaustionCapUsd = capUsd,
): PaceEntry {
  const elapsed = elapsedFraction(now, kind);
  const projectedUsd = round6(spentUsd / elapsed);
  const ratio =
    capUsd === null
      ? null
      : capUsd <= 0
        ? spentUsd > 0
          ? Math.max(1, spentUsd)
          : 1
        : spentUsd / capUsd;
  let status: PaceEntry["status"];
  if (capUsd === null) status = "no_cap";
  else if (spentUsd >= capUsd) status = "exceeded";
  else if (projectedUsd > capUsd) status = "ahead";
  else status = "on_track";
  return {
    spentUsd,
    capUsd,
    ratio,
    elapsedFraction: elapsed,
    projectedUsd,
    status,
    exhaustion: exhaustionEntry(now, kind, spentUsd, exhaustionCapUsd),
  };
}

function backgroundExhaustionCap(
  config: EbbgateConfig,
  project: string,
  capUsd: number | null,
): number | null {
  const policy = config.proxy?.projects[project];
  const reservePct = config.budgets?.reservePct ?? 0;
  if (capUsd === null || policy?.priority !== "background" || reservePct <= 0) return capUsd;
  return capUsd * (1 - reservePct / 100);
}

function listProjectNames(db: Db, config: EbbgateConfig, monthStart: string): string[] {
  const seen = new Set<string>();
  for (const key of Object.keys(config.proxy?.projects ?? {})) seen.add(key);
  const rows = db
    .prepare("SELECT DISTINCT project FROM proxy_requests WHERE created_at >= ?")
    .all(monthStart) as Array<{ project: string }>;
  for (const r of rows) seen.add(r.project);
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function recentRecord(r: ProxyRequestRecord): Record<string, unknown> {
  return {
    id: r.id,
    project: r.project,
    tier: r.tier,
    provider: r.provider,
    model: r.model,
    requestedModel: r.requestedModel,
    location: r.location,
    stream: r.stream,
    status: r.status,
    outcome: r.outcome,
    blockReason: r.blockReason,
    reroutedLocal: r.reroutedLocal,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    tokensCacheRead: r.tokensCacheRead,
    tokensCacheWrite: r.tokensCacheWrite,
    usageSource: r.usageSource,
    costUsd: fromMicroUsd(r.costMicroUsd),
    localCostUsd: fromMicroUsd(r.localCostMicroUsd),
    costSource: r.costSource,
    latencyMs: r.latencyMs,
    ttfbMs: r.ttfbMs,
    createdAt: r.createdAt,
  };
}

function handleSpend(c: Context<AppEnv>): Response {
  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const db = c.get("db");
  const config = c.get("config");
  const runtime = c.get("proxyRuntime");
  const now = c.get("now")();

  const projectRaw = c.req.query("project");
  if (projectRaw !== undefined && !PROJECT_NAME.test(projectRaw)) {
    return c.json({ error: "invalid project" }, 400);
  }
  const project = projectRaw ?? null;

  const sinceRaw = c.req.query("since");
  let since: string | null = null;
  if (sinceRaw !== undefined) {
    if (Number.isNaN(Date.parse(sinceRaw))) return c.json({ error: "invalid since" }, 400);
    since = new Date(sinceRaw).toISOString();
  }

  const limitRaw = c.req.query("limit");
  let limit = 50;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROXY_REQUEST_LIMIT) {
      return c.json({ error: `limit must be 1..${MAX_PROXY_REQUEST_LIMIT}` }, 400);
    }
  }

  const dayStart = proxyPeriodStart(now, "daily");
  const monthStart = proxyPeriodStart(now, "monthly");
  const applyToLocal = config.budgets?.applyToLocal ?? false;

  const today = proxyTotals(db, { since: dayStart, ...(project ? { project } : {}) });
  const month = proxyTotals(db, { since: monthStart, ...(project ? { project } : {}) });
  const sinceTotals = since ? proxyTotals(db, { since, ...(project ? { project } : {}) }) : null;

  let dailyPace: PaceEntry;
  let monthlyPace: PaceEntry;
  if (project) {
    const policy = config.proxy?.projects[project];
    const dailyCap = policy?.dailyUsd ?? null;
    const monthlyCap = policy?.monthlyUsd ?? null;
    dailyPace = paceEntry(
      now,
      "daily",
      sumProjectSpendUsd(db, project, dayStart, applyToLocal),
      dailyCap,
      backgroundExhaustionCap(config, project, dailyCap),
    );
    monthlyPace = paceEntry(
      now,
      "monthly",
      sumProjectSpendUsd(db, project, monthStart, applyToLocal),
      monthlyCap,
      backgroundExhaustionCap(config, project, monthlyCap),
    );
  } else {
    const snap = budgetSnapshot(db, config, now);
    dailyPace = paceEntry(now, "daily", snap.daily.spentUsd, snap.daily.capUsd);
    monthlyPace = paceEntry(now, "monthly", snap.monthly.spentUsd, snap.monthly.capUsd);
  }

  const projects = listProjectNames(db, config, monthStart).map((name) => {
    const policy = config.proxy?.projects[name];
    const requestsToday = proxyTotals(db, { since: dayStart, project: name }).requests;
    return {
      project: name,
      todayUsd: sumProjectSpendUsd(db, name, dayStart, applyToLocal),
      monthUsd: sumProjectSpendUsd(db, name, monthStart, applyToLocal),
      dailyCapUsd: policy?.dailyUsd ?? null,
      monthlyCapUsd: policy?.monthlyUsd ?? null,
      requestsToday,
      paused: isProxyPaused(db, name).paused,
    };
  });

  const byProvider = groupQuery(
    db,
    `SELECT provider, location, COUNT(*) AS requests, COALESCE(SUM(cost_micro_usd), 0) AS cost
       FROM proxy_requests`,
    "provider, location",
    monthStart,
    project,
    (row) => ({
      provider: String(row.provider),
      location: String(row.location),
      requests: Number(row.requests),
      costUsd: fromMicroUsd(Number(row.cost)),
    }),
    "ORDER BY cost DESC, provider ASC",
  );

  const byModel = groupQuery(
    db,
    `SELECT provider, model, COUNT(*) AS requests,
            COALESCE(SUM(tokens_in), 0) AS tokens_in,
            COALESCE(SUM(tokens_out), 0) AS tokens_out,
            COALESCE(SUM(tokens_cache_read), 0) AS tokens_cache_read,
            COALESCE(SUM(tokens_cache_write), 0) AS tokens_cache_write,
            COALESCE(SUM(cost_micro_usd), 0) AS cost
       FROM proxy_requests`,
    "provider, model",
    monthStart,
    project,
    (row) => ({
      provider: String(row.provider),
      model: String(row.model),
      requests: Number(row.requests),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      tokensCacheRead: Number(row.tokens_cache_read),
      tokensCacheWrite: Number(row.tokens_cache_write),
      costUsd: fromMicroUsd(Number(row.cost)),
    }),
    "ORDER BY cost DESC, provider ASC, model ASC",
  );

  const locationRows = groupQuery(
    db,
    `SELECT location, COUNT(*) AS requests, COALESCE(SUM(cost_micro_usd), 0) AS cost
       FROM proxy_requests`,
    "location",
    monthStart,
    project,
    (row) => ({
      location: String(row.location),
      requests: Number(row.requests),
      costUsd: fromMicroUsd(Number(row.cost)),
    }),
    "",
  );
  const byLocation = { local: { requests: 0, costUsd: 0 }, hosted: { requests: 0, costUsd: 0 } };
  for (const l of locationRows) {
    if (l.location === "local") byLocation.local = { requests: l.requests, costUsd: l.costUsd };
    else if (l.location === "hosted")
      byLocation.hosted = { requests: l.requests, costUsd: l.costUsd };
  }

  const backgroundProjects = Object.entries(config.proxy?.projects ?? {})
    .filter(([, policy]) => policy.priority === "background")
    .map(([name]) => name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return c.json({
    generatedAt: now.toISOString(),
    proxy: proxyStatus(db, config, runtime, project),
    filter: { project, since },
    today,
    month,
    since: sinceTotals,
    pace: { daily: dailyPace, monthly: monthlyPace },
    tokens: {
      today: {
        tokensIn: today.tokensIn,
        tokensOut: today.tokensOut,
        tokensCacheRead: today.tokensCacheRead,
        tokensCacheWrite: today.tokensCacheWrite,
      },
      month: {
        tokensIn: month.tokensIn,
        tokensOut: month.tokensOut,
        tokensCacheRead: month.tokensCacheRead,
        tokensCacheWrite: month.tokensCacheWrite,
      },
    },
    reserve: {
      reservePct: config.budgets?.reservePct ?? 0,
      appliesTo: "background",
      backgroundProjects,
    },
    pricing: {
      useBundledTable: config.pricing?.useBundledTable ?? true,
      bundledUpdatedAt: BUNDLED_PRICING_UPDATED_AT,
    },
    projects,
    byProvider,
    byModel,
    byLocation,
    budgets: budgetSnapshot(db, config, now),
    recent: listProxyRequests(db, {
      limit,
      ...(project ? { project } : {}),
      ...(since ? { since } : {}),
    }).map(recentRecord),
  });
}

function groupQuery<T>(
  db: Db,
  select: string,
  groupBy: string,
  monthStart: string,
  project: string | null,
  map: (row: Record<string, unknown>) => T,
  orderBy: string,
): T[] {
  const where = ["created_at >= ?"];
  const params: unknown[] = [monthStart];
  if (project) {
    where.push("project = ?");
    params.push(project);
  }
  const rows = db
    .prepare(`${select} WHERE ${where.join(" AND ")} GROUP BY ${groupBy} ${orderBy}`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(map);
}

/** The `proxy.*` event types plus budget alerts the proxy stream carries. */
function isProxyStreamEvent(event: EbbgateEventV1): boolean {
  return (
    event.type.startsWith("proxy.") ||
    event.type === "budget.warning" ||
    event.type === "budget.exceeded"
  );
}

const PROXY_EVENT_TYPES = [
  "proxy.request.started",
  "proxy.request.completed",
  "proxy.request.blocked",
  "proxy.state.changed",
  "budget.warning",
  "budget.exceeded",
] as const;

function handleEvents(c: Context<AppEnv>): Response {
  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const projectRaw = c.req.query("project");
  if (projectRaw !== undefined && !PROJECT_NAME.test(projectRaw)) {
    return c.json({ error: "invalid project" }, 400);
  }
  const project = projectRaw ?? null;

  const typesRaw = c.req.query("types");
  let allow: Set<string> | null = null;
  if (typesRaw !== undefined) {
    const names = typesRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const known = new Set<string>(PROXY_EVENT_TYPES);
    for (const name of names) {
      if (!known.has(name)) return c.json({ error: `unknown event type: ${name}` }, 400);
    }
    allow = new Set(names);
  }

  const cursor = c.req.header("last-event-id")?.trim() || c.req.query("cursor")?.trim() || null;
  const events: EventBus = c.get("events");

  return createEventStream({
    events,
    cursor,
    signal: c.req.raw.signal,
    filter: (event) => {
      if (!isProxyStreamEvent(event)) return false;
      if (allow && !allow.has(event.type)) return false;
      if (project && event.type.startsWith("proxy.request.")) {
        const dataProject = (event.data as { project?: unknown }).project;
        if (dataProject !== project) return false;
      }
      return true;
    },
  });
}

async function readJsonBody(
  c: Context<AppEnv>,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const raw = await c.req.text();
  if (raw.trim().length === 0) return { ok: true, body: {} };
  const contentType = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return { ok: false, response: c.json({ error: "content-type must be application/json" }, 415) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: c.json({ error: "invalid JSON body" }, 400) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: c.json({ error: "invalid JSON body" }, 400) };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

async function handleStop(c: Context<AppEnv>, pauseOnly: boolean): Promise<Response> {
  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const read = await readJsonBody(c);
  if (!read.ok) return read.response;
  const body = read.body;

  const scope = parseScope(body.scope);
  if (!scope.ok) return c.json({ error: "invalid scope" }, 400);

  const modeRaw = body.mode === undefined ? "pause" : body.mode;
  if (modeRaw !== "pause" && modeRaw !== "abort") {
    return c.json({ error: "invalid mode" }, 400);
  }
  if (pauseOnly && modeRaw === "abort") {
    return c.json({ error: "invalid mode" }, 400);
  }
  const mode = pauseOnly ? "pause" : (modeRaw as "pause" | "abort");

  const db = c.get("db");
  const config = c.get("config");
  const runtime = c.get("proxyRuntime");
  const now = c.get("now")();

  const alreadyPaused = pausedScopes(db).includes(scope.scope);
  setProxyState(db, scope.scope, "paused", now);

  let abortedInFlight = 0;
  if (mode === "abort") {
    abortedInFlight =
      scope.project === null
        ? (runtime.aborts?.abortAll() ?? 0)
        : (runtime.aborts?.abortProject(scope.project) ?? 0);
  }
  const changed = !alreadyPaused || abortedInFlight > 0;
  if (changed) {
    emitProxyStateChanged(
      runtime.events,
      { scope: scope.scope, state: "paused", mode, abortedInFlight },
      c.get("logger"),
    );
  }

  return c.json({
    ok: true,
    scope: scope.scope,
    mode,
    state: "paused",
    abortedInFlight,
    changed,
    updatedAt: now.toISOString(),
    proxy: proxyStatus(db, config, runtime, scope.project),
  });
}

async function handleResume(c: Context<AppEnv>): Promise<Response> {
  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const read = await readJsonBody(c);
  if (!read.ok) return read.response;
  const scope = parseScope(read.body.scope);
  if (!scope.ok) return c.json({ error: "invalid scope" }, 400);

  const db = c.get("db");
  const config = c.get("config");
  const runtime = c.get("proxyRuntime");
  const now = c.get("now")();

  const wasPaused = pausedScopes(db).includes(scope.scope);
  clearProxyState(db, scope.scope);
  if (wasPaused) {
    emitProxyStateChanged(
      runtime.events,
      { scope: scope.scope, state: "running", mode: "resume", abortedInFlight: 0 },
      c.get("logger"),
    );
  }

  return c.json({
    ok: true,
    scope: scope.scope,
    state: "running",
    changed: wasPaused,
    updatedAt: now.toISOString(),
    proxy: proxyStatus(db, config, runtime, scope.project),
  });
}

/**
 * AgentBar control plane for the localhost proxy (dispatcher listener):
 *   GET  /api/proxy/spend   — spend + budget-pace summary (read)
 *   GET  /api/proxy/events  — SSE stream of proxy events + budget alerts (read)
 *   POST /api/proxy/stop    — pause (and optionally abort in-flight) (control)
 *   POST /api/proxy/pause   — alias of stop, mode forced to pause (control)
 *   POST /api/proxy/resume  — clear pause for a scope (control)
 */
export function proxyControlRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/api/proxy/spend", (c) => handleSpend(c));
  app.get("/api/proxy/events", (c) => handleEvents(c));
  app.post("/api/proxy/stop", (c) => handleStop(c, false));
  app.post("/api/proxy/pause", (c) => handleStop(c, true));
  app.post("/api/proxy/resume", (c) => handleResume(c));
  return app;
}
