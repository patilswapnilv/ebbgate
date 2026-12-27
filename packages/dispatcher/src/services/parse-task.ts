import { randomUUID } from "node:crypto";
import { type Intensity, isIntensity } from "@ebbgate/core";

/**
 * Parse a generic (non-Paperclip) direct task submission body.
 *
 * Shape (two-axis D7 / orchestra preview):
 *   { agent, task, id?, labels?, intensity?, metadata? }
 *
 * `task` text is opaque to Ebbgate — forwarded to the runner, never logged or
 * put in reason codes. Tier always comes from config via `resolveTier(agent)`.
 * `intensity` is a raise-only hint: config is the source of truth (I8).
 */

export class TaskParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskParseError";
  }
}

/** Colons are reserved for dispatcher-generated replacement ids (`:replay`, `:local`). */
const ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface DirectTaskInput {
  /** Idempotency / run id. */
  id: string;
  agent: string;
  /** Opaque task text (never logged). */
  task: string;
  labels: string[];
  /** Optional raise-only intensity hint (never lowers the configured value). */
  intensity?: Intensity;
  /** Optional bag forwarded to the runner; never inspected. */
  metadata: Record<string, unknown>;
}

export function parseDirectTask(body: unknown): DirectTaskInput {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new TaskParseError("body must be a JSON object");
  }
  const o = body as Record<string, unknown>;

  const agent = o.agent;
  if (typeof agent !== "string" || !AGENT_RE.test(agent)) {
    throw new TaskParseError("missing or invalid agent");
  }
  const task = o.task;
  if (typeof task !== "string" || task.length === 0) {
    throw new TaskParseError("missing or invalid task");
  }
  if (task.length > 100_000) {
    throw new TaskParseError("task too large");
  }

  let id: string;
  if (o.id === undefined || o.id === null) {
    id = `task-${randomUUID()}`;
  } else if (typeof o.id === "string" && ID_RE.test(o.id)) {
    id = o.id;
  } else {
    throw new TaskParseError("invalid id");
  }

  const labels = parseLabels(o.labels);
  const intensity = parseIntensity(o.intensity);
  const metadata =
    o.metadata !== undefined &&
    o.metadata !== null &&
    typeof o.metadata === "object" &&
    !Array.isArray(o.metadata)
      ? (o.metadata as Record<string, unknown>)
      : {};

  // Reject reserved keys that would look like private bodies on read APIs if
  // someone mirrored the whole request into an event (defense in depth).
  return { id, agent, task, labels, ...(intensity ? { intensity } : {}), metadata };
}

/** Optional intensity hint; a wrong value is a 400 (a bad hint must not be silently dropped). */
function parseIntensity(raw: unknown): Intensity | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isIntensity(raw)) throw new TaskParseError("invalid intensity");
  return raw;
}

function parseLabels(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new TaskParseError("labels must be an array of strings");
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0) {
      throw new TaskParseError("labels must be an array of non-empty strings");
    }
    if (item.length > 128) throw new TaskParseError("label too long");
    out.push(item);
  }
  return out;
}

/**
 * Build the forward/store body for a direct task. Uses the same resume_via
 * `replay` path as `ebbgate task add` (wakeReason: ebbgate_direct).
 */
export const DIRECT_WAKE_REASON = "ebbgate_direct";

export function directTaskPayload(input: DirectTaskInput): Record<string, unknown> {
  return {
    runId: input.id,
    agentId: input.agent,
    source: "ebbgate_direct",
    task: input.task,
    ...(input.intensity ? { intensity: input.intensity } : {}),
    ...(Object.keys(input.metadata).length > 0 ? { metadata: input.metadata } : {}),
    context: {
      taskId: input.id,
      companyId: "",
      wakeReason: DIRECT_WAKE_REASON,
      labels: input.labels,
    },
  };
}
