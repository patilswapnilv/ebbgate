import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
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
});
