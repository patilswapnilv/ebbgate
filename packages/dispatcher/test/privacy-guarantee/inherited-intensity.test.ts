/**
 * I8 / mutant 8: a task that inherited a raised intensity must not lose it after a
 * second deferral or an interrupted-run recovery. The inherited intensity is
 * persisted *separately* from the (hintless) body — `deferred.inherited_intensity`
 * and `runs.inherited_intensity` — and re-applied raise-only on every read.
 *
 * The body itself is never modified: no intensity field is injected into
 * `payload_json` (it stays byte-identical to what was stored).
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

/** Close a hold exactly as a successful drain wake does (`terminal_reason = woken`). */
function closeWoken(h: Harness, runId: string): void {
  h.db
    .prepare(
      `UPDATE deferred SET status = 'done', terminal_reason = 'woken', finished_at = ?,
         lease_owner = NULL, lease_expires_at = NULL, last_error = NULL
       WHERE run_id = ?`,
    )
    .run(h.clock.now.toISOString(), runId);
}

function row(
  h: Harness,
  table: "deferred" | "runs",
  runId: string,
): Record<string, unknown> | undefined {
  return h.db.prepare(`SELECT * FROM ${table} WHERE run_id = ?`).get(runId) as
    | Record<string, unknown>
    | undefined;
}

describe("privacy-guarantee: inherited intensity survives re-deferral and recovery", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(twoAxisConfig());
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("(a) carries heavy across a second deferral and never drains it to the weaker node", async () => {
    await postPresence(h, "mini");
    const first = await postRun(h, original("orig-a", "agent_inbox", "issue-a", "heavy"));
    expect(first.status).toBe(202);
    expect(((await first.json()) as { action: string }).action).toBe("defer");
    closeWoken(h, "orig-a");

    // A hintless re-drive inherits heavy and is deferred a second time. The new
    // hold must persist the inherited intensity separately from its body.
    const second = await postRun(h, original("wake-a2", "agent_inbox", "issue-a"));
    expect(second.status).toBe(202);
    expect(((await second.json()) as { action: string }).action).toBe("defer");

    const held = row(h, "deferred", "wake-a2");
    expect(held?.inherited_intensity).toBe("heavy");
    // The stored body is unchanged: the intensity was never injected into it.
    const payload = JSON.parse(held?.payload_json as string) as { intensity?: unknown };
    expect(payload.intensity).toBeUndefined();

    // Drain while only the medium node is up: the heavy inheritance keeps it held
    // with no attempt burned and no wake sent.
    await h.handle.presence.drain();
    expect(h.paperclip.wakes).toHaveLength(0);
    expect(h.net.toLocal()).toHaveLength(0);
    expect(h.net.toCloud()).toHaveLength(0);

    // The studio returns: the hold drains, Paperclip re-drives, the studio takes it.
    await postPresence(h, "mbp");
    expect(h.paperclip.wakes).toHaveLength(1);
    const again = await postRun(h, original("wake-a3", "agent_inbox", "issue-a"));
    expect(again.status).toBe(200);
    expect(h.net.toLocal()).toHaveLength(1);
    expect(h.net.toLocal()[0]?.url).toBe(MBP_RUNNER);
    expect(h.net.toLocal().some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(b) an interrupted run recovers at heavy, never below", async () => {
    await postPresence(h, "mini");
    const first = await postRun(h, original("orig-b", "agent_inbox", "issue-b", "heavy"));
    expect(first.status).toBe(202);
    closeWoken(h, "orig-b");
    await postPresence(h, "mbp");

    // Hintless re-drive while the studio is up: inherits heavy and runs on mbp.
    const dispatched = await postRun(h, original("wake-b2", "agent_inbox", "issue-b"));
    expect(dispatched.status).toBe(200);
    expect(h.net.toLocal()).toHaveLength(1);
    expect(h.net.toLocal()[0]?.url).toBe(MBP_RUNNER);
    expect(row(h, "runs", "wake-b2")?.inherited_intensity).toBe("heavy");

    // The studio drops while the medium laptop stays up: the run is interrupted
    // and recovery must re-defer at heavy, never place it on the weaker node.
    h.db
      .prepare(
        `UPDATE runs SET status = 'interrupted', finished_at = ?, recovered_at = NULL,
           interrupted_reason = 'node_offline'
         WHERE run_id = ?`,
      )
      .run(h.clock.now.toISOString(), "wake-b2");
    await h.handle.presence.recoverInterrupted();
    const red = row(h, "deferred", "wake-b2:redecide");
    expect(red?.status).toBe("pending");
    expect(red?.inherited_intensity).toBe("heavy");
    expect(h.net.toLocal()).toHaveLength(1);
    expect(h.net.toLocal().some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });

  it("(c) presence-only mode writes no inherited_intensity and keeps its behaviour", async () => {
    h.close();
    h = harness(config());
    await postPresence(h, "mini");
    const body = original("orig-e", "agent_inbox", "issue-e", "heavy");
    const res = await postRun(h, body);
    expect(res.status).toBe(200);

    // Presence-only ignores intensity for placement: the available local node runs it.
    expect(h.net.toLocal()).toHaveLength(1);
    expect(h.net.toLocal()[0]?.url).toBe(MINI_RUNNER);
    expect(h.net.toCloud()).toHaveLength(0);

    // No row ever carries an inherited intensity, and the stored body is untouched.
    const deferredRows = h.db.prepare(`SELECT inherited_intensity FROM deferred`).all() as Array<{
      inherited_intensity: string | null;
    }>;
    for (const r of deferredRows) expect(r.inherited_intensity).toBeNull();
    const runRows = h.db.prepare(`SELECT inherited_intensity FROM runs`).all() as Array<{
      inherited_intensity: string | null;
    }>;
    expect(runRows.length).toBeGreaterThan(0);
    for (const r of runRows) expect(r.inherited_intensity).toBeNull();

    const stored = JSON.parse((row(h, "runs", "orig-e")?.payload_json as string) ?? "{}");
    expect(stored).toEqual(body);
  });
});
