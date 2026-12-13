import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAgentRuntime } from "../src/config.js";
import { printStatus } from "../src/status.js";

const NODE_TOKEN = "node-mini-token-0123456789abcdef";

const oneNodeConfig = `server: { port: 8790, publicUrl: "http://127.0.0.1:8790" }
nodes:
  mini: { runner: "http://127.0.0.1:8787", token: "\${EG_NODE_MINI_TOKEN}" }
paperclip:
  apiUrl: "http://paperclip:3100"
  apiKey: "\${PAPERCLIP_API_KEY}"
  sharedSecret: "\${EG_PAPERCLIP_SECRET}"
policies:
  - default: { available: defer, busy: defer, offline: defer }
`;

const twoNodeConfig = `server: { port: 8790, publicUrl: "http://127.0.0.1:8790" }
nodes:
  mini: { runner: "http://127.0.0.1:8787", token: "\${EG_NODE_MINI_TOKEN}" }
  mbp:  { runner: "http://127.0.0.1:8788", token: "\${EG_NODE_MBP_TOKEN}" }
paperclip:
  apiUrl: "http://paperclip:3100"
  apiKey: "\${PAPERCLIP_API_KEY}"
  sharedSecret: "\${EG_PAPERCLIP_SECRET}"
policies:
  - default: { available: defer, busy: defer, offline: defer }
`;

describe("cross-platform node inference (O6)", () => {
  let dir: string;
  let config: string;
  let envFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-o6-"));
    config = join(dir, "ebbgate.yaml");
    envFile = join(dir, ".env");
    writeFileSync(config, oneNodeConfig);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\n`);
    chmodSync(envFile, 0o600);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("loadAgentRuntime infers the only node without EBBGATE_NODE or agent install", () => {
    // No EBBGATE_NODE, no ~/.ebbgate/node, no local.node — Linux agents need this.
    const rt = loadAgentRuntime(
      { PATH: "/usr/bin", EBBGATE_CONFIG: config, HOME: dir },
      { local: {} },
    );
    expect(rt.node).toBe("mini");
    expect(rt.token).toBe(NODE_TOKEN);
  });

  it("still requires --node / EBBGATE_NODE when the config has several nodes", () => {
    writeFileSync(config, twoNodeConfig);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\nEG_NODE_MBP_TOKEN=${NODE_TOKEN}\n`);
    expect(() =>
      loadAgentRuntime({ PATH: "/usr/bin", EBBGATE_CONFIG: config, HOME: dir }, { local: {} }),
    ).toThrow(/several nodes \(mbp, mini\); pass --node|set EBBGATE_NODE/);
  });

  it("honours EBBGATE_NODE when several nodes are configured (agent run --node)", () => {
    writeFileSync(config, twoNodeConfig);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\nEG_NODE_MBP_TOKEN=${NODE_TOKEN}\n`);
    const rt = loadAgentRuntime(
      { PATH: "/usr/bin", EBBGATE_CONFIG: config, HOME: dir, EBBGATE_NODE: "mbp" },
      { local: {} },
    );
    expect(rt.node).toBe("mbp");
  });

  it("error does not point only at the macOS-only agent install", () => {
    writeFileSync(config, twoNodeConfig);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\nEG_NODE_MBP_TOKEN=${NODE_TOKEN}\n`);
    try {
      loadAgentRuntime({ PATH: "/usr/bin", EBBGATE_CONFIG: config, HOME: dir }, { local: {} });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(String(err)).not.toMatch(/agent install --node/);
    }
  });
});

describe("status collectors (Linux / macOS / Windows)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-o6-status-"));
    writeFileSync(join(dir, "ebbgate.yaml"), oneNodeConfig);
    writeFileSync(join(dir, ".env"), `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\n`);
    chmodSync(join(dir, ".env"), 0o600);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reports loginctl/upower collectors when Linux probes succeed", async () => {
    const out = await printStatus(
      { PATH: "/usr/bin", EBBGATE_CONFIG: join(dir, "ebbgate.yaml"), HOME: dir },
      (async () => new Response("{}")) as typeof fetch,
      {
        platform: "linux",
        sampleIdle: async () => ({
          seconds: 12,
          locked: false,
          source: "loginctl",
        }),
        sampleBatt: async () => ({
          onBattery: false,
          percent: 100,
          source: "upower",
        }),
      },
    );
    expect(out).toMatch(/collectors: idle \(loginctl\), battery \(upower\), ram, ollama/);
    expect(out).not.toMatch(/mode-only/);
  });

  it("says mode-only on Linux when collectors are unavailable", async () => {
    const out = await printStatus(
      { PATH: "/usr/bin", EBBGATE_CONFIG: join(dir, "ebbgate.yaml"), HOME: dir },
      (async () => new Response("{}")) as typeof fetch,
      {
        platform: "linux",
        sampleIdle: async () => ({
          seconds: 0,
          locked: false,
          source: "none",
          diagnostic: "loginctl unavailable (spawn ENOENT)",
        }),
        sampleBatt: async () => ({
          onBattery: false,
          source: "none",
          diagnostic: "upower and /sys/class/power_supply unavailable",
        }),
      },
    );
    expect(out).toMatch(/mode-only/);
    expect(out).toMatch(/loginctl unavailable/);
  });

  it("does not say mode-only on macOS", async () => {
    const out = await printStatus(
      { PATH: "/usr/bin", EBBGATE_CONFIG: join(dir, "ebbgate.yaml"), HOME: dir },
      (async () => new Response("{}")) as typeof fetch,
      { platform: "darwin" },
    );
    expect(out).not.toMatch(/mode-only/);
    expect(out).toMatch(/collectors: idle, battery, ram, ollama/);
  });

  it("reports lastinput/cim collectors when Windows probes succeed", async () => {
    const out = await printStatus(
      { PATH: "/usr/bin", EBBGATE_CONFIG: join(dir, "ebbgate.yaml"), HOME: dir },
      (async () => new Response("{}")) as typeof fetch,
      {
        platform: "win32",
        sampleIdle: async () => ({
          seconds: 30,
          locked: false,
          source: "lastinput",
        }),
        sampleBatt: async () => ({
          onBattery: true,
          percent: 40,
          source: "cim",
        }),
      },
    );
    expect(out).toMatch(/collectors: idle \(lastinput\), battery \(cim\), ram, ollama/);
    expect(out).not.toMatch(/mode-only/);
  });

  it("says mode-only on Windows when collectors are unavailable", async () => {
    const out = await printStatus(
      { PATH: "/usr/bin", EBBGATE_CONFIG: join(dir, "ebbgate.yaml"), HOME: dir },
      (async () => new Response("{}")) as typeof fetch,
      {
        platform: "win32",
        sampleIdle: async () => ({
          seconds: 0,
          locked: false,
          source: "none",
          diagnostic: "Win32 idle unavailable (spawn powershell.exe ENOENT)",
        }),
        sampleBatt: async () => ({
          onBattery: false,
          source: "none",
          diagnostic: "Win32 battery unavailable (spawn powershell.exe ENOENT)",
        }),
      },
    );
    expect(out).toMatch(/mode-only/);
    expect(out).toMatch(/Win32 idle unavailable/);
  });
});
