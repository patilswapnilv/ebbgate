import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import {
  type AuditKind,
  baseTaskId,
  heldByReason,
  listAudit,
  listWaiting,
  MAX_AUDIT_LIMIT,
  presenceSummary,
  queueCounts,
} from "../services/audit.js";
import { budgetSnapshot } from "../services/budgets.js";
import { countPendingDeferred, resolveCoveringRunId } from "../services/queue.js";
import { getRunOutcome, listInFlightRuns, listRecentDecisions } from "../services/runs.js";

/** How many waiting tasks `/status` lists (counts always cover all of them). */
export const STATUS_WAITING_LIMIT = 100;
const GROUPING_SCAN_LIMIT = 10_000;
const ID = /^[A-Za-z0-9._:-]{1,160}$/;

export function statusRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/status", (c) => {
    // `read` scope; legacy `paperclip.sharedSecret` still grants full access.
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const presence = c.get("presence");
    const db = c.get("db");
    const nodes = presence.listNodeStatuses();
    const waiting = listWaiting(db, GROUPING_SCAN_LIMIT);
    const byReason = heldByReason(waiting);
    const includeSlow = c.req.query("includeSlow") === "1" || c.req.query("includeSlow") === "true";
    const discovery = c.get("discovery").getSnapshot({ includeSlow });
    return c.json({
      generatedAt: c.get("now")().toISOString(),
      presence: presenceSummary(nodes),
      queue: queueCounts(db),
      waiting: waiting.slice(0, STATUS_WAITING_LIMIT),
      heldByReason: byReason,
      topReason: byReason[0] ?? null,
      // Spend / budget summary (privacy-safe counters only).
      budgets: budgetSnapshot(db, c.get("config"), c.get("now")()),
      // v0.1 fields, kept for existing clients.
      nodes,
      queueDepth: countPendingDeferred(db),
      // Payloads never leave the dispatcher through /status.
      inFlight: listInFlightRuns(db).map(({ payload_json: _payload, ...run }) => run),
      recentDecisions: listRecentDecisions(db, 20),
      // AgentBar: hardware + redacted providers (never apiKey).
      hardware: discovery.hardware,
      providers: discovery.providers,
      localModels: discovery.models,
    });
  });

  /**
   * GET /decisions?taskId=&agentId=&kind=route|admission&limit=
   * The audit log, newest first. No payloads, no secrets.
   */
  app.get("/decisions", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const taskId = c.req.query("taskId");
    const agentId = c.req.query("agentId");
    const kind = c.req.query("kind");
    const limitRaw = c.req.query("limit");
    if (taskId !== undefined && !ID.test(taskId)) return c.json({ error: "invalid taskId" }, 400);
    if (agentId !== undefined && !ID.test(agentId))
      return c.json({ error: "invalid agentId" }, 400);
    if (kind !== undefined && kind !== "route" && kind !== "admission")
      return c.json({ error: 'kind must be "route" or "admission"' }, 400);
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_LIMIT)
        return c.json({ error: `limit must be 1..${MAX_AUDIT_LIMIT}` }, 400);
    }
    const db = c.get("db");
    // Aliased run ids (duplicate deferrals for the same issue) resolve to the
    // covering deferred run so `why B` finds the held row.
    const resolvedTaskId = taskId ? resolveCoveringRunId(db, taskId) : undefined;
    const decisions = listAudit(db, {
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(kind ? { kind: kind as AuditKind } : {}),
      limit,
    });
    const waiting = taskId
      ? (listWaiting(db, GROUPING_SCAN_LIMIT).find(
          (w) =>
            baseTaskId(w.taskId) === baseTaskId(taskId) ||
            (resolvedTaskId !== undefined && baseTaskId(w.taskId) === baseTaskId(resolvedTaskId)),
        ) ?? null)
      : undefined;
    const outcome = taskId
      ? (getRunOutcome(db, taskId) ??
        (resolvedTaskId && resolvedTaskId !== taskId ? getRunOutcome(db, resolvedTaskId) : null))
      : undefined;
    return c.json({
      decisions,
      ...(waiting !== undefined ? { waiting } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
    });
  });

  return app;
}
