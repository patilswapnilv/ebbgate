import type { ResolvedProvider } from "@ebbgate/core";
import { describe, expect, it, vi } from "vitest";
import { createKeyResolver, type ExecFileFn, KEYCHAIN_MISS_TTL_MS } from "../../src/proxy/keys.js";
import {
  callChat,
  chatBody,
  jsonUpstream,
  makeProxy,
  OPENAI_KEY,
  recordingFetch,
} from "./helpers.js";

function provider(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    id: "openai",
    kind: "openai",
    location: "hosted",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4o-mini"],
    allowedFor: ["internal", "public"],
    enabled: true,
    ...overrides,
  };
}

describe("proxy: key resolver", () => {
  it("prefers provider.apiKey over env and Keychain", async () => {
    let called = false;
    const execFile: ExecFileFn = () => {
      called = true;
    };
    const resolver = createKeyResolver({
      platform: "darwin",
      env: { OPENAI_API_KEY: "env-key" },
      execFile,
    });
    expect(await resolver.resolve(provider({ apiKey: "config-key" }))).toBe("config-key");
    expect(called).toBe(false);
  });

  it("falls back to the environment variable by convention", async () => {
    const resolver = createKeyResolver({
      platform: "linux",
      env: { OPENAI_API_KEY: "env-key" },
      execFile: () => undefined,
    });
    expect(await resolver.resolve(provider())).toBe("env-key");
  });

  it("reads the macOS Keychain when nothing else is set", async () => {
    const calls: string[][] = [];
    const execFile: ExecFileFn = (_file, args, _opts, cb) => {
      calls.push([...args]);
      cb(null, "keychain-key\n");
    };
    const resolver = createKeyResolver({ platform: "darwin", env: {}, execFile });
    expect(await resolver.resolve(provider())).toBe("keychain-key");
    expect(calls[0]).toContain("ebbgate");
    expect(calls[0]).toContain("openai");
  });

  it("is a graceful no-op on non-macOS platforms", async () => {
    const resolver = createKeyResolver({ platform: "linux", env: {}, execFile: () => undefined });
    expect(await resolver.resolve(provider())).toBeNull();
  });

  it("treats a failing Keychain lookup as no key", async () => {
    const execFile: ExecFileFn = (_file, _args, _opts, cb) => {
      cb(new Error("not found"), "");
    };
    const resolver = createKeyResolver({ platform: "darwin", env: {}, execFile });
    expect(await resolver.resolve(provider())).toBeNull();
  });

  it("caches a Keychain miss briefly so repeat requests do not spawn security", async () => {
    let calls = 0;
    const execFile: ExecFileFn = (_file, _args, _opts, cb) => {
      calls += 1;
      cb(new Error("not found"), "");
    };
    const resolver = createKeyResolver({ platform: "darwin", env: {}, execFile });
    expect(await resolver.resolve(provider())).toBeNull();
    expect(await resolver.resolve(provider())).toBeNull();
    expect(calls).toBe(1);
  });

  it("re-queries the Keychain after the negative cache expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      let calls = 0;
      let present = false;
      const execFile: ExecFileFn = (_file, _args, _opts, cb) => {
        calls += 1;
        if (present) cb(null, "later-key\n");
        else cb(new Error("not found"), "");
      };
      const resolver = createKeyResolver({ platform: "darwin", env: {}, execFile });
      expect(await resolver.resolve(provider())).toBeNull();
      expect(await resolver.resolve(provider())).toBeNull();
      expect(calls).toBe(1);
      vi.setSystemTime(KEYCHAIN_MISS_TTL_MS + 1);
      present = true;
      expect(await resolver.resolve(provider())).toBe("later-key");
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches successful lookups indefinitely", async () => {
    let calls = 0;
    const execFile: ExecFileFn = (_file, _args, _opts, cb) => {
      calls += 1;
      cb(null, "keychain-key\n");
    };
    const resolver = createKeyResolver({ platform: "darwin", env: {}, execFile });
    expect(await resolver.resolve(provider())).toBe("keychain-key");
    expect(await resolver.resolve(provider())).toBe("keychain-key");
    expect(calls).toBe(1);
  });
});

describe("proxy: keys never leak", () => {
  it("keys do not appear in responses, logs or the database", async () => {
    const logLines: string[] = [];
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const { createLogger } = await import("../../src/logger.js");
    const logger = createLogger("debug", { write: (line: string) => logLines.push(line) });
    const proxy = makeProxy({ fetch: net.fn, logger });
    try {
      const res = await callChat(proxy, chatBody());
      const text = await res.text();
      expect(text).not.toContain(OPENAI_KEY);
      expect(logLines.join("\n")).not.toContain(OPENAI_KEY);

      const rows = proxy.db.prepare("SELECT * FROM proxy_requests").all() as Array<
        Record<string, unknown>
      >;
      expect(JSON.stringify(rows)).not.toContain(OPENAI_KEY);
      // The upstream request did carry the provider key (that is the point).
      expect(net.sent[0]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    } finally {
      proxy.db.close();
    }
  });
});
