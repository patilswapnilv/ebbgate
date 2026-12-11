import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startTry, type TryHandle } from "../src/try-scenario.js";

const FIVE_MIN_MS = 5 * 60 * 1000;

describe("ebbgate try scenario", () => {
  let handle: TryHandle | undefined;
  let stateDir: string;

  afterEach(async () => {
    if (handle) {
      await handle.shutdown();
      handle = undefined;
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("starts dispatcher + mock Paperclip + echo runner + in-process presence with no config", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-"));
    const lines: string[] = [];
    handle = await startTry({
      stateDir,
      write: (l) => lines.push(l),
      forceEcho: true,
      presenceIntervalMs: 50,
    });
    expect(handle.runnerKind).toBe("echo");
    expect(handle.dispatcherUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await fetch(`${handle.dispatcherUrl}/healthz`);
    expect(health.status).toBe(200);

    // Presence is in-process: a private task should route local once the heartbeat lands.
    await handle.waitUntilAvailable();
    const text = lines.join("\n");
    expect(text).toMatch(/ebbgate try/);
    expect(text).toMatch(/Next:/);
    expect(text).toMatch(/ebbgate task add/);
    expect(text).toContain(handle.dispatcherUrl);
    // Secrets never appear in printed output.
    expect(text).not.toMatch(/not-real|Bearer|EG_PAPERCLIP_SECRET=/);
    const envBody = readFileSync(handle.envPath, "utf8");
    expect(envBody).toMatch(/EG_PAPERCLIP_SECRET=/);
    expect(statSync(handle.envPath).mode & 0o777).toBe(0o600);
  });

  it("completes a private task on the local runner in under five minutes", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-"));
    const started = Date.now();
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
    const res = await fetch(`${handle.dispatcherUrl}/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "hello from try",
        agentId: "agent_inbox",
        runId: "run-try-1",
        context: {
          taskId: "ISS-try-1",
          companyId: "demo-company",
          wakeReason: "issue_assigned",
          labels: [],
        },
        connectionInstructions: null,
      }),
      signal: AbortSignal.timeout(FIVE_MIN_MS),
    });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toMatch(/ebbgate-try echo|hello from try/);
    expect(handle.localHits).toBeGreaterThanOrEqual(1);
    expect(handle.privateToCloud).toBe(0);
    expect(Date.now() - started).toBeLessThan(FIVE_MIN_MS);
  });

  it("never sends private work to the cloud runner (property)", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-"));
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

    const privateAgents = ["agent_inbox", "unlisted-agent", "ebbgate-cli", "constructor"];
    for (let i = 0; i < privateAgents.length; i++) {
      const agentId = privateAgents[i] as string;
      const res = await fetch(`${handle.dispatcherUrl}/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          prompt: `private ${i}`,
          agentId,
          runId: `run-priv-${i}`,
          context: {
            taskId: `ISS-priv-${i}`,
            companyId: "demo-company",
            wakeReason: "issue_assigned",
            labels: [],
          },
          connectionInstructions: null,
        }),
      });
      expect(res.status, agentId).toBe(200);
      await res.arrayBuffer();
    }

    // Public/internal can go to cloud; private must never.
    const cloudRes = await fetch(`${handle.dispatcherUrl}/run`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prompt: "public research",
        agentId: "agent_research",
        runId: "run-pub-1",
        context: {
          taskId: "ISS-pub-1",
          companyId: "demo-company",
          wakeReason: "issue_assigned",
          labels: [],
        },
        connectionInstructions: null,
      }),
    });
    expect(cloudRes.status).toBe(200);
    await cloudRes.arrayBuffer();

    expect(handle.privateToCloud).toBe(0);
    expect(handle.cloudHits).toBeGreaterThanOrEqual(1);
    expect(handle.localHits).toBeGreaterThanOrEqual(privateAgents.length);
  });
});
