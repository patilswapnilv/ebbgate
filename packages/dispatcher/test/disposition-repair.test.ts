import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";
import { parseRun } from "../src/paperclip/parse.js";
import { listAudit } from "../src/services/audit.js";
import {
  countDeferredByStatus,
  getDeferredByRunId,
  persistDeferred,
} from "../src/services/queue.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip, type FakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

const silent = createLogger("silent");

const realRepair = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../fixtures/paperclip/http-adapter-run.json", import.meta.url)),
    "utf8",
  ),
) as Record<string, unknown> & {
  runId: string;
  agentId: string;
  context: Record<string, unknown>;
};

const delayedRepair = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../../../fixtures/paperclip/http-adapter-run-scheduled-retry.json", import.meta.url),
    ),
    "utf8",
  ),
) as Record<string, unknown> & {
  runId: string;
  agentId: string;
  context: Record<string, unknown>;
};

function repairPayload(overrides: {
  runId: string;
  agentId?: string;
  issueId: string;
  attempt?: number;
  wakeReason?: string;
  scheduledRetryReason?: string;
}): Record<string, unknown> {
  return {
    runId: overrides.runId,
    agentId: overrides.agentId ?? "agent_inbox",
    context: {
      taskId: overrides.issueId,
      issueId: overrides.issueId,
      wakeReason: overrides.wakeReason ?? "issue_disposition_repair",
      retryReason: "issue_disposition_repair",
      source: "issue.deliberate_wait_disposition_repair",
      dispositionRepairAttempt: overrides.attempt ?? 1,
      dispositionRepairMaxAttempts: 2,
      retryOfRunId: "run-original",
      ...(overrides.scheduledRetryReason
        ? { scheduledRetryReason: overrides.scheduledRetryReason }
        : {}),
      labels: [],
    },
    connectionInstructions: null,
  };
}

describe("Paperclip post-202 disposition_repair / scheduled_retry wakes (N5)", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;
  let pc: FakePaperclip;
  let clock: { now: Date };
  let logs: Array<{ level: string; msg: string; obj: Record<string, unknown> }>;

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
    pc = createFakePaperclip();
    clock = { now: new Date("2026-12-09T12:00:00.000Z") };
    logs = [];
  });

  afterEach(async () => {
    db.close();
    await local.close();
    await cloud.close();
  });

  function build(opts: { withLogCapture?: boolean } = {}) {
    const logger = opts.withLogCapture
      ? {
          ...silent,
          info: (obj: Record<string, unknown>, msg: string) => {
            logs.push({ level: "info", msg, obj });
          },
          warn: (obj: Record<string, unknown>, msg: string) => {
            logs.push({ level: "warn", msg, obj });
          },
          error: (obj: Record<string, unknown>, msg: string) => {
            logs.push({ level: "error", msg, obj });
          },
        }
      : silent;
    return createApp({
      config: testConfig({ localRunner: local.url, cloudRunner: cloud.url }),
      db,
      paperclip: pc,
      logger: logger as ReturnType<typeof createLogger>,
      notifier: { notify: async () => {} },
      now: () => clock.now,
    });
  }

  type App = ReturnType<typeof build>["app"];

  const auth = { authorization: `Bearer ${SECRET}` };
  const postRun = (app: App, payload: Record<string, unknown>) =>
    app.request("/run", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  const macOnline = (app: App) =>
    app.request("/presence", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ...presenceBody(), sentAt: clock.now.toISOString() }),
    });

  describe("fixtures", () => {
    it("parses the delayed scheduled_retry-shaped repair fixture", () => {
      expect(parseRun(delayedRepair, new Headers())).toMatchObject({
        runId: delayedRepair.runId,
        issueId: delayedRepair.context.taskId,
        wakeReason: "issue_disposition_repair",
        scheduledRetryReason: "issue_disposition_repair",
        dispositionRepairAttempt: 2,
        dispositionRepairMaxAttempts: 2,
      });
    });
  });

  describe("away / deferred", () => {
    it("links a disposition_repair wake to the held issue without a second row or comment", async () => {
      const { app } = build({ withLogCapture: true });
      const first = await postRun(
        app,
        runPayload({ runId: "run-orig", agentId: "agent_inbox", issueId: "issue-held" }),
      );
      expect(first.status).toBe(202);
      expect(pc.comments).toHaveLength(1);
      const fetchesAfterFirst = pc.labelFetches.length;

      const repair = await postRun(
        app,
        repairPayload({ runId: "run-repair-1", issueId: "issue-held", attempt: 1 }),
      );
      expect(repair.status).toBe(202);
      const body = (await repair.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        status: "accepted",
        action: "defer",
        duplicate: true,
        wake: {
          class: "issue_disposition_repair",
          attempt: 1,
          maxAttempts: 2,
          coveringRunId: "run-orig",
          retryOfRunId: "run-original",
        },
      });
      expect(countDeferredByStatus(db)).toMatchObject({ pending: 1, waking: 0 });
      expect(getDeferredByRunId(db, "run-repair-1")?.run_id).toBe("run-orig");
      expect(pc.comments).toHaveLength(1);
      // Recovery-while-held skips N4 label fetch (no storm of Paperclip GETs).
      expect(pc.labelFetches).toHaveLength(fetchesAfterFirst);
      expect(local.hits).toHaveLength(0);
      expect(cloud.hits).toHaveLength(0);

      const ackLogs = logs.filter((l) => l.msg.includes("recovery wake while held"));
      expect(ackLogs).toHaveLength(1);
      expect(ackLogs[0]?.level).toBe("info");
      expect(JSON.stringify(logs)).not.toMatch(/eyJ|bearerToken|dispositionRepairInstruction/i);

      const audits = listAudit(db, { taskId: "run-orig" });
      expect(audits.some((a) => a.code === "HELD_PRIVATE_MAC_OFFLINE")).toBe(true);
      expect(
        db
          .prepare(`SELECT reason FROM decisions WHERE reason LIKE '%issue_disposition_repair%'`)
          .all(),
      ).toHaveLength(1);
    });

    it("dedupes a delayed scheduled_retry-shaped repair against the same held issue", async () => {
      const { app } = build();
      await postRun(
        app,
        runPayload({
          runId: "run-a",
          agentId: "agent_inbox",
          issueId: delayedRepair.context.taskId as string,
        }),
      );
      const res = await postRun(app, delayedRepair);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({
        duplicate: true,
        wake: {
          class: "issue_disposition_repair",
          attempt: 2,
          coveringRunId: "run-a",
        },
      });
      expect(countDeferredByStatus(db).pending).toBe(1);
      expect(cloud.hits).toHaveLength(0);
    });

    it("dedupes an explicit scheduled_retry wakeReason without storming", async () => {
      const { app } = build();
      await postRun(
        app,
        runPayload({ runId: "run-b", agentId: "agent_inbox", issueId: "issue-retry" }),
      );
      // Literal wakeReason only — no disposition_repair signals (TODO(verify-paperclip)).
      const res = await postRun(app, {
        runId: "run-sched",
        agentId: "agent_inbox",
        context: {
          taskId: "issue-retry",
          wakeReason: "scheduled_retry",
          labels: [],
        },
      });
      const body = (await res.json()) as { wake?: { class?: string }; duplicate?: boolean };
      expect(res.status).toBe(202);
      expect(body.duplicate).toBe(true);
      expect(body.wake?.class).toBe("scheduled_retry");
      expect(countDeferredByStatus(db).pending).toBe(1);
    });

    it("never cloud-routes a private disposition_repair while away (fail closed)", async () => {
      const { app } = build();
      await postRun(
        app,
        runPayload({ runId: "run-priv", agentId: "agent_inbox", issueId: "issue-priv" }),
      );
      for (let i = 0; i < 5; i++) {
        const res = await postRun(
          app,
          repairPayload({ runId: `run-repair-${i}`, issueId: "issue-priv", attempt: i + 1 }),
        );
        expect(res.status).toBe(202);
      }
      expect(cloud.hits).toHaveLength(0);
      expect(local.hits).toHaveLength(0);
      expect(countDeferredByStatus(db).pending).toBe(1);
      expect(pc.comments).toHaveLength(1);
    });

    it("first disposition_repair for an unknown offline agent defers as private with wake meta", async () => {
      const { app } = build();
      // Real fixture uses an unknown agent id → private.
      const res = await postRun(app, realRepair);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({
        action: "defer",
        wake: { class: "issue_disposition_repair", attempt: 1, maxAttempts: 2 },
      });
      expect(
        db.prepare("SELECT tier FROM deferred WHERE run_id = ?").get(realRepair.runId),
      ).toEqual({ tier: "private" });
      expect(cloud.hits).toHaveLength(0);
    });
  });

  describe("online / dispatch", () => {
    it("dispatches a disposition_repair cleanly when the Mac is back", async () => {
      const { app } = build();
      await macOnline(app);
      const res = await postRun(
        app,
        repairPayload({ runId: "run-online-repair", issueId: "issue-online", attempt: 1 }),
      );
      expect(res.status).toBe(200);
      expect(local.hits).toHaveLength(1);
      expect(cloud.hits).toHaveLength(0);
      expect(countDeferredByStatus(db).pending).toBe(0);
    });

    it("supersedes a held deferral and dispatches when a repair arrives while a node is available", async () => {
      const { app } = build({ withLogCapture: true });
      // Node available first, then a still-pending deferral (race: drain not yet claimed).
      await macOnline(app);
      persistDeferred(db, {
        runId: "run-held",
        issueId: "issue-race",
        agentId: "agent_inbox",
        companyId: "company-test",
        tier: "private",
        reason: "held before repair",
        payload: {},
        createdAt: clock.now.toISOString(),
      });
      expect(getDeferredByRunId(db, "run-held")?.status).toBe("pending");

      const repair = await postRun(
        app,
        repairPayload({ runId: "run-repair-online", issueId: "issue-race", attempt: 1 }),
      );
      expect(repair.status).toBe(200);
      expect(local.hits).toHaveLength(1);
      expect(cloud.hits).toHaveLength(0);
      expect(getDeferredByRunId(db, "run-held")?.status).toBe("done");
      expect(getDeferredByRunId(db, "run-held")?.terminal_reason).toContain(
        "issue_disposition_repair",
      );
      expect(logs.some((l) => l.msg.includes("superseding held deferral"))).toBe(true);
    });

    it("never sends a private repair to the cloud when online", async () => {
      const { app } = build();
      await macOnline(app);
      const res = await postRun(
        app,
        repairPayload({ runId: "run-priv-online", agentId: "agent_inbox", issueId: "issue-p" }),
      );
      expect(res.status).toBe(200);
      expect(local.hits).toHaveLength(1);
      expect(cloud.hits).toHaveLength(0);
    });
  });

  describe("duplicate wakes", () => {
    it("re-submit of the same repair run id while held stays 202 duplicate", async () => {
      const { app } = build();
      await postRun(
        app,
        runPayload({ runId: "run-c", agentId: "agent_inbox", issueId: "issue-dup" }),
      );
      const payload = repairPayload({ runId: "run-r", issueId: "issue-dup" });
      expect((await postRun(app, payload)).status).toBe(202);
      const again = await postRun(app, payload);
      expect(again.status).toBe(202);
      expect(await again.json()).toMatchObject({
        duplicate: true,
        wake: { class: "issue_disposition_repair", coveringRunId: "run-c" },
      });
      expect(countDeferredByStatus(db).pending).toBe(1);
    });
  });
});
