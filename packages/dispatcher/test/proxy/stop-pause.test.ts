import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import {
  clearProxyState,
  isProxyPaused,
  PROXY_SCOPE_ALL,
  projectScope,
  setProxyState,
} from "../../src/proxy/state.js";
import { callChat, chatBody, jsonUpstream, makeProxy, recordingFetch } from "./helpers.js";

describe("proxy: stop / pause gate", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("returns 429 ebbgate_proxy_paused when paused for all", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    setProxyState(proxy.db, PROXY_SCOPE_ALL, "paused");
    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(429);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ebbgate_proxy_paused");
    expect(net.sent).toHaveLength(0);
    const rows = proxy.db.prepare("SELECT outcome FROM proxy_requests").all() as Array<{
      outcome: string;
    }>;
    expect(rows[0]?.outcome).toBe("blocked_paused");
  });

  it("pauses a single project without affecting others", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    setProxyState(proxy.db, projectScope("agentbar"), "paused");
    expect(isProxyPaused(proxy.db, "agentbar").paused).toBe(true);
    expect(isProxyPaused(proxy.db, "other").paused).toBe(false);
    expect((await callChat(proxy, chatBody())).status).toBe(429);
  });

  it("clearing the pause resumes", async () => {
    const net = recordingFetch(() =>
      jsonUpstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    );
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());
    setProxyState(proxy.db, PROXY_SCOPE_ALL, "paused");
    clearProxyState(proxy.db, PROXY_SCOPE_ALL);
    expect((await callChat(proxy, chatBody())).status).toBe(200);
  });

  it("persists across reopening the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-proxy-pause-"));
    const dbPath = join(dir, "e.db");
    try {
      const db = openDb(dbPath);
      setProxyState(db, PROXY_SCOPE_ALL, "paused");
      db.close();
      const reopened = openDb(dbPath);
      expect(isProxyPaused(reopened, "agentbar")).toEqual({ paused: true, scope: PROXY_SCOPE_ALL });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
