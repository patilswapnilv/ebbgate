import {
  BUDGET_DEFAULTS,
  type Decision,
  type DecisionReason,
  type EbbgateConfig,
  overallState,
  type PresenceState,
  reasonFor,
  type Tier,
} from "@ebbgate/core";
import type { Db } from "../db/index.js";
import type { EventBus } from "./events.js";

/** One micro-USD = 1e-6 USD. Stored as INTEGER to avoid float drift. */
export const MICRO_USD = 1_000_000;

export type SpendTarget = "local" | "cloud" | "paid";
export type SpendKind = "estimated" | "actual";

export interface SpendEntry {
  runId: string;
  agentId: string;
  provider?: string;
  target: SpendTarget;
  kind: SpendKind;
  tokensIn?: number;
  tokensOut?: number;
  /** Cache-read tokens (subset of the provider's prompt count, or additional). */
  tokensCacheRead?: number;
  /** Cache-write tokens (subset of the provider's prompt count, or additional). */
  tokensCacheWrite?: number;
  /** Cost in USD (converted to micro-USD on write). */
  costUsd: number;
  createdAt: string;
}

export interface BudgetCapHit {
  scope: "daily" | "monthly" | "provider" | "agent";
  level: "warning" | "exceeded";
  capUsd: number;
  spentUsd: number;
  ratio: number;
  key?: string;
}

export interface BudgetSnapshot {
  daily: { spentUsd: number; capUsd: number | null; ratio: number | null };
  monthly: { spentUsd: number; capUsd: number | null; ratio: number | null };
  warnAt: number;
  applyToLocal: boolean;
  providers: Array<{ key: string; spentUsd: number; capUsd: number }>;
  agents: Array<{ key: string; spentUsd: number; capUsd: number }>;
}

function budgetsOf(config: Pick<EbbgateConfig, "budgets">) {
  return {
    dailyUsd: config.budgets?.dailyUsd,
    monthlyUsd: config.budgets?.monthlyUsd,
    perProviderUsd: config.budgets?.perProviderUsd ?? {},
    perAgentUsd: config.budgets?.perAgentUsd ?? {},
    warnAt: config.budgets?.warnAt ?? BUDGET_DEFAULTS.warnAt,
    applyToLocal: config.budgets?.applyToLocal ?? BUDGET_DEFAULTS.applyToLocal,
  };
}

/** Convert USD → micro-USD (rounded). */
export function toMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICRO_USD);
}

export function fromMicroUsd(micro: number): number {
  return micro / MICRO_USD;
}

/** Append a spend row. Never updates. */
export function recordSpend(db: Db, entry: SpendEntry): void {
  db.prepare(
    `INSERT INTO spend_ledger
       (run_id, agent_id, provider, target, kind, tokens_in, tokens_out,
        tokens_cache_read, tokens_cache_write, cost_micro_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.runId,
    entry.agentId,
    entry.provider ?? null,
    entry.target,
    entry.kind,
    entry.tokensIn ?? 0,
    entry.tokensOut ?? 0,
    entry.tokensCacheRead ?? 0,
    entry.tokensCacheWrite ?? 0,
    toMicroUsd(entry.costUsd),
    entry.createdAt,
  );
}

function periodStart(now: Date, kind: "daily" | "monthly"): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  if (kind === "monthly") return `${y}-${m}-01T00:00:00.000Z`;
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}T00:00:00.000Z`;
}

/**
 * Sum spend for a window. Per run_id: settled `actual` rows count in the window
 * where they settled (`created_at >= since`); unsettled `estimated`
 * reservations (no `actual` row yet) remain counted across UTC day/month
 * boundaries because their settlement will land in the current window.
 */
export function sumSpend(
  db: Db,
  opts: {
    since: string;
    agentId?: string;
    provider?: string;
    includeLocal: boolean;
  },
): number {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!opts.includeLocal) {
    where.push(`s.target IN ('cloud', 'paid')`);
  }
  if (opts.agentId) {
    where.push("s.agent_id = ?");
    params.push(opts.agentId);
  }
  if (opts.provider) {
    where.push("s.provider = ?");
    params.push(opts.provider);
  }
  where.push(
    `(
      (s.kind = 'actual' AND s.created_at >= ?)
      OR (
        s.kind = 'estimated'
        AND NOT EXISTS (
          SELECT 1 FROM spend_ledger a
          WHERE a.run_id = s.run_id AND a.kind = 'actual'
        )
      )
    )`,
  );
  params.push(opts.since);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(s.cost_micro_usd), 0) AS n
       FROM spend_ledger s
       WHERE ${where.join(" AND ")}`,
    )
    .get(...params) as { n: number };
  return fromMicroUsd(row.n);
}

/** Cap ratio for snapshots/events. Zero caps are a hard exceed with a finite ratio. */
function ratio(spent: number, cap: number): number {
  if (cap <= 0) return spent > 0 ? Math.max(1, spent) : 1;
  return spent / cap;
}

/**
 * Evaluate every configured cap. Returns soft warnings and hard exceeds for
 * the given agent/provider context (empty when no budgets configured).
 */
export function evaluateBudgets(
  db: Db,
  config: Pick<EbbgateConfig, "budgets">,
  args: {
    now: Date;
    agentId?: string;
    provider?: string;
    /** Proposed additional spend in USD (usually 0 for status). */
    proposedUsd?: number;
  },
): BudgetCapHit[] {
  const b = budgetsOf(config);
  if (
    b.dailyUsd === undefined &&
    b.monthlyUsd === undefined &&
    Object.keys(b.perProviderUsd).length === 0 &&
    Object.keys(b.perAgentUsd).length === 0
  ) {
    return [];
  }

  const hits: BudgetCapHit[] = [];
  const proposed = args.proposedUsd ?? 0;
  const includeLocal = b.applyToLocal;

  const check = (
    scope: BudgetCapHit["scope"],
    cap: number | undefined,
    spentBase: number,
    key?: string,
  ): void => {
    if (cap === undefined) return;
    const spent = spentBase + proposed;
    const r = ratio(spent, cap);
    if (r >= 1) {
      hits.push({
        scope,
        level: "exceeded",
        capUsd: cap,
        spentUsd: spent,
        ratio: r,
        ...(key ? { key } : {}),
      });
    } else if (r >= b.warnAt) {
      hits.push({
        scope,
        level: "warning",
        capUsd: cap,
        spentUsd: spent,
        ratio: r,
        ...(key ? { key } : {}),
      });
    }
  };

  check("daily", b.dailyUsd, sumSpend(db, { since: periodStart(args.now, "daily"), includeLocal }));
  check(
    "monthly",
    b.monthlyUsd,
    sumSpend(db, { since: periodStart(args.now, "monthly"), includeLocal }),
  );

  if (args.provider && b.perProviderUsd[args.provider] !== undefined) {
    check(
      "provider",
      b.perProviderUsd[args.provider],
      sumSpend(db, {
        since: periodStart(args.now, "monthly"),
        provider: args.provider,
        includeLocal,
      }),
      args.provider,
    );
  }
  if (args.agentId && b.perAgentUsd[args.agentId] !== undefined) {
    check(
      "agent",
      b.perAgentUsd[args.agentId],
      sumSpend(db, {
        since: periodStart(args.now, "monthly"),
        agentId: args.agentId,
        includeLocal,
      }),
      args.agentId,
    );
  }

  // Prefer exceeded over warning for the same scope (dedupe).
  const best = new Map<string, BudgetCapHit>();
  for (const h of hits) {
    const k = `${h.scope}:${h.key ?? ""}`;
    const prev = best.get(k);
    if (!prev || (prev.level === "warning" && h.level === "exceeded")) best.set(k, h);
  }
  return [...best.values()];
}

/** Read-scoped summary for GET /budgets and /status. */
export function budgetSnapshot(
  db: Db,
  config: Pick<EbbgateConfig, "budgets">,
  now: Date,
): BudgetSnapshot {
  const b = budgetsOf(config);
  const includeLocal = b.applyToLocal;
  const dailySpent = sumSpend(db, { since: periodStart(now, "daily"), includeLocal });
  const monthlySpent = sumSpend(db, { since: periodStart(now, "monthly"), includeLocal });

  const providers: BudgetSnapshot["providers"] = [];
  for (const [key, capUsd] of Object.entries(b.perProviderUsd)) {
    if (typeof capUsd !== "number") continue;
    providers.push({
      key,
      capUsd,
      spentUsd: sumSpend(db, {
        since: periodStart(now, "monthly"),
        provider: key,
        includeLocal,
      }),
    });
  }
  const agents: BudgetSnapshot["agents"] = [];
  for (const [key, capUsd] of Object.entries(b.perAgentUsd)) {
    if (typeof capUsd !== "number") continue;
    agents.push({
      key,
      capUsd,
      spentUsd: sumSpend(db, {
        since: periodStart(now, "monthly"),
        agentId: key,
        includeLocal,
      }),
    });
  }

  return {
    daily: {
      spentUsd: dailySpent,
      capUsd: b.dailyUsd ?? null,
      ratio: b.dailyUsd !== undefined ? ratio(dailySpent, b.dailyUsd) : null,
    },
    monthly: {
      spentUsd: monthlySpent,
      capUsd: b.monthlyUsd ?? null,
      ratio: b.monthlyUsd !== undefined ? ratio(monthlySpent, b.monthlyUsd) : null,
    },
    warnAt: b.warnAt,
    applyToLocal: b.applyToLocal,
    providers,
    agents,
  };
}

export interface SpendQuery {
  limit?: number;
  agentId?: string;
  since?: string;
}

export const MAX_SPEND_LIMIT = 500;

/** Newest first. Privacy-safe: ids and counters only. */
export function listSpend(
  db: Db,
  q: SpendQuery = {},
): Array<{
  id: number;
  runId: string;
  agentId: string;
  provider: string | null;
  target: SpendTarget;
  kind: SpendKind;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  createdAt: string;
}> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.agentId) {
    where.push("agent_id = ?");
    params.push(q.agentId);
  }
  if (q.since) {
    where.push("created_at >= ?");
    params.push(q.since);
  }
  const limit = Math.min(Math.max(1, q.limit ?? 50), MAX_SPEND_LIMIT);
  const sql = `SELECT * FROM spend_ledger ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY id DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit) as Array<{
    id: number;
    run_id: string;
    agent_id: string;
    provider: string | null;
    target: SpendTarget;
    kind: SpendKind;
    tokens_in: number;
    tokens_out: number;
    cost_micro_usd: number;
    created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    runId: r.run_id,
    agentId: r.agent_id,
    provider: r.provider,
    target: r.target,
    kind: r.kind,
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    costUsd: fromMicroUsd(r.cost_micro_usd),
    createdAt: r.created_at,
  }));
}

/**
 * Apply the budget gate to a policy decision.
 * - Soft warning → emit `budget.warning`, leave decision unchanged.
 * - Hard exceed on a paid/cloud action → rewrite to defer (or leave local alone
 *   unless `applyToLocal`).
 */
export function applyBudgetGate(
  db: Db,
  config: Pick<EbbgateConfig, "budgets">,
  args: {
    decision: Decision;
    agentId: string;
    tier: Tier;
    presence: PresenceState;
    now: Date;
    events?: EventBus;
    provider?: string;
  },
): Decision {
  const b = budgetsOf(config);
  const isPaidTarget =
    args.decision.action === "cloud" || (args.decision.action === "local" && b.applyToLocal);
  const evalArgs = {
    now: args.now,
    agentId: args.agentId,
    ...(args.provider ? { provider: args.provider } : {}),
  };

  if (!isPaidTarget && args.decision.action !== "cloud") {
    // Still emit soft warnings for status visibility when already over warnAt.
    const soft = evaluateBudgets(db, config, evalArgs).filter((h) => h.level === "warning");
    for (const h of soft) emitBudgetAlert(args.events, h);
    return args.decision;
  }

  const hits = evaluateBudgets(db, config, evalArgs);

  for (const h of hits.filter((x) => x.level === "warning")) {
    emitBudgetAlert(args.events, h);
  }

  const exceeded = hits.find((h) => h.level === "exceeded");
  if (!exceeded) return args.decision;

  emitBudgetAlert(args.events, exceeded);

  // Local free work: only block when applyToLocal.
  if (args.decision.action === "local" && !b.applyToLocal) return args.decision;

  const why: DecisionReason = reasonFor("HELD_BUDGET_EXCEEDED", {
    tier: args.tier,
    presence: args.presence,
    rule: args.decision.rule,
    detail: `${exceeded.scope}${exceeded.key ? `:${exceeded.key}` : ""} ${exceeded.spentUsd.toFixed(4)}/${exceeded.capUsd}`,
  });
  return {
    action: "defer",
    reason: why.text,
    notify: false,
    rule: args.decision.rule,
    why,
  };
}

function emitBudgetAlert(events: EventBus | undefined, hit: BudgetCapHit): void {
  if (!events) return;
  events.publish({
    type: hit.level === "exceeded" ? "budget.exceeded" : "budget.warning",
    data: {
      scope: hit.scope,
      level: hit.level,
      capUsd: hit.capUsd,
      spentUsd: hit.spentUsd,
      ratio: hit.ratio,
      ...(hit.key ? { key: hit.key } : {}),
    },
  });
}

/** Helper for callers that only have node statuses. */
export function presenceFromNodes(nodes: Parameters<typeof overallState>[0]): PresenceState {
  return overallState(nodes);
}
