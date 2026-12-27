import { readFileSync } from "node:fs";
import { CONTROL_DEFAULTS, type EbbgateConfig } from "@ebbgate/core";
import type { Db } from "../db/index.js";
import { auditStop, type ControlActorScope, type ControlStopResult } from "./control-audit.js";
import type { EventBus } from "./events.js";
import type { InflightRegistry } from "./inflight.js";
import { cancelDeferred } from "./queue.js";
import { cancelRun, getRun, type RunRow } from "./runs.js";

export type StopSignal = "SIGINT" | "SIGTERM";

/**
 * OS process operations — injectable so tests never touch real processes.
 * Production uses `process.kill` / `process.kill(pid, 0)` for existence checks.
 *
 * v1 never sends SIGKILL (no automatic unattended kill).
 */
export interface ProcessOps {
  /**
   * True when the PID exists and matches `expectedName` exactly (comm / basename).
   * Fail closed when `expectedName` is missing or cannot be resolved.
   */
  verify(pid: number, expectedName?: string | null): boolean;
  /** Send a signal. Throws if the process is gone. */
  signal(pid: number, sig: StopSignal): void;
  /** Wait `ms` milliseconds (tests inject a no-op or short delay). */
  sleep(ms: number): Promise<void>;
}

/** Linux `/proc/<pid>/comm` (truncated to 15 chars) — exact identity for local stops. */
export function resolveLinuxProcessName(pid: number): string | null {
  try {
    const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/** Default process ops using Node's process.kill. Name checks fail closed. */
export function createProcessOps(opts?: {
  /** Resolve a process command name for verification (platform-specific). */
  resolveName?: (pid: number) => string | null;
}): ProcessOps {
  const resolveName = opts?.resolveName ?? resolveLinuxProcessName;
  return {
    verify(pid, expectedName) {
      if (expectedName === undefined || expectedName === null || expectedName === "") {
        // No registered identity → never signal (exact PID+name required).
        return false;
      }
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      const name = resolveName(pid);
      if (name === null || name === undefined) return false; // fail closed
      // Exact match only (comm is truncated; callers should register the same form).
      return name === expectedName;
    },
    signal(pid, sig) {
      process.kill(pid, sig);
    },
    sleep(ms) {
      return new Promise((r) => setTimeout(r, ms));
    },
  };
}

export interface StopRequest {
  taskId: string;
  actorScope: ControlActorScope;
  at: string;
}

export interface StopOutcome {
  result: ControlStopResult;
  signals: StopSignal[];
  pid?: number;
  agentId?: string;
  was: "queued" | "running" | "unknown";
}

/**
 * Cancel a queued deferral immediately, or stop an active run:
 * 1. Abort any in-flight HTTP forward.
 * 2. Atomically claim cancellation before awaiting/signalling.
 * 3. If a verified PID is registered, SIGINT → wait grace → SIGTERM if alive.
 * 4. Never SIGKILL in v1.
 * 5. Append control_audit + SSE.
 */
export async function stopTask(
  db: Db,
  args: {
    req: StopRequest;
    config: Pick<EbbgateConfig, "control">;
    inflight: InflightRegistry;
    events: EventBus;
    processOps?: ProcessOps;
  },
): Promise<StopOutcome> {
  const ops = args.processOps ?? createProcessOps();
  const graceMs = args.config.control?.stopGraceMs ?? CONTROL_DEFAULTS.stopGraceMs;
  const { taskId, at } = args.req;

  // 1. Queued / waking first: cancel deferred immediately.
  const deferred = cancelDeferred(db, taskId, at);
  if (deferred) {
    // A waking replay may already have inserted `<id>:replay` — abort/cancel it too.
    await abortDerivedRun(db, args, ops, `${taskId}:replay`, at);

    const outcome: StopOutcome = {
      result: "cancelled_queued",
      signals: [],
      agentId: deferred.agent_id,
      was: "queued",
    };
    record(db, args.events, { ...args.req, ...outcome, agentId: deferred.agent_id });
    return outcome;
  }

  return stopRunning(db, args, ops, graceMs, taskId, at);
}

async function abortDerivedRun(
  db: Db,
  args: {
    inflight: InflightRegistry;
    events: EventBus;
    req: StopRequest;
  },
  ops: ProcessOps,
  derivedId: string,
  at: string,
): Promise<void> {
  const run = getRun(db, derivedId);
  if (run?.status !== "running") {
    args.inflight.abort(derivedId);
    return;
  }
  // Best-effort: claim cancel + abort + optional signal (same rules as primary).
  const claimed = cancelRun(db, derivedId, at);
  if (!claimed) {
    args.inflight.abort(derivedId);
    return;
  }
  args.inflight.abort(derivedId);
  if (run.pid !== null && run.pid !== undefined && ops.verify(run.pid, run.process_name)) {
    try {
      ops.signal(run.pid, "SIGINT");
    } catch {
      // Process already gone.
    }
  }
}

async function stopRunning(
  db: Db,
  args: {
    req: StopRequest;
    config: Pick<EbbgateConfig, "control">;
    inflight: InflightRegistry;
    events: EventBus;
  },
  ops: ProcessOps,
  graceMs: number,
  taskId: string,
  at: string,
): Promise<StopOutcome> {
  const run = getRun(db, taskId);
  if (!run) {
    const outcome: StopOutcome = { result: "not_found", signals: [], was: "unknown" };
    record(db, args.events, { ...args.req, ...outcome });
    return outcome;
  }

  if (run.status !== "running") {
    const outcome: StopOutcome = {
      result: "already_terminal",
      signals: [],
      agentId: run.agent_id,
      was: "unknown",
    };
    record(db, args.events, { ...args.req, ...outcome, agentId: run.agent_id });
    return outcome;
  }

  // Peek whether we can effect a stop before claiming.
  const canAbort = args.inflight.has(taskId);
  const hasPid = run.pid !== null && run.pid !== undefined;
  const verified = hasPid ? ops.verify(run.pid as number, run.process_name) : false;

  if (!canAbort && !verified) {
    // Nothing to stop — leave the run running so a later register/stop can succeed.
    const result: ControlStopResult = hasPid ? "verify_failed" : "no_process";
    const outcome: StopOutcome = {
      result,
      signals: [],
      ...(hasPid ? { pid: run.pid as number } : {}),
      agentId: run.agent_id,
      was: "running",
    };
    record(db, args.events, {
      ...args.req,
      ...outcome,
      agentId: run.agent_id,
      target: run.target,
      ...(run.node_id ? { nodeId: run.node_id } : {}),
    });
    return outcome;
  }

  // Atomically claim cancellation before awaiting/signalling so presence recovery
  // cannot interrupt+replace during the grace window, and concurrent stops lose.
  const claimed = cancelRun(db, taskId, at);
  if (!claimed) {
    const outcome: StopOutcome = {
      result: "already_terminal",
      signals: [],
      agentId: run.agent_id,
      was: "unknown",
    };
    record(db, args.events, { ...args.req, ...outcome, agentId: run.agent_id });
    return outcome;
  }

  const aborted = args.inflight.abort(taskId);
  const signals: StopSignal[] = [];
  let result: ControlStopResult = aborted ? "aborted_forward" : "no_process";
  let pid: number | undefined;

  if (verified && hasPid) {
    pid = run.pid as number;
    try {
      ops.signal(pid, "SIGINT");
      signals.push("SIGINT");
      await ops.sleep(graceMs);
      if (ops.verify(pid, run.process_name)) {
        ops.signal(pid, "SIGTERM");
        signals.push("SIGTERM");
      }
      result = "signalled";
    } catch {
      result = signals.length > 0 ? "signalled" : aborted ? "aborted_forward" : "no_process";
    }
  } else if (aborted) {
    result = "aborted_forward";
  }

  const outcome: StopOutcome = {
    result,
    signals,
    ...(pid !== undefined ? { pid } : {}),
    agentId: run.agent_id,
    was: "running",
  };
  record(db, args.events, {
    ...args.req,
    ...outcome,
    agentId: run.agent_id,
    target: run.target,
    ...(run.node_id ? { nodeId: run.node_id } : {}),
  });
  return outcome;
}

function record(
  db: Db,
  events: EventBus,
  args: {
    taskId: string;
    actorScope: ControlActorScope;
    at: string;
    result: ControlStopResult;
    signals: StopSignal[];
    pid?: number;
    agentId?: string;
    was: "queued" | "running" | "unknown";
    target?: "local" | "cloud";
    nodeId?: string;
  },
): void {
  auditStop(db, {
    taskId: args.taskId,
    ...(args.agentId ? { agentId: args.agentId } : {}),
    actorScope: args.actorScope,
    ...(args.pid !== undefined ? { pid: args.pid } : {}),
    signals: args.signals,
    result: args.result,
    createdAt: args.at,
  });

  events.publish({
    type: "run.stop",
    ts: args.at,
    data: {
      taskId: args.taskId,
      ...(args.agentId ? { agentId: args.agentId } : {}),
      result: args.result,
      ...(args.signals.length > 0 ? { signals: args.signals } : {}),
      ...(args.pid !== undefined ? { pid: args.pid } : {}),
    },
  });

  if (
    args.result === "cancelled_queued" ||
    args.result === "signalled" ||
    args.result === "aborted_forward"
  ) {
    events.publish({
      type: "task.cancelled",
      ts: args.at,
      data: {
        taskId: args.taskId,
        agentId: args.agentId ?? "unknown",
        was: args.was === "unknown" ? "running" : args.was,
        ...(args.target ? { target: args.target } : {}),
        ...(args.nodeId ? { nodeId: args.nodeId } : {}),
        code: "CANCELLED_BY_CONTROL",
        text: "cancelled by an operator stop request",
      },
    });
  }
}

/**
 * Associate a PID with a running **local** task. Requires `processName` so stop
 * can verify identity before signalling. Cloud / remote runs are rejected.
 */
export function registerRunProcess(
  db: Db,
  args: { runId: string; pid: number; processName: string },
): boolean {
  if (!args.processName || args.processName.length === 0) return false;
  const res = db
    .prepare(
      `UPDATE runs SET pid = ?, process_name = ?
       WHERE run_id = ? AND status = 'running' AND target = 'local'`,
    )
    .run(args.pid, args.processName, args.runId);
  return res.changes === 1;
}

export type { RunRow };
