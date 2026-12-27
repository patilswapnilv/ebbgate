import type { Db } from "../db/index.js";

/**
 * Append-only control-plane audit (stop / cancel). Separate from decision_audit.
 * Ids, scopes, PIDs and signal sequences only — never payloads or secrets.
 */

export type ControlAuditKind = "stop";
export type ControlActorScope = "control" | "legacy" | "unknown";

export type ControlStopResult =
  | "cancelled_queued"
  | "signalled"
  | "already_terminal"
  | "not_found"
  | "no_process"
  | "verify_failed"
  | "aborted_forward";

export interface ControlAuditRow {
  id: number;
  kind: ControlAuditKind;
  task_id: string;
  agent_id: string | null;
  actor_scope: string;
  pid: number | null;
  signals_json: string | null;
  result: string;
  detail: string | null;
  created_at: string;
}

export interface ControlAuditEntry {
  id: number;
  kind: ControlAuditKind;
  taskId: string;
  agentId: string | null;
  actorScope: string;
  pid: number | null;
  signals: string[];
  result: string;
  detail: string | null;
  createdAt: string;
}

export function toControlEntry(r: ControlAuditRow): ControlAuditEntry {
  let signals: string[] = [];
  if (r.signals_json) {
    try {
      const parsed = JSON.parse(r.signals_json) as unknown;
      if (Array.isArray(parsed)) signals = parsed.filter((s) => typeof s === "string");
    } catch {
      signals = [];
    }
  }
  return {
    id: r.id,
    kind: r.kind,
    taskId: r.task_id,
    agentId: r.agent_id,
    actorScope: r.actor_scope,
    pid: r.pid,
    signals,
    result: r.result,
    detail: r.detail,
    createdAt: r.created_at,
  };
}

export function auditStop(
  db: Db,
  args: {
    taskId: string;
    agentId?: string;
    actorScope: ControlActorScope;
    pid?: number;
    signals?: readonly string[];
    result: ControlStopResult;
    detail?: string;
    createdAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO control_audit
       (kind, task_id, agent_id, actor_scope, pid, signals_json, result, detail, created_at)
     VALUES ('stop', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    args.taskId,
    args.agentId ?? null,
    args.actorScope,
    args.pid ?? null,
    args.signals && args.signals.length > 0 ? JSON.stringify(args.signals) : null,
    args.result,
    args.detail ?? null,
    args.createdAt,
  );
}

export const MAX_CONTROL_AUDIT_LIMIT = 500;

export function listControlAudit(
  db: Db,
  q: { taskId?: string; limit?: number } = {},
): ControlAuditEntry[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.taskId) {
    where.push("task_id = ?");
    params.push(q.taskId);
  }
  const limit = Math.min(Math.max(1, q.limit ?? 50), MAX_CONTROL_AUDIT_LIMIT);
  const sql = `SELECT * FROM control_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY id DESC LIMIT ?`;
  return (db.prepare(sql).all(...params, limit) as ControlAuditRow[]).map(toControlEntry);
}
