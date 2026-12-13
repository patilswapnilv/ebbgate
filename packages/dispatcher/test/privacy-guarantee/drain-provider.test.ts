/**
 * Provider-held private tasks must not burn drain attempts while still unplaceable.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoPrivateLeak,
  config,
  type Harness,
  harness,
  postPresence,
  postRun,
  runPayload,
} from "./harness.js";

describe("privacy-guarantee: drain does not burn provider-held attempts", () => {
  let h: Harness;

  beforeEach(() => {
    h = harness(
      config({
        providers: {
          anthropic: { kind: "anthropic", apiKey: "sk-ant-drain-test-0123456789" },
        },
        queue: { maxAttempts: 3, retryBaseSeconds: 1, retryMaxSeconds: 1, leaseSeconds: 60 },
      }),
    );
  });

  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("keeps attempts at 0 across available-node drains when only hosted providers exist", async () => {
    await postPresence(h, "mini");
    const res = await postRun(h, runPayload("drain-priv-1", "agent_inbox"));
    expect(res.status).toBe(202);

    // Several presence ticks / drains while the node stays available.
    for (let i = 0; i < 5; i++) {
      await h.handle.tick();
      h.clock.now = new Date(h.clock.now.getTime() + 5_000);
    }

    const row = h.db
      .prepare(`SELECT status, attempts, last_error FROM deferred WHERE run_id = ?`)
      .get("drain-priv-1") as { status: string; attempts: number; last_error: string | null };
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(h.net.toCloud()).toHaveLength(0);
    expect(h.paperclip.wakes).toHaveLength(0);
  });

  it("does not dead-letter CLI replay rows while hosted-only", async () => {
    await postPresence(h, "mini");
    // CLI-origin private task (resume_via=replay) with only Anthropic configured.
    const res = await postRun(
      h,
      runPayload("drain-cli-1", "agent_inbox", { wakeReason: "ebbgate_cli" }),
    );
    expect(res.status).toBe(202);

    for (let i = 0; i < 5; i++) {
      await h.handle.tick();
      h.clock.now = new Date(h.clock.now.getTime() + 5_000);
    }

    const row = h.db
      .prepare(`SELECT status, attempts, resume_via FROM deferred WHERE run_id = ?`)
      .get("drain-cli-1") as { status: string; attempts: number; resume_via: string };
    expect(row.resume_via).toBe("replay");
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(h.net.toCloud()).toHaveLength(0);
    expect(h.net.toLocal()).toHaveLength(0);
  });
});
