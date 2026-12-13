import {
  type Decision,
  type EbbgateEventV1,
  EVENT_SCHEMA_VERSION,
  type EventType,
  type PresenceState,
  parseEbbgateEvent,
  type RoutingDecisionData,
  type Tier,
} from "@ebbgate/core";

/** Default ring-buffer size for SSE reconnect / Last-Event-ID replay. */
export const EVENT_BUFFER_CAPACITY = 256;

/** How often the daemon emits a heartbeat on the live stream (and SSE comments). */
export const EVENT_HEARTBEAT_MS = 15_000;

type EventData<T extends EventType> = Extract<EbbgateEventV1, { type: T }>["data"];

export type EventInput<T extends EventType = EventType> = {
  type: T;
  data: EventData<T>;
  /** Override timestamp (tests / clock injection). Defaults to `now()`. */
  ts?: string;
};

export type EventListener = (event: EbbgateEventV1) => void;

export interface EventBus {
  /** Publish a privacy-safe v1 event. Assigns monotonic `id` and validates. */
  publish<T extends EventType>(input: EventInput<T>): EbbgateEventV1;
  /**
   * Events strictly after `afterId` (exclusive), oldest first.
   * Unknown / unparsable ids replay the whole buffer.
   */
  recent(afterId?: string | null): EbbgateEventV1[];
  /** Subscribe to live events. Returns an unsubscribe function. */
  subscribe(listener: EventListener): () => void;
  /** Latest assigned id, or `"0"` before any event. */
  lastId(): string;
}

export function createEventBus(opts?: { capacity?: number; now?: () => Date }): EventBus {
  const capacity = opts?.capacity ?? EVENT_BUFFER_CAPACITY;
  const now = opts?.now ?? (() => new Date());
  const buffer: EbbgateEventV1[] = [];
  const listeners = new Set<EventListener>();
  let seq = 0;

  return {
    publish(input) {
      seq += 1;
      const event = parseEbbgateEvent({
        schemaVersion: EVENT_SCHEMA_VERSION,
        id: String(seq),
        type: input.type,
        ts: input.ts ?? now().toISOString(),
        data: input.data,
      });
      buffer.push(event);
      if (buffer.length > capacity) buffer.splice(0, buffer.length - capacity);
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Subscriber errors must never break publishers (dispatch loop).
        }
      }
      return event;
    },

    recent(afterId) {
      if (afterId === undefined || afterId === null || afterId === "" || afterId === "0") {
        return [...buffer];
      }
      const after = Number(afterId);
      if (!Number.isInteger(after) || after < 0) return [...buffer];
      return buffer.filter((e) => Number(e.id) > after);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    lastId() {
      return seq === 0 ? "0" : String(seq);
    },
  };
}

/** Encode one event as an SSE frame (`id` / `event` / `data`). */
export function formatSseEvent(event: EbbgateEventV1): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** SSE comment used as a wire keepalive (not a schema event). */
export function formatSseComment(text = "keepalive"): string {
  return `: ${text}\n\n`;
}

/** Map a policy Decision into the privacy-safe routing payload. */
export function routingDataFromDecision(decision: Decision): RoutingDecisionData {
  if (decision.action === "local") {
    return {
      action: "local",
      target: "local",
      nodeId: decision.node,
      priority: decision.priority,
      tier: decision.why.tier,
      presence: decision.why.presence,
      rule: decision.why.rule,
      code: decision.why.code,
      text: decision.why.text,
      stayedLocal: true,
    };
  }
  if (decision.action === "cloud") {
    return {
      action: "cloud",
      target: "cloud",
      tier: decision.why.tier,
      presence: decision.why.presence,
      rule: decision.why.rule,
      code: decision.why.code,
      text: decision.why.text,
      stayedLocal: false,
    };
  }
  return {
    action: "defer",
    target: "queue",
    tier: decision.why.tier,
    presence: decision.why.presence,
    rule: decision.why.rule,
    code: decision.why.code,
    text: decision.why.text,
    stayedLocal: true,
  };
}

export function emitTaskRouted(
  bus: EventBus,
  args: {
    taskId: string;
    agentId: string;
    issueId?: string;
    decision: Decision;
    ts?: string;
  },
): void {
  const routing = routingDataFromDecision(args.decision);
  bus.publish({
    type: "task.routed",
    ...(args.ts ? { ts: args.ts } : {}),
    data: {
      taskId: args.taskId,
      agentId: args.agentId,
      ...(args.issueId ? { issueId: args.issueId } : {}),
      ...routing,
    },
  });
}

export function emitTaskQueued(
  bus: EventBus,
  args: {
    taskId: string;
    agentId: string;
    issueId?: string;
    tier: Tier;
    code: Decision["why"]["code"];
    text: string;
    ts?: string;
  },
): void {
  bus.publish({
    type: "task.queued",
    ...(args.ts ? { ts: args.ts } : {}),
    data: {
      taskId: args.taskId,
      agentId: args.agentId,
      ...(args.issueId ? { issueId: args.issueId } : {}),
      tier: args.tier,
      code: args.code,
      text: args.text,
    },
  });
}

export function emitTaskStarted(
  bus: EventBus,
  args: {
    taskId: string;
    agentId: string;
    issueId?: string;
    tier: Tier;
    target: "local" | "cloud";
    nodeId?: string;
    priority?: "normal" | "low";
    ts?: string;
  },
): void {
  bus.publish({
    type: "task.started",
    ...(args.ts ? { ts: args.ts } : {}),
    data: {
      taskId: args.taskId,
      agentId: args.agentId,
      ...(args.issueId ? { issueId: args.issueId } : {}),
      tier: args.tier,
      target: args.target,
      ...(args.nodeId ? { nodeId: args.nodeId } : {}),
      ...(args.priority ? { priority: args.priority } : {}),
    },
  });
}

export function emitTaskTerminal(
  bus: EventBus,
  args: {
    outcome: "completed" | "failed";
    taskId: string;
    agentId: string;
    issueId?: string;
    tier?: Tier;
    target?: "local" | "cloud";
    nodeId?: string;
    httpStatus?: number;
    ts?: string;
  },
): void {
  bus.publish({
    type: args.outcome === "completed" ? "task.completed" : "task.failed",
    ...(args.ts ? { ts: args.ts } : {}),
    data: {
      taskId: args.taskId,
      agentId: args.agentId,
      ...(args.issueId ? { issueId: args.issueId } : {}),
      ...(args.tier ? { tier: args.tier } : {}),
      ...(args.target ? { target: args.target } : {}),
      ...(args.nodeId ? { nodeId: args.nodeId } : {}),
      ...(args.httpStatus !== undefined ? { httpStatus: args.httpStatus } : {}),
    },
  });
}

export function emitPresenceChanged(
  bus: EventBus,
  args: { nodeId: string; from: PresenceState; to: PresenceState; ts?: string },
): void {
  bus.publish({
    type: "presence.changed",
    ...(args.ts ? { ts: args.ts } : {}),
    data: { nodeId: args.nodeId, from: args.from, to: args.to },
  });
}

export function emitDaemonHeartbeat(
  bus: EventBus,
  args: { nodes: number; queueDepth: number; inFlight: number; ts?: string },
): void {
  bus.publish({
    type: "daemon.heartbeat",
    ...(args.ts ? { ts: args.ts } : {}),
    data: {
      status: "ok",
      nodes: args.nodes,
      queueDepth: args.queueDepth,
      inFlight: args.inFlight,
    },
  });
}
