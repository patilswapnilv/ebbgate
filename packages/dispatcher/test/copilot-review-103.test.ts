/**
 * Regression tests for Copilot review findings on PR #103.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";
import {
  getDeferredByRunId,
  linkRunAlias,
  persistDeferred,
  resolveCoveringRunId,
} from "../src/services/queue.js";
import { finishRun, getRunOutcome, insertRunning } from "../src/services/runs.js";
import { startTry, type TryHandle } from "../src/try-scenario.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const silent = createLogger("silent");
const quietNotifier = { notify: async () => {} };

describe("PR #103: run-id aliases and literal prefix match (findings 5–6)", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  it("persists a durable alias when a second run id covers an active issue deferral", () => {
    const first = persistDeferred(db, {
      runId: "run-a",
      issueId: "issue-1",
      agentId: "agent_inbox",
      companyId: "c",
      tier: "private",
      reason: "offline",
      payload: { prompt: "held" },
      createdAt: "2026-12-11T00:00:00.000Z",
    });
    const linked = persistDeferred(db, {
      runId: "run-b",
      issueId: "issue-1",
      agentId: "agent_inbox",
      companyId: "c",
      tier: "private",
      reason: "offline",
      payload: { prompt: "dup" },
      createdAt: "2026-12-11T00:01:00.000Z",
    });
    expect(first.created).toBe(true);
    expect(linked.created).toBe(false);
    expect(resolveCoveringRunId(db, "run-b")).toBe("run-a");
    expect(getDeferredByRunId(db, "run-b")?.run_id).toBe("run-a");
  });

  it("getRunOutcome matches derived ids literally (underscore is not a LIKE wildcard)", () => {
    const at = "2026-12-11T00:00:00.000Z";
    insertRunning(db, {
      runId: "run_1",
      agentId: "agent_inbox",
      companyId: "c",
      target: "local",
      nodeId: "mini",
      startedAt: at,
      payload: {},
    });
    finishRun(db, "run_1", "completed", at, 200);

    // Unrelated derived id that would match `run_1%` under LIKE (`_` = any char).
    insertRunning(db, {
      runId: "run-1:cloud",
      agentId: "agent_research",
      companyId: "c",
      target: "cloud",
      startedAt: at,
      payload: {},
    });
    finishRun(db, "run-1:cloud", "failed", at, 502);

    expect(getRunOutcome(db, "run_1")).toEqual({ status: "completed", httpStatus: 200 });
    expect(getRunOutcome(db, "run-1")).toEqual({ status: "failed", httpStatus: 502 });
    // Exact prefix of a derived id still works.
    insertRunning(db, {
      runId: "run_1:local",
      agentId: "agent_inbox",
      companyId: "c",
      target: "local",
      nodeId: "mini",
      startedAt: "2026-12-11T00:02:00.000Z",
      payload: {},
    });
    finishRun(db, "run_1:local", "completed", "2026-12-11T00:02:00.000Z", 201);
    expect(getRunOutcome(db, "run_1")).toEqual({ status: "completed", httpStatus: 201 });
  });

  it("linkRunAlias is idempotent", () => {
    persistDeferred(db, {
      runId: "run-a",
      issueId: "issue-1",
      agentId: "a",
      companyId: "c",
      tier: "private",
      reason: "r",
      payload: {},
      createdAt: "2026-12-11T00:00:00.000Z",
    });
    linkRunAlias(db, "run-b", "run-a", "2026-12-11T00:01:00.000Z");
    linkRunAlias(db, "run-b", "run-a", "2026-12-11T00:02:00.000Z");
    expect(resolveCoveringRunId(db, "run-b")).toBe("run-a");
  });
});

describe("PR #103: playground vs EG_DEMO on /healthz (finding 4)", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
  });
  afterEach(async () => {
    db.close();
    await local.close();
    await cloud.close();
  });

  it("advertises playground only when playground: true, not for demo/EG_DEMO alone", async () => {
    const playground = createApp({
      config: testConfig({ localRunner: local.url, cloudRunner: cloud.url }),
      db,
      paperclip: createFakePaperclip(),
      logger: silent,
      notifier: quietNotifier,
      demo: true,
      playground: true,
    });
    expect(await (await playground.app.request("/healthz")).json()).toEqual({
      ok: true,
      playground: true,
    });

    const demoOnly = createApp({
      config: testConfig({ localRunner: local.url, cloudRunner: cloud.url }),
      db,
      paperclip: createFakePaperclip(),
      logger: silent,
      notifier: quietNotifier,
      demo: true,
      playground: false,
    });
    expect(await (await demoOnly.app.request("/healthz")).json()).toEqual({ ok: true });
    // Simulate still allowed under EG_DEMO.
    const away = await demoOnly.app.request("/nodes/mini/away", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
    });
    expect(away.status).toBe(200);
  });
});

describe("PR #103: CLI deferred replay + try wake re-submit (findings 3, 13)", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;
  let stateDir: string;
  let handle: TryHandle | undefined;

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
  });
  afterEach(async () => {
    db.close();
    await local.close();
    await cloud.close();
    if (handle) {
      await handle.shutdown();
      handle = undefined;
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("replays a CLI-origin deferred task when the node returns (no Paperclip wake)", async () => {
    const paperclip = createFakePaperclip();
    const { app, presence } = createApp({
      config: testConfig({
        localRunner: local.url,
        cloudRunner: cloud.url,
        offlineAfterSeconds: 90,
      }),
      db,
      paperclip,
      logger: silent,
      notifier: quietNotifier,
      demo: true,
      playground: true,
    });

    // Force offline via simulate.
    await app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });
    await app.request("/nodes/mini/away", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
    });

    const payload = {
      prompt: "cli held private",
      agentId: "ebbgate-cli",
      runId: "run-cli-1",
      context: {
        taskId: "task-cli-1",
        issueId: "task-cli-1",
        wakeReason: "ebbgate_cli",
      },
      connectionInstructions: null,
    };
    const deferred = await app.request("/run", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(deferred.status).toBe(202);
    expect(getDeferredByRunId(db, "run-cli-1")).toMatchObject({
      resume_via: "replay",
      status: "pending",
    });
    expect(paperclip.wakes).toHaveLength(0);
    expect(local.hits).toHaveLength(0);

    await app.request("/nodes/mini/back", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
    });
    // Drain is async; wait for the replay to land.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && local.hits.length === 0) {
      await presence.drain();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(local.hits.length).toBeGreaterThanOrEqual(1);
    expect(paperclip.wakes).toHaveLength(0);
    expect(cloud.hits).toHaveLength(0);
    expect(getDeferredByRunId(db, "run-cli-1")?.status).toBe("done");
  });

  it("after away → private defer → back, try re-runs the held prompt on the local runner", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-wake-"));
    handle = await startTry({
      stateDir,
      write: () => {},
      forceEcho: true,
      presenceIntervalMs: 50,
    });
    await handle.waitUntilAvailable();
    const secret = readFileSync(handle.envPath, "utf8").match(
      /^EG_PAPERCLIP_SECRET=(.+)$/m,
    )?.[1] as string;

    // Away
    const away = await fetch(`${handle.dispatcherUrl}/nodes/mini/away`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readFileSync(handle.envPath, "utf8").match(/^EG_NODE_MINI_TOKEN=(.+)$/m)?.[1]}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(away.status).toBe(200);

    const before = handle.localHits;
    const defer = await fetch(`${handle.dispatcherUrl}/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(
        runPayload({ runId: "run-held-1", agentId: "agent_inbox", issueId: "ISS-held-1" }),
      ),
    });
    expect(defer.status).toBe(202);

    const back = await fetch(`${handle.dispatcherUrl}/nodes/mini/back`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readFileSync(handle.envPath, "utf8").match(/^EG_NODE_MINI_TOKEN=(.+)$/m)?.[1]}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(back.status).toBe(200);

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && handle.localHits <= before) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(handle.localHits).toBeGreaterThan(before);
    expect(handle.privateToCloud).toBe(0);
  });
});
