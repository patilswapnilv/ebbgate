import { type EbbgateConfig, type EbbgateEventV1, parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { recordSpend } from "../src/services/budgets.js";
import { createEventBus } from "../src/services/events.js";
import { NODE_TOKEN, presenceBody, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const READ_TOKEN = "read-token-0123456789ab";
const CONTROL_TOKEN = "control-token-0123456789";

function budgetConfig(
  localRunner: string,
  cloudRunner: string,
  budgets: Record<string, unknown>,
): EbbgateConfig {
  const base = testConfig({ localRunner, cloudRunner });
  return parseConfig({
    ...base,
    budgets,
    api: {
      tokens: [
        { token: READ_TOKEN, scopes: ["read"] },
        { token: CONTROL_TOKEN, scopes: ["control"] },
      ],
    },
  });
}

describe("budgets & spend", () => {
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

  async function markBusy(app: ReturnType<typeof createApp>["app"]) {
    // Busy: internal/public go cloud per testConfig policies.
    await app.request("/presence", {
      method: "POST",
      headers: {
        authorization: `Bearer ${NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...presenceBody(), mode: "busy", onBattery: true }),
    });
  }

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

  it("parses budgets config", () => {
    const cfg = budgetConfig(local.url, cloud.url, {
      dailyUsd: 10,
      monthlyUsd: 100,
      warnAt: 0.8,
      applyToLocal: false,
      perProviderUsd: { openai: 50 },
      perAgentUsd: { agent_research: 20 },
    });
    expect(cfg.budgets?.dailyUsd).toBe(10);
    expect(cfg.budgets?.warnAt).toBe(0.8);
    expect(cfg.budgets?.applyToLocal).toBe(false);
  });

  it("emits budget.warning near the soft threshold but still allows cloud", async () => {
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, { dailyUsd: 1, warnAt: 0.8 }),
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });
    await markBusy(app);

    recordSpend(db, {
      runId: "prior-1",
      agentId: "agent_ops",
      target: "cloud",
      kind: "actual",
      costUsd: 0.85,
      createdAt: new Date().toISOString(),
    });

    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "public research dig", id: "cloud-warn-1" }),
    });
    expect(res.status).toBe(200);
    expect(cloud.hits.length).toBe(1);
    expect(seen.some((e) => e.type === "budget.warning")).toBe(true);
    expect(seen.some((e) => e.type === "budget.exceeded")).toBe(false);
  });

  it("hard-caps cloud runs with HELD_BUDGET_EXCEEDED and emits budget.exceeded", async () => {
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, { dailyUsd: 1, warnAt: 0.8 }),
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });
    await markBusy(app);

    recordSpend(db, {
      runId: "prior-2",
      agentId: "agent_ops",
      target: "cloud",
      kind: "actual",
      costUsd: 1.05,
      createdAt: new Date().toISOString(),
    });

    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "more cloud work", id: "cloud-hard-1" }),
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as { action: string; reason: { code: string } };
    expect(json.action).toBe("defer");
    expect(json.reason.code).toBe("HELD_BUDGET_EXCEEDED");
    expect(cloud.hits.length).toBe(0);
    expect(seen.some((e) => e.type === "budget.exceeded")).toBe(true);
  });

  it("does not block local free runs when applyToLocal is false", async () => {
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, {
        dailyUsd: 1,
        applyToLocal: false,
      }),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
    await markAvailable(app);

    recordSpend(db, {
      runId: "prior-3",
      agentId: "agent_ops",
      target: "cloud",
      kind: "actual",
      costUsd: 50,
      createdAt: new Date().toISOString(),
    });

    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "local free work", id: "local-free-1" }),
    });
    expect(res.status).toBe(200);
    expect(local.hits.length).toBe(1);
    expect(cloud.hits.length).toBe(0);
  });

  it("exposes read-scoped /budgets and /spend; POST /spend needs control", async () => {
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, { dailyUsd: 5 }),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });

    expect(
      (await app.request("/budgets", { headers: { authorization: `Bearer ${READ_TOKEN}` } }))
        .status,
    ).toBe(200);
    expect(
      (await app.request("/spend", { headers: { authorization: `Bearer ${READ_TOKEN}` } })).status,
    ).toBe(200);

    const denied = await app.request("/spend", {
      method: "POST",
      headers: {
        authorization: `Bearer ${READ_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runId: "r1",
        agentId: "agent_ops",
        target: "cloud",
        kind: "actual",
        costUsd: 0.1,
      }),
    });
    expect(denied.status).toBe(403);

    const ok = await app.request("/spend", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runId: "r1",
        agentId: "agent_ops",
        target: "cloud",
        kind: "actual",
        costUsd: 0.1,
      }),
    });
    expect(ok.status).toBe(201);

    // Legacy sharedSecret still works for status (includes budgets).
    const status = await app.request("/status", {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(status.status).toBe(200);
    const body = (await status.json()) as { budgets: { daily: { spentUsd: number } } };
    expect(body.budgets.daily.spentUsd).toBeGreaterThan(0);
  });

  it("reconciles estimate then actual for the same run (no double count)", async () => {
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, { dailyUsd: 2 }),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
    const at = new Date().toISOString();
    recordSpend(db, {
      runId: "same-run",
      agentId: "agent_ops",
      target: "cloud",
      kind: "estimated",
      costUsd: 1,
      createdAt: at,
    });
    recordSpend(db, {
      runId: "same-run",
      agentId: "agent_ops",
      target: "cloud",
      kind: "actual",
      costUsd: 0.8,
      createdAt: at,
    });
    const budgets = await app.request("/budgets", {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    const body = (await budgets.json()) as { budgets: { daily: { spentUsd: number } } };
    expect(body.budgets.daily.spentUsd).toBeCloseTo(0.8, 5);
  });

  it("uses a finite ratio for a zero USD cap and still hard-caps cloud", async () => {
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = createApp({
      config: budgetConfig(local.url, cloud.url, { dailyUsd: 0 }),
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });
    await markBusy(app);
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "blocked by zero cap", id: "zero-cap-1" }),
    });
    expect(res.status).toBe(202);
    const exceeded = seen.find((e) => e.type === "budget.exceeded");
    expect(exceeded).toBeDefined();
    if (exceeded && exceeded.type === "budget.exceeded") {
      expect(Number.isFinite(exceeded.data.ratio)).toBe(true);
      expect(exceeded.data.ratio).toBeGreaterThanOrEqual(1);
    }
  });

  it("enforces perProviderUsd when cloud.provider is configured", async () => {
    const base = testConfig({ localRunner: local.url, cloudRunner: cloud.url });
    const config = parseConfig({
      ...base,
      cloud: { runner: cloud.url, provider: "openai" },
      budgets: { perProviderUsd: { openai: 1 }, warnAt: 0.8 },
      api: {
        tokens: [
          { token: READ_TOKEN, scopes: ["read"] },
          { token: CONTROL_TOKEN, scopes: ["control"] },
        ],
      },
    });
    const events = createEventBus();
    const seen: EbbgateEventV1[] = [];
    events.subscribe((e) => seen.push(e));
    const { app } = createApp({
      config,
      db,
      paperclip: createFakePaperclip(),
      events,
      demo: false,
    });
    await markBusy(app);
    recordSpend(db, {
      runId: "prior-openai",
      agentId: "agent_ops",
      provider: "openai",
      target: "cloud",
      kind: "actual",
      costUsd: 1.5,
      createdAt: new Date().toISOString(),
    });
    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent: "agent_ops", task: "provider capped", id: "prov-1" }),
    });
    expect(res.status).toBe(202);
    expect(seen.some((e) => e.type === "budget.exceeded")).toBe(true);
  });

  it("keeps spend_ledger append-only", () => {
    recordSpend(db, {
      runId: "r-append",
      agentId: "agent_ops",
      target: "cloud",
      kind: "actual",
      costUsd: 1,
      createdAt: new Date().toISOString(),
    });
    expect(() =>
      db.prepare(`UPDATE spend_ledger SET cost_micro_usd = 0 WHERE run_id = ?`).run("r-append"),
    ).toThrow(/append-only/);
  });
});
