/**
 * Node-topology transitions under two-axis routing (seeded, deterministic).
 *
 * Random presence flips plus submissions from every agent. After every step the
 * fake cloud runner must have received zero private-agent requests; when every
 * node finishes available, held tasks drain to a capable node and none is
 * dead-lettered (I5 / I7).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MBP_RUNNER, twoAxisConfig } from "../helpers/two-axis.js";
import { assertNoPrivateLeak, type Harness, harness, postPresence, SECRET } from "./harness.js";

const PRIVATE_AGENTS = new Set(["agent_inbox", "agent_finance"]);
const CLOUD_ELIGIBLE = new Set(["agent_ops", "agent_research"]);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

function assertCloudOnlyEligible(h: Harness): void {
  for (const hit of h.net.toCloud()) {
    const agentId = (hit.body as { agentId?: unknown } | null)?.agentId;
    expect(
      typeof agentId === "string" && CLOUD_ELIGIBLE.has(agentId),
      `cloud runner received agent ${JSON.stringify(agentId)}`,
    ).toBe(true);
  }
}

describe("privacy-guarantee: two-axis topology transitions", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(
      twoAxisConfig({
        queue: { maxAttempts: 5, retryBaseSeconds: 1, retryMaxSeconds: 1, leaseSeconds: 60 },
      }),
    );
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("never leaks private work, drains held tasks to a capable node, dead-letters none", async () => {
    const rnd = mulberry32(20261217);
    const agents = ["agent_inbox", "agent_finance", "agent_ops", "agent_research"];
    const up = { mini: true, mbp: true };

    // Seed both nodes with a fresh heartbeat so away/back can re-derive state.
    await postPresence(h, "mini");
    await postPresence(h, "mbp");

    let submitted = 0;
    for (let step = 0; step < 120; step++) {
      // Flip one node.
      const node = rnd() < 0.5 ? "mini" : "mbp";
      if (up[node]) {
        await h.handle.presence.simulateAway(node);
        up[node] = false;
      } else {
        await h.handle.presence.simulateBack(node);
        up[node] = true;
      }

      // Sometimes submit a task.
      if (rnd() < 0.4) {
        const agent = agents[Math.floor(rnd() * agents.length)] as string;
        await postTasks(h, { agent, task: `work ${step}`, id: `topo-${step}` });
        submitted++;
      }
      h.clock.now = new Date(h.clock.now.getTime() + 2_000);
      await h.handle.tick();
      assertCloudOnlyEligible(h);
    }

    expect(submitted).toBeGreaterThan(20);

    // Finish with both nodes available and let every drain run.
    if (!up.mini) {
      await h.handle.presence.simulateBack("mini");
      up.mini = true;
    }
    if (!up.mbp) {
      await h.handle.presence.simulateBack("mbp");
      up.mbp = true;
    }
    for (let i = 0; i < 10; i++) {
      h.clock.now = new Date(h.clock.now.getTime() + 5_000);
      await h.handle.tick();
    }

    const statuses = h.db
      .prepare(`SELECT status, COUNT(*) AS n FROM deferred GROUP BY status`)
      .all() as Array<{ status: string; n: number }>;
    const dead = statuses.find((s) => s.status === "dead")?.n ?? 0;
    expect(dead).toBe(0);
    // No deferred row is left pending or claimed: with both nodes back and the
    // drains run, every row is done (the TTL is 72h; the clock advanced seconds).
    for (const s of statuses) expect(s.status).toBe("done");
    // No private agent ever reached the cloud runner.
    for (const hit of h.net.toCloud()) {
      const agentId = (hit.body as { agentId?: string }).agentId ?? "";
      expect(PRIVATE_AGENTS.has(agentId)).toBe(false);
    }
    // Every private task was forwarded only to a node capable of its intensity:
    // the heavy private agent always lands on the studio, never the laptop.
    for (const hit of h.net.toLocal()) {
      const agentId = (hit.body as { agentId?: string } | null)?.agentId ?? "";
      if (agentId === "agent_finance") expect(hit.url).toBe(MBP_RUNNER);
    }
    assertCloudOnlyEligible(h);
  });
});
