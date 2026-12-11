import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AWAY_EXIT, runAwayCommand, runBackCommand } from "../src/away.js";
import { main } from "../src/cli.js";
import { runTaskCommand, TASK_EXIT } from "../src/task.js";
import { startTryCommand, TRY_EXIT, type TryCliHandle } from "../src/try.js";

function fakeSignals() {
  const em = new EventEmitter();
  return {
    once: em.once.bind(em),
    off: em.off.bind(em),
    emit: (s: NodeJS.Signals) => em.emit(s, s),
  } as unknown as Pick<NodeJS.Process, "once" | "off"> & { emit(s: NodeJS.Signals): boolean };
}

function listenUrl(server: Server): string {
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

describe("ebbgate away / back", () => {
  let handle: TryCliHandle | undefined;
  let stateDir: string;
  let signals: ReturnType<typeof fakeSignals>;
  let fake: Server | undefined;

  afterEach(async () => {
    if (handle) {
      signals.emit("SIGTERM");
      await handle.done;
      handle = undefined;
    }
    if (fake) {
      await new Promise<void>((done) => fake?.close(() => done()));
      fake = undefined;
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("is listed in help", async () => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (m: string) => out.push(m);
    try {
      await main(["--help"]);
    } finally {
      console.log = orig;
    }
    expect(out.join("\n")).toMatch(/ebbgate away/);
    expect(out.join("\n")).toMatch(/ebbgate back/);
  });

  it("in playground mode, away makes the node offline immediately and back drains", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-away-"));
    signals = fakeSignals();
    handle = await startTryCommand([], {
      stateDir,
      write: () => {},
      forceEcho: true,
      presenceIntervalMs: 50,
      signals,
    });
    expect(handle.code).toBe(TRY_EXIT.OK);
    await handle.playground?.waitUntilAvailable();

    const envPath = handle.envPath;
    const envBody = readFileSync(envPath, "utf8");
    expect(envBody).toMatch(/EG_NODE_MINI_TOKEN=/);
    const secret = envBody.match(/^EG_PAPERCLIP_SECRET=(.+)$/m)?.[1] as string;

    const outA: string[] = [];
    const errA: string[] = [];
    const awayCode = await runAwayCommand([], {
      cwd: stateDir,
      env: {
        HOME: stateDir,
        EBBGATE_DISPATCHER_URL: handle.dispatcherUrl,
        EBBGATE_ENV_FILE: envPath,
      },
      out: (l) => outA.push(l),
      err: (l) => errA.push(l),
    });
    expect(awayCode).toBe(AWAY_EXIT.OK);
    expect(outA.join("\n")).toMatch(/offline/);

    const statusAway = await fetch(`${handle.dispatcherUrl}/status`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    const bodyAway = (await statusAway.json()) as {
      nodes?: Array<{ node?: string; state?: string }>;
    };
    expect(bodyAway.nodes?.find((n) => n.node === "mini")?.state).toBe("offline");

    // Private task while away: deferred, never cloud.
    const deferred: string[] = [];
    const deferCode = await runTaskCommand(
      ["add", "private while away", "--dispatcher", handle.dispatcherUrl, "--env", envPath],
      {
        cwd: stateDir,
        env: { HOME: stateDir },
        out: (l) => deferred.push(l),
        err: () => {},
      },
    );
    expect(deferCode).toBe(TASK_EXIT.OK);
    expect(deferred.join("\n")).toMatch(/deferred|HELD_PRIVATE_MAC_OFFLINE|offline/);

    const outB: string[] = [];
    const backCode = await runBackCommand([], {
      cwd: stateDir,
      env: {
        HOME: stateDir,
        EBBGATE_DISPATCHER_URL: handle.dispatcherUrl,
        EBBGATE_ENV_FILE: envPath,
      },
      out: (l) => outB.push(l),
      err: () => {},
    });
    expect(backCode).toBe(AWAY_EXIT.OK);
    expect(outB.join("\n")).toMatch(/available|drain/i);

    const statusBack = await fetch(`${handle.dispatcherUrl}/status`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    const bodyBack = (await statusBack.json()) as {
      nodes?: Array<{ node?: string; state?: string }>;
    };
    expect(bodyBack.nodes?.find((n) => n.node === "mini")?.state).toBe("available");
  });

  it("refuses a production dispatcher without --allow-production", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-away-prod-"));
    const hits: string[] = [];
    fake = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "away/back need playground mode or EG_DEMO=1" }));
    });
    await new Promise<void>((resolve) => fake?.listen(0, "127.0.0.1", () => resolve()));
    const url = listenUrl(fake);
    writeFileSync(
      join(stateDir, ".env"),
      "EG_PAPERCLIP_SECRET=prod-secret-0123456789ab\nEG_NODE_MINI_TOKEN=prod-node-token-012345\n",
      { mode: 0o600 },
    );

    const err: string[] = [];
    const code = await runAwayCommand(["--dispatcher", url, "--env", join(stateDir, ".env")], {
      cwd: stateDir,
      env: { HOME: stateDir },
      out: () => {},
      err: (l) => err.push(l),
    });
    expect(code).toBe(AWAY_EXIT.REFUSED);
    expect(err.join("\n")).toMatch(/playground|allow-production|production/i);
    // Must not call the mutate endpoint without opt-in.
    expect(hits.some((h) => h.includes("/away"))).toBe(false);
  });

  it("with --allow-production still fails when the dispatcher refuses simulate", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-away-force-"));
    fake = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url?.endsWith("/away")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "away/back need playground mode or EG_DEMO=1" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => fake?.listen(0, "127.0.0.1", () => resolve()));
    const url = listenUrl(fake);
    writeFileSync(
      join(stateDir, ".env"),
      "EG_PAPERCLIP_SECRET=prod-secret-0123456789ab\nEG_NODE_MINI_TOKEN=prod-node-token-012345\n",
      { mode: 0o600 },
    );

    const err: string[] = [];
    const code = await runAwayCommand(
      ["--dispatcher", url, "--env", join(stateDir, ".env"), "--allow-production"],
      {
        cwd: stateDir,
        env: { HOME: stateDir },
        out: () => {},
        err: (l) => err.push(l),
      },
    );
    expect(code).toBe(AWAY_EXIT.REFUSED);
    expect(err.join("\n")).toMatch(/EG_DEMO|playground/i);
  });
});
