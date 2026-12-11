import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "@ebbgate/agent";
import { parseConfig } from "@ebbgate/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit } from "../src/init.js";
import { parseServeArgs, planRunner, probeGateway, SERVE_EXIT, startServe } from "../src/serve.js";

const offline = (async () => {
  throw new Error("offline");
}) as typeof fetch;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function fakeSignals() {
  const em = new EventEmitter();
  return {
    once: em.once.bind(em),
    off: em.off.bind(em),
    emit: (s: NodeJS.Signals) => em.emit(s, s),
  } as unknown as Pick<NodeJS.Process, "once" | "off"> & { emit(s: NodeJS.Signals): boolean };
}

/** A stand-in OpenClaw gateway that records what reaches it. */
async function fakeGateway(): Promise<{ url: string; hits: unknown[]; server: Server }> {
  const hits: unknown[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST") hits.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, from: "gateway" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no gateway port");
  return { url: `http://127.0.0.1:${addr.port}/paperclip`, hits, server };
}

const config = (nodes: Record<string, { runner: string; token: string }>) =>
  parseConfig(
    {
      server: { port: 8790, publicUrl: "http://127.0.0.1:8790", runnerTimeoutMs: 45_000 },
      nodes,
      paperclip: { apiUrl: "http://pc.invalid", apiKey: "k", sharedSecret: "s".repeat(24) },
      policies: [{ default: { available: "local", busy: "local-low", offline: "defer" } }],
    },
    {},
  );

describe("serve flags", () => {
  it("parses --with-runner, --gateway, --node and --json-logs", () => {
    expect(
      parseServeArgs([
        "--with-runner",
        "--gateway",
        "http://gw/x",
        "--node",
        "mini",
        "--json-logs",
      ]),
    ).toEqual({ withRunner: true, gateway: "http://gw/x", node: "mini", jsonLogs: true });
  });

  it("rejects --gateway without --with-runner", async () => {
    const lines: string[] = [];
    const h = await startServe(["--gateway", "http://gw"], {
      env: {},
      write: (l) => lines.push(l),
    });
    expect(h.code).toBe(SERVE_EXIT.USAGE);
    expect(lines.join("\n")).toMatch(/--gateway needs --with-runner/);
  });
});

describe("planRunner", () => {
  const tok = "t".repeat(24);
  it("listens where the node's runner URL points, bounded by server.runnerTimeoutMs", () => {
    const plan = planRunner(
      config({ mini: { runner: "http://127.0.0.1:8899", token: tok } }),
      {},
      {},
    );
    expect(plan).toMatchObject({
      node: "mini",
      host: "127.0.0.1",
      port: 8899,
      gatewayUrl: "http://127.0.0.1:18789/paperclip",
      timeoutMs: 45_000,
      warnings: [],
    });
    const env = { EBBGATE_GATEWAY_URL: "http://gw.env/p", EBBGATE_RUNNER_TIMEOUT_MS: "5000" };
    expect(
      planRunner(config({ mini: { runner: "http://localhost:8787", token: tok } }), {}, env),
    ).toMatchObject({ host: "127.0.0.1", gatewayUrl: "http://gw.env/p", timeoutMs: 5_000 });
    expect(
      planRunner(
        config({ mini: { runner: "http://localhost:8787", token: tok } }),
        { gateway: "http://flag/p" },
        env,
      ).gatewayUrl,
    ).toBe("http://flag/p");
  });

  it("needs --node when there are several nodes, and warns about a non-loopback runner URL", () => {
    const two = config({
      mini: { runner: "http://mini:8787", token: tok },
      mbp: { runner: "http://mbp:8787", token: tok },
    });
    expect(() => planRunner(two, {}, {})).toThrow(/several nodes \(mini, mbp\); pass --node/);
    expect(() => planRunner(two, { node: "nope" }, {})).toThrow(/not in ebbgate.yaml/);
    const plan = planRunner(two, { node: "mbp" }, {});
    expect(plan).toMatchObject({ node: "mbp", host: "127.0.0.1", port: 8787 });
    expect(plan.warnings.join("\n")).toMatch(/nodes\.mbp\.runner is not a loopback URL/);
  });
});

describe("probeGateway", () => {
  it("is quiet when anything answers HTTP and explains a dead gateway", async () => {
    const gw = await fakeGateway();
    try {
      expect(await probeGateway(gw.url, fetch)).toBeUndefined();
    } finally {
      await new Promise((r) => gw.server.close(r));
    }
    expect(await probeGateway(gw.url, fetch)).toBe("connection failed");
  });
});

describe("ebbgate serve --with-runner", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-serve-runner-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function initHere() {
    const port = await freePort();
    const runnerPort = await freePort();
    await runInit({
      cwd: dir,
      yes: true,
      fetch: offline,
      env: {},
      answers: {
        nodes: [{ id: "mini", prefer: true, runner: `http://127.0.0.1:${runnerPort}` }],
        dispatcherPort: port,
        publicUrl: `http://127.0.0.1:${port}`,
      },
    });
    return { port, runnerPort, vars: parseEnvFile(readFileSync(join(dir, ".env"), "utf8")) };
  }

  it("runs dispatcher + runner in one process: a local run reaches the gateway", async () => {
    const { port, runnerPort, vars } = await initHere();
    const gw = await fakeGateway();
    const lines: string[] = [];
    const signals = fakeSignals();
    const handle = await startServe(["--with-runner", "--gateway", gw.url], {
      cwd: dir,
      env: { PAPERCLIP_API_KEY: "pc-key-from-env", LOG_LEVEL: "silent", HOME: dir },
      write: (l) => lines.push(l),
      signals,
      isTTY: false,
    });
    try {
      expect(handle.code).toBe(SERVE_EXIT.OK);
      const out = lines.join("\n");
      expect(out).toContain(
        `runner (node mini) listening on http://127.0.0.1:${runnerPort} → ${gw.url}`,
      );
      expect(out).not.toMatch(/warning/);
      for (const value of [...Object.values(vars), "pc-key-from-env"])
        expect(out).not.toContain(value);

      const presence = await fetch(`http://127.0.0.1:${port}/presence`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${vars.EG_NODE_MINI_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          node: "mini",
          mode: "auto",
          freeRamGb: 16,
          onBattery: false,
          userIdleSeconds: 30,
          modelsLoaded: [],
          modelsInstalled: [],
          agentVersion: "test",
          sentAt: new Date().toISOString(),
        }),
      });
      expect(presence.status).toBe(200);

      // An unlisted agent is private: it must run on this machine, through the shim.
      const run = await fetch(`http://127.0.0.1:${port}/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${vars.EG_PAPERCLIP_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runId: "run-1",
          agentId: "agent_unlisted",
          context: { taskId: "ISS-1", issueId: "ISS-1", wakeReason: "issue_assigned" },
        }),
      });
      expect(run.status).toBe(200);
      expect(await run.json()).toEqual({ ok: true, from: "gateway" });
      expect(gw.hits).toEqual([expect.objectContaining({ runId: "run-1" })]);
    } finally {
      signals.emit("SIGTERM");
      await expect(handle.done).resolves.toBe(SERVE_EXIT.OK);
      await new Promise((r) => gw.server.close(r));
    }
    await expect(fetch(`http://127.0.0.1:${runnerPort}/healthz`)).rejects.toThrow();
  });

  it("warns when no gateway answers, and prints pretty logs in a terminal", async () => {
    await initHere();
    const lines: string[] = [];
    const signals = fakeSignals();
    const handle = await startServe(
      ["--with-runner", "--gateway", "http://127.0.0.1:9/paperclip"],
      {
        cwd: dir,
        env: { PAPERCLIP_API_KEY: "k", LOG_LEVEL: "info", HOME: dir },
        write: (l) => lines.push(l),
        signals,
        isTTY: true,
      },
    );
    try {
      expect(handle.code).toBe(SERVE_EXIT.OK);
      const out = lines.join("\n");
      expect(out).toMatch(
        /warning: no OpenClaw gateway answers at http:\/\/127\.0\.0\.1:9\/paperclip/,
      );
      expect(out).toMatch(
        /^\d\d:\d\d:\d\d INFO {2}ebbgate dispatcher listening host=127\.0\.0\.1/m,
      );
      expect(lines.some((l) => l.startsWith("{"))).toBe(false);
    } finally {
      signals.emit("SIGINT");
      await handle.done;
    }
  });

  it("keeps JSON logs (off the human stream) with --json-logs or without a terminal", async () => {
    await initHere();
    for (const [args, isTTY] of [
      [["--json-logs"], true],
      [[], false],
    ] as const) {
      const lines: string[] = [];
      const signals = fakeSignals();
      const handle = await startServe([...args], {
        cwd: dir,
        env: { PAPERCLIP_API_KEY: "k", LOG_LEVEL: "info", HOME: dir },
        write: (l) => lines.push(l),
        signals,
        isTTY,
      });
      expect(handle.code).toBe(SERVE_EXIT.OK);
      expect(lines.some((l) => / INFO {2}/.test(l))).toBe(false);
      signals.emit("SIGINT");
      await handle.done;
    }
  });
});
