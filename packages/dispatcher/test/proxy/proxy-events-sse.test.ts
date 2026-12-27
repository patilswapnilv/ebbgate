import { describe, expect, it, vi } from "vitest";
import {
  CLIENT_TOKEN_B,
  chatPayload,
  controlHarness,
  jsonRequest,
  postChat,
  readSse,
  sseEvents,
} from "./control-helpers.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("GET /api/proxy/events SSE", () => {
  it("opens with a connected comment and emits started then one completed", async () => {
    const h = controlHarness();
    try {
      const res = await jsonRequest(h, "GET", "/api/proxy/events");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
      const read = readSse(res, (t) => t.includes("proxy.request.completed"));
      await delay(10);
      await postChat(h, chatPayload());
      const text = await read;

      expect(text.startsWith(": connected")).toBe(true);
      expect(text).toContain("id: ");
      expect(text).toContain("event: proxy.request.started");
      const events = sseEvents(text);
      const types = events.map((e) => e.type);
      expect(types).toContain("proxy.request.started");
      expect(types.filter((t) => t === "proxy.request.completed")).toHaveLength(1);
      const completed = events.find((e) => e.type === "proxy.request.completed");
      expect(completed?.schemaVersion).toBe("1");
    } finally {
      h.close();
    }
  });

  it("emits a blocked event with the right reason", async () => {
    const h = controlHarness();
    try {
      await jsonRequest(h, "POST", "/api/proxy/stop", { body: {} });
      const res = await jsonRequest(h, "GET", "/api/proxy/events");
      const read = readSse(res, (t) => t.includes("proxy.request.blocked"));
      await delay(10);
      await postChat(h, chatPayload());
      const text = await read;
      const blocked = sseEvents(text).find((e) => e.type === "proxy.request.blocked");
      if (!blocked) throw new Error("expected a proxy.request.blocked event");
      expect((blocked.data as { reason: string }).reason).toBe("paused");
    } finally {
      h.close();
    }
  });

  it("emits unknown_model for model-resolution rejections", async () => {
    const h = controlHarness();
    try {
      const res = await jsonRequest(h, "GET", "/api/proxy/events");
      const read = readSse(res, (t) => t.includes("proxy.request.blocked"));
      await delay(10);
      const rejected = await postChat(h, chatPayload({ model: "does-not-exist" }));
      expect(rejected.status).toBe(404);
      const blocked = sseEvents(await read).find((e) => e.type === "proxy.request.blocked");
      if (!blocked) throw new Error("expected a proxy.request.blocked event");
      expect((blocked.data as { reason: string }).reason).toBe("unknown_model");
    } finally {
      h.close();
    }
  });

  it("emits proxy.state.changed on stop and resume", async () => {
    const h = controlHarness();
    try {
      const res = await jsonRequest(h, "GET", "/api/proxy/events");
      const read = readSse(res, (t) => t.includes('"mode":"resume"'));
      await delay(10);
      await jsonRequest(h, "POST", "/api/proxy/stop", { body: { mode: "abort" } });
      await jsonRequest(h, "POST", "/api/proxy/resume", { body: {} });
      const text = await read;
      const states = sseEvents(text).filter((e) => e.type === "proxy.state.changed");
      expect(states.length).toBeGreaterThanOrEqual(2);
      const modes = states.map((e) => (e.data as { mode: string }).mode);
      expect(modes).toContain("abort");
      expect(modes).toContain("resume");
    } finally {
      h.close();
    }
  });

  it("filters out task.* on /api/proxy/events but /events carries everything", async () => {
    const h = controlHarness();
    try {
      const proxyRes = await jsonRequest(h, "GET", "/api/proxy/events");
      const allRes = await jsonRequest(h, "GET", "/events");
      const proxyRead = readSse(proxyRes, (t) => t.includes("proxy.request.started"));
      const allRead = readSse(
        allRes,
        (t) => t.includes("task.queued") && t.includes("proxy.request.started"),
      );
      await delay(10);
      h.handle.events.publish({
        type: "task.queued",
        data: {
          taskId: "run-x",
          agentId: "agent_ops",
          tier: "internal",
          code: "HELD_PRIVATE_MAC_OFFLINE",
          text: "held",
        },
      });
      await postChat(h, chatPayload());

      const proxyText = await proxyRead;
      expect(proxyText).toContain("proxy.request.started");
      expect(proxyText).not.toContain("task.queued");

      const allText = await allRead;
      expect(allText).toContain("task.queued");
      expect(allText).toContain("proxy.request.started");
    } finally {
      h.close();
    }
  });

  it("replays after Last-Event-ID and supports the project filter", async () => {
    const h = controlHarness();
    try {
      await postChat(h, chatPayload());
      await postChat(h, chatPayload(), CLIENT_TOKEN_B);

      const cursor = h.handle.events.lastId();
      const res = await jsonRequest(h, "GET", `/api/proxy/events?cursor=${cursor}`);
      const read = readSse(res, (t) => t.includes("proxy.request.started"));
      await delay(10);
      await postChat(h, chatPayload());
      const text = await read;
      expect(text).toContain("proxy.request.started");

      const filtered = await jsonRequest(h, "GET", "/api/proxy/events?project=other");
      const fread = readSse(filtered, (t) => t.includes("proxy.request.started"));
      await delay(10);
      await postChat(h, chatPayload(), CLIENT_TOKEN_B);
      const ftext = await fread;
      const names = new Set(
        sseEvents(ftext)
          .filter((e) => e.type === "proxy.request.started")
          .map((e) => (e.data as { project: string }).project),
      );
      expect(names.has("other")).toBe(true);
      expect(names.has("agentbar")).toBe(false);
    } finally {
      h.close();
    }
  });

  it("validates project and types query parameters", async () => {
    const h = controlHarness();
    try {
      const badProject = await jsonRequest(h, "GET", "/api/proxy/events?project=BAD");
      expect(badProject.status).toBe(400);
      await badProject.body?.cancel();

      const badType = await jsonRequest(h, "GET", "/api/proxy/events?types=nope.event");
      expect(badType.status).toBe(400);

      const okType = await jsonRequest(h, "GET", "/api/proxy/events?types=proxy.state.changed");
      expect(okType.status).toBe(200);
      await okType.body?.cancel();
    } finally {
      h.close();
    }
  });

  it("cleans up the subscription on disconnect", async () => {
    const h = controlHarness();
    try {
      const originalSubscribe = h.handle.events.subscribe.bind(h.handle.events);
      const unsubscribe = vi.fn();
      vi.spyOn(h.handle.events, "subscribe").mockImplementation((listener) => {
        const off = originalSubscribe(listener);
        return () => {
          unsubscribe();
          off();
        };
      });
      const res = await jsonRequest(h, "GET", "/api/proxy/events");
      await readSse(res, (t) => t.includes("connected"));
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });
});
