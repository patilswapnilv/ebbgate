import { type EbbgateConfig, type EbbgateEventV1, parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createEventBus } from "../src/services/events.js";
import type { ProcessOps, StopSignal } from "../src/services/stop.js";
import { NODE_TOKEN, presenceBody, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const READ_TOKEN = "read-token-0123456789ab";
const CONTROL_TOKEN = "control-token-0123456789";

function scopedConfig(
  localRunner: string,
  cloudRunner: string,
  extra: Record<string, unknown> = {},
): EbbgateConfig {
  const base = testConfig({ localRunner, cloudRunner, runnerTimeoutMs: 30_000 });
  return parseConfig({
    ...base,
    control: { stopGraceMs: 0 },
    api: {
      tokens: [
        { token: READ_TOKEN, scopes: ["read"] },
        { token: CONTROL_TOKEN, scopes: ["control"] },
      ],
    },
    ...extra,
  });
}

function mockProcessOps(opts?: { verify?: boolean }): {
  ops: ProcessOps;
  signals: StopSignal[];
} {
  const signals: StopSignal[] = [];
  let alive = true;
  return {
    signals,
    ops: {
      verify: () => (opts?.verify === false ? false : alive),
      signal: (_pid, sig) => {
        signals.push(sig);
        if (sig === "SIGTERM") alive = false;
      },
      sleep: async () => {},
    },
  };
}

describe("safe stop / cancel", () => {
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

  async function markAvailable(app: ReturnType<typeof createApp>["app"]) {
    await app.request("/presence", {
      method: "POST",
      headers: {
        authorization: `Bearer ${NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(presenceBody()),
    });
  }

  it("cancels a queued deferral immediately (control); read gets 403", async () => {
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });

    const queued = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        agent: "agent_inbox",
        task: "private held work",
        id: "hold-1",
      }),
    });
    expect(queued.status).toBe(202);

    const denied = await app.request("/runs/hold-1/stop", {
      method: "POST",
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(denied.status).toBe(403);

    const stop = await app.request("/runs/hold-1/stop", {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    expect(stop.status).toBe(200);
    const body = (await stop.json()) as { result: string; was: string };
    expect(body.result).toBe("cancelled_queued");
    expect(body.was).toBe("queued");

    expect(seen.some((e) => e.type === "run.stop")).toBe(true);
    expect(seen.some((e) => e.type === "task.cancelled")).toBe(true);

    const audit = await app.request("/audit?taskId=hold-1", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(audit.status).toBe(200);
    const auditBody = (await audit.json()) as {
      audit: Array<{ result: string; taskId: string }>;
    };
    expect(auditBody.audit[0]?.result).toBe("cancelled_queued");
    expect(auditBody.audit[0]?.taskId).toBe("hold-1");
  });

  it("SIGINT then SIGTERM on a verified PID; never SIGKILL", async () => {
    const { ops, signals } = mockProcessOps();
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      processOps: ops,
      demo: false,
    });
    await markAvailable(app);

    local.hold();
    const pending = app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "long local", id: "run-pid-1" }),
    });
    await local.waitForHits(1);

    const reg = await app.request("/runs/run-pid-1/process", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pid: 4242, processName: "agent" }),
    });
    expect(reg.status).toBe(200);

    const stop = await app.request("/tasks/run-pid-1/cancel", {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    expect(stop.status).toBe(200);
    const body = (await stop.json()) as { result: string; signals: string[]; pid: number };
    expect(body.result).toBe("signalled");
    expect(body.signals).toEqual(["SIGINT", "SIGTERM"]);
    expect(body.pid).toBe(4242);
    expect(signals).toEqual(["SIGINT", "SIGTERM"]);
    expect(signals).not.toContain("SIGKILL");

    local.release();
    await pending;
  });

  it("leaves the run running on verify_failed when nothing is in flight", async () => {
    const { ops, signals } = mockProcessOps({ verify: false });
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      processOps: ops,
      demo: false,
    });
    // Seed a local running row with a PID but no forward handle.
    db.prepare(
      `INSERT INTO runs (run_id, issue_id, agent_id, company_id, target, node_id, priority, status,
         started_at, finished_at, payload_json, origin, pid, process_name)
       VALUES (?, NULL, 'agent_ops', '', 'local', 'mini', 'normal', 'running', ?, NULL, '{}', 'ingress', ?, ?)`,
    ).run("run-stale-pid", new Date().toISOString(), 9999, "agent");

    const stop = await app.request("/runs/run-stale-pid/stop", {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    const body = (await stop.json()) as { result: string };
    expect(body.result).toBe("verify_failed");
    expect(signals).toEqual([]);
    const row = db.prepare(`SELECT status FROM runs WHERE run_id = ?`).get("run-stale-pid") as {
      status: string;
    };
    expect(row.status).toBe("running");
  });

  it("requires processName and rejects cloud process registration", async () => {
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
    // Force cloud: busy Mac + public agent.
    await app.request("/presence", {
      method: "POST",
      headers: {
        authorization: `Bearer ${NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...presenceBody(), mode: "busy", onBattery: true }),
    });
    cloud.hold();
    const pending = app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_research", task: "cloud work", id: "cloud-pid" }),
    });
    await cloud.waitForHits(1);

    const missingName = await app.request("/runs/cloud-pid/process", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pid: 1 }),
    });
    expect(missingName.status).toBe(400);

    const cloudReg = await app.request("/runs/cloud-pid/process", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pid: 1, processName: "node" }),
    });
    expect(cloudReg.status).toBe(409);

    cloud.release();
    await pending;
  });

  it("keeps control_audit append-only", async () => {
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
    await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_inbox", task: "x", id: "aud-1" }),
    });
    await app.request("/runs/aud-1/stop", {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    expect(() =>
      db.prepare(`UPDATE control_audit SET result = 'tampered' WHERE task_id = ?`).run("aud-1"),
    ).toThrow(/append-only/);
  });

  it("aborts an in-flight forward on stop", async () => {
    const { app } = createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
    await markAvailable(app);

    local.hold();
    const pending = app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "held forward", id: "inflight-1" }),
    });
    await local.waitForHits(1);

    const stop = await app.request("/runs/inflight-1/stop", {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    expect(stop.status).toBe(200);
    const body = (await stop.json()) as { result: string };
    expect(["aborted_forward", "signalled", "no_process"]).toContain(body.result);

    local.release();
    const forward = await pending;
    // Forward ends as cancelled/error after abort; must not hang.
    expect([200, 502]).toContain(forward.status);
  });
});
