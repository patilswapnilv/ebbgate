import type { TaskContextInput } from "./types.js";

/**
 * Parse a Paperclip http-adapter webhook body into TaskContextInput.
 *
 * Verified against Paperclip 2026.1207.0 (fixtures/paperclip/http-adapter-run.json):
 * runId, agentId, context.taskId (the issue id; absent on on-demand wakes),
 * context.wakeReason, and (for disposition-repair wakes) context.retryReason,
 * context.source, dispositionRepairAttempt / MaxAttempts, retryOfRunId.
 * Paperclip sends neither context.companyId nor context.labels; they are still
 * read when present (e.g. from `ebbgate task add`). When labels are empty, `/run`
 * may fetch them via `PaperclipClient.getIssueLabels` if the config has
 * `match.label` rules (fail closed on lookup failure).
 *
 * Only ids, enums and attempt counts are extracted from recovery context —
 * never dispositionRepairInstruction, JWTs, or issue markdown (I4).
 */
export function parseRun(body: unknown, _headers: Headers): TaskContextInput {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ParseError("body must be a JSON object");
  }
  const o = body as Record<string, unknown>;
  const runId = requireString(o, "runId");
  const agentId = requireString(o, "agentId");

  const ctx =
    o.context !== null && typeof o.context === "object" && !Array.isArray(o.context)
      ? (o.context as Record<string, unknown>)
      : {};

  const taskId = optionalString(ctx, "taskId");
  const companyId = optionalString(ctx, "companyId") ?? "";
  const wakeReason = optionalString(ctx, "wakeReason");
  const retryReason = optionalString(ctx, "retryReason");
  const source = optionalString(ctx, "source");
  const retryOfRunId = optionalString(ctx, "retryOfRunId");
  // TODO(verify-paperclip): scheduledRetryReason on the adapter POST after delay.
  const scheduledRetryReason = optionalString(ctx, "scheduledRetryReason");
  const dispositionRepairAttempt = optionalPositiveInt(ctx, "dispositionRepairAttempt");
  const dispositionRepairMaxAttempts = optionalPositiveInt(ctx, "dispositionRepairMaxAttempts");
  const labels = parseLabels(ctx.labels);

  const input: TaskContextInput = {
    runId,
    agentId,
    companyId,
    labels,
  };
  if (taskId !== undefined) input.issueId = taskId;
  if (wakeReason !== undefined) input.wakeReason = wakeReason;
  if (retryReason !== undefined) input.retryReason = retryReason;
  if (source !== undefined) input.source = source;
  if (retryOfRunId !== undefined) input.retryOfRunId = retryOfRunId;
  if (scheduledRetryReason !== undefined) input.scheduledRetryReason = scheduledRetryReason;
  if (dispositionRepairAttempt !== undefined) {
    input.dispositionRepairAttempt = dispositionRepairAttempt;
  }
  if (dispositionRepairMaxAttempts !== undefined) {
    input.dispositionRepairMaxAttempts = dispositionRepairMaxAttempts;
  }
  return input;
}

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

function requireString(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new ParseError(`missing or invalid ${key}`);
  }
  return v;
}

function optionalString(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ParseError(`invalid ${key}`);
  return v;
}

/** Optional positive integer; wrong types are ignored (recovery fields are best-effort). */
function optionalPositiveInt(o: Record<string, unknown>, key: string): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0 || v >= 1_000_000) return undefined;
  return v;
}

function parseLabels(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ParseError("context.labels must be an array of strings");
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string")
      throw new ParseError("context.labels must be an array of strings");
    out.push(item);
  }
  return out;
}
