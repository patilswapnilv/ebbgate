import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { checkProxyBudget } from "../../src/proxy/gate.js";
import { proxySpendAgentId } from "../../src/proxy/store.js";
import { recordSpend } from "../../src/services/budgets.js";
import {
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  rawProxyConfig,
  recordingFetch,
} from "./helpers.js";

const EXPENSIVE = {
  models: { "openai/gpt-4o-mini": { inputPerMTok: 1_000_000, outputPerMTok: 1_000_000 } },
};

function configWith(mutate: (raw: Record<string, unknown>) => void) {
  const raw = rawProxyConfig();
  mutate(raw);
  return parseConfig(raw);
}

describe("proxy: budget gate", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("blocks a hosted request over the global daily cap", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.pricing = EXPENSIVE;
        raw.budgets = { dailyUsd: 1 };
      }),
    });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(429);
    const json = (await res.json()) as { error: { type: string; code: string } };
    expect(json.error.type).toBe("insufficient_quota");
    expect(json.error.code).toBe("ebbgate_budget_exceeded");
    expect(net.sent).toHaveLength(0);
    const rows = proxy.db
      .prepare("SELECT outcome, block_reason FROM proxy_requests")
      .all() as Array<{
      outcome: string;
      block_reason: string;
    }>;
    expect(rows[0]?.outcome).toBe("blocked_budget");
  });

  it("blocks over a per-project daily cap", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.pricing = EXPENSIVE;
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", dailyUsd: 1 },
        };
      }),
    });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(429);
    expect(net.sent).toHaveLength(0);
  });

  it("counts in-flight reservations so concurrent requests cannot overshoot together", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const net = recordingFetch(async () => {
      await gate;
      return jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    });
    const proxy = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.pricing = {
          models: { "openai/gpt-4o-mini": { inputPerMTok: 1000, outputPerMTok: 1000 } },
        };
        raw.budgets = { dailyUsd: 1 };
      }),
    });
    closers.push(() => proxy.db.close());

    const body = chatBody({ max_tokens: 600 });
    const first = callChat(proxy, body);
    await new Promise((r) => setTimeout(r, 20));
    const second = await callChat(proxy, body);
    expect(second.status).toBe(429);
    release();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
  });

  it("reserves using max_completion_tokens when provided", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.pricing = EXPENSIVE;
      }),
    });
    closers.push(() => proxy.db.close());
    const res = await callChat(proxy, chatBody({ max_completion_tokens: 1234 }));
    expect(res.status).toBe(200);
    const row = proxy.db
      .prepare("SELECT tokens_out FROM spend_ledger WHERE kind = 'estimated'")
      .get() as { tokens_out: number };
    expect(row.tokens_out).toBe(1234);
  });

  it("does not block local requests unless applyToLocal is true", async () => {
    const net = recordingFetch(() => jsonUpstream({ choices: [{ index: 0 }] }));
    const exempt = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 0 };
      }),
    });
    closers.push(() => exempt.db.close());
    const ok = await callChat(exempt, chatBody({ model: "llama3.2" }));
    expect(ok.status).toBe(200);

    const applied = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 0, applyToLocal: true };
      }),
    });
    closers.push(() => applied.db.close());
    const blocked = await callChat(applied, chatBody({ model: "llama3.2" }));
    expect(blocked.status).toBe(429);
  });

  it("keeps in-flight project reservations visible across UTC midnight rollover", async () => {
    let clock = new Date("2026-04-19T23:59:55.000Z");
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let callCount = 0;
    const net = recordingFetch(async () => {
      callCount += 1;
      if (callCount === 1) await gateA;
      return jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    });
    const proxy = makeProxy({
      fetch: net.fn,
      now: () => clock,
      config: configWith((raw) => {
        raw.pricing = {
          models: { "openai/gpt-4o-mini": { inputPerMTok: 1000, outputPerMTok: 1000 } },
        };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", dailyUsd: 2 },
        };
      }),
    });
    closers.push(() => proxy.db.close());

    // Request A reserves ~$1.00 just before midnight and stays in flight.
    const reqA = callChat(proxy, chatBody({ max_tokens: 950 }));
    await new Promise((r) => setTimeout(r, 20));

    // Roll past UTC midnight while A is still unsettled.
    clock = new Date("2026-04-20T00:00:02.000Z");
    const reqB = await callChat(proxy, chatBody({ max_tokens: 1400 }));
    expect(reqB.status).toBe(429);

    // Once A settles after midnight for negligible actual spend, B's equivalent fits.
    clock = new Date("2026-04-20T00:00:05.000Z");
    releaseA();
    expect((await reqA).status).toBe(200);

    const reqC = await callChat(proxy, chatBody({ max_tokens: 1400 }));
    expect(reqC.status).toBe(200);

    // On the next UTC day, A and C (both settled on Apr 20) no longer count.
    clock = new Date("2026-04-21T00:00:01.000Z");
    const reqD = await callChat(proxy, chatBody({ max_tokens: 1800 }));
    expect(reqD.status).toBe(200);
  });

  it("keeps in-flight reservations visible across UTC month rollover for global and provider caps", async () => {
    let clock = new Date("2026-04-30T23:59:55.000Z");
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const net = recordingFetch(async () => {
      await gateA;
      return jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    });
    const proxy = makeProxy({
      fetch: net.fn,
      now: () => clock,
      config: configWith((raw) => {
        raw.pricing = {
          models: { "openai/gpt-4o-mini": { inputPerMTok: 1000, outputPerMTok: 1000 } },
        };
        raw.budgets = { monthlyUsd: 2, perProviderUsd: { openai: 2 } };
      }),
    });
    closers.push(() => proxy.db.close());

    const reqA = callChat(proxy, chatBody({ max_tokens: 950 }));
    await new Promise((r) => setTimeout(r, 20));

    clock = new Date("2026-05-01T00:00:02.000Z");
    const reqB = await callChat(proxy, chatBody({ max_tokens: 1400 }));
    expect(reqB.status).toBe(429);

    releaseA();
    expect((await reqA).status).toBe(200);
  });

  it("applies perProviderUsd and perAgentUsd unpriced-model blocks only to matching scopes", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const makeScoped = (budgets: Record<string, unknown>) => {
      const config = configWith((raw) => {
        delete raw.pricing;
        (raw.providers as Record<string, unknown>).xai = {
          kind: "xai",
          apiKey: "sk-xai-test-key-0001",
          models: ["grok-2"],
        };
        const p = raw.proxy as Record<string, unknown>;
        (p.routes as Record<string, unknown>)["grok-2"] = { provider: "xai", model: "grok-2" };
        // An openai model with no bundled/user price (not in the bundled snapshot).
        (p.routes as Record<string, unknown>).mystery = {
          provider: "openai",
          model: "mystery-model",
        };
        raw.budgets = budgets;
      });
      const proxy = makeProxy({ fetch: net.fn, config });
      closers.push(() => proxy.db.close());
      return proxy;
    };

    // Only openai is capped -> unpriced xai is allowed, unpriced openai is rejected.
    const providerScoped = makeScoped({ perProviderUsd: { openai: 5 } });
    expect((await callChat(providerScoped, chatBody({ model: "grok-2" }))).status).toBe(200);
    expect((await callChat(providerScoped, chatBody({ model: "mystery" }))).status).toBe(429);

    // Only an unrelated agent is capped -> unpriced agentbar project is allowed.
    const unrelatedAgent = makeScoped({ perAgentUsd: { agent_ops: 5 } });
    expect((await callChat(unrelatedAgent, chatBody({ model: "mystery" }))).status).toBe(200);

    // Matching proxy:agentbar cap -> unpriced agentbar project is rejected.
    const matchingAgent = makeScoped({ perAgentUsd: { "proxy:agentbar": 5 } });
    expect((await callChat(matchingAgent, chatBody({ model: "mystery" }))).status).toBe(429);
  });

  it("holds back a reserve for interactive projects from a background project", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const seed = (proxy: ReturnType<typeof makeProxy>, costUsd: number) =>
      recordSpend(proxy.db, {
        runId: `proxy:seed-${costUsd}-${Math.random()}`,
        agentId: proxySpendAgentId("agentbar"),
        provider: "openai",
        target: "paid",
        kind: "actual",
        costUsd,
        createdAt: new Date().toISOString(),
      });

    // reservePct 10% on a $1 daily cap -> background cap is $0.90.
    const background = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 1, reservePct: 10 };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "background" },
        };
      }),
    });
    closers.push(() => background.db.close());
    seed(background, 0.95);
    const blocked = await callChat(background, chatBody());
    expect(blocked.status).toBe(429);
    const body = (await blocked.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("ebbgate_budget_exceeded");
    expect(body.error.message).toContain("reserve reached");
    const row = background.db
      .prepare("SELECT block_reason FROM proxy_requests ORDER BY rowid DESC LIMIT 1")
      .get() as { block_reason: string };
    expect(row.block_reason).toBe("budget:reserve:daily");

    // The same spend passes for an interactive project (full cap).
    const interactive = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 1, reservePct: 10 };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "interactive" },
        };
      }),
    });
    closers.push(() => interactive.db.close());
    seed(interactive, 0.95);
    expect((await callChat(interactive, chatBody())).status).toBe(200);

    // reservePct 0 leaves behaviour unchanged.
    const off = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 1, reservePct: 0 };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "background" },
        };
      }),
    });
    closers.push(() => off.db.close());
    seed(off, 0.95);
    expect((await callChat(off, chatBody())).status).toBe(200);
  });

  it("reports the full cap when a background reserve block also hits another full cap", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const proxy = makeProxy({
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 100, monthlyUsd: 1000, reservePct: 10 };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "background" },
        };
      }),
    });
    closers.push(() => proxy.db.close());

    recordSpend(proxy.db, {
      runId: "proxy:old-spend",
      agentId: proxySpendAgentId("agentbar"),
      provider: "openai",
      target: "paid",
      kind: "actual",
      costUsd: 906,
      createdAt: "2026-12-01T12:00:00.000Z",
    });
    recordSpend(proxy.db, {
      runId: "proxy:today-spend",
      agentId: proxySpendAgentId("agentbar"),
      provider: "openai",
      target: "paid",
      kind: "actual",
      costUsd: 95,
      createdAt: now.toISOString(),
    });

    const result = checkProxyBudget({
      db: proxy.db,
      config: proxy.config,
      project: "agentbar",
      providerId: "openai",
      location: "hosted",
      estimateUsd: 0,
      now,
    });
    expect(result.reason).toBe("budget:monthly");
    expect(result.message).toContain("monthly 1001.00/1000.00 USD");
  });

  it("applies the reserve to per-project caps and only to local targets when applyToLocal", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const seed = (proxy: ReturnType<typeof makeProxy>) =>
      recordSpend(proxy.db, {
        runId: `proxy:seed-${Math.random()}`,
        agentId: proxySpendAgentId("agentbar"),
        provider: "openai",
        target: "paid",
        kind: "actual",
        costUsd: 0.95,
        createdAt: new Date().toISOString(),
      });

    const projectCap = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { reservePct: 10 };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", dailyUsd: 1, priority: "background" },
        };
      }),
    });
    closers.push(() => projectCap.db.close());
    seed(projectCap);
    const blocked = await callChat(projectCap, chatBody());
    expect(blocked.status).toBe(429);
    const row = projectCap.db
      .prepare("SELECT block_reason FROM proxy_requests ORDER BY rowid DESC LIMIT 1")
      .get() as { block_reason: string };
    expect(row.block_reason).toBe("budget:reserve:project-daily");

    // Local targets are only gated when applyToLocal is true.
    const localNo = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 1, reservePct: 10, applyToLocal: false };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "background" },
        };
      }),
    });
    closers.push(() => localNo.db.close());
    seed(localNo);
    expect((await callChat(localNo, chatBody({ model: "llama3.2" }))).status).toBe(200);

    const localYes = makeProxy({
      fetch: net.fn,
      config: configWith((raw) => {
        raw.budgets = { dailyUsd: 1, reservePct: 10, applyToLocal: true };
        (raw.proxy as Record<string, unknown>).projects = {
          agentbar: { tier: "internal", priority: "background" },
        };
      }),
    });
    closers.push(() => localYes.db.close());
    seed(localYes);
    expect((await callChat(localYes, chatBody({ model: "llama3.2" }))).status).toBe(429);
  });

  it("rejects an out-of-range reservePct at config load", () => {
    expect(() => configWith((raw) => (raw.budgets = { reservePct: -1 }))).toThrow();
    expect(() => configWith((raw) => (raw.budgets = { reservePct: 51 }))).toThrow();
    expect(() => configWith((raw) => (raw.budgets = { reservePct: 50 }))).not.toThrow();
  });
});
