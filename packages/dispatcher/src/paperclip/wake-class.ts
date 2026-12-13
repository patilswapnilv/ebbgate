/**
 * Classify Paperclip (and Ebbgate CLI) wake reasons for /run explainability.
 *
 * Verified against Paperclip 2026.1207.0 (`fixtures/paperclip/http-adapter-run.json`):
 * after Ebbgate answers a deferred wake with HTTP 202, Paperclip records the run as
 * succeeded (any 2xx counts) and may schedule an `issue_disposition_repair` re-wake.
 * Delayed repairs sit as heartbeat runs with status `scheduled_retry` and
 * `scheduledRetryReason: issue_disposition_repair`; when they fire, the http adapter
 * POST still carries `context.wakeReason: issue_disposition_repair`.
 *
 * `scheduled_retry` as a *wakeReason* string has not been captured on the wire —
 * TODO(verify-paperclip): confirm whether any recovery path POSTs that literal.
 * We still recognise it defensively so a future Paperclip version does not storm.
 */

/** Stable wake classes surfaced in 202 bodies, logs and audit reasons. */
export type WakeClass = "ebbgate_cli" | "issue_disposition_repair" | "scheduled_retry" | "other";

export const CLI_WAKE_REASON = "ebbgate_cli";
export const ISSUE_DISPOSITION_REPAIR = "issue_disposition_repair";
export const SCHEDULED_RETRY = "scheduled_retry";

/** Safe, secret-free metadata about how Paperclip woke us. */
export interface WakeClassification {
  class: WakeClass;
  /**
   * True for Paperclip recovery re-drives after a 2xx without a disposition
   * (`issue_disposition_repair`, and delayed `scheduled_retry` of the same).
   */
  isRecovery: boolean;
  /** Disposition-repair attempt number when Paperclip sent one. */
  attempt?: number;
  maxAttempts?: number;
  /** Prior run id this repair retries, when present. */
  retryOfRunId?: string;
}

/** Fields parseRun may extract for classification (ids and counts only). */
export interface WakeClassInput {
  wakeReason?: string;
  retryReason?: string;
  /** `context.source` from Paperclip (e.g. `issue.deliberate_wait_disposition_repair`). */
  source?: string;
  dispositionRepairAttempt?: number;
  dispositionRepairMaxAttempts?: number;
  retryOfRunId?: string;
  /**
   * Heartbeat `scheduledRetryReason` when present on the wake context.
   * TODO(verify-paperclip): confirm this field is forwarded on the http adapter POST
   * after a delayed disposition repair leaves `scheduled_retry`.
   */
  scheduledRetryReason?: string;
}

/** JSON fragment returned on /run 202s (and safe to log). Never includes payloads. */
export interface WakeResponseMeta {
  class: WakeClass;
  attempt?: number;
  maxAttempts?: number;
  retryOfRunId?: string;
  coveringRunId?: string;
}

export function classifyPaperclipWake(input: WakeClassInput): WakeClassification {
  const wakeReason = input.wakeReason?.trim() || undefined;
  const retryReason = input.retryReason?.trim() || undefined;
  const scheduledRetryReason = input.scheduledRetryReason?.trim() || undefined;
  const source = input.source?.trim() || undefined;

  if (wakeReason === CLI_WAKE_REASON) {
    return { class: "ebbgate_cli", isRecovery: false };
  }

  const dispositionSignal =
    wakeReason === ISSUE_DISPOSITION_REPAIR ||
    retryReason === ISSUE_DISPOSITION_REPAIR ||
    scheduledRetryReason === ISSUE_DISPOSITION_REPAIR ||
    Boolean(source?.includes("disposition_repair"));

  if (dispositionSignal) {
    return {
      class: "issue_disposition_repair",
      isRecovery: true,
      ...optionalAttempt(input),
      ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
    };
  }

  // Defensive: treat an explicit scheduled_retry wakeReason / reason as recovery.
  if (
    wakeReason === SCHEDULED_RETRY ||
    retryReason === SCHEDULED_RETRY ||
    scheduledRetryReason !== undefined
  ) {
    return {
      class: "scheduled_retry",
      isRecovery: true,
      ...optionalAttempt(input),
      ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
    };
  }

  return { class: "other", isRecovery: false };
}

/** Compact wake block for HTTP responses and structured logs. */
export function wakeResponseMeta(
  wake: WakeClassification,
  extras?: { coveringRunId?: string },
): WakeResponseMeta {
  return {
    class: wake.class,
    ...(wake.attempt !== undefined ? { attempt: wake.attempt } : {}),
    ...(wake.maxAttempts !== undefined ? { maxAttempts: wake.maxAttempts } : {}),
    ...(wake.retryOfRunId ? { retryOfRunId: wake.retryOfRunId } : {}),
    ...(extras?.coveringRunId ? { coveringRunId: extras.coveringRunId } : {}),
  };
}

function optionalAttempt(input: WakeClassInput): {
  attempt?: number;
  maxAttempts?: number;
} {
  const out: { attempt?: number; maxAttempts?: number } = {};
  if (isPositiveInt(input.dispositionRepairAttempt)) {
    out.attempt = input.dispositionRepairAttempt;
  }
  if (isPositiveInt(input.dispositionRepairMaxAttempts)) {
    out.maxAttempts = input.dispositionRepairMaxAttempts;
  }
  return out;
}

function isPositiveInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n < 1_000_000;
}
