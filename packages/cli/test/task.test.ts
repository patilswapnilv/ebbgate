import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "@ebbgate/agent";
import { parseRun } from "@ebbgate/dispatcher";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit } from "../src/init.js";
import { SERVE_EXIT, type ServeHandle, startServe } from "../src/serve.js";
import {
  buildRunPayload,
  DEFAULT_TASK_AGENT,
  parseTaskAddArgs,
  runTaskCommand,
  TASK_EXIT,
} from "../src/task.js";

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

/** A runner that records the bodies it receives. */
async function fakeRunner(
  port: number,
  name: string,
): Promise<{ hits: unknown[]; server: Server }> {
  const hits: unknown[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ranOn: name }));
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
  return { hits, server };
}

describe("parseTaskAddArgs", () => {
  it("reads the text, a repeatable --label and the other flags", () => {
    expect(
      parseTaskAddArgs([
        "sum up",
        "--agent",
        "a1",
        "--label",
        "x",
        "--label",
        "y",
        "--timeout",
        "3",
      ]),
    ).toMatchObject({ text: "sum up", agent: "a1", labels: ["x", "y"], timeoutMs: 3000 });
    expect(parseTaskAddArgs(["t"]).agent).toBe(DEFAULT_TASK_AGENT);
  });

  it("needs exactly one text and known flags; the secret is never a flag", () => {
    expect(() => parseTaskAddArgs([])).toThrow(/text is required/);
    expect(() => parseTaskAddArgs(["a", "b"])).toThrow(/quote the text/);
    expect(() => parseTaskAddArgs(["a", "--secret", "s"])).toThrow(/unknown option: --secret/);
    expect(() => parseTaskAddArgs(["a", "--agent"])).toThrow(/needs a value/);
  });
});

describe("buildRunPayload", () => {
  it("is the verified Paperclip http-adapter shape and parses like a real wake", () => {
    const body = buildRunPayload({
      text: "hello",
      agent: "agent_ops",
      labels: ["local-files"],
      runId: "run-1",
      taskId: "task-1",
    });
    expect(body).toEqual({
      prompt: "hello",
      agentId: "agent_ops",
      runId: "run-1",
      context: {
        taskId: "task-1",
        issueId: "task-1",
        wakeReason: "issue_assigned",
        labels: ["local-files"],
      },
      connectionInstructions: null,
    });
    expect(parseRun(body, new Headers())).toEqual({
      runId: "run-1",
      agentId: "agent_ops",
      companyId: "",
      issueId: "task-1",
      wakeReason: "issue_assigned",
      labels: ["local-files"],
    });
    const plain = buildRunPayload({ text: "x", agent: "a", labels: [], runId: "r", taskId: "t" });
    expect(plain.context).not.toHaveProperty("labels");
  });
});

describe("ebbgate task add against `ebbgate serve`", () => {
  let dir: string;
  let handle: ServeHandle | undefined;
  let signals: ReturnType<typeof fakeSignals>;
  const servers: Server[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-task-"));
    signals = fakeSignals();
  });
  afterEach(async () => {
    if (handle) {
      signals.emit("SIGTERM");
      await handle.done;
      handle = undefined;
    }
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  async function serveHere() {
    const port = await freePort();
    const localPort = await freePort();
    const cloudPort = await freePort();
    await runInit({
      cwd: dir,
      yes: true,
      fetch: offline,
      env: {},
      answers: {
        nodes: [{ id: "mini", prefer: true, runner: `http://127.0.0.1:${localPort}` }],
        dispatcherPort: port,
        publicUrl: `http://127.0.0.1:${port}`,
        cloudRunner: `http://127.0.0.1:${cloudPort}/paperclip`,
        agents: [{ id: "agent_research", tier: "public" }],
      },
    });
    const local = await fakeRunner(localPort, "local");
    const cloud = await fakeRunner(cloudPort, "cloud");
    servers.push(local.server, cloud.server);
    handle = await startServe([], {
      cwd: dir,
      env: { PAPERCLIP_API_KEY: "pc-key", LOG_LEVEL: "silent", HOME: dir },
      write: () => {},
      signals,
    });
    expect(handle.code).toBe(SERVE_EXIT.OK);
    const vars = parseEnvFile(readFileSync(join(dir, ".env"), "utf8"));
    return { port, local, cloud, vars };
  }

  async function task(argv: string[], env: NodeJS.ProcessEnv = { HOME: dir }) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runTaskCommand(["add", ...argv], {
      cwd: dir,
      env,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  async function heartbeat(port: number, token: string) {
    const res = await fetch(`http://127.0.0.1:${port}/presence`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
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
    expect(res.status).toBe(200);
  }

  it("defers a private task while the node is offline, and never sends it to the cloud", async () => {
    const { local, cloud, vars } = await serveHere();
    const r = await task(["read my inbox", "--label", "local-files"]);
    expect(r.code).toBe(TASK_EXIT.OK);
    // The URL comes from server.publicUrl and the secret from ./.env.
    expect(r.out).toMatch(/agent ebbgate-cli\) → http:\/\/127\.0\.0\.1:\d+\/run/);
    expect(r.out).toMatch(
      /decision: .* defer -> queue {2}\[private, offline, rule \d+\] {2}HELD_PRIVATE_MAC_OFFLINE/,
    );
    expect(r.out).toMatch(/outcome: deferred, waits for a local node/);
    expect(r.out).toMatch(/follow it with: ebbgate why run-/);
    expect(local.hits).toHaveLength(0);
    expect(cloud.hits).toHaveLength(0);
    for (const value of Object.values(vars)) expect(`${r.out}\n${r.err}`).not.toContain(value);
  });

  it("runs on the local runner when the node is available and prints the runner's answer", async () => {
    const { port, local, cloud, vars } = await serveHere();
    await heartbeat(port, vars.EG_NODE_MINI_TOKEN as string);
    const r = await task(["summarise notes"]);
    expect(r.code).toBe(TASK_EXIT.OK);
    expect(r.out).toMatch(/decision: .* local -> mini {2}\[private, available/);
    expect(r.out).toMatch(/outcome: completed \(HTTP 200\)\n {2}\{"ok":true,"ranOn":"local"\}/);
    expect(local.hits).toEqual([
      expect.objectContaining({
        prompt: "summarise notes",
        agentId: DEFAULT_TASK_AGENT,
        context: expect.objectContaining({ wakeReason: "issue_assigned" }),
      }),
    ]);
    expect(cloud.hits).toHaveLength(0);
  });

  it("sends a public agent's task to the cloud runner", async () => {
    const { cloud } = await serveHere();
    const r = await task(["research", "--agent", "agent_research"]);
    expect(r.code).toBe(TASK_EXIT.OK);
    expect(r.out).toMatch(/decision: .* cloud {2}\[public/);
    expect(r.out).toContain('"ranOn":"cloud"');
    expect(cloud.hits).toHaveLength(1);
  });

  it("lets the environment's secret win over ./.env, and reports a rejected secret without printing it", async () => {
    const { local } = await serveHere();
    const wrong = "wrong-secret-0123456789abcdef";
    const r = await task(["x"], { HOME: dir, EG_PAPERCLIP_SECRET: wrong });
    expect(r.code).toBe(TASK_EXIT.FAILED);
    expect(r.err).toMatch(/rejected EG_PAPERCLIP_SECRET \(HTTP 401\)/);
    expect(`${r.out}\n${r.err}`).not.toContain(wrong);
    expect(local.hits).toHaveLength(0);
  });

  it("uses --env and --dispatcher, and explains a missing secret or a dead dispatcher", async () => {
    writeFileSync(join(dir, "other.env"), "EG_PAPERCLIP_SECRET=abcdefghijklmnop0123\n");
    chmodSync(join(dir, "other.env"), 0o600);
    const port = await freePort();
    const dead = await task([
      "x",
      "--env",
      "other.env",
      "--dispatcher",
      `http://127.0.0.1:${port}`,
    ]);
    expect(dead.code).toBe(TASK_EXIT.FAILED);
    expect(dead.err).toMatch(
      /dispatcher unreachable at http:\/\/127\.0\.0\.1:\d+; start it with `ebbgate serve`/,
    );
    expect(dead.err).not.toContain("abcdefghijklmnop0123");

    const none = await task(["x"]);
    expect(none.code).toBe(TASK_EXIT.USAGE);
    expect(none.err).toMatch(/no EG_PAPERCLIP_SECRET in the environment or .*\.env/);

    const usage = await runTaskCommand(["list"], { err: () => {}, env: {} });
    expect(usage).toBe(TASK_EXIT.USAGE);
  });
});
