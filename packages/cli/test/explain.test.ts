import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@ebbgate/core";
import { createApp, openDb } from "@ebbgate/dispatcher";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXPLAIN_EXIT, runDecisions, runStatusCommand, runWhy } from "../src/explain.js";

const SECRET = "shared-secret-0123456789abcdef";

function config() {
  return parseConfig({
    server: { port: 8790, publicUrl: "http://127.0.0.1:8790" },
    nodes: {
      mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" },
    },
    cloud: { runner: "http://127.0.0.1:2/run" },
    paperclip: { apiUrl: "http://127.0.0.1:3100", apiKey: "pc-test-key", sharedSecret: SECRET },
    agents: { agent_inbox: { tier: "private" }, agent_ops: { tier: "internal" } },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { default: { available: "cloud", busy: "cloud", offline: "defer" } },
    ],
  });
}

describe("ebbgate status / why / decisions against the real dispatcher", () => {
  let db: ReturnType<typeof openDb>;
  let handle: ReturnType<typeof createApp>;
  let out: string[];
  let err: string[];
  const now = new Date("2026-11-23T10:05:00.000Z");

  const fetchViaApp: typeof fetch = async (input, init) =>
    handle.app.fetch(new Request(String(input), init));
  const env = { EG_PAPERCLIP_SECRET: SECRET, EBBGATE_DISPATCHER_URL: "http://dispatcher.test" };
  const deps = (
    extraEnv: Record<string, string | undefined> = {},
    extra: { cwd?: string } = {},
  ) => ({
    env: { ...env, ...extraEnv },
    fetch: fetchViaApp,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    now: () => now,
    localStatus: async () => "LOCAL-ONLY STATUS",
    ...extra,
  });

  async function deferPrivate(runId: string) {
    const res = await handle.app.request("/run", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({
        runId,
        agentId: "agent_inbox",
        context: { taskId: `issue-${runId}`, companyId: "co", labels: [] },
      }),
    });
    expect(res.status).toBe(202);
  }

  beforeEach(() => {
    out = [];
    err = [];
    db = openDb(":memory:");
    handle = createApp({
      config: config(),
      db,
      paperclip: {
        parseRun: (body: unknown) => {
          const b = body as { runId: string; agentId: string; context: { taskId: string } };
          return {
            runId: b.runId,
            agentId: b.agentId,
            companyId: "co",
            issueId: b.context.taskId,
            labels: [],
          };
        },
        commentOnIssue: async () => {},
        addLabel: async () => {},
        wakeAgent: async () => {},
        // biome-ignore lint/suspicious/noExplicitAny: minimal fake for the client interface
      } as any,
      now: () => new Date("2026-11-23T10:00:00.000Z"),
      demo: false,
    });
  });

  afterEach(() => db.close());

  it("status shows presence, queue counts and why each task waits", async () => {
    await deferPrivate("run-1");
    expect(await runStatusCommand([], deps())).toBe(EXPLAIN_EXIT.ok);
    const text = out.join("\n");
    expect(text).toContain("presence: ○ offline");
    expect(text).toContain("queue: 1 held (1 pending, 0 waking)");
    expect(text).toContain("run-1");
    expect(text).toContain("5m");
    expect(text).toContain(
      "HELD_PRIVATE_MAC_OFFLINE: held because it's private and your Mac is offline",
    );
    expect(text).toContain("top reason: HELD_PRIVATE_MAC_OFFLINE (1)");
  });

  it("status --json prints the dispatcher's answer", async () => {
    await deferPrivate("run-1");
    expect(await runStatusCommand(["--json"], deps())).toBe(EXPLAIN_EXIT.ok);
    const body = JSON.parse(out.join("\n"));
    expect(body.queue.held).toBe(1);
    expect(body.waiting[0].code).toBe("HELD_PRIVATE_MAC_OFFLINE");
  });

  it("status without a dispatcher secret falls back to the node-local view", async () => {
    expect(await runStatusCommand([], deps({ EG_PAPERCLIP_SECRET: undefined }))).toBe(0);
    expect(out).toEqual(["LOCAL-ONLY STATUS"]);
    expect(await runStatusCommand(["--json"], deps({ EG_PAPERCLIP_SECRET: undefined }))).toBe(2);
    expect(err.at(-1)).toMatch(/no EG_PAPERCLIP_SECRET/);
  });

  it("why explains a waiting task; unknown tasks exit 1", async () => {
    await deferPrivate("run-1");
    expect(await runWhy(["run-1"], deps())).toBe(EXPLAIN_EXIT.ok);
    expect(out[0]).toContain(
      "run-1: waiting for 5m, HELD_PRIVATE_MAC_OFFLINE: held because it's private and your Mac is offline",
    );
    expect(out[0]).toContain("history (newest first)");

    out = [];
    expect(await runWhy(["run-1", "--json"], deps())).toBe(EXPLAIN_EXIT.ok);
    const body = JSON.parse(out.join("\n"));
    expect(body.taskId).toBe("run-1");
    expect(body.decisions[0]).toMatchObject({ code: "HELD_PRIVATE_MAC_OFFLINE", target: "queue" });

    out = [];
    expect(await runWhy(["nope"], deps())).toBe(EXPLAIN_EXIT.notFound);
    expect(out[0]).toContain("no decisions recorded");
  });

  it("why and decisions fail closed on usage and transport errors", async () => {
    expect(await runWhy([], deps())).toBe(EXPLAIN_EXIT.error);
    expect(await runWhy(["a b"], deps())).toBe(EXPLAIN_EXIT.error);
    expect(await runWhy(["x", "--bogus"], deps())).toBe(EXPLAIN_EXIT.error);
    expect(await runDecisions(["--kind"], deps())).toBe(EXPLAIN_EXIT.error);
    expect(await runDecisions(["--kind", "other"], deps())).toBe(EXPLAIN_EXIT.error);
    expect(err.at(-1)).toContain("HTTP 400");
    expect(await runWhy(["x"], deps({ EG_PAPERCLIP_SECRET: "wrong-secret-0123456789" }))).toBe(
      EXPLAIN_EXIT.error,
    );
    expect(err.at(-1)).toContain("HTTP 401");
    const unreachable = {
      ...deps(),
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    };
    expect(await runDecisions([], unreachable)).toBe(EXPLAIN_EXIT.error);
    expect(err.at(-1)).toContain("dispatcher unreachable");
  });

  it("decisions lists the audit log with filters", async () => {
    await deferPrivate("run-1");
    await deferPrivate("run-2");
    expect(await runDecisions(["--limit", "1"], deps())).toBe(EXPLAIN_EXIT.ok);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("run-2");
    expect(out[0]).toContain("defer -> queue");

    out = [];
    expect(await runDecisions(["--task=run-1", "--json"], deps())).toBe(EXPLAIN_EXIT.ok);
    const list = JSON.parse(out.join("\n"));
    expect(list).toHaveLength(1);
    expect(list[0].taskId).toBe("run-1");

    out = [];
    expect(await runDecisions(["--kind", "admission"], deps())).toBe(EXPLAIN_EXIT.ok);
    expect(out).toEqual(["no decisions recorded"]);
  });

  it("the secret can come from a file", async () => {
    await deferPrivate("run-1");
    const code = await runWhy(["run-1", "--secret-file", "/s"], {
      ...deps({ EG_PAPERCLIP_SECRET: undefined }),
      readFile: () => `${SECRET}\n`,
    });
    expect(code).toBe(EXPLAIN_EXIT.ok);
  });

  it("status / why / decisions read EG_PAPERCLIP_SECRET from ./.env like serve", async () => {
    await deferPrivate("run-1");
    const cwd = mkdtempSync(join(tmpdir(), "ebbgate-explain-env-"));
    writeFileSync(join(cwd, ".env"), `EG_PAPERCLIP_SECRET=${SECRET}\n`, { mode: 0o600 });

    // No secret in the process environment: only ./.env.
    const base = deps({ EG_PAPERCLIP_SECRET: undefined }, { cwd });
    expect(await runStatusCommand([], base)).toBe(EXPLAIN_EXIT.ok);
    expect(out.join("\n")).toContain("HELD_PRIVATE_MAC_OFFLINE");
    expect(out.join("\n")).not.toBe("LOCAL-ONLY STATUS");

    out = [];
    expect(await runWhy(["run-1"], base)).toBe(EXPLAIN_EXIT.ok);
    expect(out[0]).toContain("HELD_PRIVATE_MAC_OFFLINE");

    out = [];
    expect(await runDecisions(["--task", "run-1"], base)).toBe(EXPLAIN_EXIT.ok);
    expect(out[0]).toContain("run-1");
  });

  it("lets the process environment win over ./.env, and --env selects another file", async () => {
    await deferPrivate("run-1");
    const cwd = mkdtempSync(join(tmpdir(), "ebbgate-explain-env-"));
    writeFileSync(join(cwd, ".env"), `EG_PAPERCLIP_SECRET=${SECRET}\n`, { mode: 0o600 });
    writeFileSync(join(cwd, "other.env"), "EG_PAPERCLIP_SECRET=wrong-secret-0123456789\n", {
      mode: 0o600,
    });

    expect(await runWhy(["run-1"], deps({ EG_PAPERCLIP_SECRET: undefined }, { cwd }))).toBe(
      EXPLAIN_EXIT.ok,
    );

    out = [];
    err = [];
    expect(
      await runWhy(
        ["run-1", "--env", "other.env"],
        deps({ EG_PAPERCLIP_SECRET: undefined }, { cwd }),
      ),
    ).toBe(EXPLAIN_EXIT.error);
    expect(err.at(-1)).toContain("HTTP 401");
    expect(err.join("\n")).not.toContain("wrong-secret");
  });

  it("why shows the run outcome (completed/failed + HTTP status)", async () => {
    // Rebuild so the runner forward uses a fetch that answers 502 (Mac online → local).
    db.close();
    db = openDb(":memory:");
    handle = createApp({
      config: config(),
      db,
      paperclip: {
        parseRun: (body: unknown) => {
          const b = body as { runId: string; agentId: string; context: { taskId: string } };
          return {
            runId: b.runId,
            agentId: b.agentId,
            companyId: "co",
            issueId: b.context.taskId,
            labels: [],
          };
        },
        commentOnIssue: async () => {},
        addLabel: async () => {},
        wakeAgent: async () => {},
        // biome-ignore lint/suspicious/noExplicitAny: minimal fake for the client interface
      } as any,
      now: () => new Date("2026-11-23T10:00:00.000Z"),
      demo: false,
      fetch: async () => new Response(JSON.stringify({ error: "runner down" }), { status: 502 }),
    });
    await handle.app.request("/presence", {
      method: "POST",
      headers: {
        authorization: "Bearer mini-token-0123456789abcdef",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        node: "mini",
        mode: "auto",
        freeRamGb: 16,
        onBattery: false,
        userIdleSeconds: 120,
        modelsLoaded: [],
        modelsInstalled: ["llama3"],
        agentVersion: "0.0.0-test",
        sentAt: new Date().toISOString(),
      }),
    });
    const res = await handle.app.request("/run", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({
        runId: "run-done",
        agentId: "agent_inbox",
        context: { taskId: "issue-done", companyId: "co", labels: [] },
      }),
    });
    expect(res.status).toBe(502);

    expect(await runWhy(["run-done"], deps())).toBe(EXPLAIN_EXIT.ok);
    expect(out.join("\n")).toMatch(/outcome: failed \(HTTP 502\)/);
  });

  it("why and status show attempt count, next attempt and last error class for retrying tasks", async () => {
    await deferPrivate("run-retry");
    db.prepare(
      `UPDATE deferred SET status = 'pending', attempts = 2,
         next_attempt_at = ?, last_error = ? WHERE run_id = 'run-retry'`,
    ).run(
      new Date("2026-11-23T10:05:30.000Z").toISOString(),
      "Error: paperclip wakeAgent failed: 502",
    );

    expect(await runWhy(["run-retry"], deps())).toBe(EXPLAIN_EXIT.ok);
    const whyText = out.join("\n");
    expect(whyText).toMatch(/attempt 2/);
    expect(whyText).toMatch(/next attempt/i);
    expect(whyText).toMatch(/http_502|last error class: http_502/);

    out = [];
    expect(await runStatusCommand([], deps())).toBe(EXPLAIN_EXIT.ok);
    const statusText = out.join("\n");
    expect(statusText).toContain("run-retry");
    expect(statusText).toMatch(/attempt 2/);
    expect(statusText).toMatch(/http_502/);
  });
});
