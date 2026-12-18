/**
 * I8 / mutant 8: a hintless Paperclip recovery (or the /run Paperclip sends
 * after a drain wake closed the row as `woken`) must recover the raise-only
 * intensity stored on the issue's held deferral. Without it, a task held for a
 * stronger node is rebuilt at config intensity and re-placed on a weaker one.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDeferredByRunId } from "../../src/services/queue.js";
import { MBP_RUNNER, MINI_RUNNER, twoAxisConfig } from "../helpers/two-axis.js";
import {
  assertNoPrivateLeak,
  config,
  type Harness,
  harness,
  postPresence,
  postRun,
} from "./harness.js";

/** An ingress /run, optionally carrying a top-level intensity hint. */
function original(
  runId: string,
  agentId: string,
  issueId: string,
  intensity?: string,
): Record<string, unknown> {
  return {
    runId,
    agentId,
    ...(intensity ? { intensity } : {}),
    context: {
      taskId: issueId,
      companyId: "company-test",
      wakeReason: "issue_assigned",
      labels: [],
    },
  };
}

/** A disposition_repair recovery wake, deliberately hintless. */
function repair(runId: string, agentId: string, issueId: string): Record<string, unknown> {
  return {
    runId,
    agentId,
    context: {
      taskId: issueId,
      companyId: "company-test",
      wakeReason: "issue_disposition_repair",
      labels: [],
    },
  };
}

function deferred(h: Harness, runId: string): { status: string; attempts: number } | undefined {
  return h.db.prepare(`SELECT status, attempts FROM deferred WHERE run_id = ?`).get(runId) as
    | { status: string; attempts: number }
    | undefined;
}

describe("privacy-guarantee: hintless wake recovers a stored raised intensity", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(twoAxisConfig());
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("(a) keeps a hintless repair deferred while the capable node is offline", async () => {
    await postPresence(h, "mini");
    const first = await postRun(h, original("orig-a", "agent_inbox", "issue-a", "heavy"));
    expect(first.status).toBe(202);

    const res = await postRun(h, repair("repair-a", "agent_inbox", "issue-a"));
    expect(res.status).toBe(202);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      action: "defer",
      duplicate: true,
    });
    // The held row is acknowledged, never superseded.
    expect(getDeferredByRunId(h.db, "orig-a")?.status).toBe("pending");
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(b) dispatches the hintless repair to the capable node when it returns", async () => {
    await postPresence(h, "mini");
    await postRun(h, original("orig-b", "agent_inbox", "issue-b", "heavy"));
    await postPresence(h, "mbp");

    const res = await postRun(h, repair("repair-b", "agent_inbox", "issue-b"));
    expect(res.status).toBe(200);
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(local.some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(c) a drain-closed hold is not re-dispatched to the weaker node", async () => {
    await postPresence(h, "mini");
    await postRun(h, original("orig-c", "agent_inbox", "issue-c", "heavy"));

    // Drain while only the medium laptop is up: not placeable, no wake, no attempt.
    await h.handle.presence.drain();
    expect(h.paperclip.wakes).toHaveLength(0);
    expect(deferred(h, "orig-c")).toMatchObject({ status: "pending", attempts: 0 });

    // Simulate the drain wake succeeding: close the row exactly as queue.ts does...
    h.db
      .prepare(
        `UPDATE deferred SET status = 'done', terminal_reason = 'woken', finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL, last_error = NULL
         WHERE run_id = ?`,
      )
      .run(h.clock.now.toISOString(), "orig-c");

    // ...then Paperclip re-drives the issue with a hintless /run.
    const res = await postRun(h, original("redrive-c", "agent_inbox", "issue-c"));
    expect(res.status).toBe(202);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ action: "defer" });
    expect(h.net.toLocal().some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(d) never lowers a heavier configured intensity from a stored hint", async () => {
    h.close();
    h = harness(
      twoAxisConfig({
        agents: {
          agent_inbox: { tier: "private", intensity: "medium", models: { local: "qwen2.5:14b" } },
          // Heavy, but its pinned model also fits the medium laptop — only the
          // intensity axis keeps it off the laptop.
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
    // The body tries to lower agent_finance; config keeps it heavy, and the
    // stored payload records the lowering hint.
    await postRun(h, original("orig-d", "agent_finance", "issue-d", "light"));

    // A hintless repair while only the medium laptop is up must stay heavy -> held.
    const res = await postRun(h, repair("repair-d", "agent_finance", "issue-d"));
    expect(res.status).toBe(202);
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(e) presence-only mode is unchanged", async () => {
    h.close();
    h = harness(config());
    await postRun(h, original("orig-e", "agent_inbox", "issue-e", "heavy"));
    const res = await postRun(h, repair("repair-e", "agent_inbox", "issue-e"));
    expect(res.status).toBe(202);
    expect(getDeferredByRunId(h.db, "orig-e")?.status).toBe("pending");
    // Presence-only never records a route intensity, stored hint or not.
    const audit = h.db.prepare(`SELECT intensity FROM decision_audit`).all() as Array<{
      intensity: string | null;
    }>;
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((a) => a.intensity === null)).toBe(true);
  });
});
