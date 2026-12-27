import { describe, expect, it } from "vitest";
import {
  runConnectorSmokes,
  type SmokeTarget,
  shouldSkipSmoke,
  smokeFixHint,
} from "../src/smoke.js";

const OLLAMA: SmokeTarget = {
  id: "ollama",
  baseUrl: "http://127.0.0.1:11434",
  model: "llama3.2",
};
const LM: SmokeTarget = {
  id: "lmstudio",
  baseUrl: "http://127.0.0.1:1234",
  model: "local-model",
};
const LITELLM: SmokeTarget = {
  id: "litellm",
  baseUrl: "http://127.0.0.1:4000",
  model: "private-fast",
  apiKey: "sk-litellm-secret-should-never-leak",
};

function captureBodies() {
  const bodies: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") bodies.push(init.body);
    const url = String(input);
    if (url.includes("/api/generate") || url.includes("/v1/chat/completions")) {
      return new Response(JSON.stringify({ secret_completion: "NEVER_PRINT_ME", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new TypeError("unexpected");
  }) as typeof fetch;
  return { fetchFn, bodies };
}

describe("shouldSkipSmoke", () => {
  it("honours --skip-smoke and EBBGATE_SKIP_SMOKE", () => {
    expect(shouldSkipSmoke({ args: ["--skip-smoke"] }).skip).toBe(true);
    expect(shouldSkipSmoke({ env: { EBBGATE_SKIP_SMOKE: "1" } }).skip).toBe(true);
    expect(shouldSkipSmoke({ env: { EBBGATE_SKIP_SMOKE: "true" } }).skip).toBe(true);
    expect(shouldSkipSmoke({ args: [], env: {} }).skip).toBe(false);
  });
});

describe("runConnectorSmokes", () => {
  it("passes a 1-token round-trip and never returns completion text", async () => {
    const { fetchFn, bodies } = captureBodies();
    const results = await runConnectorSmokes([OLLAMA, LM, LITELLM], {
      fetch: fetchFn,
      timeoutMs: 200,
    });
    expect(results.every((r) => r.status === "pass")).toBe(true);
    expect(results.every((r) => r.kind === "ok")).toBe(true);
    const text = JSON.stringify(results);
    expect(text).not.toContain("NEVER_PRINT_ME");
    expect(text).not.toContain("sk-litellm-secret-should-never-leak");
    // Request body was sent (connectivity) but must not appear in results.
    expect(bodies.some((b) => b.includes('"num_predict":1') || b.includes('"max_tokens":1'))).toBe(
      true,
    );
    expect(results.map((r) => r.message).join("\n")).not.toMatch(/\bprompt\b.*\./i);
  });

  it("reports auth failure without echoing the key", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ error: "unauthorized", key: "sk-leak" }), {
        status: 401,
      })) as typeof fetch;
    const [r] = await runConnectorSmokes([LITELLM], { fetch: fetchFn, timeoutMs: 200 });
    expect(r?.status).toBe("fail");
    expect(r?.kind).toBe("auth");
    expect(r?.message).toMatch(/401/);
    expect(r?.message).not.toContain("sk-litellm-secret-should-never-leak");
    expect(r?.message).not.toContain("sk-leak");
    expect(r && smokeFixHint(r)).toMatch(/LITELLM_MASTER_KEY/);
  });

  it("reports timeout", async () => {
    const fetchFn = (async (_u: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    }) as typeof fetch;
    const [r] = await runConnectorSmokes([OLLAMA], { fetch: fetchFn, timeoutMs: 20 });
    expect(r?.status).toBe("fail");
    expect(r?.kind).toBe("timeout");
    expect(r?.message).toMatch(/timed out/);
  });

  it("reports unreachable", async () => {
    const fetchFn = (async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }) as typeof fetch;
    const [r] = await runConnectorSmokes([LM], { fetch: fetchFn, timeoutMs: 200 });
    expect(r?.status).toBe("fail");
    expect(r?.kind).toBe("unreachable");
    expect(r?.message).toContain("ECONNREFUSED");
  });

  it("reports model readiness failures", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ error: "model not found" }), {
        status: 404,
      })) as typeof fetch;
    const [r] = await runConnectorSmokes([OLLAMA], { fetch: fetchFn, timeoutMs: 200 });
    expect(r?.kind).toBe("model");
    expect(r?.message).toMatch(/404|model/);
    expect(r?.message).not.toContain("model not found"); // body discarded
  });

  it("skips without calling the network", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      throw new Error("should not run");
    }) as typeof fetch;
    const results = await runConnectorSmokes([OLLAMA, LITELLM], {
      fetch: fetchFn,
      skip: true,
      skipReason: "Skipping smoke tests (--skip-smoke).",
    });
    expect(calls).toBe(0);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === "skipped")).toBe(true);
    expect(results[0]?.message).toMatch(/--skip-smoke/);
  });
});
