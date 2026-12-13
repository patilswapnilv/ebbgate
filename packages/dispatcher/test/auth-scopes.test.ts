import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authorizeApi, bearerMatches, expandScopes } from "../src/auth.js";
import { type Db, openDb } from "../src/db/index.js";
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

describe("scoped API tokens", () => {
  it("expands control to include read", () => {
    expect(expandScopes(["control"])).toEqual(["control", "read"]);
    expect(expandScopes(["read"])).toEqual(["read"]);
  });

  it("treats the legacy sharedSecret as full access", () => {
    const config = scopedConfig("http://127.0.0.1:1", "http://127.0.0.1:2");
    expect(authorizeApi(`Bearer ${SECRET}`, config, "read").ok).toBe(true);
    expect(authorizeApi(`Bearer ${SECRET}`, config, "control").ok).toBe(true);
    expect(bearerMatches(`Bearer ${SECRET}`, config.paperclip.sharedSecret)).toBe(true);
  });

  it("accepts a read token for read, rejects it for control", () => {
    const config = scopedConfig("http://127.0.0.1:1", "http://127.0.0.1:2");
    expect(authorizeApi(`Bearer ${READ_TOKEN}`, config, "read")).toMatchObject({ ok: true });
    expect(authorizeApi(`Bearer ${READ_TOKEN}`, config, "control")).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("accepts a control-only token for both scopes", () => {
    const config = scopedConfig("http://127.0.0.1:1", "http://127.0.0.1:2");
    expect(authorizeApi(`Bearer ${CONTROL_TOKEN}`, config, "read").ok).toBe(true);
    expect(authorizeApi(`Bearer ${CONTROL_TOKEN}`, config, "control").ok).toBe(true);
  });

  it("returns 401 for missing or unknown tokens", () => {
    const config = scopedConfig("http://127.0.0.1:1", "http://127.0.0.1:2");
    expect(authorizeApi(undefined, config, "read")).toMatchObject({ ok: false, status: 401 });
    expect(authorizeApi("Bearer not-a-real-token-xx", config, "read")).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

describe("scoped tokens on HTTP routes", () => {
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

  function build() {
    return createApp({
      config: scopedConfig(local.url, cloud.url),
      db,
      paperclip: createFakePaperclip(),
      demo: false,
    });
  }

  it("lets a read token call /status and /decisions but not /run", async () => {
    const { app } = build();
    const read = { authorization: `Bearer ${READ_TOKEN}` };

    expect((await app.request("/status", { headers: read })).status).toBe(200);
    expect((await app.request("/decisions", { headers: read })).status).toBe(200);

    const denied = await app.request("/run", {
      method: "POST",
      headers: { ...read, "content-type": "application/json" },
      body: JSON.stringify(runPayload({ runId: "r1", agentId: "agent_ops" })),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden: insufficient scope" });
  });

  it("lets a control token dispatch and read status", async () => {
    const { app } = build();
    await app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });

    const control = { authorization: `Bearer ${CONTROL_TOKEN}` };
    const run = await app.request("/run", {
      method: "POST",
      headers: { ...control, "content-type": "application/json" },
      body: JSON.stringify(runPayload({ runId: "r2", agentId: "agent_ops" })),
    });
    expect(run.status).toBe(200);
    expect((await app.request("/status", { headers: control })).status).toBe(200);
  });

  it("keeps the legacy sharedSecret working for /run and /status", async () => {
    const { app } = build();
    await app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(presenceBody()),
    });
    const legacy = { authorization: `Bearer ${SECRET}` };
    const run = await app.request("/run", {
      method: "POST",
      headers: { ...legacy, "content-type": "application/json" },
      body: JSON.stringify(runPayload({ runId: "r3", agentId: "agent_ops" })),
    });
    expect(run.status).toBe(200);
    expect((await app.request("/status", { headers: legacy })).status).toBe(200);
  });

  it("rejects a read token on /admit with 403", async () => {
    const { app } = build();
    const res = await app.request("/admit", {
      method: "POST",
      headers: { authorization: `Bearer ${READ_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ target: "remote", agentId: "agent_ops" }),
    });
    expect(res.status).toBe(403);
  });
});
