import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import { sumProjectSpendUsd } from "../../src/proxy/store.js";
import { evaluateBudgets, recordSpend } from "../../src/services/budgets.js";
import { callChat, chatBody, jsonUpstream, makeProxy, recordingFetch } from "./helpers.js";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const SINCE = "2026-12-01T00:00:00.000Z";

describe("proxy: spend namespacing", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("namespaces proxy spend so an agent and a same-named project do not share it", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn, now: () => NOW });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(200);

    const db = proxy.db;
    const proxyRows = db
      .prepare("SELECT agent_id FROM spend_ledger WHERE kind = 'actual'")
      .all() as Array<{ agent_id: string }>;
    expect(proxyRows).toHaveLength(1);
    expect(proxyRows[0]?.agent_id).toBe("proxy:agentbar");

    // The plain project name stays on proxy_requests.
    const project = db.prepare("SELECT project FROM proxy_requests").get() as { project: string };
    expect(project.project).toBe("agentbar");

    // A real agent row named "agentbar" is separate from the proxy project.
    recordSpend(db, {
      runId: "run-agent",
      agentId: "agentbar",
      target: "paid",
      kind: "actual",
      costUsd: 3,
      createdAt: NOW.toISOString(),
    });

    const agentSpend = evaluateBudgets(
      db,
      { budgets: { perAgentUsd: { agentbar: 4 }, warnAt: 0, applyToLocal: false, reservePct: 0 } },
      { now: NOW, agentId: "agentbar" },
    );
    // Only the agent's own $3 counts, not the proxy project's spend.
    expect(agentSpend.find((h) => h.scope === "agent")?.spentUsd).toBeCloseTo(3);
  });

  it("keeps proxy project sums separate from agent sums", () => {
    const db = openDb(":memory:");
    closers.push(() => db.close());
    recordSpend(db, {
      runId: "proxy:1",
      agentId: "proxy:agentbar",
      target: "paid",
      kind: "actual",
      costUsd: 5,
      createdAt: NOW.toISOString(),
    });
    recordSpend(db, {
      runId: "run-1",
      agentId: "agentbar",
      target: "paid",
      kind: "actual",
      costUsd: 3,
      createdAt: NOW.toISOString(),
    });
    expect(sumProjectSpendUsd(db, "agentbar", SINCE, true)).toBeCloseTo(5);
  });
});
