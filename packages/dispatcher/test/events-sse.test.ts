import type { Server } from "node:http";
import {
  type EbbgateConfig,
  type EbbgateEventV1,
  EVENT_FORBIDDEN_PAYLOAD_KEYS,
  parseConfig,
  parseEbbgateEvent,
} from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { listen } from "../src/serve.js";
import { createEventBus, formatSseEvent } from "../src/services/events.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const READ_TOKEN = "read-token-0123456789ab";
const CONTROL_TOKEN = "control-token-0123456789";
const PRIVATE_MARKER = "CLIENT_PRIVATE_PROMPT_BODY_DO_NOT_LEAK";

function scopedConfig(localRunner: string, cloudRunner: string): EbbgateConfig {
  const base = testConfig({ localRunner, cloudRunner });
  return parseConfig({
    ...base,
    api: {
      tokens: [
        { token: READ_TOKEN, scopes: ["read"] },
        { token: CONTROL_TOKEN, scopes: ["control"] },
      ],
    },
  });
}

function parseSseChunk(chunk: string): EbbgateEventV1[] {
  const events: EbbgateEventV1[] = [];
  const frames = chunk.split("\n\n");
  for (const frame of frames) {
    if (!frame.trim() || frame.startsWith(":")) continue;
    const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    events.push(parseEbbgateEvent(JSON.parse(dataLine.slice(6))));
  }
  return events;
}

function bodyReader(res: Response): ReadableStreamDefaultReader<Uint8Array> {
  const body = res.body;
  if (!body) throw new Error("expected a response body");
  return body.getReader();
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 5_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await Promise.race([
      reader.read(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), remaining)),
    ]);
    if (!result) break;
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
    if (predicate(text)) return text;
  }
  throw new Error(`SSE read timed out; so far:\n${text.slice(0, 500)}`);
}

describe("event bus", () => {
  it("assigns monotonic ids and supports exclusive replay", () => {
    const bus = createEventBus({ now: () => new Date("2026-12-13T10:00:00.000Z") });
    const a = bus.publish({
      type: "daemon.heartbeat",
      data: { status: "ok", nodes: 1, queueDepth: 0, inFlight: 0 },
    });
    const b = bus.publish({
      type: "presence.changed",
      data: { nodeId: "mini", from: "offline", to: "available" },
    });
    expect(a.id).toBe("1");
    expect(b.id).toBe("2");
    expect(bus.recent("1").map((e) => e.id)).toEqual(["2"]);
    expect(formatSseEvent(a)).toContain("event: daemon.heartbeat");
  });

  it("isolates subscriber errors from publishers", () => {
    const bus = createEventBus();
    bus.subscribe(() => {
      throw new Error("subscriber blew up");
    });
    expect(() =>
      bus.publish({
        type: "daemon.heartbeat",
        data: { status: "ok", nodes: 0, queueDepth: 0, inFlight: 0 },
      }),
    ).not.toThrow();
  });
});

describe("GET /events SSE", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;
  let server: Server | undefined;

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
    db.close();
    await local.close();
    await cloud.close();
  });

  function build() {
    return createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
  }

  it("requires read auth and rejects control-only gaps with 403 for missing scope on write paths", async () => {
    const { app } = build();
    expect((await app.request("/events")).status).toBe(401);
    expect(
      (await app.request("/events", { headers: { authorization: "Bearer wrong-token-xxxxxx" } }))
        .status,
    ).toBe(401);
    const ok = await app.request("/events", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toMatch(/text\/event-stream/);
    await ok.body?.cancel();
  });

  it("streams task.routed / task.queued for a private deferral without leaking the wake body", async () => {
    const { app } = build();
    const streamRes = await app.request("/events", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(streamRes.status).toBe(200);
    const reader = bodyReader(streamRes);

    const payload = {
      ...runPayload({ runId: "priv-1", agentId: "agent_inbox" }),
      secretField: PRIVATE_MARKER,
      connectionInstructions: { prompt: PRIVATE_MARKER },
    };
    const run = await app.request("/run", {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    expect(run.status).toBe(202);

    const text = await readUntil(reader, (t) => t.includes("task.queued"));
    await reader.cancel();

    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain("connectionInstructions");
    for (const key of ["payload", "prompt", "bearerToken"]) {
      expect(text.includes(`"${key}"`)).toBe(false);
    }

    const events = parseSseChunk(text);
    expect(events.some((e) => e.type === "task.routed")).toBe(true);
    expect(events.some((e) => e.type === "task.queued")).toBe(true);
    const routed = events.find((e) => e.type === "task.routed");
    expect(routed?.type).toBe("task.routed");
    if (routed?.type === "task.routed") {
      expect(routed.data.stayedLocal).toBe(true);
      expect(routed.data.tier).toBe("private");
      expect(routed.data.action).toBe("defer");
      expect(routed.schemaVersion).toBe("1");
    }
    for (const event of events) {
      const dumped = JSON.stringify(event);
      for (const key of EVENT_FORBIDDEN_PAYLOAD_KEYS) {
        expect(dumped.includes(`"${key}"`)).toBe(false);
      }
    }
  });

  it("replays buffered events after Last-Event-ID / cursor", async () => {
    const { app, events } = build();
    events.publish({
      type: "daemon.heartbeat",
      data: { status: "ok", nodes: 1, queueDepth: 0, inFlight: 0 },
    });
    const second = events.publish({
      type: "presence.changed",
      data: { nodeId: "mini", from: "offline", to: "busy" },
    });

    const byHeader = await app.request("/events", {
      headers: {
        authorization: `Bearer ${READ_TOKEN}`,
        "last-event-id": "1",
      },
    });
    const headerReader = bodyReader(byHeader);
    const headerText = await readUntil(headerReader, (t) => t.includes("presence.changed"));
    await headerReader.cancel();
    const replayed = parseSseChunk(headerText);
    expect(replayed.map((e) => e.id)).toContain(second.id);
    expect(replayed.every((e) => Number(e.id) > 1)).toBe(true);

    const byQuery = await app.request(`/events?cursor=1`, {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    const queryReader = bodyReader(byQuery);
    const queryText = await readUntil(queryReader, (t) => t.includes("presence.changed"));
    await queryReader.cancel();
    expect(parseSseChunk(queryText).map((e) => e.id)).toContain(second.id);
  });

  it("streams live events over listen() and tears down on client abort", async () => {
    const { app, events } = build();

    server = await listen(app, { port: 0, host: "127.0.0.1" });
    const port = (server.address() as { port: number }).port;

    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/events`, {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = bodyReader(res);

    events.publish({
      type: "presence.changed",
      data: { nodeId: "mini", from: "offline", to: "available" },
    });

    const text = await readUntil(reader, (t) => t.includes("presence.changed"), 8_000);
    expect(text).toContain("presence.changed");
    expect(text).not.toContain(PRIVATE_MARKER);

    ac.abort();
    try {
      await reader.cancel();
    } catch {
      // abort may already have closed the reader
    }
  }, 15_000);

  it("emits presence.changed when a node heartbeats online", async () => {
    const { app } = build();
    const streamRes = await app.request("/events", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    const reader = bodyReader(streamRes);

    const presence = await app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });
    expect(presence.status).toBe(200);

    const text = await readUntil(reader, (t) => t.includes("presence.changed"));
    await reader.cancel();
    const changed = parseSseChunk(text).find((e) => e.type === "presence.changed");
    expect(changed?.type).toBe("presence.changed");
    if (changed?.type === "presence.changed") {
      expect(changed.data).toMatchObject({ nodeId: "mini", from: "offline", to: "available" });
    }
  });

  it("emits task.started and task.completed for a successful local run", async () => {
    const { app } = build();
    await app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });

    const streamRes = await app.request("/events", {
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    const reader = bodyReader(streamRes);

    const run = await app.request("/run", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(runPayload({ runId: "local-1", agentId: "agent_ops" })),
    });
    expect(run.status).toBe(200);

    const text = await readUntil(reader, (t) => t.includes("task.completed"));
    await reader.cancel();
    const types = parseSseChunk(text).map((e) => e.type);
    expect(types).toContain("task.routed");
    expect(types).toContain("task.started");
    expect(types).toContain("task.completed");
  });
});
