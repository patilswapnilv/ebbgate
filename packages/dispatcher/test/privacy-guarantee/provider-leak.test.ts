/**
 * Dispatcher privacy-leak checks for providers + hardware discovery.
 * Oracle: recording fetch + JSON responses must never carry API keys.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiscoveryService } from "../../src/services/discovery.js";
import { createEventBus } from "../../src/services/events.js";
import {
  assertNoPrivateLeak,
  config,
  type Harness,
  harness,
  postPresence,
  postRun,
  runPayload,
  SECRET,
} from "./harness.js";

const PROVIDER_KEY = "sk-ant-DISPATCHER-LEAK-MARKER-99";

describe("privacy-guarantee: provider / hardware API leaks", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(
      config({
        providers: {
          ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", models: ["llama3.2"] },
          anthropic: { kind: "anthropic", apiKey: PROVIDER_KEY },
        },
      }),
    );
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("GET /providers, /hardware and /status never return api keys", async () => {
    await h.handle.app.request("/discovery/refresh", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
    });
    for (const path of ["/providers", "/status", "/hardware"]) {
      const res = await h.handle.app.request(path, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(PROVIDER_KEY);
      expect(body).not.toMatch(/"apiKey"\s*:/);
    }
  });

  it("private wake never reaches cloud when only hosted providers exist", async () => {
    h.close();
    h = harness(
      config({
        providers: {
          anthropic: { kind: "anthropic", apiKey: PROVIDER_KEY },
        },
      }),
    );
    await postPresence(h, "mini");
    const res = await postRun(h, runPayload("priv-hosted-only", "agent_inbox"));
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");
    expect(h.net.toCloud()).toHaveLength(0);
    expect(JSON.stringify(h.net.sent)).not.toContain(PROVIDER_KEY);
  });

  it("private still runs local when ollama is configured next to hosted", async () => {
    await postPresence(h, "mini");
    const res = await postRun(h, runPayload("priv-local-ok", "agent_inbox"));
    expect(res.status).toBe(200);
    expect(h.net.toCloud()).toHaveLength(0);
    expect(h.net.toLocal().length).toBeGreaterThan(0);
  });
});

describe("privacy-guarantee: discovery events", () => {
  it("SSE providers.updated / hardware.updated never carry secrets", async () => {
    const events = createEventBus();
    const discovery = createDiscoveryService({
      config: config({
        providers: {
          anthropic: { kind: "anthropic", apiKey: PROVIDER_KEY },
          ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", models: ["qwen2.5:7b"] },
        },
      }),
      events,
      probeHardware: async () => ({
        platform: "linux",
        arch: "x64",
        ramGb: 32,
        vramGb: 0,
        memory: "system",
        accelerator: "cpu",
        modelBudgetGb: 16,
        tier: "t2",
        notes: [],
        probedAt: "2026-12-13T00:00:00.000Z",
      }),
      fetch: async () =>
        new Response(JSON.stringify({ models: [{ name: "qwen2.5:7b" }] }), { status: 200 }),
    });
    await discovery.refresh();
    const recent = events.recent();
    expect(recent.some((e) => e.type === "hardware.updated")).toBe(true);
    expect(recent.some((e) => e.type === "providers.updated")).toBe(true);
    expect(JSON.stringify(recent)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(recent)).not.toMatch(/"apiKey"\s*:/);
  });

  it("missing local runtimes degrade without throwing", async () => {
    const events = createEventBus();
    const discovery = createDiscoveryService({
      config: config({
        providers: {
          ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:9", models: [] },
        },
      }),
      events,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const snap = await discovery.refresh();
    expect(snap.hardware).not.toBeNull();
    expect(snap.providers[0]?.models).toEqual([]);
  });
});
