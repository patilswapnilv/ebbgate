import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";
import { parseRun } from "../src/paperclip/parse.js";
import { SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";

/** A redacted real wake body from Paperclip 2026.1207.0 (see its _comment). */
const realWake = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../fixtures/paperclip/http-adapter-run.json", import.meta.url)),
    "utf8",
  ),
) as Record<string, unknown> & { runId: string; agentId: string; context: Record<string, unknown> };

describe("real Paperclip http adapter body (2026.1207.0)", () => {
  it("is a real capture, not the old assumed shape", () => {
    expect(realWake._paperclipVersion).toBe("2026.1207.0");
    expect(realWake.context.taskId).toBe(realWake.context.issueId);
    // Real wakes carry neither; /run fetches labels when match.label rules exist (N4).
    expect(realWake.context).not.toHaveProperty("companyId");
    expect(realWake.context).not.toHaveProperty("labels");
    expect(JSON.stringify(realWake)).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
  });

  it("parses into a task context for the issue", () => {
    expect(parseRun(realWake, new Headers())).toEqual({
      runId: realWake.runId,
      agentId: realWake.agentId,
      companyId: "",
      issueId: realWake.context.taskId,
      wakeReason: "issue_disposition_repair",
      retryReason: "issue_disposition_repair",
      source: "issue.deliberate_wait_disposition_repair",
      retryOfRunId: realWake.context.retryOfRunId,
      dispositionRepairAttempt: 1,
      dispositionRepairMaxAttempts: 2,
      labels: [],
    });
  });

  describe("through /run", () => {
    let db: Db;
    beforeEach(() => {
      db = openDb(":memory:");
    });
    afterEach(() => db.close());

    it("defers it as private (unknown agent) while the node is offline, for the right issue", async () => {
      const { app } = createApp({
        config: testConfig({
          localRunner: "http://127.0.0.1:1",
          cloudRunner: "http://127.0.0.1:2",
        }),
        db,
        paperclip: createFakePaperclip(),
        logger: createLogger("silent"),
        notifier: { notify: async () => {} },
      });
      const res = await app.request("/run", {
        method: "POST",
        headers: {
          authorization: `Bearer ${SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(realWake),
      });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({
        action: "defer",
        wake: { class: "issue_disposition_repair", attempt: 1, maxAttempts: 2 },
      });
      expect(
        db.prepare("SELECT issue_id, tier FROM deferred WHERE run_id = ?").get(realWake.runId),
      ).toEqual({ issue_id: realWake.context.taskId, tier: "private" });
    });
  });
});
