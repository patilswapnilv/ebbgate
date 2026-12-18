import {
  applyIntensityHint,
  type Decision,
  decide,
  INTENSITY_RANK,
  type Intensity,
  isTwoAxisMode,
  resolveTier,
  type TaskContext,
} from "@ebbgate/core";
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
  getActiveDeferredByIssueId,
  getDeferredByRunId,
  linkRunAlias,
  listEligibleDeferredByIssueId,
  supersedeActiveDeferral,
} from "../services/queue.js";
import { annotateFailClosedDefer, applyResolvedLabels } from "../services/resolve-labels.js";
import { routeAndDispatch } from "../services/route-task.js";
import { getRun, recordDecision } from "../services/runs.js";
import {
  capabilityFieldsWithHint,
  intensityHintFrom,
  storedIntensityHint,
  strongestIntensityHint,
} from "../services/task-capability.js";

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
    const inflight = c.get("inflight");

    let input: ReturnType<typeof paperclip.parseRun>;
    try {
      input = paperclip.parseRun(body, c.req.raw.headers);
    } catch (err) {
      const message = err instanceof ParseError ? err.message : "invalid payload";
      return c.json({ error: message }, 400);
    }

    const wake = classifyPaperclipWake(input);
    const tier = resolveTier(input.agentId, config);
    // Intensity/role/models come from config; a payload hint may only raise
    // intensity (never lower it, never touch tier) — I8 / mutant 8.
    const capability = capabilityFieldsWithHint(input.agentId, config, intensityHintFrom(body));
    const task: TaskContext = {
      runId: input.runId,
      agentId: input.agentId,
      companyId: input.companyId,
      ...(input.issueId ? { issueId: input.issueId } : {}),
      ...(input.wakeReason ? { wakeReason: input.wakeReason } : {}),
      tier,
      labels: input.labels,
      ...capability,
    };

    // Two-axis: a hintless wake — a post-202 recovery, or the /run Paperclip
    // sends after a drain was closed as `woken` — must recover the raise-only
    // intensity stored on the issue's deferrals. Otherwise the task is rebuilt at
    // config intensity and can be re-placed on a weaker node (I8 / mutant 8).
    //
    // Consider *every* eligible hold for the issue (active rows plus closed ones
    // eligible the same way as getLatestDeferredByIssueId) and take the strongest
    // hint, so a newer active row can never mask an older stronger hold. Each
    // row contributes both its payload hint and its persisted inherited_intensity.
    // Raise-only; presence-only mode is untouched.
    let inheritedIntensity: Intensity | undefined;
    if (isTwoAxisMode(config.routing) && task.issueId) {
      let strongest: Intensity | undefined;
      for (const hold of listEligibleDeferredByIssueId(db, task.issueId, task.agentId)) {
        const hint = strongestIntensityHint(
          storedIntensityHint(hold.payload_json),
          hold.inherited_intensity,
        );
        if (hint && (!strongest || INTENSITY_RANK[hint] > INTENSITY_RANK[strongest])) {
          strongest = hint;
        }
      }
      // The intensity this request resolves to on its own (config + its own body
      // hint). Anything above it is inherited and must be persisted separately, so
      // a later hintless re-deferral or interrupted-run recovery cannot lose it.
      const bodyResolved = capability.intensity;
      if (strongest) task.intensity = applyIntensityHint(bodyResolved, strongest);
      if (task.intensity && INTENSITY_RANK[task.intensity] > INTENSITY_RANK[bodyResolved]) {
        inheritedIntensity = task.intensity;
      }
    }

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
            // Two-axis: the probe reason may not carry intensity; record what the
            // task resolves to. Presence-only mode stores null.
            ...(isTwoAxisMode(config.routing) ? { intensity: task.intensity } : {}),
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

    // CLI-origin tasks (`wakeReason: ebbgate_cli`) have no Paperclip issue/agent
    // to wake; drain re-dispatches the stored payload instead.
    const resumeVia = input.wakeReason === "ebbgate_cli" ? ("replay" as const) : ("wake" as const);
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
        deferTtlHours: config.agents[task.agentId]?.deferTtlHours,
      },
      {
        task,
        storeBody,
        forwardBody: body,
        headers: c.req.raw.headers,
        nodes,
        decision,
        resumeVia,
        ...(provider ? { provider } : {}),
        ...(inheritedIntensity ? { inheritedIntensity } : {}),
      },
    );

    logDemoDecision(c.get("demo"), {
      task,
      tier: effectiveTier,
      nodes,
      decision: result.decision ?? decision,
    });

    if (result.kind === "deferred") {
      if (result.duplicate) {
        return c.json(
          {
            status: "accepted",
            action: "defer",
            reason: result.decision.reason,
            duplicate: true,
            ...wakeBlock(wake),
          },
          202,
        );
      }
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
      // Paperclip 2026.1207.0 treats any 2xx as success and ignores the body, so a
      // deferred run is recorded as `succeeded`; it may later re-wake the issue
      // as issue_disposition_repair (possibly after a scheduled_retry delay).
      return c.json(
        {
          status: "accepted",
          action: "defer",
          reason: result.decision.reason,
          ...wakeBlock(wake),
        },
        202,
      );
    }

    if (result.kind === "error") {
      return c.json({ error: result.error }, result.status);
    }
    return result.response;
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
