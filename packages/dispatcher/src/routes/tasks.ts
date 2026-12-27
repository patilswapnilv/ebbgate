import { resolveTier, type TaskContext } from "@ebbgate/core";
import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import { logDemoDecision } from "../demo.js";
import { baseTaskId, listWaiting } from "../services/audit.js";
import {
  DIRECT_WAKE_REASON,
  directTaskPayload,
  parseDirectTask,
  TaskParseError,
} from "../services/parse-task.js";
import { getDeferredByRunId, resolveCoveringRunId } from "../services/queue.js";
import { routeAndDispatch } from "../services/route-task.js";
import { getRun, getRunOutcome, listInFlightRuns, listRecentDecisions } from "../services/runs.js";
import { capabilityFieldsWithHint } from "../services/task-capability.js";

const ID = /^[A-Za-z0-9._:-]{1,160}$/;

/**
 * Orchestrator-agnostic task ingress (AgentBar, CLI, scripts).
 * Auth: `control` for POST; `read` for GET. Never returns private bodies.
 */
export function tasksRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/tasks", async (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }

    let input: ReturnType<typeof parseDirectTask>;
    try {
      input = parseDirectTask(body);
    } catch (err) {
      const message = err instanceof TaskParseError ? err.message : "invalid payload";
      return c.json({ error: message }, 400);
    }

    const config = c.get("config");
    const db = c.get("db");
    const presence = c.get("presence");
    const now = c.get("now");
    const events = c.get("events");
    const logger = c.get("logger");
    const notifier = c.get("notifier");
    const inflight = c.get("inflight");
    const fetchFn = c.get("fetch");

    // Idempotent: same as /run.
    const queued = getDeferredByRunId(db, input.id);
    if (queued) {
      if (queued.status === "pending" || queued.status === "waking") {
        return c.json(
          {
            status: "accepted",
            action: "defer",
            id: input.id,
            reason: { code: "HELD_UNKNOWN", text: queued.reason },
            duplicate: true,
          },
          202,
        );
      }
      return c.json(
        { error: "duplicate run", status: queued.status, reason: queued.terminal_reason },
        409,
      );
    }
    const existing = getRun(db, input.id);
    if (existing && existing.status !== "failed") {
      return c.json({ error: "duplicate run", status: existing.status }, 409);
    }

    const tier = resolveTier(input.agent, config);
    // Direct tasks are not Paperclip issues — never invent an issueId.
    const task: TaskContext = {
      runId: input.id,
      agentId: input.agent,
      companyId: "",
      wakeReason: DIRECT_WAKE_REASON,
      tier,
      labels: input.labels,
      // Intensity/role/models from config; the body's intensity may only raise.
      ...capabilityFieldsWithHint(input.agent, config, input.intensity),
    };
    const storeBody = directTaskPayload(input);
    const nodes = presence.listNodeStatuses();
    const provider = config.cloud?.provider;

    const result = await routeAndDispatch(
      {
        db,
        config,
        events,
        notifier,
        logger,
        now,
        fetch: fetchFn,
        inflight,
        deferTtlHours: config.agents[input.agent]?.deferTtlHours,
      },
      {
        task,
        storeBody,
        forwardBody: storeBody,
        headers: c.req.raw.headers,
        nodes,
        resumeVia: "replay",
        ...(provider ? { provider } : {}),
      },
    );

    if (result.kind === "deferred") {
      logDemoDecision(c.get("demo"), { task, tier, nodes, decision: result.decision });
      return c.json(
        {
          status: "accepted",
          action: "defer",
          id: input.id,
          reason: { code: result.decision.why.code, text: result.decision.why.text },
          ...(result.duplicate ? { duplicate: true } : {}),
        },
        202,
      );
    }
    if (result.kind === "error") {
      return c.json({ error: result.error, id: input.id }, result.status);
    }
    logDemoDecision(c.get("demo"), { task, tier, nodes, decision: result.decision });
    // Attach decision headers for scripts (privacy-safe codes only).
    const res = result.response;
    const headers = new Headers(res.headers);
    headers.set("x-ebbgate-decision", result.decision.why.code);
    headers.set("x-ebbgate-id", input.id);
    if (result.decision.action === "local") {
      headers.set("x-ebbgate-node", result.decision.node);
    }
    return new Response(res.body, { status: res.status, headers });
  });

  /**
   * List recent tasks (ids / status / tier only — never payloads).
   */
  app.get("/tasks", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const db = c.get("db");
    const waiting = listWaiting(db, 100).map((w) => ({
      id: w.taskId,
      agentId: w.agentId,
      status: w.status,
      tier: w.tier,
      since: w.since,
      code: w.code,
      text: w.text,
    }));
    const inFlight = listInFlightRuns(db).map((r) => ({
      id: r.run_id,
      agentId: r.agent_id,
      status: r.status,
      target: r.target,
      nodeId: r.node_id,
      startedAt: r.started_at,
    }));
    const recent = listRecentDecisions(db, 20);
    return c.json({
      generatedAt: c.get("now")().toISOString(),
      waiting,
      inFlight,
      recentDecisions: recent,
    });
  });

  /**
   * Inspect one task: decision audit + waiting + outcome. No payloads.
   */
  app.get("/tasks/:id", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const id = c.req.param("id");
    if (!ID.test(id)) return c.json({ error: "invalid id" }, 400);
    const db = c.get("db");
    const resolved = resolveCoveringRunId(db, id);
    const deferred = getDeferredByRunId(db, id);
    const run = getRun(db, id) ?? (resolved !== id ? getRun(db, resolved) : undefined);
    const waiting =
      listWaiting(db, 10_000).find(
        (w) =>
          baseTaskId(w.taskId) === baseTaskId(id) || baseTaskId(w.taskId) === baseTaskId(resolved),
      ) ?? null;
    const outcome = getRunOutcome(db, id) ?? (resolved !== id ? getRunOutcome(db, resolved) : null);

    if (!deferred && !run && !waiting && !outcome) {
      return c.json({ error: "not found" }, 404);
    }

    return c.json({
      id,
      ...(resolved !== id ? { coveringId: resolved } : {}),
      agentId: run?.agent_id ?? deferred?.agent_id ?? waiting?.agentId ?? null,
      tier: deferred?.tier ?? waiting?.tier ?? null,
      // Public status only — never payload_json.
      run: run
        ? {
            status: run.status,
            target: run.target,
            nodeId: run.node_id,
            startedAt: run.started_at,
            finishedAt: run.finished_at,
            httpStatus: run.http_status,
          }
        : null,
      deferred: deferred
        ? {
            status: deferred.status,
            reason: deferred.reason,
            createdAt: deferred.created_at,
            terminalReason: deferred.terminal_reason,
          }
        : null,
      waiting,
      outcome,
    });
  });

  return app;
}
