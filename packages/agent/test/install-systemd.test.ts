import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  escapeSystemdEnv,
  installAgent,
  renderSystemdUserUnit,
  resolveServiceManager,
  type SystemctlRunner,
  uninstallAgent,
} from "../src/install.js";
import { SYSTEMD_USER_UNIT } from "../src/paths.js";

const NODE_TOKEN = "node-mini-token-0123456789abcdef";

const CONFIG = `server: { port: 8790, publicUrl: "http://127.0.0.1:8790" }
nodes:
  mini: { runner: "http://127.0.0.1:8787", token: "\${EG_NODE_MINI_TOKEN}", prefer: true }
paperclip:
  apiUrl: "http://127.0.0.1:3100"
  apiKey: "\${PAPERCLIP_API_KEY}"
  sharedSecret: "\${EG_PAPERCLIP_SECRET}"
policies:
  - default: { available: local, busy: local-low, offline: defer }
`;

function fakeSystemctl(fail: string[] = []): { run: SystemctlRunner; calls: string[] } {
  const calls: string[] = [];
  const run: SystemctlRunner = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const sub = args.includes("--user") ? args[args.indexOf("--user") + 1] : args[0];
    // Match on the action verb (daemon-reload / enable / disable / stop).
    const action = args.find((a) =>
      ["daemon-reload", "enable", "disable", "stop", "status"].includes(a),
    );
    if (action && fail.includes(action))
      throw new Error(`${action} failed: Failed to connect to bus`);
    if (fail.includes(sub ?? "")) throw new Error(`${sub} failed`);
    return { stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("resolveServiceManager", () => {
  it("defaults darwin→launchd, linux→systemd, win32→schtasks", () => {
    expect(resolveServiceManager("darwin")).toBe("launchd");
    expect(resolveServiceManager("linux")).toBe("systemd");
    expect(resolveServiceManager("win32")).toBe("schtasks");
  });

  it("accepts explicit --systemd on linux and refuses it elsewhere", () => {
    expect(resolveServiceManager("linux", "systemd")).toBe("systemd");
    expect(() => resolveServiceManager("darwin", "systemd")).toThrow(/only supported on Linux/);
    expect(() => resolveServiceManager("win32", "systemd")).toThrow(/only supported on Linux/);
  });
});

describe("systemd unit rendering", () => {
  it("writes ExecStart, WorkingDirectory and Environment without secrets", () => {
    const unit = renderSystemdUserUnit({
      nodeBin: "/usr/bin/node",
      cliPath: "/usr/lib/node_modules/ebbgate/dist/cli.js",
      workingDirectory: "/home/me/.ebbgate",
      env: {
        EBBGATE_NODE: "mini",
        EBBGATE_CONFIG: "/home/me/site/ebbgate.yaml",
        EBBGATE_ENV_FILE: "/home/me/site/.env",
        PATH: "/usr/bin:/bin",
      },
    });
    expect(unit).toContain("Description=Ebbgate presence agent");
    expect(unit).toContain(
      "ExecStart=/usr/bin/node /usr/lib/node_modules/ebbgate/dist/cli.js agent run",
    );
    expect(unit).toContain("WorkingDirectory=/home/me/.ebbgate");
    expect(unit).toContain("Environment=EBBGATE_NODE=mini");
    expect(unit).toContain("Environment=EBBGATE_ENV_FILE=/home/me/site/.env");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain(NODE_TOKEN);
  });

  it("quotes Environment values that need it", () => {
    expect(escapeSystemdEnv("PATH", "/usr/bin:/bin")).toBe("PATH=/usr/bin:/bin");
    expect(escapeSystemdEnv("EBBGATE_CONFIG", "/tmp/my dir/ebbgate.yaml")).toBe(
      'EBBGATE_CONFIG="/tmp/my dir/ebbgate.yaml"',
    );
  });
});

describe("ebbgate agent install / uninstall (systemd, injected)", () => {
  let dir: string;
  let config: string;
  let envFile: string;
  let home: string;
  let xdgConfig: string;
  let unitPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-systemd-"));
    config = join(dir, "ebbgate.yaml");
    envFile = join(dir, ".env");
    home = join(dir, "home", ".ebbgate");
    xdgConfig = join(dir, "xdg-config");
    unitPath = join(xdgConfig, "systemd", "user", SYSTEMD_USER_UNIT);
    writeFileSync(config, CONFIG);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\n`, { mode: 0o600 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const install = (
    systemctl: SystemctlRunner,
    extra: Partial<Parameters<typeof installAgent>[0]> = {},
  ) =>
    installAgent({
      node: "mini",
      configPath: config,
      envFile,
      unitPath,
      ebbgateDir: home,
      platform: "linux",
      serviceManager: "systemd",
      nodeBin: "/usr/bin/node",
      cliPath: "/usr/lib/node_modules/ebbgate/dist/cli.js",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: join(dir, "home"),
        USER: "alice",
        XDG_CONFIG_HOME: xdgConfig,
      },
      exec: systemctl,
      ...extra,
    });

  it("writes the unit under XDG_CONFIG_HOME and enables it via systemctl --user", async () => {
    const sc = fakeSystemctl();
    const result = await install(sc.run);

    expect(result.kind).toBe("systemd");
    expect(result.path).toBe(unitPath);
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain(
      "ExecStart=/usr/bin/node /usr/lib/node_modules/ebbgate/dist/cli.js agent run",
    );
    expect(unit).toContain(`Environment=EBBGATE_CONFIG=${config}`);
    expect(unit).toContain(`Environment=EBBGATE_ENV_FILE=${envFile}`);
    expect(unit).toContain(`Environment=EBBGATE_NODE=mini`);
    expect(unit).toContain(`WorkingDirectory=${home}`);
    expect(unit).toContain("Environment=EBBGATE_DISPATCHER_URL=http://127.0.0.1:8790");
    expect(unit).not.toContain(NODE_TOKEN);

    expect(readFileSync(join(home, "node"), "utf8")).toBe("mini\n");
    const saved = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
    expect(saved).toMatchObject({ node: "mini", configPath: config, envFile });
    expect(statSync(join(home, "agent.json")).mode & 0o777).toBe(0o600);

    expect(sc.calls).toEqual([
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${SYSTEMD_USER_UNIT}`,
    ]);
  });

  it("propagates --dispatcher, --gateway, --runner-host into the unit", async () => {
    const sc = fakeSystemctl();
    await install(sc.run, {
      dispatcherUrl: "http://dispatcher:8790",
      gatewayUrl: "http://gw/paperclip",
      runnerHost: "0.0.0.0",
    });
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain("Environment=EBBGATE_DISPATCHER_URL=http://dispatcher:8790");
    expect(unit).toContain("Environment=EBBGATE_GATEWAY_URL=http://gw/paperclip");
    expect(unit).toContain("Environment=EBBGATE_RUNNER_HOST=0.0.0.0");
  });

  it("keeps the unit file and explains linger when systemctl has no user bus", async () => {
    const sc = fakeSystemctl(["enable"]);
    await expect(install(sc.run)).rejects.toThrow(/loginctl enable-linger/);
    expect(existsSync(unitPath)).toBe(true);
    expect(sc.calls[0]).toBe("systemctl --user daemon-reload");
  });

  it("defaults to systemd on linux without an explicit serviceManager", async () => {
    const sc = fakeSystemctl();
    const result = await installAgent({
      node: "mini",
      configPath: config,
      envFile,
      unitPath,
      ebbgateDir: home,
      platform: "linux",
      nodeBin: "/usr/bin/node",
      cliPath: "/usr/lib/node_modules/ebbgate/dist/cli.js",
      env: { PATH: "/usr/bin", HOME: join(dir, "home"), XDG_CONFIG_HOME: xdgConfig },
      exec: sc.run,
    });
    expect(result.kind).toBe("systemd");
  });

  it("uninstall stops/disables the unit, removes the file, and reloads", async () => {
    await install(fakeSystemctl().run);
    const sc = fakeSystemctl();
    const result = await uninstallAgent({
      unitPath,
      exec: sc.run,
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgConfig, HOME: join(dir, "home") },
    });
    expect(result).toMatchObject({ path: unitPath, removed: true, kind: "systemd" });
    expect(existsSync(unitPath)).toBe(false);
    expect(sc.calls).toEqual([
      `systemctl --user disable --now ${SYSTEMD_USER_UNIT}`,
      "systemctl --user daemon-reload",
    ]);

    const again = await uninstallAgent({
      unitPath,
      exec: fakeSystemctl(["disable", "stop", "daemon-reload"]).run,
      platform: "linux",
    });
    expect(again.removed).toBe(false);
  });
});
