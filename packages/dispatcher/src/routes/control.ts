import type { ApiScope } from "@ebbgate/core";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi, extractBearer, tokenEquals } from "../auth.js";
import { budgetSnapshot, listSpend, MAX_SPEND_LIMIT, recordSpend } from "../services/budgets.js";
import {
  type ControlActorScope,
  listControlAudit,
  MAX_CONTROL_AUDIT_LIMIT,
} from "../services/control-audit.js";
import { registerRunProcess, stopTask } from "../services/stop.js";

const ID = /^[A-Za-z0-9._:-]{1,160}$/;

function actorScope(
  header: string | undefined,
  sharedSecret: string,
  scopes: readonly ApiScope[],
): ControlActorScope {
  const got = extractBearer(header);
  if (got !== null && tokenEquals(got, sharedSecret)) return "legacy";
  if (scopes.includes("control")) return "control";
  return "unknown";
}

async function handleStop(c: Context<AppEnv>): Promise<Response> {
  const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) return c.json({ error: "invalid id" }, 400);

  const config = c.get("config");
  const outcome = await stopTask(c.get("db"), {
    req: {
      taskId: id,
      actorScope: actorScope(
        c.req.header("authorization"),
        config.paperclip.sharedSecret,
        auth.scopes,
      ),
      at: c.get("now")().toISOString(),
    },
    config,
    inflight: c.get("inflight"),
    events: c.get("events"),
    processOps: c.get("processOps"),
  });

  const status =
    outcome.result === "not_found" ? 404 : outcome.result === "already_terminal" ? 409 : 200;
  return c.json(
    {
      id,
      result: outcome.result,
      signals: outcome.signals,
      ...(outcome.pid !== undefined ? { pid: outcome.pid } : {}),
      ...(outcome.agentId ? { agentId: outcome.agentId } : {}),
      was: outcome.was,
    },
    status,
  );
}

/**
 * Control-plane routes: stop/cancel, budgets, spend, control audit.
 */
export function controlRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/runs/:id/stop", (c) => handleStop(c));
  app.post("/tasks/:id/cancel", (c) => handleStop(c));

  /**
   * Register a verified local PID for a running task (control scope).
   * Used by local process managers / AgentBar before Stop.
   */
  app.post("/runs/:id/process", async (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const id = c.req.param("id") ?? "";
    if (!ID.test(id)) return c.json({ error: "invalid id" }, 400);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const o = body as Record<string, unknown>;
    const pid = o.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 2 ** 31 - 1) {
      return c.json({ error: "invalid pid" }, 400);
    }
    const processName =
      typeof o.processName === "string" && o.processName.length > 0 && o.processName.length <= 128
        ? o.processName
        : null;
    if (!processName) return c.json({ error: "processName required" }, 400);
    if (
      !registerRunProcess(c.get("db"), {
        runId: id,
        pid,
        processName,
      })
    ) {
      return c.json({ error: "run not running locally" }, 409);
    }
    return c.json({ ok: true, id, pid, processName });
  });

  app.get("/budgets", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    return c.json({
      generatedAt: c.get("now")().toISOString(),
      budgets: budgetSnapshot(c.get("db"), c.get("config"), c.get("now")()),
    });
  });

  app.get("/spend", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const agentId = c.req.query("agentId");
    const since = c.req.query("since");
    const limitRaw = c.req.query("limit");
    if (agentId !== undefined && !ID.test(agentId))
      return c.json({ error: "invalid agentId" }, 400);
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SPEND_LIMIT)
        return c.json({ error: `limit must be 1..${MAX_SPEND_LIMIT}` }, 400);
    }
    return c.json({
      generatedAt: c.get("now")().toISOString(),
      spend: listSpend(c.get("db"), {
        limit,
        ...(agentId ? { agentId } : {}),
        ...(since ? { since } : {}),
      }),
      budgets: budgetSnapshot(c.get("db"), c.get("config"), c.get("now")()),
    });
  });

  /**
   * Control-scoped: record estimated/actual spend for a run (AgentBar / runners).
   * Never accepts prompt bodies — cost counters only.
   */
  app.post("/spend", async (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const o = body as Record<string, unknown>;
    if (typeof o.runId !== "string" || !ID.test(o.runId))
      return c.json({ error: "invalid runId" }, 400);
    if (typeof o.agentId !== "string" || !ID.test(o.agentId))
      return c.json({ error: "invalid agentId" }, 400);
    if (o.target !== "local" && o.target !== "cloud" && o.target !== "paid")
      return c.json({ error: 'target must be "local", "cloud" or "paid"' }, 400);
    if (o.kind !== "estimated" && o.kind !== "actual")
      return c.json({ error: 'kind must be "estimated" or "actual"' }, 400);
    const costUsd = Number(o.costUsd);
    if (!Number.isFinite(costUsd) || costUsd < 0) return c.json({ error: "invalid costUsd" }, 400);
    recordSpend(c.get("db"), {
      runId: o.runId,
      agentId: o.agentId,
      ...(typeof o.provider === "string" ? { provider: o.provider } : {}),
      target: o.target,
      kind: o.kind,
      tokensIn: typeof o.tokensIn === "number" ? o.tokensIn : 0,
      tokensOut: typeof o.tokensOut === "number" ? o.tokensOut : 0,
      costUsd,
      createdAt: c.get("now")().toISOString(),
    });
    return c.json({ ok: true }, 201);
  });

  app.get("/audit", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const taskId = c.req.query("taskId");
    const limitRaw = c.req.query("limit");
    if (taskId !== undefined && !ID.test(taskId)) return c.json({ error: "invalid taskId" }, 400);
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CONTROL_AUDIT_LIMIT)
        return c.json({ error: `limit must be 1..${MAX_CONTROL_AUDIT_LIMIT}` }, 400);
    }
    return c.json({
      generatedAt: c.get("now")().toISOString(),
      audit: listControlAudit(c.get("db"), {
        ...(taskId ? { taskId } : {}),
        limit,
      }),
    });
  });

  return app;
}
