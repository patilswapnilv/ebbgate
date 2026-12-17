/**
 * Plain-text rendering of the dispatcher's `/status` and `/decisions` answers,
 * shared by `ebbgate status`, `ebbgate why` and `ebbgate decisions`. Pure.
 *
 * Inputs are untrusted JSON from the network, so every field is read defensively.
 */

export interface StatusWaiting {
  taskId: string;
  agentId?: string;
  issueId?: string | null;
  tier?: string;
  status?: string;
  since?: string;
  code: string;
  text: string;
  /** Resolved task intensity when two-axis routing held it. */
  intensity?: string | null;
  /** Model hint the placement needs, if any. */
  model?: string | null;
  attempts?: number;
  nextAttemptAt?: string | null;
  lastErrorClass?: string | null;
}

export interface StatusDecision {
  id?: number;
  kind?: string;
  taskId?: string | null;
  agentId?: string | null;
  environmentId?: string | null;
  decision?: string;
  target?: string | null;
  tier?: string;
  /** Resolved task intensity when two-axis routing contributed. */
  intensity?: string | null;
  /** Model hint chosen for the placement, if any. */
  model?: string | null;
  code?: string;
  text?: string;
  rule?: string;
  presence?: string;
  decidedAt?: string;
}

export interface StatusOutcome {
  status: string;
  httpStatus: number | null;
}

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "3m", "2h 5m", "4d 1h": how long ago `iso` was, relative to `now`. */
export function formatAge(iso: string | undefined, now: Date): string {
  if (!iso) return "?";
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "?";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "in 30s", "in 2m", "due now": how long until `iso`, relative to `now`. */
export function formatUntil(iso: string | undefined | null, now: Date): string {
  if (!iso) return "due now";
  const ms = new Date(iso).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return "due now";
  if (ms <= 0) return "due now";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `in ${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  return `in ${h}h ${m % 60}m`;
}

const STATE_ICON: Record<string, string> = { available: "●", busy: "◐", offline: "○" };

/** Retry / wake details for a waiting task that has already attempted a wake. */
export function formatRetryState(
  waiting: {
    attempts?: number;
    nextAttemptAt?: string | null;
    lastErrorClass?: string | null;
    status?: string;
  },
  now: Date,
): string | null {
  const attempts = typeof waiting.attempts === "number" ? waiting.attempts : 0;
  const errClass =
    typeof waiting.lastErrorClass === "string" && waiting.lastErrorClass
      ? waiting.lastErrorClass
      : null;
  if (attempts <= 0 && !errClass && waiting.status !== "waking") return null;
  const parts: string[] = [];
  if (waiting.status === "waking") parts.push("waking");
  else if (attempts > 0 || errClass) parts.push("retrying");
  if (attempts > 0) parts.push(`attempt ${attempts}`);
  if (attempts > 0 || errClass) {
    parts.push(`next attempt ${formatUntil(waiting.nextAttemptAt, now)}`);
  }
  if (errClass) parts.push(`last error class: ${errClass}`);
  return parts.join(", ");
}

function formatWaitingLine(w: Record<string, unknown>, now: Date): string {
  const text = str(w.text);
  const intensity = str(w.intensity);
  const model = str(w.model);
  // Say what a capability-held task needs ("needs heavy") unless the reason text
  // already does. Ids/enums/model names only — never payloads.
  const needs =
    intensity && !/needs /.test(text) ? `  needs ${intensity}${model ? ` (${model})` : ""}` : "";
  const base = `  ${str(w.taskId, "?")}  ${str(w.agentId, "?")}  ${str(w.tier, "?")}  ${formatAge(str(w.since), now)}  ${str(w.code, "?")}: ${text}${needs}`;
  const retryInput: {
    attempts?: number;
    nextAttemptAt?: string | null;
    lastErrorClass?: string | null;
    status?: string;
  } = {
    nextAttemptAt: typeof w.nextAttemptAt === "string" ? w.nextAttemptAt : null,
    lastErrorClass: typeof w.lastErrorClass === "string" ? w.lastErrorClass : null,
  };
  if (typeof w.attempts === "number") retryInput.attempts = w.attempts;
  if (typeof w.status === "string") retryInput.status = w.status;
  const retry = formatRetryState(retryInput, now);
  return retry ? `${base}  (${retry})` : base;
}

/** Lines for the dispatcher half of `ebbgate status`. */
export function formatDispatcherStatus(body: unknown, now: Date = new Date()): string[] {
  const b = obj(body);
  const lines: string[] = [];
  const presence = obj(b.presence);
  const nodes = arr(presence.nodes ?? b.nodes).map(obj);
  const overall = str(presence.overall, "unknown");
  lines.push(`presence: ${STATE_ICON[overall] ?? "?"} ${overall}`);
  for (const n of nodes) {
    const state = str(n.state, "unknown");
    const seen = str(n.lastSeenAt);
    lines.push(
      `  ${STATE_ICON[state] ?? "?"} ${str(n.node, "?")}: ${state}${seen ? ` (last seen ${formatAge(seen, now)} ago)` : " (never seen)"}`,
    );
  }

  const q = obj(b.queue);
  const held = num(q.held ?? b.queueDepth);
  lines.push(
    `queue: ${held} held (${num(q.pending)} pending, ${num(q.waking)} waking), ${num(q.done)} done, ${num(q.expired)} expired`,
  );

  const waiting = arr(b.waiting).map(obj);
  if (waiting.length === 0) {
    lines.push("waiting: nothing is waiting at the gate");
  } else {
    lines.push("waiting:");
    for (const w of waiting) lines.push(formatWaitingLine(w, now));
    if (held > waiting.length) lines.push(`  … and ${held - waiting.length} more`);
  }
  const top = obj(b.topReason);
  if (typeof top.code === "string") {
    lines.push(`top reason: ${top.code} (${num(top.count)}): ${str(top.text)}`);
  }
  return lines;
}

/** One line per audit entry, newest first. */
export function formatDecisionLine(d: StatusDecision): string {
  const who =
    d.kind === "admission" ? `admission ${d.environmentId ?? ""}`.trim() : (d.taskId ?? "?");
  const target = d.target ? ` -> ${d.target}` : "";
  const intensity = d.intensity ? `${d.intensity}, ` : "";
  return `${d.decidedAt ?? "?"}  ${who}  ${d.agentId ?? "-"}  ${d.decision ?? "?"}${target}  [${d.tier ?? "?"}, ${intensity}${d.presence ?? "?"}, rule ${d.rule ?? "?"}]  ${d.code ?? "?"}: ${d.text ?? ""}`;
}

function parseOutcome(raw: unknown): StatusOutcome | null {
  const o = obj(raw);
  const status = str(o.status);
  if (!status) return null;
  const http =
    typeof o.httpStatus === "number" && Number.isFinite(o.httpStatus) ? o.httpStatus : null;
  return { status, httpStatus: http };
}

/** The answer to `ebbgate why <taskId>`. */
export function formatWhy(taskId: string, body: unknown, now: Date = new Date()): string[] {
  const b = obj(body);
  const decisions = arr(b.decisions).map((d) => obj(d) as StatusDecision);
  const waiting = b.waiting ? (obj(b.waiting) as unknown as StatusWaiting) : null;
  const outcome = parseOutcome(b.outcome);
  if (decisions.length === 0 && !waiting && !outcome) {
    return [`${taskId}: no decisions recorded (unknown task, or older than the audit retention)`];
  }
  const lines: string[] = [];
  const latest = decisions[0];
  if (waiting) {
    const retry = formatRetryState(waiting, now);
    const head = `${taskId}: waiting for ${formatAge(waiting.since, now)}, ${waiting.code}: ${waiting.text}`;
    lines.push(retry ? `${head} (${retry})` : head);
  } else if (latest) {
    lines.push(
      `${taskId}: ${latest.decision ?? "?"}${latest.target ? ` -> ${latest.target}` : ""}, ${latest.code ?? "?"}: ${latest.text ?? ""}`,
    );
  }
  if (outcome) {
    const http = outcome.httpStatus !== null ? ` (HTTP ${outcome.httpStatus})` : "";
    lines.push(`outcome: ${outcome.status}${http}`);
  }
  if (decisions.length > 0) {
    lines.push("history (newest first):");
    for (const d of decisions) lines.push(`  ${formatDecisionLine(d)}`);
  }
  return lines;
}
