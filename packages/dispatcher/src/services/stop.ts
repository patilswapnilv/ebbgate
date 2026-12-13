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
  /** True when the PID exists and (optionally) matches `expectedName`. */
  verify(pid: number, expectedName?: string | null): boolean;
  /** Send a signal. Throws if the process is gone. */
  signal(pid: number, sig: StopSignal): void;
  /** Wait `ms` milliseconds (tests inject a no-op or short delay). */
  sleep(ms: number): Promise<void>;
}

/** Default process ops using Node's process.kill. Name checks are best-effort. */
export function createProcessOps(opts?: {
  /** Optional: resolve a process command name for verification (platform-specific). */
  resolveName?: (pid: number) => string | null;
}): ProcessOps {
  return {
    verify(pid, expectedName) {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      if (expectedName === undefined || expectedName === null || expectedName === "") return true;
      const name = opts?.resolveName?.(pid);
      if (name === null || name === undefined) return true; // no resolver → PID-only
      return name === expectedName || name.includes(expectedName);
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
 * 2. If a verified PID is registered, SIGINT → wait grace → SIGTERM if alive.
 * 3. Never SIGKILL in v1.
 * 4. Mark the run/deferred row cancelled and append control_audit + SSE.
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

  // 1. Queued first: cancel deferred immediately.
  const deferred = cancelDeferred(db, taskId, at);
  if (deferred) {
    const outcome: StopOutcome = {
      result: "cancelled_queued",
      signals: [],
      agentId: deferred.agent_id,
      was: "queued",
    };
    record(db, args.events, { ...args.req, ...outcome, agentId: deferred.agent_id });
    return outcome;
  }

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

  // Abort HTTP forward if still in flight.
  const aborted = args.inflight.abort(taskId);
  const signals: StopSignal[] = [];
  let result: ControlStopResult = aborted ? "aborted_forward" : "no_process";
  let pid: number | undefined;

  if (run.pid !== null && run.pid !== undefined) {
    pid = run.pid;
    if (!ops.verify(run.pid, run.process_name)) {
      result = "verify_failed";
    } else {
      try {
        ops.signal(run.pid, "SIGINT");
        signals.push("SIGINT");
        await ops.sleep(graceMs);
        if (ops.verify(run.pid, run.process_name)) {
          ops.signal(run.pid, "SIGTERM");
          signals.push("SIGTERM");
        }
        result = "signalled";
      } catch {
        // Process exited between verify and signal — treat as success.
        result = signals.length > 0 ? "signalled" : aborted ? "aborted_forward" : "no_process";
      }
    }
  }

  cancelRun(db, taskId, at);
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

/** Associate a PID with a running local task (exact match required on stop). */
export function registerRunProcess(
  db: Db,
  args: { runId: string; pid: number; processName?: string },
): boolean {
  const res = db
    .prepare(
      `UPDATE runs SET pid = ?, process_name = ?
       WHERE run_id = ? AND status = 'running'`,
    )
    .run(args.pid, args.processName ?? null, args.runId);
  return res.changes === 1;
}

export type { RunRow };
