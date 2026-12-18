/**
 * I8 / mutant 9: interrupted-run recovery resolves intensity/role/models from
 * config, never from the stored payload. A payload `intensity` hint that would
 * lower the configured intensity must not move a heavy private task onto a
 * weaker node.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MBP_RUNNER, MINI_RUNNER, twoAxisConfig } from "../helpers/two-axis.js";
import { assertNoPrivateLeak, type Harness, harness, postPresence, T0 } from "./harness.js";

describe("privacy-guarantee: recovery resolves capability from config", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(
      twoAxisConfig({
        agents: {
          agent_inbox: { tier: "private", intensity: "medium", models: { local: "qwen2.5:14b" } },
          // Heavy, but the pinned model also fits the medium laptop — only the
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
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("ignores a lowering payload intensity hint and re-places on the capable node", async () => {
    // Both nodes available; the laptop is preferred.
    await postPresence(h, "mini");
    await postPresence(h, "mbp");

    // An interrupted local run on the laptop, whose stored payload carries a
    // lowering `intensity: "light"` hint (a Paperclip body would too). A
    // dispatcher restart does not force the node offline, so the preferred
    // laptop stays available — only config intensity keeps the task off it.
    h.db
      .prepare(
        `INSERT INTO runs
           (run_id, issue_id, agent_id, company_id, target, node_id, status, started_at,
            payload_json, origin, interrupted_reason)
         VALUES (?, NULL, ?, ?, 'local', 'mini', 'interrupted', ?, ?, 'ingress', 'dispatcher_restart')`,
      )
      .run(
        "rec-1",
        "agent_finance",
        "company-test",
        T0.toISOString(),
        JSON.stringify({
          runId: "rec-1",
          agentId: "agent_finance",
          intensity: "light",
          context: {
            taskId: null,
            companyId: "company-test",
            wakeReason: "issue_assigned",
            labels: [],
          },
        }),
      );

    await h.handle.presence.recoverInterrupted();

    // Config says heavy: the capable node is the studio, not the preferred laptop.
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    expect(local[0]?.url).toBe(MBP_RUNNER);
    expect(local.some((s) => s.url === MINI_RUNNER)).toBe(false);
    expect(h.net.toCloud()).toHaveLength(0);
  });
});
