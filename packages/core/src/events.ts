/**
 * Shared versioned operational event schema (`schemaVersion: "1"`).
 *
 * Designed for local subscribers (e.g. tray apps) over the dispatcher's live
 * SSE stream. Payloads are privacy-safe by construction: ids, classifications,
 * routing decisions, presence and timestamps only — never prompts, wake bodies,
 * JWTs or other private message content.
 */

import { z } from "zod";
import { REASON_CODES, type ReasonCode } from "./reasons.js";
import { TIERS } from "./types.js";

export const EVENT_SCHEMA_VERSION = "1" as const;

export const EVENT_TYPES = [
  "task.queued",
  "task.routed",
  "task.started",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "budget.warning",
  "budget.exceeded",
  "run.stop",
  "presence.changed",
  "daemon.heartbeat",
  "hardware.updated",
  "providers.updated",
  "proxy.request.started",
  "proxy.request.completed",
  "proxy.request.blocked",
  "proxy.state.changed",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

const tierSchema = z.enum(TIERS as unknown as ["private", "internal", "public"]);
const presenceStateSchema = z.enum(["available", "busy", "offline"]);
const routeActionSchema = z.enum(["local", "cloud", "defer"]);
const reasonCodeSchema = z.enum(Object.keys(REASON_CODES) as [ReasonCode, ...ReasonCode[]]);

/** Where a task was placed after a routing decision. */
const routeTargetSchema = z.enum(["local", "cloud", "queue"]);

const isoTimestamp = z.string().min(1);

const taskIdsSchema = z
  .object({
    taskId: z.string().min(1),
    agentId: z.string().min(1),
    issueId: z.string().min(1).optional(),
  })
  .strict();

/** Why a task stayed local vs left the machine (or was held). */
const routingDecisionDataSchema = z
  .object({
    action: routeActionSchema,
    /** Placement after the decision: local node, cloud runner, or defer queue. */
    target: routeTargetSchema,
    /** Node id when `target` is `local`; otherwise omitted. */
    nodeId: z.string().min(1).optional(),
    priority: z.enum(["normal", "low"]).optional(),
    tier: tierSchema,
    /** Overall presence the policy reacted to. */
    presence: presenceStateSchema,
    /** Policy rule index, or `"default"`. */
    rule: z.union([z.number().int().nonnegative(), z.literal("default")]),
    code: reasonCodeSchema,
    text: z.string().min(1),
    /**
     * True when the task remained on a local machine (or was held for one).
     * False when policy sent it to a cloud runner.
     */
    stayedLocal: z.boolean(),
  })
  .strict();

const taskQueuedDataSchema = taskIdsSchema
  .extend({
    tier: tierSchema,
    code: reasonCodeSchema,
    text: z.string().min(1),
  })
  .strict();

const taskRoutedDataSchema = taskIdsSchema.merge(routingDecisionDataSchema).strict();

const taskStartedDataSchema = taskIdsSchema
  .extend({
    tier: tierSchema,
    target: z.enum(["local", "cloud"]),
    nodeId: z.string().min(1).optional(),
    priority: z.enum(["normal", "low"]).optional(),
  })
  .strict();

const taskTerminalDataSchema = taskIdsSchema
  .extend({
    tier: tierSchema.optional(),
    target: z.enum(["local", "cloud"]).optional(),
    nodeId: z.string().min(1).optional(),
    /** Runner HTTP status when known. */
    httpStatus: z.number().int().optional(),
  })
  .strict();

const taskCancelledDataSchema = taskIdsSchema
  .extend({
    tier: tierSchema.optional(),
    /** Where the task was when cancelled. */
    was: z.enum(["queued", "running", "unknown"]),
    target: z.enum(["local", "cloud"]).optional(),
    nodeId: z.string().min(1).optional(),
    code: reasonCodeSchema.optional(),
    text: z.string().min(1).optional(),
  })
  .strict();

const budgetAlertDataSchema = z
  .object({
    /** Which cap fired: daily, monthly, provider, or agent. */
    scope: z.enum(["daily", "monthly", "provider", "agent"]),
    /** Soft warning vs hard cap. */
    level: z.enum(["warning", "exceeded"]),
    /** Cap amount in USD (config). */
    capUsd: z.number().nonnegative(),
    /** Spend so far in USD. */
    spentUsd: z.number().nonnegative(),
    /** Fraction of the cap used (0–1+). */
    ratio: z.number().nonnegative(),
    /** Optional provider / agent id when scope is provider or agent. */
    key: z.string().min(1).optional(),
  })
  .strict();

const runStopDataSchema = z
  .object({
    taskId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    /** Outcome of the stop attempt. */
    result: z.enum([
      "cancelled_queued",
      "signalled",
      "already_terminal",
      "not_found",
      "no_process",
      "verify_failed",
      "aborted_forward",
    ]),
    /** Signals sent, in order (never includes SIGKILL in v1). */
    signals: z.array(z.enum(["SIGINT", "SIGTERM"])).optional(),
    /** PID that was verified and signalled, when applicable. */
    pid: z.number().int().positive().optional(),
  })
  .strict();

const presenceChangedDataSchema = z
  .object({
    nodeId: z.string().min(1),
    from: presenceStateSchema,
    to: presenceStateSchema,
  })
  .strict();

const daemonHeartbeatDataSchema = z
  .object({
    status: z.literal("ok"),
    /** Number of configured local nodes. */
    nodes: z.number().int().nonnegative(),
    /** Deferred tasks still waiting (`pending` + `waking`). */
    queueDepth: z.number().int().nonnegative(),
    /** Runs currently forwarded to a runner. */
    inFlight: z.number().int().nonnegative(),
  })
  .strict();

/** Hardware profile summary for AgentBar (no free-form host paths or secrets). */
const hardwareUpdatedDataSchema = z
  .object({
    tier: z.enum(["t1", "t2", "t3", "t4", "t5"]),
    accelerator: z.enum(["metal", "cuda", "rocm", "cpu"]),
    memory: z.enum(["unified", "discrete", "system"]),
    ramGb: z.number().nonnegative(),
    vramGb: z.number().nonnegative(),
    modelBudgetGb: z.number().nonnegative(),
    /** Count of local models that fit and are not hidden as slow. */
    localModelsVisible: z.number().int().nonnegative(),
  })
  .strict();

/** Provider registry summary — ids/kinds/locations only; never apiKey. */
const providersUpdatedDataSchema = z
  .object({
    providers: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z.enum(["ollama", "openai-compat", "anthropic", "openai", "xai", "openrouter"]),
            location: z.enum(["local", "hosted"]),
            modelCount: z.number().int().nonnegative(),
            hasApiKey: z.boolean(),
          })
          .strict(),
      )
      // Match config: providers record has no hard cap; keep events from throwing.
      .max(512),
  })
  .strict();

/** Local inbound proxy traffic vs. hosted upstream (`proxy.request.*` events). */
const proxyLocationSchema = z.enum(["local", "hosted"]);

const proxyRequestStartedDataSchema = z
  .object({
    /** `proxy:<uuid>` run id. */
    requestId: z.string().min(1),
    project: z.string().min(1),
    tier: tierSchema,
    provider: z.string().min(1),
    model: z.string().min(1),
    requestedModel: z.string().min(1),
    location: proxyLocationSchema,
    stream: z.boolean(),
    reroutedLocal: z.boolean(),
  })
  .strict();

const proxyRequestCompletedDataSchema = z
  .object({
    requestId: z.string().min(1),
    project: z.string().min(1),
    tier: tierSchema,
    provider: z.string().min(1),
    model: z.string().min(1),
    location: proxyLocationSchema,
    stream: z.boolean(),
    outcome: z.enum(["ok", "upstream_error", "client_abort"]),
    status: z.number().int().nullable(),
    tokensIn: z.number().int().nonnegative(),
    tokensOut: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
    localCostUsd: z.number().nonnegative(),
    costSource: z.string().min(1),
    usageSource: z.string().min(1),
    latencyMs: z.number().int().nonnegative().nullable(),
    ttfbMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

const proxyRequestBlockedDataSchema = z
  .object({
    requestId: z.string().min(1),
    project: z.string().min(1),
    tier: tierSchema,
    provider: z.string().min(1),
    model: z.string().min(1),
    requestedModel: z.string().min(1),
    location: proxyLocationSchema,
    reason: z.enum(["budget", "paused", "privacy", "unknown_model"]),
    status: z.number().int(),
  })
  .strict();

const proxyStateChangedDataSchema = z
  .object({
    /** `all` or `project:<name>`. */
    scope: z.string().min(1),
    state: z.enum(["paused", "running"]),
    mode: z.enum(["pause", "abort", "resume"]),
    abortedInFlight: z.number().int().nonnegative(),
  })
  .strict();

const eventBase = z.object({
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  /** Monotonic stream id (decimal string). Used as SSE `id` / `Last-Event-ID`. */
  id: z.string().regex(/^[1-9][0-9]*$/),
  ts: isoTimestamp,
});

export const ebbgateEventSchema = z.discriminatedUnion("type", [
  eventBase.extend({ type: z.literal("task.queued"), data: taskQueuedDataSchema }),
  eventBase.extend({ type: z.literal("task.routed"), data: taskRoutedDataSchema }),
  eventBase.extend({ type: z.literal("task.started"), data: taskStartedDataSchema }),
  eventBase.extend({ type: z.literal("task.completed"), data: taskTerminalDataSchema }),
  eventBase.extend({ type: z.literal("task.failed"), data: taskTerminalDataSchema }),
  eventBase.extend({ type: z.literal("task.cancelled"), data: taskCancelledDataSchema }),
  eventBase.extend({ type: z.literal("budget.warning"), data: budgetAlertDataSchema }),
  eventBase.extend({ type: z.literal("budget.exceeded"), data: budgetAlertDataSchema }),
  eventBase.extend({ type: z.literal("run.stop"), data: runStopDataSchema }),
  eventBase.extend({ type: z.literal("presence.changed"), data: presenceChangedDataSchema }),
  eventBase.extend({ type: z.literal("daemon.heartbeat"), data: daemonHeartbeatDataSchema }),
  eventBase.extend({ type: z.literal("hardware.updated"), data: hardwareUpdatedDataSchema }),
  eventBase.extend({ type: z.literal("providers.updated"), data: providersUpdatedDataSchema }),
  eventBase.extend({
    type: z.literal("proxy.request.started"),
    data: proxyRequestStartedDataSchema,
  }),
  eventBase.extend({
    type: z.literal("proxy.request.completed"),
    data: proxyRequestCompletedDataSchema,
  }),
  eventBase.extend({
    type: z.literal("proxy.request.blocked"),
    data: proxyRequestBlockedDataSchema,
  }),
  eventBase.extend({ type: z.literal("proxy.state.changed"), data: proxyStateChangedDataSchema }),
]);

export type EbbgateEventV1 = z.infer<typeof ebbgateEventSchema>;
export type TaskQueuedEvent = Extract<EbbgateEventV1, { type: "task.queued" }>;
export type TaskRoutedEvent = Extract<EbbgateEventV1, { type: "task.routed" }>;
export type TaskStartedEvent = Extract<EbbgateEventV1, { type: "task.started" }>;
export type TaskCompletedEvent = Extract<EbbgateEventV1, { type: "task.completed" }>;
export type TaskFailedEvent = Extract<EbbgateEventV1, { type: "task.failed" }>;
export type TaskCancelledEvent = Extract<EbbgateEventV1, { type: "task.cancelled" }>;
export type BudgetWarningEvent = Extract<EbbgateEventV1, { type: "budget.warning" }>;
export type BudgetExceededEvent = Extract<EbbgateEventV1, { type: "budget.exceeded" }>;
export type RunStopEvent = Extract<EbbgateEventV1, { type: "run.stop" }>;
export type PresenceChangedEvent = Extract<EbbgateEventV1, { type: "presence.changed" }>;
export type DaemonHeartbeatEvent = Extract<EbbgateEventV1, { type: "daemon.heartbeat" }>;
export type HardwareUpdatedEvent = Extract<EbbgateEventV1, { type: "hardware.updated" }>;
export type ProvidersUpdatedEvent = Extract<EbbgateEventV1, { type: "providers.updated" }>;
export type ProxyRequestStartedEvent = Extract<EbbgateEventV1, { type: "proxy.request.started" }>;
export type ProxyRequestCompletedEvent = Extract<
  EbbgateEventV1,
  { type: "proxy.request.completed" }
>;
export type ProxyRequestBlockedEvent = Extract<EbbgateEventV1, { type: "proxy.request.blocked" }>;
export type ProxyStateChangedEvent = Extract<EbbgateEventV1, { type: "proxy.state.changed" }>;
export type RoutingDecisionData = z.infer<typeof routingDecisionDataSchema>;
export type BudgetAlertData = z.infer<typeof budgetAlertDataSchema>;
export type RunStopData = z.infer<typeof runStopDataSchema>;
export type ProxyRequestStartedData = z.infer<typeof proxyRequestStartedDataSchema>;
export type ProxyRequestCompletedData = z.infer<typeof proxyRequestCompletedDataSchema>;
export type ProxyRequestBlockedData = z.infer<typeof proxyRequestBlockedDataSchema>;
export type ProxyStateChangedData = z.infer<typeof proxyStateChangedDataSchema>;

/** Parse and validate a v1 event. Throws `ZodError` on failure. */
export function parseEbbgateEvent(raw: unknown): EbbgateEventV1 {
  return ebbgateEventSchema.parse(raw);
}

/** Soft-validate a v1 event. */
export function safeParseEbbgateEvent(
  raw: unknown,
): { success: true; data: EbbgateEventV1 } | { success: false; error: z.ZodError } {
  return ebbgateEventSchema.safeParse(raw);
}

/**
 * Fields that must never appear on the event stream. Used by tests and as a
 * documentation anchor for integrators (AgentBar, etc.).
 */
export const EVENT_FORBIDDEN_PAYLOAD_KEYS = [
  "payload",
  "payload_json",
  "body",
  "prompt",
  "message",
  "messages",
  "content",
  "completion",
  "completions",
  "response",
  "bearerToken",
  "paperclipRuntimeTools",
  "connectionInstructions",
  "authorization",
  "apiKey",
  "sharedSecret",
  "token",
] as const;
