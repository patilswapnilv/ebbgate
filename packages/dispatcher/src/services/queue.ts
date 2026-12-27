import { randomUUID } from "node:crypto";
import {
  type EbbgateConfig,
  type Intensity,
  isIntensity,
  raiseIntensity,
  type Tier,
} from "@ebbgate/core";
import type { Db } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { PaperclipClient } from "../paperclip/types.js";
import type { Notifier } from "./notifier.js";

/**
 * Lifecycle of a deferred task:
 *
 *   pending --claim--> waking --wake ok--> done
 *      ^                  |
 *      |   wake failed /  |  attempts >= maxAttempts
 *      +--- lease expired +----------------------------> dead
 *   pending --past its TTL--> expired
 *
 * `done`, `expired` and `dead` are terminal and always carry `terminal_reason`.
 * No state transition ever routes the task anywhere: draining only asks
 * Paperclip to wake the agent, and the resulting run is decided afresh by the
 * policy engine. So a private task can wait, expire or be dead-lettered, but it
 * never falls back to the cloud.
 */
export type DeferredStatus = "pending" | "waking" | "done" | "expired" | "dead" | "cancelled";
export type TerminalStatus = Extract<DeferredStatus, "done" | "expired" | "dead" | "cancelled">;

/** How a held deferral is resumed when a local node returns. */
export type ResumeVia = "wake" | "replay";

export interface DeferredRow {
  id: number;
  run_id: string;
  issue_id: string | null;
  agent_id: string;
  company_id: string;
  tier: string;
  reason: string;
  payload_json: string;
  created_at: string;
  status: DeferredStatus;
  wake_idempotency_key: string;
  claimed_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  expires_at: string | null;
  terminal_reason: string | null;
  finished_at: string | null;
  annotation_pending: string | null;
  /**
   * `wake`: ask Paperclip to wake the agent (default).
   * `replay`: re-decide and forward the stored payload (CLI-origin; no Paperclip issue).
   */
  resume_via: ResumeVia;
  /**
   * Two-axis raise-only intensity inherited from an earlier hold on the same
   * issue, persisted *separately* from the (hintless) payload. `null` outside
   * two-axis mode. Ids/enums only — never a payload.
   */
  inherited_intensity: string | null;
}

/** How long a `waking` claim is held before it is considered abandoned (crash, restart). */
export const WAKE_CLAIM_LEASE_MS = 5 * 60 * 1000;

export interface QueuePolicy {
  /** Wake attempts before a task is dead-lettered. */
  maxAttempts: number;
  /** First retry delay; doubles per attempt. */
  retryBaseMs: number;
  /** Upper bound for the retry delay. */
  retryMaxMs: number;
  /** A claim older than this is reclaimable. */
  leaseMs: number;
}

export const DEFAULT_QUEUE_POLICY: QueuePolicy = {
  maxAttempts: 10,
  retryBaseMs: 5_000,
  retryMaxMs: 15 * 60 * 1000,
  leaseMs: WAKE_CLAIM_LEASE_MS,
};

export function queuePolicyFrom(config: Pick<EbbgateConfig, "queue">): QueuePolicy {
  return {
    maxAttempts: config.queue.maxAttempts,
    retryBaseMs: config.queue.retryBaseSeconds * 1000,
    retryMaxMs: config.queue.retryMaxSeconds * 1000,
    leaseMs: config.queue.leaseSeconds * 1000,
  };
}

/** Delay before the next attempt after `attempts` failed ones (deterministic, no jitter). */
export function backoffMs(attempts: number, policy: QueuePolicy = DEFAULT_QUEUE_POLICY): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(policy.retryMaxMs, policy.retryBaseMs * 2 ** Math.min(exp, 30));
}

/** A unique id for one dispatcher instance; it owns the claims it takes. */
export function newLeaseOwner(): string {
  return `ebbgate-${process.pid}-${randomUUID().slice(0, 8)}`;
}

/** One idempotency key per deferral, persisted with the row and reused on every retry. */
export function wakeKeyFor(runId: string): string {
  return `ebbgate-defer-${runId}`;
}

/** Expiry instant for a deferred task with an optional per-task TTL. */
export function expiryFor(createdAt: string, ttlHours: number | undefined): string | undefined {
  if (ttlHours === undefined) return undefined;
  return new Date(new Date(createdAt).getTime() + ttlHours * 3600 * 1000).toISOString();
}

export interface PersistResult {
  /**
   * False when nothing was written: either a re-submit of the same `run_id`, or
   * another pending/waking deferral already covers this `issue_id`.
   */
  created: boolean;
  row: DeferredRow;
}

/**
 * Persist a deferred task before responding to Paperclip (invariant 3).
 * Idempotent on `run_id`, and also on `issue_id` while a deferral is still
 * `pending` or `waking`: Paperclip re-wakes mint new run ids for the same
 * issue, and those link to the existing row instead of queuing again.
 * Linked run ids are stored as durable aliases so ingress dedupe and status
 * lookups still find the covering deferral.
 */
export function persistDeferred(
  db: Db,
  args: {
    runId: string;
    issueId?: string;
    agentId: string;
    companyId: string;
    tier: Tier;
    reason: string;
    payload: unknown;
    createdAt: string;
    /** Optional per-task TTL (ISO instant). Defaults to created_at + deferredMaxAgeHours. */
    expiresAt?: string;
    /** Defaults to `wake`. CLI-origin tasks use `replay`. */
    resumeVia?: ResumeVia;
    /**
     * Two-axis raise-only intensity inherited from an earlier hold. Stored apart
     * from the payload so a hintless re-deferral cannot lose it. Ignored (kept
     * NULL) outside two-axis mode: callers pass nothing.
     */
    inheritedIntensity?: Intensity;
  },
): PersistResult {
  return db
    .transaction(() => {
      if (args.issueId) {
        const active = getActiveDeferredByIssueId(db, args.issueId);
        if (active) {
          raiseActiveInheritedIntensity(db, active, args.inheritedIntensity);
          linkRunAlias(db, args.runId, active.run_id, args.createdAt);
          const raised = getDeferredByRunId(db, active.run_id) ?? active;
          return { created: false, row: raised };
        }
      }

      const changes = db
        .prepare(
          `INSERT INTO deferred (run_id, issue_id, agent_id, company_id, tier, reason, payload_json,
             created_at, status, wake_idempotency_key, expires_at, resume_via, inherited_intensity)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .run(
          args.runId,
          args.issueId ?? null,
          args.agentId,
          args.companyId,
          args.tier,
          args.reason,
          JSON.stringify(args.payload),
          args.createdAt,
          wakeKeyFor(args.runId),
          args.expiresAt ?? null,
          args.resumeVia ?? "wake",
          args.inheritedIntensity ?? null,
        ).changes;

      const byRun = getDeferredByRunId(db, args.runId);
      if (byRun) return { created: changes === 1, row: byRun };

      // Race: another insert won the partial unique index on active issue_id.
      if (args.issueId) {
        const active = getActiveDeferredByIssueId(db, args.issueId);
        if (active) {
          raiseActiveInheritedIntensity(db, active, args.inheritedIntensity);
          linkRunAlias(db, args.runId, active.run_id, args.createdAt);
          const raised = getDeferredByRunId(db, active.run_id) ?? active;
          return { created: false, row: raised };
        }
      }
      throw new Error(`deferred row for ${args.runId} missing after insert`);
    })
    .immediate();
}

/**
 * A duplicate ingress for an issue whose deferral is still active must not lose a
 * stronger inherited intensity: raise the active row's `inherited_intensity`
 * raise-only. Never lowers the stored value.
 */
function raiseActiveInheritedIntensity(
  db: Db,
  active: DeferredRow,
  incoming: Intensity | undefined,
): void {
  if (!incoming) return;
  const current = isIntensity(active.inherited_intensity) ? active.inherited_intensity : undefined;
  const next = current ? raiseIntensity(current, incoming) : incoming;
  if (next === current) return;
  db.prepare(
    `UPDATE deferred SET inherited_intensity = ?
     WHERE id = ? AND status IN ('pending', 'waking')`,
  ).run(next, active.id);
}

/** Record that `runId` was acknowledged as a duplicate of `coveringRunId`. */
export function linkRunAlias(
  db: Db,
  runId: string,
  coveringRunId: string,
  createdAt: string,
): void {
  if (runId === coveringRunId) return;
  db.prepare(
    `INSERT INTO deferred_run_aliases (run_id, covering_run_id, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET covering_run_id = excluded.covering_run_id`,
  ).run(runId, coveringRunId, createdAt);
}

/** Resolve a run id through the alias table to the covering deferred run id. */
export function resolveCoveringRunId(db: Db, runId: string): string {
  const seen = new Set<string>();
  let current = runId;
  while (!seen.has(current)) {
    seen.add(current);
    const row = db
      .prepare(`SELECT covering_run_id FROM deferred_run_aliases WHERE run_id = ?`)
      .get(current) as { covering_run_id: string } | undefined;
    if (!row) return current;
    current = row.covering_run_id;
  }
  return current;
}

export function getDeferredByRunId(db: Db, runId: string): DeferredRow | undefined {
  const direct = db.prepare(`SELECT * FROM deferred WHERE run_id = ?`).get(runId) as
    | DeferredRow
    | undefined;
  if (direct) return normalizeDeferredRow(direct);
  const covering = resolveCoveringRunId(db, runId);
  if (covering === runId) return undefined;
  const linked = db.prepare(`SELECT * FROM deferred WHERE run_id = ?`).get(covering) as
    | DeferredRow
    | undefined;
  return linked ? normalizeDeferredRow(linked) : undefined;
}

function normalizeDeferredRow(row: DeferredRow): DeferredRow {
  return {
    ...row,
    resume_via: row.resume_via === "replay" ? "replay" : "wake",
  };
}

/**
 * Cancel a held deferral immediately (operator stop). Conditional on still
 * `pending` or `waking`. Returns the row when cancelled, otherwise undefined.
 */
export function cancelDeferred(db: Db, runId: string, finishedAt: string): DeferredRow | undefined {
  return db.transaction(() => {
    const row = getDeferredByRunId(db, runId);
    if (!row || (row.status !== "pending" && row.status !== "waking")) return undefined;
    const res = db
      .prepare(
        `UPDATE deferred
         SET status = 'cancelled', terminal_reason = ?, finished_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, claimed_at = NULL
         WHERE id = ? AND status IN ('pending', 'waking')`,
      )
      .run("cancelled by operator stop", finishedAt, row.id);
    if (res.changes !== 1) return undefined;
    return {
      ...row,
      status: "cancelled" as const,
      terminal_reason: "cancelled by operator stop",
      finished_at: finishedAt,
    };
  })();
}

/** The held (`pending` / `waking`) deferral for an issue, if any. */
export function getActiveDeferredByIssueId(db: Db, issueId: string): DeferredRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM deferred
       WHERE issue_id = ? AND status IN ('pending', 'waking')
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(issueId) as DeferredRow | undefined;
  return row ? normalizeDeferredRow(row) : undefined;
}

/**
 * The newest deferral for an issue that may still carry an *unsatisfied*
 * capability/presence hold, including closed rows. Two-axis `/run` uses it to
 * recover a raise-only intensity hint after a drain wake closed the row
 * (`terminal_reason = 'woken'`) and Paperclip re-drives the issue.
 *
 * Eligible: still `pending`/`waking`, or `done` with a `woken` /
 * `superseded by paperclip …` reason. Skipped: `cancelled` (operator stop),
 * `expired`, `dead`, and `done` rows closed for other reasons (covered dups).
 *
 * We cannot tell from the row alone whether the woken work later finished, so a
 * completed row may still contribute its hint. That is safe: the hint is applied
 * raise-only and never changes tier, so the worst case is holding a task for a
 * stronger node it no longer needs — never a leak or a downgrade.
 */
export function getLatestDeferredByIssueId(db: Db, issueId: string): DeferredRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM deferred
       WHERE issue_id = ? AND status <> 'cancelled'
         AND (status IN ('pending', 'waking')
              OR (status = 'done' AND (terminal_reason = 'woken'
                                       OR terminal_reason LIKE 'superseded by paperclip%')))
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(issueId) as DeferredRow | undefined;
  return row ? normalizeDeferredRow(row) : undefined;
}

/**
 * Every eligible hold for an issue (same rules as {@link getLatestDeferredByIssueId},
 * plus an optional agent filter), oldest first. Two-axis `/run` uses it to find the
 * *strongest* hint across all holds: a newer active row must not mask an older one
 * that asked for a stronger node (I8 / mutant 8).
 */
export function listEligibleDeferredByIssueId(
  db: Db,
  issueId: string,
  agentId?: string,
): DeferredRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM deferred
       WHERE issue_id = ? AND status <> 'cancelled'
         AND (status IN ('pending', 'waking')
              OR (status = 'done' AND (terminal_reason = 'woken'
                                       OR terminal_reason LIKE 'superseded by paperclip%')))
         AND (? IS NULL OR agent_id = ?)
       ORDER BY created_at ASC, id ASC`,
    )
    .all(issueId, agentId ?? null, agentId ?? null) as DeferredRow[];
  return rows.map(normalizeDeferredRow);
}

/**
 * Close a held deferral because a fresh Paperclip recovery wake (disposition
 * repair / scheduled retry) is about to dispatch while a local node is available.
 * Prevents the drain from also waking the same issue after the repair runs.
 */
export function supersedeActiveDeferral(
  db: Db,
  active: DeferredRow,
  args: { byRunId: string; wakeClass: string; at: string },
): boolean {
  const reason = `superseded by paperclip ${args.wakeClass} run ${args.byRunId}`;
  return (
    db
      .prepare(
        `UPDATE deferred SET status = 'done', terminal_reason = ?, finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL, claimed_at = NULL, last_error = NULL
         WHERE id = ? AND status IN ('pending', 'waking')`,
      )
      .run(reason, args.at, active.id).changes === 1
  );
}

export function countPendingDeferred(db: Db): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM deferred WHERE status = 'pending'`).get() as {
    n: number;
  };
  return row.n;
}

/** Row counts per status (every status present, zero when empty). */
export function countDeferredByStatus(db: Db): Record<DeferredStatus, number> {
  const counts: Record<DeferredStatus, number> = {
    pending: 0,
    waking: 0,
    done: 0,
    expired: 0,
    dead: 0,
    cancelled: 0,
  };
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM deferred GROUP BY status`).all() as {
    status: DeferredStatus;
    n: number;
  }[];
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

export function listPendingDeferred(db: Db): DeferredRow[] {
  return db
    .prepare(`SELECT * FROM deferred WHERE status = 'pending' ORDER BY created_at ASC, id ASC`)
    .all() as DeferredRow[];
}

/** Dead-lettered tasks, newest first, with their recorded reason. */
export function listDeadLetters(db: Db, limit = 50): DeferredRow[] {
  return db
    .prepare(
      `SELECT * FROM deferred WHERE status = 'dead' ORDER BY finished_at DESC, id DESC LIMIT ?`,
    )
    .all(limit) as DeferredRow[];
}

/** `last_error` for a task whose Paperclip calls were skipped. */
export function skippedReason(unavailable: string): string {
  return `skipped: ${unavailable}; retried once a key is configured`;
}

/**
 * Degraded mode: remember the deferral comment that could not be posted and
 * record why on the row. Only touches a task that is still held.
 */
export function markAnnotationPending(
  db: Db,
  runId: string,
  body: string,
  unavailable: string,
): boolean {
  return (
    db
      .prepare(
        `UPDATE deferred SET annotation_pending = ?, last_error = ?
         WHERE run_id = ? AND status IN ('pending', 'waking')`,
      )
      .run(body, skippedReason(unavailable), runId).changes === 1
  );
}

/** Held tasks with a deferral comment still owed to their issue, oldest first. */
export function listPendingAnnotations(db: Db): DeferredRow[] {
  return db
    .prepare(
      `SELECT * FROM deferred WHERE annotation_pending IS NOT NULL
         AND status IN ('pending', 'waking') AND issue_id IS NOT NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as DeferredRow[];
}

/**
 * Take the owed comment off a row before posting it. Only one caller wins, so
 * the comment is posted at most once; a failed post is logged, not retried
 * (the same single attempt a deferral gets when the key is present).
 */
export function takePendingAnnotation(db: Db, id: number): boolean {
  return (
    db
      .prepare(
        `UPDATE deferred SET annotation_pending = NULL
         WHERE id = ? AND annotation_pending IS NOT NULL`,
      )
      .run(id).changes === 1
  );
}

/** A key is configured now: drop the "skipped" reasons recorded without one. */
export function clearSkippedReasons(db: Db): number {
  return db
    .prepare(
      `UPDATE deferred SET last_error = NULL
       WHERE status IN ('pending', 'waking') AND last_error LIKE 'skipped: %'`,
    )
    .run().changes;
}

function leaseExpiry(at: Date, leaseMs: number): string {
  return new Date(at.getTime() + leaseMs).toISOString();
}

/**
 * Return claims to `pending` (or dead-letter them when their attempts are used
 * up). `where` selects which `waking` rows; it is ANDed with `status = 'waking'`.
 * Runs in one IMMEDIATE transaction.
 */
function releaseClaimsWhere(
  db: Db,
  where: string,
  params: unknown[],
  at: Date,
  maxAttempts: number,
  why: string,
): { released: number; dead: number } {
  return db
    .transaction(() => {
      const iso = at.toISOString();
      const dead = db
        .prepare(
          `UPDATE deferred SET status = 'dead', finished_at = ?,
             terminal_reason = ? || ' after ' || attempts || ' attempt(s); wake never confirmed',
             lease_owner = NULL, lease_expires_at = NULL, claimed_at = NULL
           WHERE status = 'waking' AND attempts >= ? AND (${where})`,
        )
        .run(iso, why, maxAttempts, ...params).changes;
      const released = db
        .prepare(
          `UPDATE deferred SET status = 'pending', claimed_at = NULL, lease_owner = NULL,
             lease_expires_at = NULL, next_attempt_at = NULL,
             last_error = COALESCE(last_error, ?)
           WHERE status = 'waking' AND (${where})`,
        )
        .run(why, ...params).changes;
      return { released, dead };
    })
    .immediate();
}

/**
 * Reclaim `waking` claims whose lease has run out (the holder crashed, hung or
 * restarted). Rows from before migration 005 have no `lease_expires_at`; their
 * lease is measured from `claimed_at`. Returns how many went back to `pending`.
 */
export function releaseStaleClaims(
  db: Db,
  now: Date,
  leaseMs = WAKE_CLAIM_LEASE_MS,
  maxAttempts = DEFAULT_QUEUE_POLICY.maxAttempts,
): number {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - leaseMs).toISOString();
  return releaseClaimsWhere(
    db,
    `(lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
       OR (lease_expires_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?))`,
    [nowIso, cutoff],
    now,
    maxAttempts,
    "lease expired",
  ).released;
}

/**
 * Startup: reclaim every claim not held by `owner`. Ebbgate runs one dispatcher
 * per database file, so at startup any other holder is a previous, dead process;
 * waiting out its lease would only delay the wake. Re-sending is safe because the
 * wake reuses the row's idempotency key.
 */
export function reclaimAbandonedClaims(
  db: Db,
  owner: string,
  now: Date,
  maxAttempts = DEFAULT_QUEUE_POLICY.maxAttempts,
): { released: number; dead: number } {
  return releaseClaimsWhere(
    db,
    `lease_owner IS NULL OR lease_owner <> ?`,
    [owner],
    now,
    maxAttempts,
    "claim abandoned by a previous dispatcher process",
  );
}

/** Graceful shutdown: hand this instance's claims back so the next process retries them at once. */
export function releaseOwnClaims(db: Db, owner: string): number {
  return db
    .prepare(
      `UPDATE deferred SET status = 'pending', claimed_at = NULL, lease_owner = NULL,
         lease_expires_at = NULL, next_attempt_at = NULL
       WHERE status = 'waking' AND lease_owner = ?`,
    )
    .run(owner).changes;
}

/** Move a row from `pending` to a terminal status with a reason. False if someone got there first. */
function finishPending(
  db: Db,
  id: number,
  status: TerminalStatus,
  reason: string,
  at: Date,
): boolean {
  return (
    db
      .prepare(
        `UPDATE deferred SET status = ?, terminal_reason = ?, finished_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(status, reason, at.toISOString(), id).changes === 1
  );
}

/** Claim a due `pending` row for a wake, counting the attempt. */
function claim(db: Db, id: number, owner: string, at: Date, leaseMs: number): boolean {
  const iso = at.toISOString();
  return (
    db
      .prepare(
        `UPDATE deferred SET status = 'waking', claimed_at = ?, lease_owner = ?,
           lease_expires_at = ?, attempts = attempts + 1
         WHERE id = ? AND status = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
      )
      .run(iso, owner, leaseExpiry(at, leaseMs), id, iso).changes === 1
  );
}

function expiryMs(row: DeferredRow, maxAgeMs: number): number {
  return row.expires_at
    ? new Date(row.expires_at).getTime()
    : new Date(row.created_at).getTime() + maxAgeMs;
}

function isDue(row: DeferredRow, at: Date): boolean {
  return row.next_attempt_at === null || new Date(row.next_attempt_at).getTime() <= at.getTime();
}

export interface DrainResult {
  woken: number;
  failed: number;
  expired: number;
  /** Rows dead-lettered by this drain (attempts used up). */
  dead: number;
}

/**
 * Drain the deferred queue: expire old items, then wake agents (oldest first),
 * one wake per issue, with at most `drainConcurrency` wakes in flight.
 *
 * - Every row is claimed with a conditional update (`pending` -> `waking`)
 *   before its wake is sent, so overlapping drains (in this process or another
 *   one sharing the file) can never wake a row twice. The claim is a lease owned
 *   by `owner`; if the holder dies, the lease runs out and the row is reclaimed.
 * - Each claim counts an attempt. A failed wake goes back to `pending` with
 *   exponential backoff (`next_attempt_at`); after `maxAttempts` it is `dead`,
 *   with the last error recorded as its reason.
 * - Ingress keeps at most one held row per issue; any legacy duplicates stay
 *   `pending` until the covering wake succeeds, then are closed as covered.
 * - Every retry reuses the row's persisted idempotency key.
 * - When `stopping()` turns true (graceful shutdown), no new claims are taken.
 */
export async function drainDeferred(args: {
  db: Db;
  paperclip: PaperclipClient;
  notifier: Notifier;
  logger: Logger;
  clock: () => Date;
  deferredMaxAgeHours: number;
  drainConcurrency: number;
  policy?: Partial<QueuePolicy>;
  owner?: string;
  stopping?: () => boolean;
  /**
   * Resume path for CLI-origin (`resume_via = replay`) rows: re-decide and
   * forward the stored payload. Required when any pending row uses replay;
   * wake-only drains may omit it.
   */
  replayTask?: (row: DeferredRow) => Promise<void>;
  /**
   * Dry-run placeability check before claiming a row. When it returns false,
   * the row stays `pending` with **no attempt spent** (provider-held private
   * work, capability holds, etc.). The post-claim replay/wake path remains as
   * a race backstop.
   */
  isPlaceable?: (row: DeferredRow) => boolean | Promise<boolean>;
}): Promise<DrainResult> {
  const { db, paperclip, notifier, logger, clock, deferredMaxAgeHours, drainConcurrency } = args;
  const policy: QueuePolicy = { ...DEFAULT_QUEUE_POLICY, ...args.policy };
  const owner = args.owner ?? newLeaseOwner();
  const stopping = args.stopping ?? (() => false);
  const result: DrainResult = { woken: 0, failed: 0, expired: 0, dead: 0 };
  const startedAt = clock();
  releaseStaleClaims(db, startedAt, policy.leaseMs, policy.maxAttempts);

  const maxAgeMs = deferredMaxAgeHours * 3600 * 1000;
  const expire = async (row: DeferredRow, at: Date): Promise<void> => {
    const ttl = row.expires_at
      ? `its TTL (${row.expires_at})`
      : `the ${deferredMaxAgeHours}h queue limit`;
    const reason = `expired: still waiting for a local node after ${ttl}; not re-routed`;
    if (finishPending(db, row.id, "expired", reason, at)) {
      result.expired += 1;
      await notifier.notify("deferred_expired", null, `deferred run ${row.run_id} ${reason}`);
    }
  };

  const toWake: DeferredRow[] = [];
  /** Pending rows covered by the wake of a primary row, keyed by the primary's id. */
  const coveredBy = new Map<number, number[]>();
  const primaryForIssue = new Map<string, number>();

  for (const row of listPendingDeferred(db)) {
    if (startedAt.getTime() > expiryMs(row, maxAgeMs)) {
      await expire(row, startedAt);
      continue;
    }
    if (!isDue(row, startedAt)) continue; // backing off after a failed wake

    const issueKey = row.issue_id ?? `run:${row.run_id}`;
    const primary = primaryForIssue.get(issueKey);
    if (primary !== undefined) {
      coveredBy.get(primary)?.push(row.id);
      continue;
    }
    primaryForIssue.set(issueKey, row.id);
    coveredBy.set(row.id, []);
    toWake.push(row);
  }

  if (paperclip.unavailable) {
    // Wake rows need Paperclip; replay rows do not. Keep wake rows pending
    // (no attempt burned) and continue draining only `resume_via = replay`.
    const reason = skippedReason(paperclip.unavailable);
    const mark = db.prepare(
      `UPDATE deferred SET last_error = ?
       WHERE id = ? AND status = 'pending' AND last_error IS NOT ?`,
    );
    let marked = 0;
    const replayOnly: DeferredRow[] = [];
    for (const row of toWake) {
      if (row.resume_via === "replay") {
        replayOnly.push(row);
        continue;
      }
      for (const id of [row.id, ...(coveredBy.get(row.id) ?? [])]) {
        marked += mark.run(reason, id, reason).changes;
      }
    }
    if (marked > 0) {
      logger.warn({ tasks: marked, reason: paperclip.unavailable }, "deferred wakes skipped");
    }
    toWake.length = 0;
    toWake.push(...replayOnly);
    if (toWake.length === 0) return result;
  }

  const succeed = db.transaction((row: DeferredRow, at: string) => {
    db.prepare(
      `UPDATE deferred SET status = 'done', terminal_reason = 'woken', finished_at = ?,
         lease_owner = NULL, lease_expires_at = NULL, last_error = NULL
       WHERE id = ? AND status IN ('waking', 'pending')`,
    ).run(at, row.id);
    const closeCovered = db.prepare(
      `UPDATE deferred SET status = 'done', terminal_reason = ?, finished_at = ?
       WHERE id = ? AND status = 'pending'`,
    );
    for (const id of coveredBy.get(row.id) ?? []) {
      closeCovered.run(`covered by the wake of ${row.run_id} (same issue)`, at, id);
    }
  });

  /** Back off or dead-letter a failed wake. Only touches the row if we still hold its claim. */
  const fail = db.transaction(
    (row: DeferredRow, at: Date, error: string): "retry" | "dead" | null => {
      const current = db
        .prepare(
          `SELECT attempts FROM deferred WHERE id = ? AND status = 'waking' AND lease_owner = ?`,
        )
        .get(row.id, owner) as { attempts: number } | undefined;
      if (!current) return null; // lease lost; whoever holds the row now owns its outcome
      if (current.attempts >= policy.maxAttempts) {
        db.prepare(
          `UPDATE deferred SET status = 'dead', finished_at = ?, last_error = ?,
           terminal_reason = ?, lease_owner = NULL, lease_expires_at = NULL, claimed_at = NULL
         WHERE id = ?`,
        ).run(
          at.toISOString(),
          error,
          `wake failed ${current.attempts} time(s); last error: ${error}`,
          row.id,
        );
        return "dead";
      }
      db.prepare(
        `UPDATE deferred SET status = 'pending', claimed_at = NULL, lease_owner = NULL,
         lease_expires_at = NULL, last_error = ?, next_attempt_at = ?
       WHERE id = ?`,
      ).run(
        error,
        new Date(at.getTime() + backoffMs(current.attempts, policy)).toISOString(),
        row.id,
      );
      return "retry";
    },
  );

  for (let i = 0; i < toWake.length; i += drainConcurrency) {
    if (stopping()) break;
    const batch = toWake.slice(i, i + drainConcurrency);
    await Promise.all(
      batch.map(async (row) => {
        // Re-check age at claim time: earlier wakes in this drain may have taken long
        // enough for this row to cross the limit since the scan.
        const claimAt = clock();
        if (claimAt.getTime() > expiryMs(row, maxAgeMs)) {
          await expire(row, claimAt);
          return; // covered rows stay pending and get their own chance
        }
        if (args.isPlaceable) {
          const placeable = await args.isPlaceable(row);
          if (!placeable) {
            // Still unplaceable (e.g. private with no local provider): leave
            // pending, spend no attempt, try again on a later drain.
            return;
          }
        }
        if (!claim(db, row.id, owner, claimAt, policy.leaseMs)) return;
        try {
          if (row.resume_via === "replay") {
            if (!args.replayTask) {
              throw new Error("replay resume requested but no replayTask handler is configured");
            }
            await args.replayTask(row);
          } else {
            await paperclip.wakeAgent({
              agentId: row.agent_id,
              ...(row.issue_id ? { issueId: row.issue_id } : {}),
              reason: "ebbgate: local node available; draining deferred queue",
              idempotencyKey: row.wake_idempotency_key,
            });
          }
          succeed(row, clock().toISOString());
          result.woken += 1;
        } catch (err) {
          result.failed += 1;
          const error = String(err).slice(0, 500);
          const outcome = fail.immediate(row, clock(), error);
          if (outcome === "dead") {
            result.dead += 1;
            logger.error(
              { err: error, runId: row.run_id },
              row.resume_via === "replay"
                ? "replay failed; dead-lettered"
                : "wakeAgent failed; dead-lettered",
            );
            await notifier.notify(
              "deferred_dead",
              null,
              `deferred run ${row.run_id} dead-lettered after ${policy.maxAttempts} attempt(s): ${error}`,
            );
          } else {
            logger.warn(
              { err: error, runId: row.run_id },
              row.resume_via === "replay"
                ? "replay failed; will retry"
                : "wakeAgent failed; will retry",
            );
          }
        }
      }),
    );
  }

  if (result.woken > 0) {
    await notifier.notify("queue_drained", null, `woke ${result.woken} deferred issue(s)`);
  }
  return result;
}
