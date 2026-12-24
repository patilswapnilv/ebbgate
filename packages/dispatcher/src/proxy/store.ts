/**
 * Persistence for proxied requests (`proxy_requests`) and project spend sums.
 * Never stores prompts, messages, completions or header values.
 */

import type { Tier } from "@ebbgate/core";
import type { Db } from "../db/index.js";
import { sumSpend } from "../services/budgets.js";

export type ProxyOutcome =
  | "ok"
  | "upstream_error"
  | "blocked_budget"
  | "blocked_privacy"
  | "blocked_paused"
  | "client_abort";

/**
 * Namespace a proxy project for `spend_ledger.agent_id`. Proxy spend is not
 * agent spend: without this, a project whose name equals an agent id would
 * share caps with that agent.
 */
export function proxySpendAgentId(project: string): string {
  return `proxy:${project}`;
}

export interface ProxyRequestRecord {
  id: string;
  project: string;
  tier: Tier;
  provider: string;
  model: string;
  requestedModel: string;
  location: "local" | "hosted";
  stream: boolean;
  status: number | null;
  outcome: ProxyOutcome;
  blockReason: string | null;
  reroutedLocal: boolean;
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  usageSource: string;
  costMicroUsd: number;
  localCostMicroUsd: number;
  costSource: string;
  latencyMs: number | null;
  ttfbMs: number | null;
  createdAt: string;
}

export function insertProxyRequest(db: Db, r: ProxyRequestRecord): void {
  db.prepare(
    `INSERT INTO proxy_requests
       (id, project, tier, provider, model, requested_model, location, stream, status,
        outcome, block_reason, rerouted_local, tokens_in, tokens_out,
        tokens_cache_read, tokens_cache_write, usage_source,
        cost_micro_usd, local_cost_micro_usd, cost_source, latency_ms, ttfb_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.id,
    r.project,
    r.tier,
    r.provider,
    r.model,
    r.requestedModel,
    r.location,
    r.stream ? 1 : 0,
    r.status,
    r.outcome,
    r.blockReason,
    r.reroutedLocal ? 1 : 0,
    r.tokensIn,
    r.tokensOut,
    r.tokensCacheRead,
    r.tokensCacheWrite,
    r.usageSource,
    r.costMicroUsd,
    r.localCostMicroUsd,
    r.costSource,
    r.latencyMs,
    r.ttfbMs,
    r.createdAt,
  );
}

export interface ProxyRequestQuery {
  limit?: number;
  project?: string;
  since?: string;
}

export const MAX_PROXY_REQUEST_LIMIT = 500;

/** Newest first. Ids and counters only — never request/response content. */
export function listProxyRequests(db: Db, q: ProxyRequestQuery = {}): ProxyRequestRecord[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.project) {
    where.push("project = ?");
    params.push(q.project);
  }
  if (q.since) {
    where.push("created_at >= ?");
    params.push(q.since);
  }
  const limit = Math.min(Math.max(1, q.limit ?? 50), MAX_PROXY_REQUEST_LIMIT);
  const sql = `SELECT * FROM proxy_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY created_at DESC, id DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row.id),
    project: String(row.project),
    tier: row.tier as Tier,
    provider: String(row.provider),
    model: String(row.model),
    requestedModel: String(row.requested_model),
    location: row.location as "local" | "hosted",
    stream: Number(row.stream) !== 0,
    status: row.status === null || row.status === undefined ? null : Number(row.status),
    outcome: row.outcome as ProxyOutcome,
    blockReason: row.block_reason === null ? null : String(row.block_reason),
    reroutedLocal: Number(row.rerouted_local) !== 0,
    tokensIn: Number(row.tokens_in),
    tokensOut: Number(row.tokens_out),
    tokensCacheRead: Number(row.tokens_cache_read ?? 0),
    tokensCacheWrite: Number(row.tokens_cache_write ?? 0),
    usageSource: String(row.usage_source),
    costMicroUsd: Number(row.cost_micro_usd),
    localCostMicroUsd: Number(row.local_cost_micro_usd),
    costSource: String(row.cost_source),
    latencyMs:
      row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    ttfbMs: row.ttfb_ms === null || row.ttfb_ms === undefined ? null : Number(row.ttfb_ms),
    createdAt: String(row.created_at),
  }));
}

export function proxyPeriodStart(now: Date, kind: "daily" | "monthly"): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  if (kind === "monthly") return `${y}-${m}-01T00:00:00.000Z`;
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}T00:00:00.000Z`;
}

/**
 * Sum a project's spend in a window (USD). Uses the same rule as the
 * dispatcher's budget ledger: settled actuals count in their settlement window,
 * while unsettled reservations stay visible across period boundaries.
 */
export function sumProjectSpendUsd(
  db: Db,
  project: string,
  since: string,
  includeLocal: boolean,
): number {
  return sumSpend(db, {
    since,
    agentId: proxySpendAgentId(project),
    includeLocal,
  });
}
