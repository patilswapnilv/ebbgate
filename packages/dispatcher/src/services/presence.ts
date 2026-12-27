import {
  applyIntensityHint,
  type Decision,
  decide,
  deriveState,
  type EbbgateConfig,
  INTENSITY_RANK,
  type Intensity,
  isTwoAxisMode,
  mayRunInCloud,
  type NodeStatus,
  type PresenceMode,
  type PresenceReport,
  type PresenceState,
  reasonFor,
  resolveProviders,
  resolveTier,
  selectProvidersForTier,
  type TaskContext,
  type Tier,
} from "@ebbgate/core";
import type { Db } from "../db/index.js";
import { type DemoWriter, logDemoDecision, logDemoPresence } from "../demo.js";
import type { Logger } from "../logger.js";
import type { PaperclipClient } from "../paperclip/types.js";
import { annotateDeferral, postPendingAnnotations } from "./annotate.js";
import { applyBudgetGate, presenceFromNodes } from "./budgets.js";
import {
  type EventBus,
  emitPresenceChanged,
  emitTaskQueued,
  emitTaskRouted,
  emitTaskStarted,
  emitTaskTerminal,
} from "./events.js";
import type { Notifier } from "./notifier.js";
import {
  clearSkippedReasons,
  countPendingDeferred,
  type DeferredRow,
  drainDeferred,
  expiryFor,
  getDeferredByRunId,
  newLeaseOwner,
  persistDeferred,
  queuePolicyFrom,
  reclaimAbandonedClaims,
  releaseOwnClaims,
  releaseStaleClaims,
} from "./queue.js";
import { annotateFailClosedDefer, applyResolvedLabels } from "./resolve-labels.js";
import { ebbgateHints, forwardToRunner, idempotencyKeyFor } from "./runner.js";
import {
  claimInterruptedRuns,
  finishRun,
  insertRunning,
  listUnrecoveredRuns,
  markDispatched,
  markRecovered,
  type OrphanReport,
  type RunRow,
  reconcileOrphanedRuns,
  recordDecision,
} from "./runs.js";
import {
  capabilityFieldsWithHint,
  storedIntensityHint,
  strongestIntensityHint,
} from "./task-capability.js";

export interface NodeRow {
  id: string;
  state: PresenceState;
  mode: PresenceMode;
  last_seen_at: string | null;
  report_json: string | null;
  updated_at: string;
}

export interface PresenceService {
  applyReport(report: PresenceReport): Promise<void>;
  setMode(nodeId: string, mode: PresenceMode): Promise<void>;
  /**
   * Playground simulation: mark the node offline immediately and keep it offline
   * even if heartbeats continue (so `ebbgate away` does not wait for
   * `offlineAfterSeconds`). Cleared by `simulateBack`.
   */
  simulateAway(nodeId: string): Promise<PresenceState>;
  /**
   * End a simulated away: clear the override, re-derive from the last heartbeat,
   * and drain when the node becomes available.
   */
  simulateBack(nodeId: string): Promise<PresenceState>;
  tick(): Promise<void>;
  /** Drain the deferred queue now. Concurrent calls share one serialized drain. */
  drain(): Promise<void>;
  /**
   * Re-decide every interrupted run whose recovery is not yet recorded. Called on
   * the offline transition, at startup and on every tick; passes are serialized.
   */
  recoverInterrupted(): Promise<void>;
  /**
   * Startup only, before listening: close out runs a previous process left
   * `running`, then recover them. Returns what was found.
   */
  reconcileAfterRestart(): Promise<OrphanReport>;
  listNodeStatuses(): NodeStatus[];
  ensureConfiguredNodes(): void;
  /**
   * Post deferral comments skipped while no Paperclip key was configured.
   * Started by `reconcileAfterRestart`; a no-op while the key is still missing.
   */
  retrySkippedAnnotations(): Promise<void>;
  /** Lease owner id for the deferred-queue claims this instance takes. */
  readonly owner: string;
  /**
   * Graceful shutdown: stop starting drains, recovery passes and ticks, wait up
   * to `graceMs` for the ones in flight, then hand this instance's remaining
   * queue claims back to `pending` so the next process retries them at once.
   */
  shutdown(opts?: { graceMs?: number }): Promise<ShutdownReport>;
}

export interface ShutdownReport {
  /** Claims returned to `pending`. */
  releasedClaims: number;
  /** True when in-flight work was still running after the grace period. */
  timedOut: boolean;
}

/** Spread helper: only set `expiresAt` when a per-task TTL applies. */
function withExpiry(expiresAt: string | undefined): { expiresAt?: string } {
  return expiresAt ? { expiresAt } : {};
}

export function createPresenceService(deps: {
  db: Db;
  config: EbbgateConfig;
  paperclip: PaperclipClient;
  notifier: Notifier;
  events: EventBus;
  logger: Logger;
  now: () => Date;
  fetch?: typeof fetch;
  demo?: DemoWriter;
}): PresenceService {
  const { db, config, paperclip, notifier, events, logger, now } = deps;
  const fetchFn = deps.fetch ?? fetch;
  const demo = deps.demo ?? (() => {});
  const owner = newLeaseOwner();
  const policy = queuePolicyFrom(config);
  let stopping = false;
  /** Nodes held offline by `ebbgate away` until `simulateBack` clears them. */
  const simulatedAway = new Set<string>();
  const deferExpiry = (agentId: string, createdAt: string): string | undefined =>
    expiryFor(createdAt, config.agents[agentId]?.deferTtlHours);
  const annotateDeps = { db, config, paperclip, logger };

  function stateFromHeartbeat(
    nodeId: string,
    report: PresenceReport | null,
    lastSeenAt: string | null,
    at: Date,
  ): PresenceState {
    if (simulatedAway.has(nodeId)) return "offline";
    return deriveState(report, lastSeenAt, at, config.presence.offlineAfterSeconds);
  }

  /* Deferral comments skipped without a Paperclip key: one pass at a time. */
  let annotating: Promise<void> | null = null;
  function retrySkippedAnnotations(): Promise<void> {
    if (stopping || paperclip.unavailable) return Promise.resolve();
    if (annotating) return annotating;
    annotating = Promise.resolve().then(async () => {
      try {
        const posted = await postPendingAnnotations(annotateDeps);
        if (posted > 0) logger.info({ posted }, "skipped deferral comments posted");
      } finally {
        annotating = null;
      }
    });
    return annotating;
  }

  function ensureConfiguredNodes(): void {
    const at = now().toISOString();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO nodes (id, state, mode, last_seen_at, report_json, updated_at)
       VALUES (?, 'offline', 'auto', NULL, NULL, ?)`,
    );
    for (const id of Object.keys(config.nodes)) insert.run(id, at);
  }

  function readRow(id: string): NodeRow | undefined {
    return db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as NodeRow | undefined;
  }

  /**
   * Every configured node with its state derived from its heartbeat *now*, using
   * the same freshness rules as tick(). The stored `state` column can be stale
   * (for example right after a restart, before the first tick), so routing never
   * trusts it.
   */
  function listNodeStatuses(): NodeStatus[] {
    const rows = db.prepare(`SELECT * FROM nodes`).all() as NodeRow[];
    const at = now();
    return rows
      .filter((r) => Object.hasOwn(config.nodes, r.id))
      .map((r) => {
        const status = rowToStatus(r);
        return {
          ...status,
          state: stateFromHeartbeat(r.id, status.report, r.last_seen_at, at),
        };
      });
  }

  function rowToStatus(row: NodeRow): NodeStatus {
    const report = row.report_json
      ? ({ ...JSON.parse(row.report_json), mode: row.mode } as PresenceReport)
      : null;
    return { node: row.id, state: row.state, lastSeenAt: row.last_seen_at, report };
  }

  /* ---------------------------------------------------------------- */
  /* Deferred queue: one drain at a time                               */
  /* ---------------------------------------------------------------- */

  let draining: Promise<void> | null = null;
  let drainRequested = false;

  /**
   * CLI-origin resume: re-decide the stored payload with live presence and
   * forward it (same privacy guards as interrupted-run recovery). Never wakes
   * Paperclip — these tasks have no real issue/agent there.
   */
  async function replayDeferredTask(row: DeferredRow): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      throw new Error(`deferred run ${row.run_id} had invalid payload_json; not replayed`);
    }
    const synthetic: RunRow = {
      run_id: row.run_id,
      issue_id: row.issue_id,
      agent_id: row.agent_id,
      company_id: row.company_id,
      target: "local",
      node_id: null,
      priority: null,
      status: "interrupted",
      started_at: row.created_at,
      finished_at: null,
      payload_json: row.payload_json,
      recovered_at: null,
      origin: "ingress",
      dispatched_at: null,
      interrupted_reason: "node_offline",
      http_status: null,
      pid: null,
      process_name: null,
      inherited_intensity: row.inherited_intensity,
    };
    const nodes = listNodeStatuses();
    const recovered = await recoveryTask(synthetic, payload);
    // Operator stop may have cancelled the waking row during label resolution.
    const stillHeld = getDeferredByRunId(db, row.run_id);
    if (!stillHeld || stillHeld.status === "cancelled") {
      throw new Error(`replay cancelled by operator stop`);
    }
    const task = recovered.task;
    payload = recovered.storeBody;
    let decision: Decision = decide(task, nodes, config);
    if (recovered.failClosedError) {
      decision = annotateFailClosedDefer(decision, recovered.failClosedError);
    }
    decision = applyBudgetGate(db, config, {
      decision,
      agentId: task.agentId,
      tier: task.tier,
      presence: presenceFromNodes(nodes),
      now: now(),
      events,
      ...(config.cloud?.provider ? { provider: config.cloud.provider } : {}),
    });
    if (decision.action === "cloud" && !mayRunInCloud(task.tier)) {
      logger.error({ runId: row.run_id }, "refusing cloud replay for private tier");
      decision = {
        action: "defer",
        notify: true,
        reason: `${decision.reason}; blocked: private tasks never run in the cloud`,
        rule: decision.rule,
        why: reasonFor("HELD_PRIVATE_CLOUD_BLOCKED", {
          tier: task.tier,
          presence: decision.why.presence,
          rule: decision.rule,
        }),
      };
    }
    if (decision.action === "defer") {
      // Still no local capacity (or budget-held): leave the claim to fail/retry like a failed wake.
      // Label-lookup fail-closed also lands here so the drain backs off instead of cloud.
      throw new Error(`replay still deferred: ${decision.reason}`);
    }
    const decidedAt = now().toISOString();
    const replacementId = `${row.run_id}:replay`;
    const runnerUrl =
      decision.action === "cloud"
        ? config.cloud?.runner
        : Object.hasOwn(config.nodes, decision.node)
          ? config.nodes[decision.node]?.runner
          : undefined;
    if (!runnerUrl) {
      throw new Error(`no runner configured for replay target of ${row.run_id}`);
    }
    recordDecision(db, {
      runId: row.run_id,
      agentId: row.agent_id,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      tier: task.tier,
      decision,
      decidedAt,
      // Two-axis: record the intensity the replay placed with.
      ...(isTwoAxisMode(config.routing) ? { intensity: task.intensity } : {}),
    });
    emitTaskRouted(events, {
      taskId: row.run_id,
      agentId: row.agent_id,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      decision,
      ts: decidedAt,
    });
    const inserted = insertRunning(db, {
      runId: replacementId,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      agentId: row.agent_id,
      companyId: row.company_id,
      target: decision.action,
      ...(decision.action === "local"
        ? { nodeId: decision.node, priority: decision.priority }
        : {}),
      startedAt: decidedAt,
      payload,
      origin: "replacement",
      ...(recovered.inheritedIntensity ? { inheritedIntensity: recovered.inheritedIntensity } : {}),
    });
    if (!inserted) {
      logger.info(
        { runId: replacementId },
        "CLI replay replacement already exists; not dispatched again",
      );
      return;
    }
    markDispatched(db, replacementId, now().toISOString());
    emitTaskStarted(events, {
      taskId: replacementId,
      agentId: row.agent_id,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      tier: task.tier,
      target: decision.action,
      ...(decision.action === "local"
        ? { nodeId: decision.node, priority: decision.priority }
        : {}),
      ts: now().toISOString(),
    });
    const result = await forwardToRunner(runnerUrl, payload, new Headers(), fetchFn, {
      timeoutMs: config.server.runnerTimeoutMs,
      idempotencyKey: idempotencyKeyFor(row.run_id),
      forwardAuthorization: decision.action !== "cloud",
      ...ebbgateHints(task, decision, config.routing),
    });
    const ok = result.status >= 200 && result.status < 300;
    finishRun(db, replacementId, ok ? "completed" : "failed", now().toISOString(), result.status);
    emitTaskTerminal(events, {
      outcome: ok ? "completed" : "failed",
      taskId: replacementId,
      agentId: row.agent_id,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      tier: task.tier,
      target: decision.action,
      ...(decision.action === "local" ? { nodeId: decision.node } : {}),
      httpStatus: result.status,
      ts: now().toISOString(),
    });
    if (!ok) {
      throw new Error(`replay runner returned HTTP ${result.status}`);
    }
  }

  /**
   * Labels for a dry-run decision, read from a stored payload. A parse failure
   * yields no labels (fail closed on match.label). Never used for tier/intensity.
   */
  function labelsFromPayload(payloadJson: string): string[] {
    const labels: string[] = [];
    try {
      const body = JSON.parse(payloadJson) as {
        context?: { labels?: unknown };
        labels?: unknown;
      };
      const raw = body.context?.labels ?? body.labels;
      if (Array.isArray(raw)) {
        for (const l of raw) {
          if (typeof l === "string" && l.length > 0) labels.push(l);
        }
      }
    } catch {
      // Payload parse failure: decide with empty labels (fail closed on match.label).
    }
    return labels;
  }

  /**
   * Pre-claim placeability so drains do not burn attempts on still-unplaceable work.
   *
   * - Private + configured providers with no eligible local entry: never placeable
   *   (wake or replay) — avoids attempt burn and wake loops while hosted-only.
   * - Legacy (presence-only) `resume_via = wake`: always placeable even if the Mac
   *   is offline; waking Paperclip does not require a live local node, and the
   *   re-decide happens on `/run`. Kept byte-identical to the one-axis behaviour.
   * - Two-axis `resume_via = wake`: a fresh decide() that would still defer (the
   *   laptop is up but only the studio is capable) is skipped, so a capability
   *   hold does not loop wake -> /run -> defer (3.7).
   * - `resume_via = replay`: requires a fresh decide() that is not defer (needs a
   *   live capable target to forward). Capability fields come from config (I8).
   */
  function isDeferredPlaceable(row: DeferredRow): boolean {
    const tier = resolveTier(row.agent_id, config);
    const providers = resolveProviders(config);
    if (tier === "private" && providers.length > 0) {
      const { local } = selectProvidersForTier(tier, providers);
      if (local.length === 0) return false;
    }
    if (row.resume_via !== "replay" && !isTwoAxisMode(config.routing)) return true;

    const task: TaskContext = {
      runId: row.run_id,
      agentId: row.agent_id,
      companyId: row.company_id,
      ...(row.issue_id ? { issueId: row.issue_id } : {}),
      tier,
      labels: labelsFromPayload(row.payload_json),
      // Config is the source of truth (I8); the stored intensity hint and any
      // persisted inherited_intensity are re-applied raise-only so a capability
      // hold is not pre-checked as placeable on a node too weak for it
      // (D9 / mutant 8). Presence-only rows never carry inherited_intensity.
      ...capabilityFieldsWithHint(
        row.agent_id,
        config,
        strongestIntensityHint(storedIntensityHint(row.payload_json), row.inherited_intensity),
      ),
    };
    return decide(task, listNodeStatuses(), config).action !== "defer";
  }

  function drain(): Promise<void> {
    if (stopping) return Promise.resolve();
    drainRequested = true;
    if (draining) return draining;
    // Start on a later microtask, so `draining` is assigned before the pass can
    // finish (a pass with no awaits would otherwise clear it first and leave a
    // settled promise behind, silently disabling every later drain).
    draining = Promise.resolve().then(async () => {
      try {
        while (drainRequested) {
          drainRequested = false;
          await drainDeferred({
            db,
            paperclip,
            notifier,
            logger,
            clock: now,
            deferredMaxAgeHours: config.presence.deferredMaxAgeHours,
            drainConcurrency: config.presence.drainConcurrency,
            policy,
            owner,
            stopping: () => stopping,
            replayTask: replayDeferredTask,
            isPlaceable: isDeferredPlaceable,
          });
        }
      } finally {
        draining = null;
      }
    });
    return draining;
  }

  /* ---------------------------------------------------------------- */
  /* State transitions                                                 */
  /* ---------------------------------------------------------------- */

  async function transition(
    nodeId: string,
    prev: PresenceState,
    next: PresenceState,
  ): Promise<void> {
    if (prev === next) return;
    logDemoPresence(demo, { node: nodeId, from: prev, to: next });
    emitPresenceChanged(events, {
      nodeId,
      from: prev,
      to: next,
      ts: now().toISOString(),
    });

    if (next === "offline") {
      // Claim the affected attempts synchronously, before any await, so runs
      // accepted after the node recovers can never be swept up by this transition.
      // Their recovery is tracked durably (recovered_at), so it survives a crash.
      claimInterruptedRuns(db, nodeId, now().toISOString());
      await notifier.notify("node_offline", nodeId, `node ${nodeId} went offline`);
      await recoverInterrupted();
      return;
    }

    if (next === "available") {
      await notifier.notify("node_online", nodeId, `node ${nodeId} is available`);
      await drain();
      return;
    }

    // Two-axis: a capable node may enter `busy` and still be usable when policy
    // permits `local-low` (for example the reserved studio when private work is
    // held). Draining on that transition prevents a capability hold from staying
    // pending while a node that could take it sits busy. Presence-only keeps the
    // available-only trigger.
    if (next === "busy" && isTwoAxisMode(config.routing)) {
      await drain();
    }
  }

  /**
   * Labels and tier for a recovered run, matching ingress (including N4 label
   * fetch). Parse failures and label-lookup failures fail closed as private.
   */
  async function recoveryTask(
    run: RunRow,
    payload: unknown,
  ): Promise<{
    task: TaskContext;
    storeBody: unknown;
    failClosedError?: string;
    /** Two-axis inherited intensity to carry onto the replacement row, if any. */
    inheritedIntensity?: Intensity;
  }> {
    let labels: string[] = [];
    let wakeReason: string | undefined;
    let tier: Tier = resolveTier(run.agent_id, config);
    let parseFailed = false;
    try {
      const parsed = paperclip.parseRun(payload, new Headers());
      labels = parsed.labels;
      wakeReason = parsed.wakeReason;
    } catch (err) {
      // Without labels we cannot know whether a label rule (e.g. local-files)
      // applies, so treat the task as private: it can wait, but never leak.
      logger.warn(
        { runId: run.run_id, err: String(err) },
        "could not re-parse stored payload; treating as private",
      );
      tier = "private";
      parseFailed = true;
    }
    // Intensity/role/models always come from config, never from the stored
    // payload (I8 / mutant 9). The stored intensity hint and the row's persisted
    // inherited_intensity are re-applied raise-only (D9 / mutant 8), so a task
    // held for a stronger node is not silently downgraded when it is replayed or
    // recovered.
    const task: TaskContext = {
      runId: run.run_id,
      agentId: run.agent_id,
      companyId: run.company_id,
      ...(run.issue_id ? { issueId: run.issue_id } : {}),
      ...(wakeReason ? { wakeReason } : {}),
      tier,
      labels,
      // Intensity/role/models always come from config, never from the stored
      // payload — same rule as tier (I8 / mutant 9). The stored intensity hint
      // is re-applied raise-only (D9 / mutant 8), so a task held for a stronger
      // node is not silently downgraded when it is replayed or recovered.
      ...capabilityFieldsWithHint(run.agent_id, config, storedIntensityHint(run.payload_json)),
    };
    // The row's persisted inherited_intensity is re-applied raise-only on top:
    // this is what keeps a second deferral or an interrupted-run recovery from
    // silently dropping a heavier need. Presence-only rows never carry one.
    let inheritedIntensity: Intensity | undefined;
    if (isTwoAxisMode(config.routing)) {
      const base = task.intensity ?? "medium";
      const combined = strongestIntensityHint(
        storedIntensityHint(run.payload_json),
        run.inherited_intensity,
      );
      const raised = combined ? applyIntensityHint(base, combined) : base;
      if (INTENSITY_RANK[raised] > INTENSITY_RANK[base]) {
        inheritedIntensity = raised;
        task.intensity = raised;
      }
    }
    if (parseFailed) {
      return {
        task,
        storeBody: payload,
        ...(inheritedIntensity ? { inheritedIntensity } : {}),
      };
    }

    const resolved = await applyResolvedLabels({
      task,
      body: payload,
      policies: config.policies,
      paperclip,
    });
    if (resolved.failClosed) {
      logger.warn(
        { runId: run.run_id, issueId: run.issue_id, err: resolved.failClosed.error },
        "label lookup failed closed on recovery; treating as private",
      );
      task.tier = "private";
      task.labels = [];
      return {
        task,
        storeBody: payload,
        failClosedError: resolved.failClosed.error,
        ...(inheritedIntensity ? { inheritedIntensity } : {}),
      };
    }
    task.labels = resolved.labels;
    return {
      task,
      storeBody: resolved.storeBody,
      ...(inheritedIntensity ? { inheritedIntensity } : {}),
    };
  }

  let recovering: Promise<void> | null = null;
  let recoverRequested = false;

  function recoverInterrupted(): Promise<void> {
    if (stopping) return Promise.resolve();
    recoverRequested = true;
    if (recovering) return recovering;
    // Same pattern as drain(): start asynchronously so an empty pass cannot leave
    // a settled promise in `recovering`.
    recovering = Promise.resolve().then(async () => {
      try {
        while (recoverRequested) {
          recoverRequested = false;
          for (const run of listUnrecoveredRuns(db)) await recoverRun(run);
        }
      } finally {
        recovering = null;
      }
    });
    return recovering;
  }

  async function recoverRun(run: RunRow): Promise<void> {
    const nodeId = run.node_id;
    await notifier.notify(
      "run_interrupted",
      nodeId,
      `run ${run.run_id} interrupted on ${nodeId ?? "unknown node"}`,
    );

    let payload: unknown;
    try {
      payload = JSON.parse(run.payload_json);
    } catch {
      logger.warn({ runId: run.run_id }, "interrupted run had invalid payload_json; not replayed");
      markRecovered(db, run.run_id, now().toISOString());
      return;
    }

    // Re-decide with every node's live state. If the run was lost because its node
    // dropped, that node also counts as offline even if a heartbeat is still fresh.
    const nodeDropped = run.interrupted_reason !== "dispatcher_restart";
    const nodes = listNodeStatuses().map((n) =>
      nodeDropped && n.node === nodeId ? { ...n, state: "offline" as const } : n,
    );
    const recovered = await recoveryTask(run, payload);
    const task = recovered.task;
    const storeBody = recovered.storeBody;
    let decision: Decision = decide(task, nodes, config);
    if (recovered.failClosedError) {
      decision = annotateFailClosedDefer(decision, recovered.failClosedError);
    }
    decision = applyBudgetGate(db, config, {
      decision,
      agentId: task.agentId,
      tier: task.tier,
      presence: presenceFromNodes(nodes),
      now: now(),
      events,
      ...(config.cloud?.provider ? { provider: config.cloud.provider } : {}),
    });
    if (decision.action === "cloud" && !mayRunInCloud(task.tier)) {
      // Defense in depth, as on ingress: unreachable while decide() guards, but a
      // replayed private run must never be the one path that skips the check.
      logger.error({ runId: run.run_id }, "refusing cloud re-dispatch for private tier");
      decision = {
        action: "defer",
        notify: true,
        reason: `${decision.reason}; blocked: private tasks never run in the cloud`,
        rule: decision.rule,
        why: reasonFor("HELD_PRIVATE_CLOUD_BLOCKED", {
          tier: task.tier,
          presence: decision.why.presence,
          rule: decision.rule,
        }),
      };
    }
    const decidedAt = now().toISOString();
    logDemoDecision(demo, { task, tier: task.tier, nodes, decision });
    // Preserve CLI/direct replay mode through interruption recovery.
    const resumeVia =
      task.wakeReason === "ebbgate_cli" || task.wakeReason === "ebbgate_direct"
        ? ("replay" as const)
        : ("wake" as const);

    if (decision.action === "defer") {
      // The deferred row and the recovery marker commit together.
      db.transaction(() => {
        recordDecision(db, {
          runId: run.run_id,
          agentId: run.agent_id,
          ...(run.issue_id ? { issueId: run.issue_id } : {}),
          tier: task.tier,
          decision,
          decidedAt,
          ...(isTwoAxisMode(config.routing) ? { intensity: task.intensity } : {}),
        });
        persistDeferred(db, {
          runId: `${run.run_id}:redecide`,
          ...(run.issue_id ? { issueId: run.issue_id } : {}),
          agentId: run.agent_id,
          companyId: run.company_id,
          tier: task.tier,
          reason: decision.reason,
          payload: storeBody,
          createdAt: decidedAt,
          resumeVia,
          ...(recovered.inheritedIntensity
            ? { inheritedIntensity: recovered.inheritedIntensity }
            : {}),
          ...withExpiry(deferExpiry(run.agent_id, decidedAt)),
        });
        markRecovered(db, run.run_id, decidedAt);
      })();
      emitTaskRouted(events, {
        taskId: run.run_id,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        decision,
        ts: decidedAt,
      });
      emitTaskQueued(events, {
        taskId: `${run.run_id}:redecide`,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        tier: task.tier,
        code: decision.why.code,
        text: decision.why.text,
        ts: decidedAt,
      });
      if (decision.notify) {
        await notifier.notify("task_deferred", nodeId, `re-deferred ${run.run_id}`);
      }
      if (run.issue_id) {
        await annotateDeferral(annotateDeps, {
          runId: `${run.run_id}:redecide`,
          issueId: run.issue_id,
          body: "Ebbgate: local node dropped; deferred until a local node returns (waiting-for-local).",
        });
      }
      return;
    }

    const replacementId = `${run.run_id}:${decision.action}`;
    const runnerUrl =
      decision.action === "cloud"
        ? config.cloud?.runner
        : Object.hasOwn(config.nodes, decision.node)
          ? config.nodes[decision.node]?.runner
          : undefined;
    if (!runnerUrl) {
      logger.error({ runId: run.run_id }, "no runner configured for re-decided target");
      return; // left unrecovered: retried on the next pass once config is fixed
    }

    // The replacement run and the recovery marker commit together. If the
    // replacement already exists (and is not a failed one being retried), it is
    // already dispatched or done: record recovery but never send it twice.
    const inserted = db.transaction(() => {
      recordDecision(db, {
        runId: run.run_id,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        tier: task.tier,
        decision,
        decidedAt,
        ...(isTwoAxisMode(config.routing) ? { intensity: task.intensity } : {}),
      });
      const fresh = insertRunning(db, {
        runId: replacementId,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        agentId: run.agent_id,
        companyId: run.company_id,
        target: decision.action,
        ...(decision.action === "local"
          ? { nodeId: decision.node, priority: decision.priority }
          : {}),
        startedAt: decidedAt,
        payload: storeBody,
        origin: "replacement",
        ...(recovered.inheritedIntensity
          ? { inheritedIntensity: recovered.inheritedIntensity }
          : {}),
      });
      markRecovered(db, run.run_id, decidedAt);
      return fresh;
    })();
    emitTaskRouted(events, {
      taskId: run.run_id,
      agentId: run.agent_id,
      ...(run.issue_id ? { issueId: run.issue_id } : {}),
      decision,
      ts: decidedAt,
    });
    if (!inserted) {
      logger.info({ runId: replacementId }, "replacement already exists; not dispatched again");
      return;
    }

    try {
      markDispatched(db, replacementId, now().toISOString());
      emitTaskStarted(events, {
        taskId: replacementId,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        tier: task.tier,
        target: decision.action,
        ...(decision.action === "local"
          ? { nodeId: decision.node, priority: decision.priority }
          : {}),
        ts: now().toISOString(),
      });
      const result = await forwardToRunner(runnerUrl, storeBody, new Headers(), fetchFn, {
        timeoutMs: config.server.runnerTimeoutMs,
        idempotencyKey: idempotencyKeyFor(run.run_id),
        forwardAuthorization: decision.action !== "cloud",
        ...ebbgateHints(task, decision, config.routing),
      });
      const ok = result.status >= 200 && result.status < 300;
      if (!ok) {
        logger.warn(
          { runId: replacementId, status: result.status },
          "replacement runner returned an error",
        );
      }
      finishRun(db, replacementId, ok ? "completed" : "failed", now().toISOString(), result.status);
      emitTaskTerminal(events, {
        outcome: ok ? "completed" : "failed",
        taskId: replacementId,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        tier: task.tier,
        target: decision.action,
        ...(decision.action === "local" ? { nodeId: decision.node } : {}),
        httpStatus: result.status,
        ts: now().toISOString(),
      });
    } catch (err) {
      logger.warn({ err: String(err), runId: replacementId }, "replacement forward failed");
      finishRun(db, replacementId, "failed", now().toISOString(), 502);
      emitTaskTerminal(events, {
        outcome: "failed",
        taskId: replacementId,
        agentId: run.agent_id,
        ...(run.issue_id ? { issueId: run.issue_id } : {}),
        tier: task.tier,
        target: decision.action,
        ...(decision.action === "local" ? { nodeId: decision.node } : {}),
        httpStatus: 502,
        ts: now().toISOString(),
      });
    }
  }

  /**
   * Write a node's presence and derive its state. Read, derive and write are a
   * single synchronous block (no await in between), so no other writer can
   * interleave; only then is the transition handled.
   */
  async function writeState(
    nodeId: string,
    mode: PresenceMode,
    lastSeenAt: string | null,
    report: PresenceReport | null,
  ): Promise<void> {
    const prevState: PresenceState = readRow(nodeId)?.state ?? "offline";
    const nextState = stateFromHeartbeat(
      nodeId,
      report ? { ...report, mode } : null,
      lastSeenAt,
      now(),
    );
    db.prepare(
      `INSERT INTO nodes (id, state, mode, last_seen_at, report_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state = excluded.state,
         mode = excluded.mode,
         last_seen_at = excluded.last_seen_at,
         report_json = excluded.report_json,
         updated_at = excluded.updated_at`,
    ).run(
      nodeId,
      nextState,
      mode,
      lastSeenAt,
      report ? JSON.stringify(report) : null,
      now().toISOString(),
    );
    await transition(nodeId, prevState, nextState);
  }

  return {
    ensureConfiguredNodes,
    listNodeStatuses,
    drain,
    recoverInterrupted,
    retrySkippedAnnotations,
    owner,

    async shutdown(opts: { graceMs?: number } = {}): Promise<ShutdownReport> {
      stopping = true;
      const graceMs = opts.graceMs ?? config.queue.shutdownGraceSeconds * 1000;
      const inFlight = [draining, recovering, annotating].filter(
        (p): p is Promise<void> => p !== null,
      );
      let timedOut = false;
      if (inFlight.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        const settled = Promise.allSettled(inFlight).then(() => "done" as const);
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), graceMs);
        });
        timedOut = (await Promise.race([settled, timeout])) === "timeout";
        if (timer) clearTimeout(timer);
      }
      // Any claim still held (a wake still in flight after the grace period) goes
      // back to pending. Its outcome is unknown, so the next process re-sends it
      // with the same idempotency key and Paperclip deduplicates.
      const releasedClaims = releaseOwnClaims(db, owner);
      logger.info({ releasedClaims, timedOut }, "deferred queue released for shutdown");
      return { releasedClaims, timedOut };
    },

    async reconcileAfterRestart(): Promise<OrphanReport> {
      const report = reconcileOrphanedRuns(db, now().toISOString());
      const reclaimed = reclaimAbandonedClaims(db, owner, now(), policy.maxAttempts);
      if (reclaimed.released > 0 || reclaimed.dead > 0) {
        logger.warn(
          reclaimed,
          "deferred wakes left claimed by the previous process reclaimed (same Idempotency-Key)",
        );
      }
      if (report.failedIngress.length > 0) {
        logger.warn(
          { runs: report.failedIngress },
          "runs in flight at the last shutdown marked failed; Paperclip retries them on its next heartbeat",
        );
      }
      if (report.neverDispatched.length > 0) {
        logger.info(
          { runs: report.neverDispatched },
          "replacement runs never sent before the last shutdown; dispatching them now",
        );
      }
      if (report.outcomeUnknown.length > 0) {
        logger.warn(
          { runs: report.outcomeUnknown },
          "replacement runs with unknown outcome re-dispatched with the same Idempotency-Key (at-least-once)",
        );
      }
      await recoverInterrupted();
      if (!paperclip.unavailable) {
        const cleared = clearSkippedReasons(db);
        if (cleared > 0) {
          logger.info({ tasks: cleared }, "Paperclip key configured; skipped calls are retried");
        }
        // In the background: comments must not hold up listening.
        void retrySkippedAnnotations().catch((err: unknown) => {
          logger.warn({ err: String(err) }, "posting skipped deferral comments failed");
        });
      }
      return report;
    },

    async applyReport(report: PresenceReport): Promise<void> {
      if (!Object.hasOwn(config.nodes, report.node))
        throw new Error(`unknown node: ${report.node}`);
      await writeState(report.node, report.mode, now().toISOString(), report);
    },

    async setMode(nodeId: string, mode: PresenceMode): Promise<void> {
      if (!Object.hasOwn(config.nodes, nodeId)) throw new Error(`unknown node: ${nodeId}`);
      const row = readRow(nodeId);
      const report = row?.report_json
        ? ({ ...JSON.parse(row.report_json), mode } as PresenceReport)
        : null;
      await writeState(nodeId, mode, row?.last_seen_at ?? null, report);
    },

    async simulateAway(nodeId: string): Promise<PresenceState> {
      if (!Object.hasOwn(config.nodes, nodeId)) throw new Error(`unknown node: ${nodeId}`);
      simulatedAway.add(nodeId);
      const row = readRow(nodeId);
      const prevState: PresenceState = row?.state ?? "offline";
      const report = row?.report_json ? (JSON.parse(row.report_json) as PresenceReport) : null;
      // Keep the last report so back can re-derive; force the stored state offline.
      db.prepare(
        `INSERT INTO nodes (id, state, mode, last_seen_at, report_json, updated_at)
         VALUES (?, 'offline', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           state = 'offline',
           updated_at = excluded.updated_at`,
      ).run(
        nodeId,
        row?.mode ?? "auto",
        row?.last_seen_at ?? null,
        report ? JSON.stringify(report) : null,
        now().toISOString(),
      );
      await transition(nodeId, prevState, "offline");
      return "offline";
    },

    async simulateBack(nodeId: string): Promise<PresenceState> {
      if (!Object.hasOwn(config.nodes, nodeId)) throw new Error(`unknown node: ${nodeId}`);
      simulatedAway.delete(nodeId);
      const row = readRow(nodeId);
      const report = row?.report_json
        ? ({ ...JSON.parse(row.report_json), mode: row.mode } as PresenceReport)
        : null;
      // Refresh last_seen when a report exists so a recent playground heartbeat
      // counts as available without waiting for the next interval.
      const lastSeen = report ? now().toISOString() : (row?.last_seen_at ?? null);
      await writeState(nodeId, row?.mode ?? "auto", lastSeen, report);
      const state = listNodeStatuses().find((n) => n.node === nodeId)?.state ?? "offline";
      return state;
    },

    async tick(): Promise<void> {
      if (stopping) return;
      // Pick up interrupted runs left unrecovered (for example by a crash).
      if (listUnrecoveredRuns(db).length > 0) await recoverInterrupted();

      for (const id of Object.keys(config.nodes)) {
        // Re-read each row right before using it: earlier iterations await, and a
        // heartbeat may have landed in between. The conditional UPDATE only applies
        // if the row still has the heartbeat and state this decision was based on.
        const row = readRow(id);
        if (!row) continue;
        const report = row.report_json ? (JSON.parse(row.report_json) as PresenceReport) : null;
        const next = stateFromHeartbeat(
          id,
          report ? { ...report, mode: row.mode } : null,
          row.last_seen_at,
          now(),
        );
        if (next === row.state) continue;
        const applied = db
          .prepare(
            `UPDATE nodes SET state = ?, updated_at = ?
             WHERE id = ? AND state = ? AND last_seen_at IS ?`,
          )
          .run(next, now().toISOString(), id, row.state, row.last_seen_at).changes;
        if (applied === 1) await transition(id, row.state, next);
      }

      // Retry wakes that failed earlier, and recover claims abandoned by a crash,
      // without waiting for another transition. Expired claims are released here
      // first, so a stranded `waking` row is retried even when nothing else is pending.
      // Two-axis also retries while a node is merely `busy` (policy may still allow
      // `local-low`); the pre-check keeps unplaceable rows from burning attempts.
      const twoAxis = isTwoAxisMode(config.routing);
      const anyDrainable = listNodeStatuses().some(
        (n) => n.state === "available" || (twoAxis && n.state === "busy"),
      );
      if (!anyDrainable) return;
      releaseStaleClaims(db, now(), policy.leaseMs, policy.maxAttempts);
      if (countPendingDeferred(db) > 0) await drain();
    },
  };
}
