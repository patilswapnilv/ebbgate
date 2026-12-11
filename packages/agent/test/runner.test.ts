import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { parseRunnerTimeoutMs } from "../src/config.js";
import {
  DEFAULT_RUNNER_TIMEOUT_MS,
  RUNNER_FORWARDED_HEADERS,
  startRunnerShim,
} from "../src/runner.js";

describe("runner shim", () => {
  it("forwards POST body to gateway and returns response", async () => {
    const gatewayHits: unknown[] = [];
    const gateway = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        gatewayHits.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, from: "gateway" }));
      })();
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
    const gaddr = gateway.address();
    if (!gaddr || typeof gaddr === "string") throw new Error("no gateway port");

    const port = 19000 + Math.floor(Math.random() * 2000);
    const server = await startRunnerShim({
      port,
      gatewayUrl: `http://127.0.0.1:${gaddr.port}/paperclip`,
      log: () => {},
    });

    const res = await fetch(`http://127.0.0.1:${port}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "r1" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, from: "gateway" });
    expect(gatewayHits).toEqual([{ runId: "r1" }]);

    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    await new Promise<void>((r, j) => gateway.close((e) => (e ? j(e) : r())));
  });

  it("forwards Idempotency-Key and the other allow-listed headers unchanged, and nothing else", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const gateway = createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on("end", () => {
        res.statusCode = 200;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
    const gaddr = gateway.address();
    if (!gaddr || typeof gaddr === "string") throw new Error("no gateway port");

    const port = 23000 + Math.floor(Math.random() * 2000);
    const server = await startRunnerShim({
      port,
      gatewayUrl: `http://127.0.0.1:${gaddr.port}/paperclip`,
      log: () => {},
    });

    // What the dispatcher's forwardToRunner sends, plus a header it never sends.
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: "Bearer shared-secret-0123456789",
        "idempotency-key": "ebbgate-run-run-42",
        "x-not-forwarded": "nope",
      },
      body: JSON.stringify({ runId: "run-42" }),
    });
    expect(res.status).toBe(200);

    expect(seen).toHaveLength(1);
    const got = seen[0] ?? {};
    expect(got["idempotency-key"]).toBe("ebbgate-run-run-42");
    expect(got.authorization).toBe("Bearer shared-secret-0123456789");
    expect(got["content-type"]).toBe("application/json; charset=utf-8");
    expect(got["x-not-forwarded"]).toBeUndefined();
    expect(RUNNER_FORWARDED_HEADERS).toEqual(["content-type", "authorization", "idempotency-key"]);

    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    await new Promise<void>((r, j) => gateway.close((e) => (e ? j(e) : r())));
  });

  it("answers 504 when the gateway stalls past timeoutMs, and 502 when it is unreachable", async () => {
    // Sends headers, then never finishes the body: the bound must cover the body read too.
    const gateway = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
    const gaddr = gateway.address();
    if (!gaddr || typeof gaddr === "string") throw new Error("no gateway port");

    const logs: string[] = [];
    const server = await startRunnerShim({
      port: 0,
      gatewayUrl: `http://127.0.0.1:${gaddr.port}/paperclip`,
      timeoutMs: 200,
      log: (m) => logs.push(m),
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no shim port");

    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${addr.port}/`, {
      method: "POST",
      body: JSON.stringify({ runId: "slow" }),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "gateway timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(logs.join("\n")).toMatch(/timed out after 200 ms/);

    gateway.closeAllConnections();
    await new Promise<void>((r, j) => gateway.close((e) => (e ? j(e) : r())));
    const unreachable = await fetch(`http://127.0.0.1:${addr.port}/`, { method: "POST" });
    expect(unreachable.status).toBe(502);
    expect(await unreachable.json()).toEqual({ error: "gateway unreachable" });

    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
  });

  it("bounds every forward by default, with the dispatcher's runner timeout", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const server = await startRunnerShim({
      port: 0,
      gatewayUrl: "http://gateway.invalid/paperclip",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
      log: () => {},
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no shim port");
    const res = await fetch(`http://127.0.0.1:${addr.port}/`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(DEFAULT_RUNNER_TIMEOUT_MS).toBe(10 * 60 * 1000);
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
  });

  it("reads EBBGATE_RUNNER_TIMEOUT_MS, defaulting to the dispatcher's 10 minutes", () => {
    expect(parseRunnerTimeoutMs(undefined)).toBe(DEFAULT_RUNNER_TIMEOUT_MS);
    expect(parseRunnerTimeoutMs("")).toBe(DEFAULT_RUNNER_TIMEOUT_MS);
    expect(parseRunnerTimeoutMs("30000")).toBe(30_000);
    expect(() => parseRunnerTimeoutMs("10")).toThrow(/at least 1000/);
    expect(() => parseRunnerTimeoutMs("soon")).toThrow(/EBBGATE_RUNNER_TIMEOUT_MS/);
  });

  it("serves /healthz", async () => {
    const port = 21000 + Math.floor(Math.random() * 2000);
    const server = await startRunnerShim({
      port,
      gatewayUrl: "http://127.0.0.1:9/nope",
      log: () => {},
    });
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
  });
});
