/**
 * Two-axis integration: the four orchestra example scenarios, end to end through
 * real `POST /tasks` and `POST /run` with the recording fake runners.
 *
 * Nodes: `mini` = laptop (medium, preferred), `mbp` = studio (heavy, reserved
 * for private). Agents and policies mirror examples/orchestra/ebbgate.config.json.
 */
import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Harness,
  harness,
  MBP_RUNNER,
  MINI_RUNNER,
  postPresence,
  postRun,
  runPayload,
  SECRET,
  type Sent,
} from "./privacy-guarantee/harness.js";

const CLOUD_RUNNER = "http://cloud.invalid:18789/paperclip";
const PRIVATE_AGENTS = new Set(["payroll-agent", "inbox-drafter"]);

function orchestraConfig(): EbbgateConfig {
  return parseConfig({
    server: { port: 8790, publicUrl: "http://127.0.0.1:8790", runnerTimeoutMs: 1_000 },
    routing: { mode: "two-axis" },
    nodes: {
      mini: {
        runner: MINI_RUNNER,
        token: "mini-token-0123456789abcdef",
        prefer: true,
        capability: { maxIntensity: "medium", models: ["qwen2.5:7b", "qwen2.5:14b"] },
      },
      mbp: {
        runner: MBP_RUNNER,
        token: "mbp-token-0123456789abcdef",
        tiers: ["private"],
        capability: { maxIntensity: "heavy", models: ["qwen2.5:7b", "qwen2.5:14b", "qwen2.5:72b"] },
      },
    },
    cloud: {
      runner: CLOUD_RUNNER,
      models: { light: "gpt-4o-mini", medium: "gpt-4o", heavy: "claude-sonnet" },
    },
    paperclip: {
      apiUrl: "http://paperclip.invalid:3100",
      apiKey: "pc-test-key-not-a-secret-value",
      sharedSecret: SECRET,
      labelDeferred: false,
    },
    agents: {
      "triage-agent": {
        tier: "public",
        intensity: "light",
        role: "triage",
        models: { local: "qwen2.5:7b", cloud: "gpt-4o-mini" },
      },
      "deep-research-agent": {
        tier: "public",
        intensity: "heavy",
        role: "research",
        models: { local: "qwen2.5:72b", cloud: "claude-sonnet" },
      },
      "payroll-agent": {
        tier: "private",
        intensity: "heavy",
        role: "finance",
        models: { local: "qwen2.5:72b" },
      },
      "inbox-drafter": {
        tier: "private",
        intensity: "medium",
        role: "drafting",
        models: { local: "qwen2.5:14b" },
      },
    },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
      { match: { tier: "public" }, available: "local", busy: "cloud", offline: "cloud" },
      { default: { available: "defer", busy: "defer", offline: "defer" } },
    ],
    presence: { offlineAfterSeconds: 30, drainConcurrency: 2, deferredMaxAgeHours: 72 },
  });
}

function postTasks(h: Harness, body: unknown): Promise<Response> {
  return Promise.resolve(
    h.handle.app.request("/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function modelOf(s: Sent | undefined): string | undefined {
  return s?.headers["x-ebbgate-model"];
}

function assertNoPrivateCloud(h: Harness): void {
  for (const hit of h.net.toCloud()) {
    const agentId = (hit.body as { agentId?: string } | null)?.agentId ?? "";
    expect(PRIVATE_AGENTS.has(agentId), `cloud received ${agentId}`).toBe(false);
  }
}

describe("two-axis integration: orchestra scenarios", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(orchestraConfig());
  });

  afterEach(() => {
    assertNoPrivateCloud(h);
    h.close();
  });

  it("Scenario 1: laptop awake and capable runs public and private locally", async () => {
    await postPresence(h, "mini");

    // triage-agent through Paperclip /run.
    const triage = await postRun(h, runPayload("s1-triage", "triage-agent"));
    expect(triage.status).toBe(200);
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MINI_RUNNER);
    expect(modelOf(local[0])).toBe("qwen2.5:7b");

    // inbox-drafter through generic /tasks.
    const drafter = await postTasks(h, {
      agent: "inbox-drafter",
      task: "draft replies to the client escalations",
      id: "s1-inbox",
    });
    expect(drafter.status).toBe(200);
    expect(drafter.headers.get("x-ebbgate-node")).toBe("mini");
    expect(h.net.toLocal()).toHaveLength(2);
    expect(modelOf(h.net.toLocal()[1])).toBe("qwen2.5:14b");
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("Scenario 2: laptop asleep overflows public work to the cloud", async () => {
    await postPresence(h, "mini");
    await h.handle.presence.simulateAway("mini");

    const triage = await postTasks(h, {
      agent: "triage-agent",
      task: "classify 40 inbound support emails",
      id: "s2-triage",
    });
    expect(triage.status).toBe(200);
    expect(triage.headers.get("x-ebbgate-decision")).toBe("RUN_CLOUD_MAC_OFFLINE");
    expect(h.net.toLocal()).toHaveLength(0);
    const cloud = h.net.toCloud();
    expect(cloud).toHaveLength(1);
    expect(modelOf(cloud[0])).toBe("gpt-4o-mini");
  });

  it("Scenario 3: intensity overflow sends heavy public to cloud and heavy private to the studio", async () => {
    await postPresence(h, "mini");
    await postPresence(h, "mbp");

    const research = await postTasks(h, {
      agent: "deep-research-agent",
      task: "compare 30 filings across 5 years",
      id: "s3-research",
    });
    expect(research.status).toBe(200);
    expect(research.headers.get("x-ebbgate-decision")).toBe("RUN_CLOUD_OVER_CAPACITY");
    const cloud = h.net.toCloud();
    expect(cloud).toHaveLength(1);
    expect(modelOf(cloud[0])).toBe("claude-sonnet");

    const payroll = await postTasks(h, {
      agent: "payroll-agent",
      task: "reconcile December payroll",
      id: "s3-payroll",
    });
    expect(payroll.status).toBe(200);
    // The studio is the stronger local node; the preferred laptop is too weak.
    expect(payroll.headers.get("x-ebbgate-decision")).toBe("RUN_LOCAL_SPILLOVER");
    expect(payroll.headers.get("x-ebbgate-node")).toBe("mbp");
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(modelOf(local[0])).toBe("qwen2.5:72b");
  });

  it("Scenario 4: private payroll defers while the studio is offline, then drains to it", async () => {
    await postPresence(h, "mini");
    await postPresence(h, "mbp");
    await h.handle.presence.simulateAway("mbp");

    const payroll = await postTasks(h, {
      agent: "payroll-agent",
      task: "reconcile January payroll",
      id: "s4-payroll",
    });
    expect(payroll.status).toBe(202);
    const body = (await payroll.json()) as { action: string; reason: { code: string } };
    expect(body.action).toBe("defer");
    // The only capable node (the studio) is offline, so the task waits for it.
    expect(body.reason.code).toBe("HELD_PRIVATE_MAC_OFFLINE");

    const drafter = await postTasks(h, {
      agent: "inbox-drafter",
      task: "draft replies to the client escalations",
      id: "s4-inbox",
    });
    expect(drafter.status).toBe(200);
    expect(drafter.headers.get("x-ebbgate-node")).toBe("mini");
    expect(h.net.toCloud()).toHaveLength(0);
    expect(h.net.toLocal()).toHaveLength(1);

    // The studio returns: payroll drains to it.
    await h.handle.presence.simulateBack("mbp");
    const local = h.net.toLocal();
    expect(local).toHaveLength(2);
    expect(local[1]?.url).toBe(MBP_RUNNER);
    expect(modelOf(local[1])).toBe("qwen2.5:72b");
    const row = h.db.prepare(`SELECT status FROM deferred WHERE run_id = ?`).get("s4-payroll") as {
      status: string;
    };
    expect(row.status).toBe("done");
    expect(h.net.toCloud()).toHaveLength(0);
  });
});
