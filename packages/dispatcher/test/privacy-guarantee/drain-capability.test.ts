/**
 * 3.7 / I7: a capability-held private task must not burn drain attempts while
 * the only node that can run it is offline. The laptop returning repeatedly must
 * leave the task `pending` with `attempts == 0`, and it must run on the capable
 * node as soon as that node returns.
 *
 * Also kills mutants 8 (a payload intensity hint may not lower the configured
 * intensity) and, indirectly, 10 (the drain pre-check must not treat a still
 * `defer` decision as placeable).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MBP_RUNNER, MINI_RUNNER, twoAxisConfig } from "../helpers/two-axis.js";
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

function getJson(h: Harness, path: string): Promise<Response> {
  return Promise.resolve(
    h.handle.app.request(path, { headers: { authorization: `Bearer ${SECRET}` } }),
  );
}

/** POST a generic direct task (resume_via = replay). */
function postTasks(h: Harness, body: unknown): Promise<Response> {
  return Promise.resolve(
    h.handle.app.request("/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function deferredRow(
  h: Harness,
  runId: string,
): { status: string; attempts: number; resume_via: string } {
  return h.db
    .prepare(`SELECT status, attempts, resume_via FROM deferred WHERE run_id = ?`)
    .get(runId) as { status: string; attempts: number; resume_via: string };
}

describe("privacy-guarantee: drain does not burn capability-held attempts", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(
      twoAxisConfig({
        queue: { maxAttempts: 3, retryBaseSeconds: 1, retryMaxSeconds: 1, leaseSeconds: 60 },
      }),
    );
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("keeps attempts at 0 across laptop returns while the studio is offline, then drains to the studio", async () => {
    // Laptop (mini) up, studio (mbp) offline.
    await postPresence(h, "mini");

    const res = await postTasks(h, {
      agent: "agent_finance",
      task: "reconcile December payroll",
      id: "fin-1",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");

    // The laptop returns N times; the studio stays offline.
    for (let i = 0; i < 5; i++) {
      // Let the heartbeat go stale so the laptop really goes offline...
      h.clock.now = new Date(h.clock.now.getTime() + 60_000);
      await h.handle.tick();
      // ...then it comes back (which triggers a drain).
      await postPresence(h, "mini");
    }

    const held = deferredRow(h, "fin-1");
    expect(held.status).toBe("pending");
    expect(held.attempts).toBe(0);
    expect(held.resume_via).toBe("replay");
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);

    // The studio returns: the held task drains to the capable node.
    await postPresence(h, "mbp");
    const drained = deferredRow(h, "fin-1");
    expect(drained.status).toBe("done");
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(local.some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("never lets a payload intensity hint lower the configured intensity (mutant 8)", async () => {
    // A heavy private task whose pinned model would fit the laptop, so only the
    // intensity axis can keep it off the laptop.
    h.close();
    h = harness(
      twoAxisConfig({
        agents: {
          agent_inbox: { tier: "private", intensity: "medium", models: { local: "qwen2.5:14b" } },
          agent_finance: { tier: "private", intensity: "heavy", models: { local: "qwen2.5:14b" } },
          agent_ops: { tier: "internal", intensity: "medium" },
          agent_research: {
            tier: "public",
            intensity: "light",
            models: { local: "qwen2.5:7b", cloud: "gpt-4o-mini" },
          },
        },
      }),
    );
    await postPresence(h, "mini");

    const res = await postTasks(h, {
      agent: "agent_finance",
      task: "heavy private work",
      id: "hint-1",
      intensity: "light",
    });
    // Still heavy: the laptop is only medium, so it must be held for the studio.
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("re-applies a raised intensity hint on deferred replay, raise-only (mutant 8)", async () => {
    // Laptop up, studio offline.
    await postPresence(h, "mini");

    // agent_inbox is configured medium; the body raises it to heavy, so only the
    // studio can take it.
    const raised = await postTasks(h, {
      agent: "agent_inbox",
      task: "summarise the board pack",
      id: "raise-1",
      intensity: "heavy",
    });
    expect(raised.status).toBe(202);
    expect(((await raised.json()) as { action: string }).action).toBe("defer");

    // A heavy agent asked to lower itself (light) stays heavy: still held.
    const lowered = await postTasks(h, {
      agent: "agent_finance",
      task: "reconcile December payroll",
      id: "lower-1",
      intensity: "light",
    });
    expect(lowered.status).toBe(202);
    expect(((await lowered.json()) as { action: string }).action).toBe("defer");
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);

    // The studio returns: both replay to the capable node, still heavy.
    await postPresence(h, "mbp");
    const local = h.net.toLocal();
    expect(local).toHaveLength(2);
    expect(local.map((s) => s.url)).toEqual([MBP_RUNNER, MBP_RUNNER]);
    expect(local.some((s) => s.url === MINI_RUNNER)).toBe(false);
    for (const s of local) expect(s.headers["x-ebbgate-intensity"]).toBe("heavy");
    expect(h.net.toCloud()).toHaveLength(0);

    const rows = h.db
      .prepare(`SELECT status FROM deferred WHERE run_id IN ('raise-1', 'lower-1')`)
      .all() as Array<{ status: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === "done")).toBe(true);
  });

  it("records the resolved intensity for a capability hold and surfaces it (two-axis)", async () => {
    // Laptop up, studio offline: the heavy private task is capability-held.
    await postPresence(h, "mini");
    const res = await postTasks(h, {
      agent: "agent_finance",
      task: "reconcile December payroll",
      id: "hold-1",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");

    const decisionsRes = await getJson(h, "/decisions?taskId=hold-1");
    expect(decisionsRes.status).toBe(200);
    const decisionsBody = (await decisionsRes.json()) as {
      decisions: Array<{ decision: string; code: string; intensity: string | null }>;
      waiting: { code: string; intensity: string | null } | null;
    };
    expect(decisionsBody.decisions[0]?.decision).toBe("defer");
    expect(decisionsBody.decisions[0]?.code).toBe("HELD_PRIVATE_MAC_OFFLINE");
    expect(decisionsBody.decisions[0]?.intensity).toBe("heavy");
    expect(decisionsBody.waiting?.intensity).toBe("heavy");

    const statusRes = await getJson(h, "/status");
    const statusBody = (await statusRes.json()) as {
      waiting: Array<{ taskId: string; code: string; intensity: string | null }>;
    };
    const held = statusBody.waiting.find((w) => w.taskId === "hold-1");
    expect(held?.code).toBe("HELD_PRIVATE_MAC_OFFLINE");
    expect(held?.intensity).toBe("heavy");

    // The append-only audit records the hold's intensity too (two-axis only).
    const routeAudit = h.db
      .prepare(`SELECT intensity FROM decision_audit WHERE kind = 'route' AND task_id = ?`)
      .all("hold-1") as Array<{ intensity: string | null }>;
    expect(routeAudit.some((a) => a.intensity === "heavy")).toBe(true);
  });

  it("keeps audit intensity null in presence-only (legacy) mode", async () => {
    h.close();
    h = harness(config());
    // Both nodes offline; agent_finance is private → the task is held.
    const res = await postTasks(h, {
      agent: "agent_finance",
      task: "reconcile December payroll",
      id: "legacy-1",
      intensity: "heavy",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");

    const decisionsRes = await getJson(h, "/decisions?taskId=legacy-1");
    const decisionsBody = (await decisionsRes.json()) as {
      decisions: Array<{ intensity: string | null }>;
      waiting: { intensity: string | null } | null;
    };
    expect(decisionsBody.decisions[0]?.intensity).toBeNull();
    expect(decisionsBody.waiting?.intensity).toBeNull();

    const statusRes = await getJson(h, "/status");
    const statusBody = (await statusRes.json()) as {
      waiting: Array<{ taskId: string; intensity: string | null }>;
    };
    expect(statusBody.waiting.find((w) => w.taskId === "legacy-1")?.intensity).toBeNull();
  });

  it("records no route intensity in presence-only mode even under the provider guard", async () => {
    h.close();
    // Presence-only (default) + a hosted-only provider: the private task is held
    // by the provider guard, whose reason carries the task intensity.
    h = harness(
      config({
        providers: { anthropic: { kind: "anthropic", apiKey: "sk-ant-audit-test-0123456789" } },
      }),
    );
    await postPresence(h, "mini");
    const res = await postTasks(h, {
      agent: "agent_inbox",
      task: "reconcile the accounts",
      id: "prov-1",
      intensity: "heavy",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");

    const decisions = h.db
      .prepare(`SELECT intensity FROM decisions WHERE run_id = ?`)
      .all("prov-1") as Array<{ intensity: string | null }>;
    expect(decisions.length).toBeGreaterThan(0);
    expect(decisions.every((d) => d.intensity === null)).toBe(true);

    const audit = h.db
      .prepare(
        `SELECT reason_code, intensity FROM decision_audit WHERE kind = 'route' AND task_id = ?`,
      )
      .all("prov-1") as Array<{ reason_code: string; intensity: string | null }>;
    expect(audit.length).toBeGreaterThan(0);
    // The provider guard really was the reason, and no intensity was recorded.
    expect(audit.some((a) => a.reason_code === "HELD_PRIVATE_NO_LOCAL_PROVIDER")).toBe(true);
    expect(audit.every((a) => a.intensity === null)).toBe(true);
  });

  it("holds a Paperclip wake for capability, then wakes the studio when it returns", async () => {
    // Laptop up, studio offline.
    await postPresence(h, "mini");
    const payload = runPayload("wake-heavy-1", "agent_finance", {
      taskId: "issue-wake-heavy",
      wakeReason: "issue_assigned",
    });
    const res = await postRun(h, payload);
    expect(res.status).toBe(202);
    expect(((await res.json()) as { action: string }).action).toBe("defer");

    // Repeated laptop returns: the wake row stays pending, no attempt burned.
    for (let i = 0; i < 5; i++) {
      h.clock.now = new Date(h.clock.now.getTime() + 60_000);
      await h.handle.tick();
      await postPresence(h, "mini");
    }
    const held = h.db
      .prepare(`SELECT status, attempts, resume_via FROM deferred WHERE run_id = ?`)
      .get("wake-heavy-1") as { status: string; attempts: number; resume_via: string };
    expect(held.resume_via).toBe("wake");
    expect(held.status).toBe("pending");
    expect(held.attempts).toBe(0);
    expect(h.paperclip.wakes).toHaveLength(0);
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);

    // The studio returns: the held wake is sent to Paperclip, never to the cloud.
    await postPresence(h, "mbp");
    expect(h.paperclip.wakes).toHaveLength(1);
    expect(h.paperclip.wakes[0]?.agentId).toBe("agent_finance");
    expect(h.net.toCloud()).toHaveLength(0);

    // Paperclip re-delivers the run: the capable studio takes it.
    const again = await postRun(
      h,
      runPayload("wake-heavy-2", "agent_finance", {
        taskId: "issue-wake-heavy",
        wakeReason: "issue_assigned",
      }),
    );
    expect(again.status).toBe(200);
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(local.some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(two-axis) drains a capability hold when the capable node returns busy", async () => {
    // Laptop up, studio offline: the heavy private task is capability-held.
    await postPresence(h, "mini");
    const res = await postTasks(h, {
      agent: "agent_finance",
      task: "reconcile December payroll",
      id: "busy-1",
    });
    expect(res.status).toBe(202);
    expect(h.net.toLocal()).toHaveLength(0);

    // The laptop drops and the studio returns *busy*; policy still permits it for
    // private work (`busy: local-low`). The busy transition must drain.
    await h.handle.presence.simulateAway("mini");
    await postPresence(h, "mbp", { mode: "busy" });

    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(local[0]?.headers["x-ebbgate-decision"]).toBe("RUN_LOCAL_LOW_MAC_BUSY");
    expect(h.net.toCloud()).toHaveLength(0);
    expect(deferredRow(h, "busy-1").status).toBe("done");
  });

  it("(presence-only) a busy-only transition does not trigger the two-axis drain", async () => {
    h.close();
    h = harness(config());
    // Both nodes offline: the private task is held.
    const res = await postTasks(h, {
      agent: "agent_inbox",
      task: "reconcile the accounts",
      id: "busy-legacy-1",
    });
    expect(res.status).toBe(202);
    expect(h.net.toLocal()).toHaveLength(0);

    // The studio returns busy. Presence-only keeps the available-only trigger, so
    // the hold stays pending and nothing is dispatched.
    await postPresence(h, "mbp", { mode: "busy" });
    expect(deferredRow(h, "busy-legacy-1").status).toBe("pending");
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);
  });
});
