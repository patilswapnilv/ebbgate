/**
 * Privacy guarantee, degraded mode: the dispatcher runs without a Paperclip API
 * key (B3, #20). Deferrals must still be persisted before the response
 * (invariant 3), private work must still never reach the cloud (invariants 1, 2),
 * and nothing may be sent to Paperclip until a key is configured. The real HTTP
 * Paperclip client is used, so the network tap shows what actually left.
 */
import { type EbbgateConfig, parseConfig } from "@ebbgate/core";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpPaperclipClient, NO_API_KEY_REASON } from "../../src/paperclip/client.js";
import {
  AGENTS,
  assertNoPrivateLeak,
  type Harness,
  harness,
  postPresence,
  postRun,
  rawConfig,
  runPayload,
  UNKNOWN_AGENTS,
} from "./harness.js";

const PAPERCLIP_URL = "http://paperclip.invalid:3100";
const PAPERCLIP_KEY = "pc-key-added-later-0123456789";

function noKeyConfig(): EbbgateConfig {
  const raw = rawConfig();
  const { apiKey: _drop, ...paperclip } = raw.paperclip as Record<string, unknown>;
  return parseConfig({ ...raw, paperclip });
}

function noKeyHarness(): Harness {
  const cfg = noKeyConfig();
  return harness(cfg, {
    client: (fetchFn) =>
      createHttpPaperclipClient({ apiUrl: cfg.paperclip.apiUrl, fetch: fetchFn }),
  });
}

const toPaperclip = (h: Harness) => h.net.sent.filter((s) => s.url.startsWith(PAPERCLIP_URL));

interface Row {
  run_id: string;
  status: string;
  attempts: number;
  last_error: string | null;
  annotation_pending: string | null;
}
const rows = (h: Harness) =>
  h.db
    .prepare(
      `SELECT run_id, status, attempts, last_error, annotation_pending FROM deferred ORDER BY id`,
    )
    .all() as Row[];

describe("privacy guarantee: no Paperclip API key (degraded mode)", () => {
  let h: Harness;
  afterEach(() => {
    assertNoPrivateLeak(h);
    h.close();
  });

  it("loads the config without a key; the client is unavailable and sends nothing", async () => {
    h = noKeyHarness();
    expect(h.cfg.paperclip.apiKey).toBeUndefined();
    const client = createHttpPaperclipClient({ apiUrl: PAPERCLIP_URL, fetch: h.net.fn });
    expect(client.unavailable).toBe(NO_API_KEY_REASON);
    await expect(client.wakeAgent({ agentId: "a", reason: "r" })).rejects.toThrow(/skipped/);
    await expect(client.commentOnIssue("i", "b")).rejects.toThrow(/skipped/);
    await expect(client.addLabel("i", "l")).rejects.toThrow(/skipped/);
    await expect(client.getIssueLabels("i")).rejects.toThrow(/skipped/);
    expect(h.net.sent).toEqual([]);
  });

  it("persists the deferral before acking, skips annotations and wakes with a reason, and catches up once a key exists", async () => {
    h = noKeyHarness();

    // Offline: a private and an unknown agent are held; nothing goes to Paperclip.
    for (const [runId, agentId] of [
      ["r-private", "agent_inbox"],
      ["r-unknown", "agent_unlisted"],
    ] as const) {
      const res = await postRun(h, runPayload(runId, agentId));
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ status: "accepted", action: "defer" });
    }
    expect(rows(h)).toEqual([
      expect.objectContaining({
        run_id: "r-private",
        status: "pending",
        attempts: 0,
        last_error: expect.stringContaining(NO_API_KEY_REASON),
        annotation_pending: expect.stringContaining("deferred until a local node"),
      }),
      expect.objectContaining({ run_id: "r-unknown", status: "pending", attempts: 0 }),
    ]);

    // A node returns: the drain runs but skips the wakes without spending attempts.
    expect((await postPresence(h, "mini")).status).toBeLessThan(300);
    await h.handle.presence.drain();
    await h.handle.tick();
    expect(rows(h).map((r) => [r.status, r.attempts])).toEqual([
      ["pending", 0],
      ["pending", 0],
    ]);
    expect(rows(h)[0]?.last_error).toContain(NO_API_KEY_REASON);
    expect(toPaperclip(h)).toEqual([]);

    // Restart with a key: the owed comments are posted once, then the drain wakes each issue once.
    const withKey = parseConfig({
      ...rawConfig(),
      paperclip: { ...(rawConfig().paperclip as object), apiKey: PAPERCLIP_KEY },
    });
    h.restart(
      withKey,
      createHttpPaperclipClient({ apiUrl: PAPERCLIP_URL, apiKey: PAPERCLIP_KEY, fetch: h.net.fn }),
    );
    await h.handle.presence.reconcileAfterRestart();
    await h.handle.presence.retrySkippedAnnotations();
    const comments = toPaperclip(h).filter((s) => s.url.endsWith("/comments"));
    expect(comments.map((s) => s.url).sort()).toEqual([
      `${PAPERCLIP_URL}/api/issues/issue-r-private/comments`,
      `${PAPERCLIP_URL}/api/issues/issue-r-unknown/comments`,
    ]);
    expect(comments[0]?.headers.authorization).toBe(`Bearer ${PAPERCLIP_KEY}`);
    expect(rows(h).every((r) => r.annotation_pending === null && r.last_error === null)).toBe(true);

    await h.handle.tick();
    const wakes = toPaperclip(h).filter((s) => s.url.endsWith("/wakeup"));
    expect(wakes.map((s) => s.url).sort()).toEqual([
      `${PAPERCLIP_URL}/api/agents/agent_inbox/wakeup`,
      `${PAPERCLIP_URL}/api/agents/agent_unlisted/wakeup`,
    ]);
    expect(rows(h).map((r) => r.status)).toEqual(["done", "done"]);

    // A second restart owes nothing: no comment is posted twice.
    h.restart(
      withKey,
      createHttpPaperclipClient({ apiUrl: PAPERCLIP_URL, apiKey: PAPERCLIP_KEY, fetch: h.net.fn }),
    );
    await h.handle.presence.reconcileAfterRestart();
    await h.handle.presence.retrySkippedAnnotations();
    expect(toPaperclip(h).filter((s) => s.url.endsWith("/comments"))).toHaveLength(2);
  });

  it("re-defers a private run interrupted on a dropped node, still without calling Paperclip", async () => {
    h = noKeyHarness();
    await postPresence(h, "mini");
    h.net.hold();
    const pending = postRun(h, runPayload("r-drop", "agent_finance"));
    await new Promise((r) => setTimeout(r, 20));
    h.clock.now = new Date(h.clock.now.getTime() + 120_000);
    await h.handle.tick();
    h.net.release();
    await pending;
    await h.handle.presence.recoverInterrupted();
    expect(rows(h)).toEqual([
      expect.objectContaining({
        run_id: "r-drop:redecide",
        status: "pending",
        annotation_pending: expect.stringContaining("local node dropped"),
      }),
    ]);
    expect(toPaperclip(h)).toEqual([]);
  });

  it("property: without a key, no request sequence leaks private work or reaches Paperclip, and every defer ack has a row", async () => {
    const agentArb = fc.oneof(
      fc.constantFrom(...Object.keys(AGENTS)),
      fc.constantFrom(...UNKNOWN_AGENTS),
    );
    const stepArb = fc.oneof(
      { weight: 4, arbitrary: agentArb.map((agentId) => ({ kind: "run" as const, agentId })) },
      {
        weight: 2,
        arbitrary: fc
          .record({
            node: fc.constantFrom("mini" as const, "mbp" as const),
            mode: fc.constantFrom("auto", "busy", "available"),
          })
          .map((r) => ({ kind: "presence" as const, ...r })),
      },
      {
        weight: 2,
        arbitrary: fc
          .integer({ min: 0, max: 120_000 })
          .map((ms) => ({ kind: "clock" as const, ms })),
      },
      { weight: 1, arbitrary: fc.constant({ kind: "restart" as const }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 20 }), async (steps) => {
        const p = noKeyHarness();
        try {
          let n = 0;
          for (const step of steps) {
            if (step.kind === "run") {
              const runId = `fz-${n++}`;
              const res = await postRun(p, runPayload(runId, step.agentId));
              const body = (await res.json()) as { action?: string };
              if (res.status === 202 && body.action === "defer") {
                const row = p.db.prepare(`SELECT 1 FROM deferred WHERE run_id = ?`).get(runId);
                expect(row, `defer ack for ${runId} without a persisted row`).toBeDefined();
              }
            } else if (step.kind === "presence") {
              await postPresence(p, step.node, { mode: step.mode });
            } else if (step.kind === "clock") {
              p.clock.now = new Date(p.clock.now.getTime() + step.ms);
              await p.handle.tick();
            } else {
              await p.restart().presence.reconcileAfterRestart();
            }
          }
          assertNoPrivateLeak(p);
          expect(toPaperclip(p)).toEqual([]);
          const attempts = p.db.prepare(`SELECT SUM(attempts) AS n FROM deferred`).get() as {
            n: number | null;
          };
          expect(attempts.n ?? 0).toBe(0);
        } finally {
          p.close();
        }
      }),
      { numRuns: 60 },
    );
    h = noKeyHarness();
  }, 60_000);
});
