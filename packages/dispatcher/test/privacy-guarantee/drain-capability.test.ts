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
import { assertNoPrivateLeak, type Harness, harness, postPresence, SECRET } from "./harness.js";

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
});
