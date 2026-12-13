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
  "presence.changed",
  "daemon.heartbeat",
  "hardware.updated",
  "providers.updated",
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
  eventBase.extend({ type: z.literal("presence.changed"), data: presenceChangedDataSchema }),
  eventBase.extend({ type: z.literal("daemon.heartbeat"), data: daemonHeartbeatDataSchema }),
  eventBase.extend({ type: z.literal("hardware.updated"), data: hardwareUpdatedDataSchema }),
  eventBase.extend({ type: z.literal("providers.updated"), data: providersUpdatedDataSchema }),
]);

export type EbbgateEventV1 = z.infer<typeof ebbgateEventSchema>;
export type TaskQueuedEvent = Extract<EbbgateEventV1, { type: "task.queued" }>;
export type TaskRoutedEvent = Extract<EbbgateEventV1, { type: "task.routed" }>;
export type TaskStartedEvent = Extract<EbbgateEventV1, { type: "task.started" }>;
export type TaskCompletedEvent = Extract<EbbgateEventV1, { type: "task.completed" }>;
export type TaskFailedEvent = Extract<EbbgateEventV1, { type: "task.failed" }>;
export type PresenceChangedEvent = Extract<EbbgateEventV1, { type: "presence.changed" }>;
export type DaemonHeartbeatEvent = Extract<EbbgateEventV1, { type: "daemon.heartbeat" }>;
export type HardwareUpdatedEvent = Extract<EbbgateEventV1, { type: "hardware.updated" }>;
export type ProvidersUpdatedEvent = Extract<EbbgateEventV1, { type: "providers.updated" }>;
export type RoutingDecisionData = z.infer<typeof routingDecisionDataSchema>;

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
  "bearerToken",
  "paperclipRuntimeTools",
  "connectionInstructions",
  "authorization",
  "apiKey",
  "sharedSecret",
  "token",
] as const;
