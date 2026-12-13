import { type Decision, decide, mayRunInCloud, resolveTier, type TaskContext } from "@ebbgate/core";
import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import { logDemoDecision } from "../demo.js";
import { ParseError } from "../paperclip/parse.js";
import {
  classifyPaperclipWake,
  type WakeClassification,
  wakeResponseMeta,
} from "../paperclip/wake-class.js";
import { annotateDeferral } from "../services/annotate.js";
import {
  emitTaskQueued,
  emitTaskRouted,
  emitTaskStarted,
  emitTaskTerminal,
} from "../services/events.js";
import {
  expiryFor,
  getActiveDeferredByIssueId,
  getDeferredByRunId,
  linkRunAlias,
  persistDeferred,
  supersedeActiveDeferral,
} from "../services/queue.js";
import { relayResponse } from "../services/relay.js";
import { annotateFailClosedDefer, applyResolvedLabels } from "../services/resolve-labels.js";
import { forwardToRunner, idempotencyKeyFor } from "../services/runner.js";
import {
  finishRun,
  getRun,
  insertRunning,
  markDispatched,
  recordDecision,
} from "../services/runs.js";

function ttl(expiresAt: string | undefined): { expiresAt?: string } {
  return expiresAt ? { expiresAt } : {};
}

export function runRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Paperclip's http adapter "Test Environment" probe sends HEAD and accepts only
  // 2xx, 405 or 501 (fixtures/paperclip/http-adapter-probe.json); a 404 leaves a
  // new agent stuck in `verifying`. Hono answers HEAD from this GET route. No auth:
  // the probe carries none, and the answer reveals nothing.
  app.get("/run", (c) => c.body(null, 405, { allow: "POST" }));

  app.post("/run", async (c) => {
    // TODO(verify-paperclip): HMAC signing of webhook bodies — docs currently only confirm bearer.
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "control");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }

    const paperclip = c.get("paperclip");
    const config = c.get("config");
    const db = c.get("db");
    const presence = c.get("presence");
    const logger = c.get("logger");
    const notifier = c.get("notifier");
    const events = c.get("events");
    const now = c.get("now");
    const fetchFn = c.get("fetch");

    /**
     * Record the runner's outcome, unless interruption recovery already took the
     * run over (the update is conditional on the run still being `running`).
     */
    const settle = (
      runId: string,
      status: number,
      meta: {
        agentId: string;
        issueId?: string;
        tier: TaskContext["tier"];
        target: "local" | "cloud";
        nodeId?: string;
      },
    ): void => {
      const outcome = status >= 200 && status < 300 ? "completed" : "failed";
      if (!finishRun(db, runId, outcome, now().toISOString(), status)) {
        logger.info({ runId, status }, "late runner response ignored; run was already re-decided");
        return;
      }
      emitTaskTerminal(events, {
        outcome,
        taskId: runId,
        agentId: meta.agentId,
        ...(meta.issueId ? { issueId: meta.issueId } : {}),
        tier: meta.tier,
        target: meta.target,
        ...(meta.nodeId ? { nodeId: meta.nodeId } : {}),
        httpStatus: status,
        ts: now().toISOString(),
      });
    };

    let input: ReturnType<typeof paperclip.parseRun>;
    try {
      input = paperclip.parseRun(body, c.req.raw.headers);
    } catch (err) {
      const message = err instanceof ParseError ? err.message : "invalid payload";
      return c.json({ error: message }, 400);
    }

    const wake = classifyPaperclipWake(input);
    const tier = resolveTier(input.agentId, config);
    const task: TaskContext = {
      runId: input.runId,
      agentId: input.agentId,
      companyId: input.companyId,
      ...(input.issueId ? { issueId: input.issueId } : {}),
      ...(input.wakeReason ? { wakeReason: input.wakeReason } : {}),
      tier,
      labels: input.labels,
    };

    // Idempotent ingress: a re-submit of a run Ebbgate already holds is answered
    // from the stored state and never dispatched or queued a second time.
    const queued = getDeferredByRunId(db, task.runId);
    if (queued) {
      if (queued.status === "pending" || queued.status === "waking") {
        return c.json(
          {
            status: "accepted",
            action: "defer",
            reason: queued.reason,
            duplicate: true,
            ...(wake.class !== "other" || wake.isRecovery
              ? { wake: wakeResponseMeta(wake, { coveringRunId: queued.run_id }) }
              : {}),
          },
          202,
        );
      }
      return c.json(
        { error: "duplicate run", status: queued.status, reason: queued.terminal_reason },
        409,
      );
    }
    const existing = getRun(db, task.runId);
    if (existing && existing.status !== "failed") {
      return c.json({ error: "duplicate run", status: existing.status }, 409);
    }

    // Paperclip post-202 recovery: disposition_repair / scheduled_retry for an
    // issue that is already held. While still unplaceable, ack as duplicate
    // without label fetches, annotations or a second deferral row (no storm).
    // When a local (or cloud) path is open, supersede the held row and dispatch.
    if (wake.isRecovery && task.issueId) {
      const active = getActiveDeferredByIssueId(db, task.issueId);
      if (active) {
        const nodes = presence.listNodeStatuses();
        const probe = decide(task, nodes, config);
        const decidedAt = now().toISOString();

        if (probe.action === "defer") {
          linkRunAlias(db, task.runId, active.run_id, decidedAt);
          recordDecision(db, {
            runId: active.run_id,
            agentId: task.agentId,
            issueId: task.issueId,
            tier,
            decision: {
              action: "defer",
              reason: `paperclip ${wake.class} wake ${task.runId} acknowledged while held (covering ${active.run_id})`,
              notify: false,
              rule: probe.rule,
              why: probe.why,
            },
            decidedAt,
          });
          // Info only — never error. Ids and wake class; no payload/secrets (I4).
          logger.info(
            {
              runId: task.runId,
              issueId: task.issueId,
              coveringRunId: active.run_id,
              wake: wakeResponseMeta(wake),
            },
            "paperclip recovery wake while held; acknowledging as duplicate",
          );
          return c.json(
            {
              status: "accepted",
              action: "defer",
              reason: active.reason,
              duplicate: true,
              wake: wakeResponseMeta(wake, { coveringRunId: active.run_id }),
            },
            202,
          );
        }

        if (
          supersedeActiveDeferral(db, active, {
            byRunId: task.runId,
            wakeClass: wake.class,
            at: decidedAt,
          })
        ) {
          logger.info(
            {
              runId: task.runId,
              issueId: task.issueId,
              coveringRunId: active.run_id,
              wake: wakeResponseMeta(wake),
              next: probe.action,
            },
            "paperclip recovery wake while a local path is open; superseding held deferral",
          );
        }
        // Fall through to normal label resolve + decide + dispatch.
      }
    }

    // Invariant: private / unknown never go to cloud (enforced again in decide()).
    // When match.label rules exist and the wake has no labels, fetch them from
    // Paperclip (N4). Any lookup failure fails closed: treat as private (never cloud).
    const nodes = presence.listNodeStatuses();
    const resolved = await applyResolvedLabels({
      task,
      body,
      policies: config.policies,
      paperclip,
    });
    task.labels = resolved.labels;
    const effectiveTier = resolved.failClosed?.tier ?? tier;
    task.tier = effectiveTier;
    const storeBody = resolved.storeBody;
    if (resolved.failClosed) {
      logger.warn(
        { runId: task.runId, issueId: task.issueId, err: resolved.failClosed.error },
        "label lookup failed closed; treating as private",
      );
    }
    let decision: Decision = decide(task, nodes, config);
    if (resolved.failClosed) {
      decision = annotateFailClosedDefer(decision, resolved.failClosed.error);
    }
    const decidedAt = now().toISOString();
    recordDecision(db, {
      runId: task.runId,
      agentId: task.agentId,
      ...(task.issueId ? { issueId: task.issueId } : {}),
      tier: effectiveTier,
      decision,
      decidedAt,
    });
    emitTaskRouted(events, {
      taskId: task.runId,
      agentId: task.agentId,
      ...(task.issueId ? { issueId: task.issueId } : {}),
      decision,
      ts: decidedAt,
    });
    logDemoDecision(c.get("demo"), { task, tier: effectiveTier, nodes, decision });

    if (decision.action === "defer") {
      // CLI-origin tasks (`wakeReason: ebbgate_cli`) have no Paperclip issue/agent
      // to wake; drain re-dispatches the stored payload instead.
      const resumeVia =
        input.wakeReason === "ebbgate_cli" ? ("replay" as const) : ("wake" as const);
      // Persist first, then notify Paperclip / notifier (invariant 3).
      const persisted = persistDeferred(db, {
        runId: task.runId,
        ...(task.issueId ? { issueId: task.issueId } : {}),
        agentId: task.agentId,
        companyId: task.companyId,
        tier: effectiveTier,
        reason: decision.reason,
        payload: storeBody,
        createdAt: decidedAt,
        resumeVia,
        ...ttl(expiryFor(decidedAt, config.agents[task.agentId]?.deferTtlHours)),
      });
      if (!persisted.created) {
        // A concurrent re-submit won the insert; it owns the annotations.
        return c.json(
          {
            status: "accepted",
            action: "defer",
            reason: persisted.row.reason,
            duplicate: true,
            ...wakeBlock(wake, persisted.row.run_id),
          },
          202,
        );
      }

      emitTaskQueued(events, {
        taskId: task.runId,
        agentId: task.agentId,
        ...(task.issueId ? { issueId: task.issueId } : {}),
        tier: effectiveTier,
        code: decision.why.code,
        text: decision.why.text,
        ts: decidedAt,
      });

      if (task.issueId) {
        await annotateDeferral(
          { db, config, paperclip, logger },
          {
            runId: task.runId,
            issueId: task.issueId,
            body: "Ebbgate: deferred until a local node is available (waiting-for-local).",
          },
        );
      }

      if (decision.notify) {
        await notifier.notify("task_deferred", null, decision.reason);
      }

      // Paperclip 2026.1207.0 treats any 2xx as success and ignores the body, so a
      // deferred run is recorded as `succeeded`; it may later re-wake the issue
      // as issue_disposition_repair (possibly after a scheduled_retry delay).
      return c.json(
        {
          status: "accepted",
          action: "defer",
          reason: decision.reason,
          ...wakeBlock(wake),
        },
        202,
      );
    }

    if (decision.action === "cloud") {
      if (!mayRunInCloud(tier)) {
        // Defense in depth — should be unreachable given decide() guard.
        logger.error({ runId: task.runId }, "refusing cloud dispatch for private tier");
        return c.json({ error: "private tasks never run in the cloud" }, 500);
      }
      const cloudRunner = config.cloud?.runner;
      if (!cloudRunner) {
        // Unreachable: config load rejects `cloud` actions without a cloud runner.
        logger.error({ runId: task.runId }, "cloud action without a configured cloud runner");
        return c.json({ error: "no cloud runner configured" }, 500);
      }
      const fresh = insertRunning(db, {
        runId: task.runId,
        ...(task.issueId ? { issueId: task.issueId } : {}),
        agentId: task.agentId,
        companyId: task.companyId,
        target: "cloud",
        startedAt: decidedAt,
        payload: storeBody,
      });
      if (!fresh) return c.json({ error: "duplicate run" }, 409);
      try {
        markDispatched(db, task.runId, now().toISOString());
        emitTaskStarted(events, {
          taskId: task.runId,
          agentId: task.agentId,
          ...(task.issueId ? { issueId: task.issueId } : {}),
          tier: effectiveTier,
          target: "cloud",
          ts: now().toISOString(),
        });
        // Forward the original wake body unchanged; storeBody may carry fetched labels.
        const result = await forwardToRunner(cloudRunner, body, c.req.raw.headers, fetchFn, {
          timeoutMs: config.server.runnerTimeoutMs,
          idempotencyKey: idempotencyKeyFor(task.runId),
          forwardAuthorization: false,
        });
        settle(task.runId, result.status, {
          agentId: task.agentId,
          ...(task.issueId ? { issueId: task.issueId } : {}),
          tier: effectiveTier,
          target: "cloud",
        });
        return relayResponse(result);
      } catch (err) {
        if (finishRun(db, task.runId, "failed", now().toISOString(), 502)) {
          emitTaskTerminal(events, {
            outcome: "failed",
            taskId: task.runId,
            agentId: task.agentId,
            ...(task.issueId ? { issueId: task.issueId } : {}),
            tier: effectiveTier,
            target: "cloud",
            httpStatus: 502,
            ts: now().toISOString(),
          });
        }
        logger.error({ err: String(err) }, "cloud forward failed");
        return c.json({ error: "cloud runner unreachable" }, 502);
      }
    }

    // local
    const nodeId = decision.node;
    const runnerUrl = Object.hasOwn(config.nodes, nodeId)
      ? config.nodes[nodeId]?.runner
      : undefined;
    if (!runnerUrl) {
      return c.json({ error: `no runner for node ${nodeId}` }, 500);
    }
    const fresh = insertRunning(db, {
      runId: task.runId,
      ...(task.issueId ? { issueId: task.issueId } : {}),
      agentId: task.agentId,
      companyId: task.companyId,
      target: "local",
      nodeId,
      priority: decision.priority,
      startedAt: decidedAt,
      payload: storeBody,
    });
    if (!fresh) return c.json({ error: "duplicate run" }, 409);
    try {
      markDispatched(db, task.runId, now().toISOString());
      emitTaskStarted(events, {
        taskId: task.runId,
        agentId: task.agentId,
        ...(task.issueId ? { issueId: task.issueId } : {}),
        tier: effectiveTier,
        target: "local",
        nodeId,
        priority: decision.priority,
        ts: now().toISOString(),
      });
      const result = await forwardToRunner(runnerUrl, body, c.req.raw.headers, fetchFn, {
        timeoutMs: config.server.runnerTimeoutMs,
        idempotencyKey: idempotencyKeyFor(task.runId),
      });
      settle(task.runId, result.status, {
        agentId: task.agentId,
        ...(task.issueId ? { issueId: task.issueId } : {}),
        tier: effectiveTier,
        target: "local",
        nodeId,
      });
      return relayResponse(result);
    } catch (err) {
      if (!finishRun(db, task.runId, "failed", now().toISOString(), 502)) {
        logger.info({ runId: task.runId }, "local forward ended after the run was interrupted");
      } else {
        emitTaskTerminal(events, {
          outcome: "failed",
          taskId: task.runId,
          agentId: task.agentId,
          ...(task.issueId ? { issueId: task.issueId } : {}),
          tier: effectiveTier,
          target: "local",
          nodeId,
          httpStatus: 502,
          ts: now().toISOString(),
        });
      }
      logger.error({ err: String(err) }, "local forward failed");
      return c.json({ error: "local runner unreachable" }, 502);
    }
  });

  return app;
}

/** Attach a wake block when the wake is classified (recovery or CLI). */
function wakeBlock(
  wake: WakeClassification,
  coveringRunId?: string,
): { wake?: ReturnType<typeof wakeResponseMeta> } {
  if (!wake.isRecovery && wake.class === "other") return {};
  return {
    wake: wakeResponseMeta(wake, coveringRunId ? { coveringRunId } : undefined),
  };
}
