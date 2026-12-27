import { type EbbgateConfig, type EbbgateEventV1, parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createEventBus } from "../src/services/events.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const READ_TOKEN = "read-token-0123456789ab";
const CONTROL_TOKEN = "control-token-0123456789";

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

describe("POST /tasks (direct submission)", () => {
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

  function build(events = createEventBus()) {
    return createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });
  }

  async function markAvailable(app: ReturnType<typeof createApp>["app"]) {
    const res = await app.request("/presence", {
      method: "POST",
      headers: {
        authorization: `Bearer ${NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(presenceBody()),
    });
    expect(res.status).toBe(200);
  }

  it("accepts a control token and runs locally when a node is available", async () => {
    const { app } = build();
    await markAvailable(app);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "summarise the inbox" }),
    });
    expect(res.status).toBe(200);
    expect(local.hits.length).toBe(1);
    expect(cloud.hits.length).toBe(0);
    expect(res.headers.get("x-ebbgate-decision")).toBeTruthy();
    expect(res.headers.get("x-ebbgate-node")).toBe("mini");
  });

  it("rejects a read token with 403 and missing auth with 401", async () => {
    const { app } = build();
    const body = JSON.stringify({ agent: "agent_ops", task: "x" });
    const denied = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${READ_TOKEN}`,
        "content-type": "application/json",
      },
      body,
    });
    expect(denied.status).toBe(403);

    const unauth = await app.request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(unauth.status).toBe(401);
  });

  it("rejects invalid bodies with 400", async () => {
    const { app } = build();
    const headers = {
      authorization: `Bearer ${CONTROL_TOKEN}`,
      "content-type": "application/json",
    };
    expect(
      (await app.request("/tasks", { method: "POST", headers, body: JSON.stringify({}) })).status,
    ).toBe(400);
    expect(
      (
        await app.request("/tasks", {
          method: "POST",
          headers,
          body: JSON.stringify({ agent: "agent_ops" }),
        })
      ).status,
    ).toBe(400);
    // Colons are reserved for dispatcher replacement ids (`:replay`).
    expect(
      (
        await app.request("/tasks", {
          method: "POST",
          headers,
          body: JSON.stringify({ agent: "agent_ops", task: "x", id: "batch:1" }),
        })
      ).status,
    ).toBe(400);
  });

  it("does not invent a Paperclip issue_id for direct tasks", async () => {
    const { app } = build();
    await markAvailable(app);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "no fake issue", id: "direct-1" }),
    });
    expect(res.status).toBe(200);
    const row = db.prepare(`SELECT issue_id FROM runs WHERE run_id = ?`).get("direct-1") as {
      issue_id: string | null;
    };
    expect(row.issue_id).toBeNull();
  });

  it("defers private work when offline and never leaks bodies on GET /tasks/:id", async () => {
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = build(events);

    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        agent: "agent_inbox",
        task: "SECRET client payroll numbers",
        id: "payroll-1",
      }),
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as {
      action: string;
      reason: { code: string };
    };
    expect(json.action).toBe("defer");
    expect(json.reason.code).toMatch(/^HELD_/);
    expect(cloud.hits.length).toBe(0);
    expect(local.hits.length).toBe(0);

    expect(seen.some((e) => e.type === "task.routed")).toBe(true);
    expect(seen.some((e) => e.type === "task.queued")).toBe(true);
    for (const e of seen) {
      expect(JSON.stringify(e)).not.toContain("SECRET");
      expect(JSON.stringify(e)).not.toContain("payroll numbers");
    }

    const get = await app.request("/tasks/payroll-1", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(get.status).toBe(200);
    const detail = (await get.json()) as Record<string, unknown>;
    const raw = JSON.stringify(detail);
    expect(raw).not.toContain("SECRET");
    expect(raw).not.toContain("payroll numbers");
    expect(raw).not.toMatch(/"payload"/);
    expect(detail.deferred).toMatchObject({ status: "pending" });
  });

  it("lets a read token list tasks", async () => {
    const { app } = build();
    const res = await app.request("/tasks", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { waiting: unknown[]; inFlight: unknown[] };
    expect(Array.isArray(body.waiting)).toBe(true);
    expect(Array.isArray(body.inFlight)).toBe(true);
  });

  it("keeps Paperclip POST /run working (backwards compatible)", async () => {
    const { app } = build();
    await markAvailable(app);
    const res = await app.request("/run", {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(runPayload({ runId: "pc-1", agentId: "agent_ops" })),
    });
    expect(res.status).toBe(200);
    expect(local.hits.length).toBe(1);
  });
});
