import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "@ebbgate/agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit } from "../src/init.js";
import { parseServeArgs, SERVE_EXIT, startServe } from "../src/serve.js";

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

describe("serve --with-agent flags", () => {
  it("parses --with-agent alongside --with-runner and --node", () => {
    expect(parseServeArgs(["--with-agent", "--node", "mini"])).toEqual({
      withAgent: true,
      node: "mini",
    });
    expect(parseServeArgs(["--with-agent", "--with-runner", "--gateway", "http://gw"])).toEqual({
      withAgent: true,
      withRunner: true,
      gateway: "http://gw",
    });
  });

  it("allows --node with --with-agent alone", async () => {
    const lines: string[] = [];
    const h = await startServe(["--node", "mini"], {
      env: {},
      write: (l) => lines.push(l),
    });
    expect(h.code).toBe(SERVE_EXIT.USAGE);
    expect(lines.join("\n")).toMatch(/--node needs --with-runner or --with-agent/);
  });

  it("rejects --gateway without --with-runner", async () => {
    const lines: string[] = [];
    const h = await startServe(["--with-agent", "--gateway", "http://gw"], {
      env: {},
      write: (l) => lines.push(l),
    });
    expect(h.code).toBe(SERVE_EXIT.USAGE);
    expect(lines.join("\n")).toMatch(/--gateway needs --with-runner/);
  });
});

describe("ebbgate serve --with-agent", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-serve-agent-"));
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

  it("runs presence in-process: dispatcher sees the node without a separate agent", async () => {
    const { port, vars } = await initHere();
    const lines: string[] = [];
    const signals = fakeSignals();
    const handle = await startServe(["--with-agent"], {
      cwd: dir,
      env: { PAPERCLIP_API_KEY: "pc-key-from-env", LOG_LEVEL: "silent", HOME: dir },
      write: (l) => lines.push(l),
      signals,
      isTTY: false,
      // Speed up the first tick in tests via a short interval override if serve supports it;
      // otherwise wait for the default first POST.
    });
    try {
      expect(handle.code).toBe(SERVE_EXIT.OK);
      const out = lines.join("\n");
      expect(out).toMatch(/presence agent \(node mini\)/);
      for (const value of [...Object.values(vars), "pc-key-from-env"]) {
        expect(out).not.toContain(value);
      }

      // Wait until the in-process agent has posted at least once.
      let seen: { state?: string } | undefined;
      for (let i = 0; i < 40; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { authorization: `Bearer ${vars.EG_PAPERCLIP_SECRET}` },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          presence?: { nodes?: Array<{ node: string; state: string; lastSeenAt: string | null }> };
          nodes?: Array<{ node: string; state: string; lastSeenAt: string | null }>;
        };
        const nodes = body.presence?.nodes ?? body.nodes ?? [];
        seen = nodes.find((n) => n.node === "mini");
        if (seen?.state && seen.state !== "offline") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(seen?.state).toMatch(/available|busy/);
    } finally {
      signals.emit("SIGTERM");
      await expect(handle.done).resolves.toBe(SERVE_EXIT.OK);
    }
  });
});
