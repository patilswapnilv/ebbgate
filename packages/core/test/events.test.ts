import { describe, expect, it } from "vitest";
import {
  type EbbgateEventV1,
  EVENT_FORBIDDEN_PAYLOAD_KEYS,
  EVENT_SCHEMA_VERSION,
  EVENT_TYPES,
  parseEbbgateEvent,
  safeParseEbbgateEvent,
} from "../src/events.js";

function routed(overrides: Partial<EbbgateEventV1> = {}): unknown {
  return {
    schemaVersion: EVENT_SCHEMA_VERSION,
    id: "1",
    type: "task.routed",
    ts: "2026-12-13T10:00:00.000Z",
    data: {
      taskId: "run-1",
      agentId: "agent_inbox",
      issueId: "issue-1",
      action: "defer",
      target: "queue",
      tier: "private",
      presence: "offline",
      rule: 1,
      code: "HELD_PRIVATE_MAC_OFFLINE",
      text: "held because it's private and your Mac is offline",
      stayedLocal: true,
    },
    ...overrides,
  };
}

describe("v1 event schema", () => {
  it("accepts every documented event type", () => {
    const samples: EbbgateEventV1[] = [
      parseEbbgateEvent(routed()),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "2",
        type: "task.queued",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          taskId: "run-1",
          agentId: "agent_inbox",
          tier: "private",
          code: "HELD_PRIVATE_MAC_OFFLINE",
          text: "held",
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "3",
        type: "task.started",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          taskId: "run-2",
          agentId: "agent_ops",
          tier: "internal",
          target: "cloud",
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "4",
        type: "task.completed",
        ts: "2026-12-13T10:00:00.000Z",
        data: { taskId: "run-2", agentId: "agent_ops", httpStatus: 200 },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "5",
        type: "task.failed",
        ts: "2026-12-13T10:00:00.000Z",
        data: { taskId: "run-2", agentId: "agent_ops", httpStatus: 502 },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "6",
        type: "task.cancelled",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          taskId: "run-3",
          agentId: "agent_ops",
          was: "running",
          target: "local",
          code: "CANCELLED_BY_CONTROL",
          text: "cancelled by an operator stop request",
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "7",
        type: "budget.warning",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          scope: "daily",
          level: "warning",
          capUsd: 10,
          spentUsd: 8,
          ratio: 0.8,
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "8",
        type: "budget.exceeded",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          scope: "monthly",
          level: "exceeded",
          capUsd: 100,
          spentUsd: 120,
          ratio: 1.2,
          key: "openai",
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "9",
        type: "run.stop",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          taskId: "run-3",
          agentId: "agent_ops",
          result: "signalled",
          signals: ["SIGINT", "SIGTERM"],
          pid: 4242,
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "10",
        type: "presence.changed",
        ts: "2026-12-13T10:00:00.000Z",
        data: { nodeId: "mini", from: "offline", to: "available" },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "11",
        type: "daemon.heartbeat",
        ts: "2026-12-13T10:00:00.000Z",
        data: { status: "ok", nodes: 1, queueDepth: 0, inFlight: 0 },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "8",
        type: "hardware.updated",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          tier: "t3",
          accelerator: "metal",
          memory: "unified",
          ramGb: 36,
          vramGb: 0,
          modelBudgetGb: 24.1,
          localModelsVisible: 2,
        },
      }),
      parseEbbgateEvent({
        schemaVersion: "1",
        id: "9",
        type: "providers.updated",
        ts: "2026-12-13T10:00:00.000Z",
        data: {
          providers: [
            {
              id: "ollama",
              kind: "ollama",
              location: "local",
              modelCount: 2,
              hasApiKey: false,
            },
            {
              id: "anthropic",
              kind: "anthropic",
              location: "hosted",
              modelCount: 0,
              hasApiKey: true,
            },
          ],
        },
      }),
    ];
    expect(samples.map((e) => e.type).sort()).toEqual([...EVENT_TYPES].sort());
  });

  it("marks private deferrals as stayedLocal", () => {
    const event = parseEbbgateEvent(routed());
    expect(event.type).toBe("task.routed");
    if (event.type === "task.routed") {
      expect(event.data.stayedLocal).toBe(true);
      expect(event.data.action).toBe("defer");
      expect(event.data.target).toBe("queue");
    }
  });

  it("marks cloud dispatches as not stayedLocal", () => {
    const event = parseEbbgateEvent(
      routed({
        data: {
          taskId: "run-c",
          agentId: "agent_ops",
          action: "cloud",
          target: "cloud",
          tier: "internal",
          presence: "busy",
          rule: 2,
          code: "RUN_CLOUD_MAC_BUSY",
          text: "sent to the cloud because your Mac is busy",
          stayedLocal: false,
        },
      } as Partial<EbbgateEventV1>),
    );
    expect(event.type).toBe("task.routed");
    if (event.type === "task.routed") expect(event.data.stayedLocal).toBe(false);
  });

  it("rejects unknown schema versions and unknown types", () => {
    expect(safeParseEbbgateEvent(routed({ schemaVersion: "2" } as never)).success).toBe(false);
    expect(safeParseEbbgateEvent(routed({ type: "task.hacked" } as never)).success).toBe(false);
    expect(safeParseEbbgateEvent(routed({ id: "0" } as never)).success).toBe(false);
  });

  it("rejects wake-body-shaped fields on routing events", () => {
    const withPayload = {
      schemaVersion: "1",
      id: "9",
      type: "task.routed",
      ts: "2026-12-13T10:00:00.000Z",
      data: {
        taskId: "run-1",
        agentId: "agent_inbox",
        action: "local",
        target: "local",
        nodeId: "mini",
        tier: "private",
        presence: "available",
        rule: 1,
        code: "RUN_LOCAL",
        text: "running on your Mac",
        stayedLocal: true,
        payload: { prompt: "secret client data" },
      },
    };
    expect(safeParseEbbgateEvent(withPayload).success).toBe(false);
    for (const key of EVENT_FORBIDDEN_PAYLOAD_KEYS) {
      expect(key.length).toBeGreaterThan(0);
    }
  });
});
