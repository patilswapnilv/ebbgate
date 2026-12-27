import { createServer } from "node:http";
import { parseConfig } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { PROXY_HOST, startProxy } from "../../src/proxy/server.js";
import { rawProxyConfig } from "./helpers.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") return reject(new Error("no port"));
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

describe("proxy: listener", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("binds 127.0.0.1 on proxy.port and serves /healthz", async () => {
    const port = await freePort();
    const raw = rawProxyConfig();
    (raw.proxy as Record<string, unknown>).port = port;
    const config = parseConfig(raw);
    const db = openDb(":memory:");
    const started = await startProxy({ config, db, logger: createLogger("silent") });
    closers.push(() => {
      started.server.close();
      db.close();
    });
    const addr = started.server.address();
    expect(typeof addr === "object" && addr?.address).toBe(PROXY_HOST);

    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, proxy: true });
  });

  it("rejects a proxy.port equal to server.port at config load", () => {
    const raw = rawProxyConfig();
    (raw.proxy as Record<string, unknown>).port = 8790;
    expect(() => parseConfig(raw)).toThrow(/proxy\.port must differ/);
  });

  it("fails with a clear message when the port is already in use", async () => {
    const port = await freePort();
    const raw = rawProxyConfig();
    (raw.proxy as Record<string, unknown>).port = port;
    const config = parseConfig(raw);
    const db = openDb(":memory:");
    const first = await startProxy({ config, db, logger: createLogger("silent") });
    closers.push(() => {
      first.server.close();
      db.close();
    });
    await expect(startProxy({ config, db, logger: createLogger("silent") })).rejects.toThrow(
      /proxy could not listen/,
    );
  });

  it("is off by default", () => {
    const raw = rawProxyConfig();
    delete raw.proxy;
    const config = parseConfig(raw);
    expect(config.proxy).toBeUndefined();
  });
});
