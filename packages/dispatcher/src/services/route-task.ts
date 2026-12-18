import {
  type Decision,
  decide,
  type EbbgateConfig,
  type Intensity,
  isTwoAxisMode,
  mayRunInCloud,
  type NodeStatus,
  type TaskContext,
} from "@ebbgate/core";
import type { Db } from "../db/index.js";
import type { Logger } from "../logger.js";
import { applyBudgetGate, presenceFromNodes, recordSpend } from "./budgets.js";
import {
  type EventBus,
  emitTaskQueued,
  emitTaskRouted,
  emitTaskStarted,
  emitTaskTerminal,
} from "./events.js";
import type { InflightRegistry } from "./inflight.js";
import type { Notifier } from "./notifier.js";
import { expiryFor, persistDeferred, type ResumeVia } from "./queue.js";
import { relayResponse } from "./relay.js";
import { ebbgateHints, forwardToRunner, idempotencyKeyFor } from "./runner.js";
import { finishRun, insertRunning, markDispatched, recordDecision } from "./runs.js";
import { capabilityFieldsWithHint } from "./task-capability.js";

export interface RouteTaskDeps {
  db: Db;
  config: EbbgateConfig;
  events: EventBus;
  notifier: Notifier;
  logger: Logger;
  now: () => Date;
  fetch: typeof fetch;
  inflight: InflightRegistry;
  /** Optional per-agent defer TTL hours. */
  deferTtlHours?: number | undefined;
}

export interface RouteTaskInput {
  task: TaskContext;
  /** Body stored in SQLite and forwarded to the runner. */
  storeBody: unknown;
  /** Original request body when it differs from storeBody (Paperclip wakes). */
  forwardBody?: unknown;
  /** Incoming auth headers (forwarded to local runners). */
  headers: Headers;
  nodes: readonly NodeStatus[];
  /** Override the policy decision (tests / fail-closed annotation). */
  decision?: Decision;
  resumeVia: ResumeVia;
  /** Optional cloud provider id for budget accounting. */
  provider?: string;
  /**
   * Two-axis raise-only intensity inherited from an earlier hold on the issue.
   * Carried onto the persisted deferral / run row separately from the payload.
   * Omitted outside two-axis mode.
   */
  inheritedIntensity?: Intensity;
}

export type RouteTaskResult =
  | { kind: "deferred"; decision: Decision; duplicate?: boolean }
  | { kind: "relay"; response: Response; decision: Decision }
  | { kind: "error"; status: 409 | 500 | 502; error: string; decision?: Decision };

/**
 * Shared decide → audit → budget gate → persist/forward pipeline used by
 * `POST /run` (Paperclip) and `POST /tasks` (direct). Privacy invariants are
 * enforced again here via `decide()` and `mayRunInCloud`.
 */
export async function routeAndDispatch(
  deps: RouteTaskDeps,
  input: RouteTaskInput,
): Promise<RouteTaskResult> {
  const { db, config, events, notifier, logger, now, fetch: fetchFn, inflight } = deps;
  const decidedAt = now().toISOString();

  // Capability fields come from config on every path that reaches decide()
  // (I8). Idempotent when the caller already resolved them: a payload hint can
  // only raise intensity, never lower it.
  input = {
    ...input,
    task: {
      ...input.task,
      ...capabilityFieldsWithHint(input.task.agentId, config, input.task.intensity),
    },
  };

  let decision: Decision = input.decision ?? decide(input.task, input.nodes, config);
  // Trusted provider id from config (never from task payloads).
  const provider =
    input.provider ??
    (decision.action === "cloud" || decision.action === "defer"
      ? config.cloud?.provider
      : undefined);
  const routed: RouteTaskInput = provider ? { ...input, provider } : input;
  decision = applyBudgetGate(db, config, {
    decision,
    agentId: input.task.agentId,
    tier: input.task.tier,
    presence: presenceFromNodes(input.nodes),
    now: now(),
    events,
    ...(provider ? { provider } : {}),
  });

  recordDecision(db, {
    runId: input.task.runId,
    agentId: input.task.agentId,
    ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
    tier: input.task.tier,
    decision,
    decidedAt,
    // Two-axis: a capability hold's reason may not carry intensity, so record the
    // intensity the task was placed with. Presence-only mode stores null.
    ...(isTwoAxisMode(config.routing) ? { intensity: input.task.intensity } : {}),
  });
  emitTaskRouted(events, {
    taskId: input.task.runId,
    agentId: input.task.agentId,
    ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
    decision,
    ts: decidedAt,
  });

  if (decision.action === "defer") {
    const persisted = persistDeferred(db, {
      runId: input.task.runId,
      ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
      agentId: input.task.agentId,
      companyId: input.task.companyId,
      tier: input.task.tier,
      reason: decision.reason,
      payload: input.storeBody,
      createdAt: decidedAt,
      resumeVia: input.resumeVia,
      ...(input.inheritedIntensity ? { inheritedIntensity: input.inheritedIntensity } : {}),
      ...ttl(expiryFor(decidedAt, deps.deferTtlHours)),
    });
    if (!persisted.created) {
      return { kind: "deferred", decision, duplicate: true };
    }
    emitTaskQueued(events, {
      taskId: input.task.runId,
      agentId: input.task.agentId,
      ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
      tier: input.task.tier,
      code: decision.why.code,
      text: decision.why.text,
      ts: decidedAt,
    });
    if (decision.notify) {
      await notifier.notify("task_deferred", null, decision.reason);
    }
    return { kind: "deferred", decision };
  }

  const forwardBody = input.forwardBody ?? input.storeBody;

  if (decision.action === "cloud") {
    if (!mayRunInCloud(input.task.tier)) {
      logger.error({ runId: input.task.runId }, "refusing cloud dispatch for private tier");
      return {
        kind: "error",
        status: 500,
        error: "private tasks never run in the cloud",
        decision,
      };
    }
    const cloudRunner = config.cloud?.runner;
    if (!cloudRunner) {
      logger.error({ runId: input.task.runId }, "cloud action without a configured cloud runner");
      return { kind: "error", status: 500, error: "no cloud runner configured", decision };
    }
    const fresh = insertRunning(db, {
      runId: input.task.runId,
      ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
      agentId: input.task.agentId,
      companyId: input.task.companyId,
      target: "cloud",
      startedAt: decidedAt,
      payload: input.storeBody,
      ...(input.inheritedIntensity ? { inheritedIntensity: input.inheritedIntensity } : {}),
    });
    if (!fresh) return { kind: "error", status: 409, error: "duplicate run", decision };

    const ac = new AbortController();
    inflight.register(input.task.runId, {
      abort: ac,
      agentId: input.task.agentId,
      ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
      target: "cloud",
    });
    try {
      markDispatched(db, input.task.runId, now().toISOString());
      emitTaskStarted(events, {
        taskId: input.task.runId,
        agentId: input.task.agentId,
        ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
        tier: input.task.tier,
        target: "cloud",
        ts: now().toISOString(),
      });
      const result = await forwardToRunner(cloudRunner, forwardBody, input.headers, fetchFn, {
        timeoutMs: config.server.runnerTimeoutMs,
        idempotencyKey: idempotencyKeyFor(input.task.runId),
        forwardAuthorization: false,
        abortSignal: ac.signal,
        ...ebbgateHints(input.task, decision, config.routing),
      });
      settle(db, events, logger, now, input, "cloud", result.status);
      maybeRecordCost(db, routed, result.headers, "cloud", now().toISOString());
      return { kind: "relay", response: relayResponse(result), decision };
    } catch (err) {
      if (ac.signal.aborted) {
        // Stop path already marked cancelled; do not emit failed.
        logger.info({ runId: input.task.runId }, "cloud forward aborted by stop");
        return { kind: "error", status: 502, error: "run cancelled", decision };
      }
      if (finishRun(db, input.task.runId, "failed", now().toISOString(), 502)) {
        emitTaskTerminal(events, {
          outcome: "failed",
          taskId: input.task.runId,
          agentId: input.task.agentId,
          ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
          tier: input.task.tier,
          target: "cloud",
          httpStatus: 502,
          ts: now().toISOString(),
        });
      }
      logger.error({ err: String(err) }, "cloud forward failed");
      return { kind: "error", status: 502, error: "cloud runner unreachable", decision };
    } finally {
      inflight.take(input.task.runId);
    }
  }

  // local
  const nodeId = decision.node;
  const runnerUrl = Object.hasOwn(config.nodes, nodeId) ? config.nodes[nodeId]?.runner : undefined;
  if (!runnerUrl) {
    return { kind: "error", status: 500, error: `no runner for node ${nodeId}`, decision };
  }
  const fresh = insertRunning(db, {
    runId: input.task.runId,
    ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
    agentId: input.task.agentId,
    companyId: input.task.companyId,
    target: "local",
    nodeId,
    priority: decision.priority,
    startedAt: decidedAt,
    payload: input.storeBody,
    ...(input.inheritedIntensity ? { inheritedIntensity: input.inheritedIntensity } : {}),
  });
  if (!fresh) return { kind: "error", status: 409, error: "duplicate run", decision };

  const ac = new AbortController();
  inflight.register(input.task.runId, {
    abort: ac,
    agentId: input.task.agentId,
    ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
    target: "local",
    nodeId,
  });
  try {
    markDispatched(db, input.task.runId, now().toISOString());
    emitTaskStarted(events, {
      taskId: input.task.runId,
      agentId: input.task.agentId,
      ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
      tier: input.task.tier,
      target: "local",
      nodeId,
      priority: decision.priority,
      ts: now().toISOString(),
    });
    const result = await forwardToRunner(runnerUrl, forwardBody, input.headers, fetchFn, {
      timeoutMs: config.server.runnerTimeoutMs,
      idempotencyKey: idempotencyKeyFor(input.task.runId),
      abortSignal: ac.signal,
      ...ebbgateHints(input.task, decision, config.routing),
    });
    settle(db, events, logger, now, input, "local", result.status, nodeId);
    maybeRecordCost(db, routed, result.headers, "local", now().toISOString());
    return { kind: "relay", response: relayResponse(result), decision };
  } catch (err) {
    if (ac.signal.aborted) {
      logger.info({ runId: input.task.runId }, "local forward aborted by stop");
      return { kind: "error", status: 502, error: "run cancelled", decision };
    }
    if (!finishRun(db, input.task.runId, "failed", now().toISOString(), 502)) {
      logger.info({ runId: input.task.runId }, "local forward ended after the run was interrupted");
    } else {
      emitTaskTerminal(events, {
        outcome: "failed",
        taskId: input.task.runId,
        agentId: input.task.agentId,
        ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
        tier: input.task.tier,
        target: "local",
        nodeId,
        httpStatus: 502,
        ts: now().toISOString(),
      });
    }
    logger.error({ err: String(err) }, "local forward failed");
    return { kind: "error", status: 502, error: "local runner unreachable", decision };
  } finally {
    inflight.take(input.task.runId);
  }
}

function ttl(expiresAt: string | undefined): { expiresAt?: string } {
  return expiresAt ? { expiresAt } : {};
}

function settle(
  db: Db,
  events: EventBus,
  logger: Logger,
  now: () => Date,
  input: RouteTaskInput,
  target: "local" | "cloud",
  status: number,
  nodeId?: string,
): void {
  const outcome = status >= 200 && status < 300 ? "completed" : "failed";
  if (!finishRun(db, input.task.runId, outcome, now().toISOString(), status)) {
    logger.info(
      { runId: input.task.runId, status },
      "late runner response ignored; run was already re-decided",
    );
    return;
  }
  emitTaskTerminal(events, {
    outcome,
    taskId: input.task.runId,
    agentId: input.task.agentId,
    ...(input.task.issueId ? { issueId: input.task.issueId } : {}),
    tier: input.task.tier,
    target,
    ...(nodeId ? { nodeId } : {}),
    httpStatus: status,
    ts: now().toISOString(),
  });
}

/**
 * Record runner-reported cost when present. Headers only — never bodies.
 *   x-ebbgate-cost-usd, x-ebbgate-tokens-in, x-ebbgate-tokens-out
 */
function maybeRecordCost(
  db: Db,
  input: RouteTaskInput,
  headers: Headers,
  target: "local" | "cloud",
  at: string,
): void {
  const costRaw = headers.get("x-ebbgate-cost-usd");
  if (costRaw === null) return;
  const costUsd = Number(costRaw);
  if (!Number.isFinite(costUsd) || costUsd < 0) return;
  const tokensIn = Number(headers.get("x-ebbgate-tokens-in") ?? "0");
  const tokensOut = Number(headers.get("x-ebbgate-tokens-out") ?? "0");
  try {
    recordSpend(db, {
      runId: input.task.runId,
      agentId: input.task.agentId,
      ...(input.provider ? { provider: input.provider } : {}),
      target: target === "cloud" ? "cloud" : "local",
      kind: "actual",
      tokensIn: Number.isFinite(tokensIn) && tokensIn > 0 ? Math.floor(tokensIn) : 0,
      tokensOut: Number.isFinite(tokensOut) && tokensOut > 0 ? Math.floor(tokensOut) : 0,
      costUsd,
      createdAt: at,
    });
  } catch {
    // Spend ledger must never break the runner response path.
  }
}
