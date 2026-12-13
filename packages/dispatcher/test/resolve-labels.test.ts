import { parseConfig, reasonFor } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import {
  createHttpPaperclipClient,
  extractIssueLabelNames,
  normalizeLabelNames,
  PAPERCLIP_LABEL_FETCH_TIMEOUT_MS,
} from "../src/paperclip/client.js";
import { countPendingDeferred } from "../src/services/queue.js";
import {
  annotateFailClosedDefer,
  applyResolvedLabels,
  policiesUseLabelMatch,
  resolveLabelsForRouting,
} from "../src/services/resolve-labels.js";
import { NODE_TOKEN, presenceBody, runPayload, SECRET, testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";
import { type FakeRunner, startFakeRunner } from "./helpers/fake-runner.js";

describe("normalizeLabelNames / extractIssueLabelNames", () => {
  it("trims, drops empties and dedupes while preserving order", () => {
    expect(normalizeLabelNames(["  a ", "", "b", "a", "  "])).toEqual(["a", "b"]);
  });

  it("accepts labels as string[]", async () => {
    expect(
      await extractIssueLabelNames({ labels: [" local-files ", "x"] }, async () => []),
    ).toEqual(["local-files", "x"]);
  });

  it("accepts labels as Array<{ name }>", async () => {
    expect(
      await extractIssueLabelNames(
        { labels: [{ name: " local-files " }, { id: "ignored" }, { name: "urgent" }] },
        async () => [],
      ),
    ).toEqual(["local-files", "urgent"]);
  });

  it("resolves labelIds via the company catalog when names are absent", async () => {
    const names = await extractIssueLabelNames(
      { companyId: "co", labelIds: ["id-1", "id-missing"] },
      async (_co, ids) => ids.filter((id) => id === "id-1").map(() => "local-files"),
    );
    expect(names).toEqual(["local-files"]);
  });

  it("fails when labelIds are present without a companyId", async () => {
    await expect(extractIssueLabelNames({ labelIds: ["id-1"] }, async () => ["x"])).rejects.toThrow(
      /companyId/,
    );
  });
});

describe("resolveLabelsForRouting", () => {
  it("skips Paperclip when the payload already has labels", async () => {
    const paperclip = createFakePaperclip();
    const r = await resolveLabelsForRouting({
      labels: ["local-files"],
      issueId: "issue-1",
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r).toEqual({ ok: true, labels: ["local-files"], fetched: false });
    expect(paperclip.labelFetches).toEqual([]);
  });

  it("skips Paperclip for ebbgate_cli wakes (labels come from --label only)", async () => {
    const paperclip = createFakePaperclip();
    const r = await resolveLabelsForRouting({
      labels: [],
      issueId: "task-1",
      wakeReason: "ebbgate_cli",
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r).toEqual({ ok: true, labels: [], fetched: false });
    expect(paperclip.labelFetches).toEqual([]);
  });

  it("skips Paperclip for ebbgate_direct wakes", async () => {
    const paperclip = createFakePaperclip();
    const r = await resolveLabelsForRouting({
      labels: [],
      issueId: "should-not-fetch",
      wakeReason: "ebbgate_direct",
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r).toEqual({ ok: true, labels: [], fetched: false });
    expect(paperclip.labelFetches).toEqual([]);
  });

  it("skips Paperclip when no match.label rule exists", async () => {
    const paperclip = createFakePaperclip();
    const policies = parseConfig(
      {
        server: { publicUrl: "http://127.0.0.1:8790" },
        nodes: {
          mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" },
        },
        cloud: { runner: "http://127.0.0.1:2/run" },
        paperclip: {
          apiUrl: "http://127.0.0.1:3100",
          apiKey: "k",
          sharedSecret: "shared-secret-0123456789abcdef",
        },
        agents: { agent_research: { tier: "public" } },
        policies: [
          {
            match: { tier: "private" },
            available: "local",
            busy: "local-low",
            offline: "defer",
          },
          { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
        ],
      },
      {},
    ).policies;
    expect(policiesUseLabelMatch(policies)).toBe(false);
    const r = await resolveLabelsForRouting({
      labels: [],
      issueId: "issue-1",
      policies,
      paperclip,
    });
    expect(r).toEqual({ ok: true, labels: [], fetched: false });
    expect(paperclip.labelFetches).toEqual([]);
  });

  it("fetches when issueId is set, labels are empty and a label rule exists", async () => {
    const paperclip = createFakePaperclip();
    paperclip.issueLabels.set("issue-1", ["local-files"]);
    const r = await resolveLabelsForRouting({
      labels: [],
      issueId: "issue-1",
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r).toEqual({ ok: true, labels: ["local-files"], fetched: true });
    expect(paperclip.labelFetches).toEqual(["issue-1"]);
  });

  it("returns ok:false when the fetch throws", async () => {
    const paperclip = createFakePaperclip();
    paperclip.labelFetchError = "boom";
    const r = await resolveLabelsForRouting({
      labels: [],
      issueId: "issue-1",
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/boom/);
  });
});

describe("annotateFailClosedDefer", () => {
  it("rewrites defer decisions to HELD_LABEL_LOOKUP_FAILED", () => {
    const base = {
      action: "defer" as const,
      notify: false,
      reason: "rule #1 -> defer",
      rule: 1 as const,
      why: reasonFor("HELD_MAC_OFFLINE", {
        tier: "public",
        presence: "offline",
        rule: 1,
      }),
    };
    const d = annotateFailClosedDefer(base, "HTTP 500");
    expect(d).toMatchObject({
      action: "defer",
      notify: true,
      why: { code: "HELD_LABEL_LOOKUP_FAILED", tier: "private" },
    });
    expect(d.reason).toMatch(/label lookup failed/);
  });
});

describe("HTTP getIssueLabels", () => {
  it(`honours labelFetchTimeoutMs (default ${PAPERCLIP_LABEL_FETCH_TIMEOUT_MS}ms)`, async () => {
    const client = createHttpPaperclipClient({
      apiUrl: "http://paperclip.test",
      apiKey: "k",
      labelFetchTimeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    });
    await expect(client.getIssueLabels("issue-1")).rejects.toThrow();
  });

  it("parses string labels and object labels; fails on non-2xx and bad JSON", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path.endsWith("/issue-str")) {
        return Response.json({ labels: ["a", "b"] });
      }
      if (path.endsWith("/issue-obj")) {
        return Response.json({ labels: [{ name: "local-files" }] });
      }
      if (path.endsWith("/issue-500")) {
        return new Response("nope", { status: 500 });
      }
      if (path.endsWith("/issue-bad")) {
        return new Response("not-json", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    const client = createHttpPaperclipClient({
      apiUrl: "http://paperclip.test",
      apiKey: "k",
      fetch: fetchFn,
    });
    expect(await client.getIssueLabels("issue-str")).toEqual(["a", "b"]);
    expect(await client.getIssueLabels("issue-obj")).toEqual(["local-files"]);
    await expect(client.getIssueLabels("issue-500")).rejects.toThrow(/500/);
    await expect(client.getIssueLabels("issue-bad")).rejects.toThrow(/invalid JSON/);
    await expect(client.getIssueLabels("missing")).rejects.toThrow(/404/);
    expect(calls).toHaveLength(5);
  });

  it("resolves labelIds through the company label list", async () => {
    const fetchFn = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/issues/issue-ids") {
        return Response.json({ companyId: "co-1", labelIds: ["lbl-1"] });
      }
      if (path === "/api/companies/co-1/labels") {
        return Response.json([{ id: "lbl-1", name: "local-files" }]);
      }
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const client = createHttpPaperclipClient({
      apiUrl: "http://paperclip.test",
      apiKey: "k",
      fetch: fetchFn,
    });
    expect(await client.getIssueLabels("issue-ids")).toEqual(["local-files"]);
  });
});

describe("/run label fetch (N4)", () => {
  let db: Db;
  let local: FakeRunner;
  let cloud: FakeRunner;
  let paperclip: ReturnType<typeof createFakePaperclip>;
  let clock: { now: Date };

  beforeEach(async () => {
    db = openDb(":memory:");
    local = await startFakeRunner("local");
    cloud = await startFakeRunner("cloud");
    paperclip = createFakePaperclip();
    clock = { now: new Date("2026-11-16T12:00:00.000Z") };
  });

  afterEach(async () => {
    db.close();
    await local.close();
    await cloud.close();
  });

  function build(opts: { labelRules?: boolean } = {}) {
    const base = testConfig({
      localRunner: local.url,
      cloudRunner: cloud.url,
      offlineAfterSeconds: 30,
    });
    const config =
      opts.labelRules === false
        ? parseConfig(
            {
              ...base,
              policies: [
                {
                  match: { tier: "private" },
                  available: "local",
                  busy: "local-low",
                  offline: "defer",
                },
                {
                  match: { tier: "internal" },
                  available: "local",
                  busy: "cloud",
                  offline: "cloud",
                },
                { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
              ],
            },
            {},
          )
        : base;
    return createApp({
      config,
      db,
      paperclip,
      now: () => clock.now,
    });
  }

  async function presence(app: ReturnType<typeof createApp>["app"]) {
    return app.request("/presence", {
      method: "POST",
      headers: {
        authorization: `Bearer ${NODE_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(presenceBody()),
    });
  }

  async function postRun(
    app: ReturnType<typeof createApp>["app"],
    payload: Record<string, unknown>,
  ) {
    return app.request("/run", {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  }

  /** Real Paperclip wake shape: issue id, no labels field. */
  function paperclipWake(runId: string, agentId: string, issueId: string) {
    return {
      runId,
      agentId,
      context: {
        taskId: issueId,
        wakeReason: "issue_assigned",
      },
      connectionInstructions: null,
    };
  }

  it("does not fetch when config has no match.label rules", async () => {
    const { app } = build({ labelRules: false });
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await postRun(app, paperclipWake("r1", "agent_research", "issue-1"));
    expect(res.status).toBe(200);
    expect(paperclip.labelFetches).toEqual([]);
    expect(cloud.hits).toHaveLength(1);
    expect(local.hits).toHaveLength(0);
  });

  it("uses payload labels without fetching", async () => {
    const { app } = build();
    await presence(app);
    const res = await postRun(
      app,
      runPayload({
        runId: "r-payload",
        agentId: "agent_research",
        issueId: "issue-lf",
        labels: ["local-files"],
      }),
    );
    expect(res.status).toBe(200);
    expect(paperclip.labelFetches).toEqual([]);
    expect(local.hits).toHaveLength(1);
    expect(cloud.hits).toHaveLength(0);
  });

  it("fetches labels and keeps local-files work local when away would otherwise cloud", async () => {
    const { app } = build();
    paperclip.issueLabels.set("issue-lf", ["local-files"]);
    // Offline: public default would cloud; local-files must defer instead.
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await postRun(app, paperclipWake("r-fetch", "agent_research", "issue-lf"));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ action: "defer" });
    expect(paperclip.labelFetches).toEqual(["issue-lf"]);
    expect(cloud.hits).toHaveLength(0);
    expect(countPendingDeferred(db)).toBe(1);
  });

  it("fetches labels and allows public (non-private) labels to cloud when away", async () => {
    const { app } = build();
    paperclip.issueLabels.set("issue-pub", ["docs"]);
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await postRun(app, paperclipWake("r-pub", "agent_research", "issue-pub"));
    expect(res.status).toBe(200);
    expect(paperclip.labelFetches).toEqual(["issue-pub"]);
    expect(cloud.hits).toHaveLength(1);
    expect(local.hits).toHaveLength(0);
  });

  it.each([
    [
      "HTTP 500",
      () => {
        paperclip.labelFetchError = "paperclip getIssueLabels failed: 500";
      },
    ],
    [
      "HTTP 404",
      () => {
        paperclip.labelFetchError = "paperclip getIssueLabels failed: 404";
      },
    ],
    [
      "timeout",
      () => {
        paperclip.labelFetchError = new DOMException("The operation was aborted", "TimeoutError");
      },
    ],
    [
      "network error",
      () => {
        paperclip.labelFetchError = "TypeError: fetch failed";
      },
    ],
    [
      "malformed",
      () => {
        paperclip.labelFetchError = "paperclip getIssueLabels: invalid JSON";
      },
    ],
  ] as const)("fail-closed on fetch failure: %s (never cloud)", async (_name, arm) => {
    const { app } = build();
    arm();
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await postRun(app, paperclipWake("r-fail", "agent_research", "issue-x"));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { action: string; reason: string };
    expect(body.action).toBe("defer");
    expect(body.reason).toMatch(/label lookup failed/);
    expect(cloud.hits).toHaveLength(0);
    expect(local.hits).toHaveLength(0);
    expect(countPendingDeferred(db)).toBe(1);
    const why = db
      .prepare(
        `SELECT reason_code, tier FROM decision_audit WHERE task_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get("r-fail") as { reason_code: string; tier: string };
    expect(why).toMatchObject({ reason_code: "HELD_LABEL_LOOKUP_FAILED", tier: "private" });
  });

  it("fail-closed when Paperclip API key is missing (no network)", async () => {
    const { createHttpPaperclipClient } = await import("../src/paperclip/client.js");
    const cfg = testConfig({
      localRunner: local.url,
      cloudRunner: cloud.url,
      offlineAfterSeconds: 30,
    });
    const { apiKey: _drop, ...paperclipCfg } = cfg.paperclip;
    const noKey = parseConfig({ ...cfg, paperclip: paperclipCfg }, {});
    const client = createHttpPaperclipClient({
      apiUrl: noKey.paperclip.apiUrl,
      fetch: (async () => {
        throw new Error("network should not be reached");
      }) as typeof fetch,
    });
    const { app } = createApp({
      config: noKey,
      db,
      paperclip: client,
      now: () => clock.now,
    });
    clock.now = new Date(clock.now.getTime() + 31_000);
    const res = await postRun(app, paperclipWake("r-nokey", "agent_research", "issue-y"));
    expect(res.status).toBe(202);
    expect(cloud.hits).toHaveLength(0);
    expect(countPendingDeferred(db)).toBe(1);
  });

  it("still runs private work locally when label lookup fails but a Mac is available", async () => {
    const { app } = build();
    paperclip.labelFetchError = "boom";
    await presence(app);
    const res = await postRun(app, paperclipWake("r-local", "agent_inbox", "issue-z"));
    expect(res.status).toBe(200);
    expect(local.hits).toHaveLength(1);
    expect(cloud.hits).toHaveLength(0);
  });

  it("enriches the stored payload so recovery keeps fetched labels", async () => {
    const { app } = build();
    paperclip.issueLabels.set("issue-lf", ["local-files"]);
    await presence(app);
    local.hold();
    const pending = postRun(app, paperclipWake("r-enrich", "agent_research", "issue-lf"));
    await local.waitForHits(1);
    const row = db.prepare(`SELECT payload_json FROM runs WHERE run_id = ?`).get("r-enrich") as {
      payload_json: string;
    };
    expect(JSON.parse(row.payload_json)).toMatchObject({
      context: { labels: ["local-files"] },
    });
    local.release();
    await pending;
  });
});

describe("applyResolvedLabels", () => {
  it("marks failClosed without inventing a decision", async () => {
    const paperclip = createFakePaperclip();
    paperclip.labelFetchError = "nope";
    const r = await applyResolvedLabels({
      task: {
        runId: "r",
        agentId: "a",
        companyId: "c",
        issueId: "i",
        tier: "public",
        labels: [],
      },
      body: { runId: "r" },
      policies: testConfig({
        localRunner: "http://127.0.0.1:1/run",
        cloudRunner: "http://127.0.0.1:2/run",
      }).policies,
      paperclip,
    });
    expect(r.failClosed).toEqual({ error: expect.stringMatching(/nope/), tier: "private" });
    expect(r.labels).toEqual([]);
  });
});
