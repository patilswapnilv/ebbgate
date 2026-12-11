import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip, type FakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const silent = createLogger("silent");
const quietNotifier = { notify: async () => {} };

describe("playground simulate away / back", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;
  let paperclip: FakePaperclip;

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
    paperclip = createFakePaperclip();
  });

  afterEach(async () => {
    db.close();
    await local.close();
    await cloud.close();
  });

  function build(opts: { demo?: boolean; playground?: boolean } | boolean = {}) {
    const flags = typeof opts === "boolean" ? { demo: opts, playground: opts } : opts;
    return createApp({
      config: testConfig({
        localRunner: local.url,
        cloudRunner: cloud.url,
        offlineAfterSeconds: 90,
      }),
      db,
      paperclip,
      logger: silent,
      notifier: quietNotifier,
      demo: flags.demo ?? false,
      playground: flags.playground ?? false,
    });
  }

  type App = ReturnType<typeof build>["app"];

  const presence = (app: App) =>
    app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });

  const away = (app: App, token = NODE_TOKEN) =>
    app.request("/nodes/mini/away", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });

  const back = (app: App, token = NODE_TOKEN) =>
    app.request("/nodes/mini/back", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });

  it("forces offline immediately even while heartbeats keep arriving (demo)", async () => {
    const { app, presence: svc } = build(true);
    await presence(app);
    expect(svc.listNodeStatuses().find((n) => n.node === "mini")?.state).toBe("available");

    const res = await away(app);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, node: "mini", state: "offline" });
    expect(svc.listNodeStatuses().find((n) => n.node === "mini")?.state).toBe("offline");

    // Another heartbeat must not undo the simulated away.
    await presence(app);
    expect(svc.listNodeStatuses().find((n) => n.node === "mini")?.state).toBe("offline");
  });

  it("defers private work while away and drains on back", async () => {
    const { app, presence: svc } = build(true);
    await presence(app);
    await away(app);

    const deferred = await app.request("/run", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(runPayload({ runId: "run-away-1", agentId: "agent_inbox" })),
    });
    expect(deferred.status).toBe(202);
    await deferred.arrayBuffer();
    expect(local.hits).toHaveLength(0);
    expect(cloud.hits).toHaveLength(0);

    const resumed = await back(app);
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ ok: true, node: "mini", state: "available" });
    expect(svc.listNodeStatuses().find((n) => n.node === "mini")?.state).toBe("available");

    // Paperclip would re-run the woken agent; simulate that wake.
    const again = await app.request("/run", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(
        runPayload({ runId: "run-away-1-resume", agentId: "agent_inbox", issueId: "ISS-1" }),
      ),
    });
    expect(again.status).toBe(200);
    await again.arrayBuffer();
    expect(local.hits.length).toBeGreaterThanOrEqual(1);
    expect(paperclip.wakes.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses away/back when the dispatcher is not in playground/demo mode", async () => {
    const { app } = build(false);
    await presence(app);
    const a = await away(app);
    expect(a.status).toBe(403);
    expect(await a.json()).toMatchObject({ error: expect.stringMatching(/playground|EG_DEMO/i) });
    const b = await back(app);
    expect(b.status).toBe(403);
  });

  it("marks playground on /healthz only for an actual playground, not EG_DEMO alone", async () => {
    const playground = build({ demo: true, playground: true });
    expect(await (await playground.app.request("/healthz")).json()).toEqual({
      ok: true,
      playground: true,
    });
    // Production dispatcher with EG_DEMO / demo logging: simulate allowed, not playground.
    const demoOnly = build({ demo: true, playground: false });
    expect(await (await demoOnly.app.request("/healthz")).json()).toEqual({ ok: true });
    expect((await away(demoOnly.app)).status).toBe(200);
    const prod = build({ demo: false, playground: false });
    expect(await (await prod.app.request("/healthz")).json()).toEqual({ ok: true });
    expect((await away(prod.app)).status).toBe(403);
  });

  it("requires the node token", async () => {
    const { app } = build(true);
    await presence(app);
    expect((await away(app, "wrong-token-0123456789ab")).status).toBe(401);
  });
});
