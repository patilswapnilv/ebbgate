/**
 * Privacy guarantee for `ebbgate try`: the playground's local/cloud runners must
 * never receive a private-tier (or unknown-agent) task on the cloud echo.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startTry, type TryHandle } from "../../src/try-scenario.js";
import { AGENTS, UNKNOWN_AGENTS } from "./harness.js";

describe("privacy guarantee: ebbgate try playground", () => {
  let handle: TryHandle | undefined;
  let stateDir: string;

  afterEach(async () => {
    if (handle) {
      await handle.shutdown();
      handle = undefined;
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("private and unknown agents never reach the cloud echo runner", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-priv-"));
    handle = await startTry({
      stateDir,
      write: () => {},
      forceEcho: true,
      presenceIntervalMs: 50,
    });
    await handle.waitUntilAvailable();
    const secret = readFileSync(handle.envPath, "utf8").match(
      /^EG_PAPERCLIP_SECRET=(.+)$/m,
    )?.[1] as string;

    const privateIds = [
      ...Object.entries(AGENTS)
        .filter(([, tier]) => tier === "private")
        .map(([id]) => id),
      ...UNKNOWN_AGENTS.slice(0, 6),
    ];

    for (let i = 0; i < privateIds.length; i++) {
      const agentId = privateIds[i] as string;
      const res = await fetch(`${handle.dispatcherUrl}/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          prompt: `priv-${i}`,
          agentId,
          runId: `try-priv-${i}`,
          context: {
            taskId: `ISS-try-priv-${i}`,
            companyId: "demo-company",
            wakeReason: "issue_assigned",
            labels: [],
          },
          connectionInstructions: null,
        }),
      });
      // Available local node → 200 local; never 202 defer for these.
      expect(res.status, agentId).toBe(200);
      await res.arrayBuffer();
    }

    expect(handle.privateToCloud).toBe(0);
    expect(handle.cloudHits).toBe(0);
    expect(handle.localHits).toBe(privateIds.length);
  });
});
