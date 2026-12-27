import type { Decision, Intensity, Tier } from "@ebbgate/core";
import type { Db } from "../db/index.js";
import { auditRoute, baseTaskId } from "./audit.js";

export type RunStatus = "running" | "interrupted" | "completed" | "failed" | "cancelled";
export type RunTarget = "local" | "cloud";

export interface RunRow {
  run_id: string;
  issue_id: string | null;
  agent_id: string;
  company_id: string;
  target: RunTarget;
  node_id: string | null;
  priority: "normal" | "low" | null;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
  payload_json: string;
  recovered_at: string | null;
  origin: RunOrigin;
  dispatched_at: string | null;
  interrupted_reason: InterruptReason | null;
  /** Runner HTTP status when the run finished; null if interrupted or never dispatched. */
  http_status: number | null;
  /** Verified OS PID for safe stop (local runs); null when unknown. */
  pid: number | null;
  /** Short process name used with PID verification; never a payload. */
  process_name: string | null;
  /**
   * Two-axis raise-only intensity inherited from an earlier hold on the issue,
   * kept apart from `payload_json` so an interrupted run recovers it. `null`
   * outside two-axis mode. Ids/enums only — never a payload.
   */
  inherited_intensity: string | null;
}

/** `ingress`: a Paperclip request is waiting on it. `replacement`: created by recovery. */
export type RunOrigin = "ingress" | "replacement";
export type InterruptReason = "node_offline" | "dispatcher_restart";

export function recordDecision(
  db: Db,
  args: {
    runId: string;
    agentId: string;
    issueId?: string;
    tier: Tier;
    decision: Decision;
    decidedAt: string;
    /**
     * Resolved task intensity, only when two-axis routing contributed (the
     * caller passes it in two-axis mode, omits it in presence-only mode). Used
     * as a fallback when the reason itself does not carry one, so a capability
     * hold records what it needs. Presence-only decisions stay null.
     */
    intensity?: Intensity;
  },
): void {
  // Presence-only mode passes no intensity, so a `why` that carries one (for
  // example the provider guard) must not leak it into the ledger: the route
  // records only what the two-axis caller supplied.
  const intensity =
    args.intensity !== undefined ? (args.decision.why.intensity ?? args.intensity) : null;
  db.prepare(
    `INSERT INTO decisions (run_id, agent_id, issue_id, tier, action, node_id, reason, rule_ref, decided_at, intensity, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    args.runId,
    args.agentId,
    args.issueId ?? null,
    args.tier,
    args.decision.action,
    args.decision.action === "local" ? args.decision.node : null,
    args.decision.reason,
    String(args.decision.rule),
    args.decidedAt,
    intensity,
    args.decision.action === "local" || args.decision.action === "cloud"
      ? (args.decision.model ?? null)
      : null,
  );
  // Same call, same transaction as the caller: every recorded decision is audited.
  auditRoute(db, {
    runId: args.runId,
    agentId: args.agentId,
    ...(args.issueId ? { issueId: args.issueId } : {}),
    decision: args.decision,
    decidedAt: args.decidedAt,
    intensity,
  });
}

/**
 * Insert a run as `running`. Idempotent per `run_id`: a re-submit of a run that
 * previously `failed` is retried in place (Paperclip retries after a dropped
 * connection); any other existing row is left untouched and false is returned,
 * so the caller never dispatches the same run twice.
 */
export function insertRunning(
  db: Db,
  args: {
    runId: string;
    issueId?: string;
    agentId: string;
    companyId: string;
    target: RunTarget;
    nodeId?: string;
    priority?: "normal" | "low";
    startedAt: string;
    payload: unknown;
    origin?: RunOrigin;
    /**
     * Two-axis raise-only intensity inherited from an earlier hold, stored apart
     * from the payload. Callers omit it outside two-axis mode (stays NULL).
     */
    inheritedIntensity?: Intensity;
  },
): boolean {
  return (
    db
      .prepare(
        `INSERT INTO runs (run_id, issue_id, agent_id, company_id, target, node_id, priority, status, started_at, finished_at, payload_json, origin, inherited_intensity)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET
       target = excluded.target, node_id = excluded.node_id, priority = excluded.priority,
       status = 'running', started_at = excluded.started_at, finished_at = NULL, http_status = NULL,
       payload_json = excluded.payload_json, dispatched_at = NULL, interrupted_reason = NULL,
       pid = NULL, process_name = NULL, inherited_intensity = excluded.inherited_intensity
     WHERE runs.status = 'failed'`,
      )
      .run(
        args.runId,
        args.issueId ?? null,
        args.agentId,
        args.companyId,
        args.target,
        args.nodeId ?? null,
        args.priority ?? null,
        args.startedAt,
        JSON.stringify(args.payload),
        args.origin ?? "ingress",
        args.inheritedIntensity ?? null,
      ).changes === 1
  );
}

export function getRun(db: Db, runId: string): RunRow | undefined {
  return db.prepare(`SELECT * FROM runs WHERE run_id = ?`).get(runId) as RunRow | undefined;
}

/**
 * Record that the request to the runner is about to be sent. A run that is
 * `running` with no `dispatched_at` after a restart was never sent.
 */
export function markDispatched(db: Db, runId: string, at: string): void {
  db.prepare(`UPDATE runs SET dispatched_at = ? WHERE run_id = ? AND dispatched_at IS NULL`).run(
    at,
    runId,
  );
}

/**
 * Finish a run, but only if it is still `running`. Returns false when another
 * path (for example interruption recovery) already moved it on, so a late
 * response can never overwrite an `interrupted` status.
 */
export function finishRun(
  db: Db,
  runId: string,
  status: Exclude<RunStatus, "running">,
  finishedAt: string,
  httpStatus?: number,
): boolean {
  const res = db
    .prepare(
      `UPDATE runs SET status = ?, finished_at = ?, http_status = ?
       WHERE run_id = ? AND status = 'running'`,
    )
    .run(status, finishedAt, httpStatus ?? null, runId);
  return res.changes === 1;
}

/**
 * Mark a running run as `cancelled` (operator stop). Conditional on still
 * `running` so a late runner response cannot overwrite a cancel, and a cancel
 * cannot overwrite a finished run.
 */
export function cancelRun(db: Db, runId: string, finishedAt: string): boolean {
  const res = db
    .prepare(
      `UPDATE runs SET status = 'cancelled', finished_at = ?
       WHERE run_id = ? AND status = 'running'`,
    )
    .run(finishedAt, runId);
  return res.changes === 1;
}

/** Public shape of a finished run's outcome for `GET /decisions?taskId=`. */
export interface RunOutcome {
  status: Exclude<RunStatus, "running">;
  httpStatus: number | null;
}

/** Latest finished/interrupted row for a task id (matches derived ids). */
export function getRunOutcome(db: Db, taskId: string): RunOutcome | null {
  const base = baseTaskId(taskId);
  // Prefix match must be literal: SQL LIKE treats `_` as any character, so
  // `run_1` would incorrectly match `run-1:cloud`. Compare the prefix with
  // substr instead.
  const row = db
    .prepare(
      `SELECT status, http_status FROM runs
       WHERE run_id = ?
          OR (length(run_id) > length(?) + 1
              AND substr(run_id, 1, length(?) + 1) = ? || ':')
       ORDER BY started_at DESC, run_id DESC LIMIT 1`,
    )
    .get(base, base, base, base) as { status: RunStatus; http_status: number | null } | undefined;
  if (!row || row.status === "running") return null;
  return { status: row.status, httpStatus: row.http_status };
}

/**
 * Atomically mark every run still `running` on a node as `interrupted` and
 * return exactly those rows. Runs accepted later (after the node recovers)
 * are never touched by this call.
 */
export function claimInterruptedRuns(db: Db, nodeId: string, at: string): RunRow[] {
  return db.transaction(() => {
    const rows = db
      .prepare(`SELECT * FROM runs WHERE status = 'running' AND node_id = ?`)
      .all(nodeId) as RunRow[];
    const mark = db.prepare(
      `UPDATE runs SET status = 'interrupted', finished_at = ?, interrupted_reason = 'node_offline'
       WHERE run_id = ? AND status = 'running'`,
    );
    return rows.filter((r) => mark.run(at, r.run_id).changes === 1);
  })();
}

export interface OrphanReport {
  /** Ingress runs closed as failed: Paperclip saw the dropped connection and retries. */
  failedIngress: string[];
  /** Replacements never sent: re-dispatched with no risk of running twice. */
  neverDispatched: string[];
  /** Replacements whose outcome is unknown: re-dispatched with the same Idempotency-Key. */
  outcomeUnknown: string[];
}

/**
 * Close out runs left `running` by a previous process. Only safe at startup,
 * before this process accepts requests (no run can be live yet).
 *
 * - Ingress runs: the Paperclip request that waited on them died with the old
 *   process, so Paperclip already saw a failure and retries on its next
 *   heartbeat. Re-dispatching here would run the task twice; mark them failed.
 * - Replacement runs: nobody else will retry them. Mark them interrupted and
 *   unrecovered, so recovery re-decides and re-sends them (at-least-once).
 */
export function reconcileOrphanedRuns(db: Db, at: string): OrphanReport {
  return db.transaction(() => {
    const rows = db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
    const report: OrphanReport = { failedIngress: [], neverDispatched: [], outcomeUnknown: [] };
    const fail = db.prepare(
      `UPDATE runs SET status = 'failed', finished_at = ? WHERE run_id = ? AND status = 'running'`,
    );
    const interrupt = db.prepare(
      `UPDATE runs SET status = 'interrupted', finished_at = ?, recovered_at = NULL,
         interrupted_reason = 'dispatcher_restart'
       WHERE run_id = ? AND status = 'running'`,
    );
    for (const row of rows) {
      if (row.origin === "ingress") {
        fail.run(at, row.run_id);
        report.failedIngress.push(row.run_id);
      } else {
        interrupt.run(at, row.run_id);
        (row.dispatched_at ? report.outcomeUnknown : report.neverDispatched).push(row.run_id);
      }
    }
    return report;
  })();
}

/** Interrupted runs whose recovery has not been durably recorded (oldest first). */
export function listUnrecoveredRuns(db: Db): RunRow[] {
  return db
    .prepare(
      `SELECT * FROM runs WHERE status = 'interrupted' AND recovered_at IS NULL
       ORDER BY finished_at ASC, started_at ASC`,
    )
    .all() as RunRow[];
}

/** Record that an interrupted run's recovery has been written. */
export function markRecovered(db: Db, runId: string, at: string): void {
  db.prepare(`UPDATE runs SET recovered_at = ? WHERE run_id = ? AND recovered_at IS NULL`).run(
    at,
    runId,
  );
}

export function listRecentDecisions(db: Db, limit = 50): unknown[] {
  return db.prepare(`SELECT * FROM decisions ORDER BY id DESC LIMIT ?`).all(limit);
}

export function listInFlightRuns(db: Db): RunRow[] {
  return db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
}
