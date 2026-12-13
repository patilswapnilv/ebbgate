import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  escapeCmdPath,
  escapeCmdSetValue,
  installAgent,
  renderSchtasksWrapper,
  resolveServiceManager,
  type SchtasksRunner,
  uninstallAgent,
} from "../src/install.js";
import { SCHTASKS_TASK_NAME } from "../src/paths.js";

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

function fakeSchtasks(fail: string[] = []): { run: SchtasksRunner; calls: string[] } {
  const calls: string[] = [];
  const run: SchtasksRunner = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const action = args.find((a) => a === "/Create" || a === "/Delete" || a === "/Query");
    if (action && fail.includes(action)) throw new Error(`${action} failed: access denied`);
    if (fail.includes("ENOENT")) {
      const err = new Error("spawn schtasks ENOENT");
      (err as NodeJS.ErrnoException).code = "ENOENT";
      throw err;
    }
    return { stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("resolveServiceManager (Windows)", () => {
  it("defaults win32→schtasks", () => {
    expect(resolveServiceManager("win32")).toBe("schtasks");
  });

  it("accepts explicit --schtasks on Windows and refuses it elsewhere", () => {
    expect(resolveServiceManager("win32", "schtasks")).toBe("schtasks");
    expect(() => resolveServiceManager("linux", "schtasks")).toThrow(/only supported on Windows/);
    expect(() => resolveServiceManager("darwin", "schtasks")).toThrow(/only supported on Windows/);
  });

  it("refuses --systemd / --launchd on Windows", () => {
    expect(() => resolveServiceManager("win32", "systemd")).toThrow(/only supported on Linux/);
    expect(() => resolveServiceManager("win32", "launchd")).toThrow(/only supported on macOS/);
  });
});

describe("schtasks wrapper rendering", () => {
  it("writes set lines, WorkingDirectory, and Exec without secrets", () => {
    const cmd = renderSchtasksWrapper({
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\ebbgate\\dist\\cli.js",
      workingDirectory: "C:\\Users\\me\\.ebbgate",
      env: {
        EBBGATE_NODE: "mini",
        EBBGATE_CONFIG: "C:\\Users\\me\\site\\ebbgate.yaml",
        EBBGATE_ENV_FILE: "C:\\Users\\me\\site\\.env",
        PATH: "C:\\Windows\\System32",
      },
    });
    expect(cmd).toContain("@echo off");
    expect(cmd).toContain('set "EBBGATE_NODE=mini"');
    expect(cmd).toContain('set "EBBGATE_ENV_FILE=C:\\Users\\me\\site\\.env"');
    expect(cmd).toContain('cd /d "C:\\Users\\me\\.ebbgate"');
    expect(cmd).toContain(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\ebbgate\\dist\\cli.js" agent run',
    );
    expect(cmd).not.toContain(NODE_TOKEN);
    expect(cmd).toMatch(/\r\n/);
  });

  it("quotes paths that contain spaces", () => {
    expect(escapeCmdPath("C:\\Program Files\\nodejs\\node.exe")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(escapeCmdSetValue("C:\\Users\\me\\My Docs\\.env")).toBe("C:\\Users\\me\\My Docs\\.env");
    expect(escapeCmdSetValue('value with "quotes"')).toBe('value with ""quotes""');
  });
});

describe("ebbgate agent install / uninstall (schtasks, injected)", () => {
  let dir: string;
  let config: string;
  let envFile: string;
  let home: string;
  let wrapperPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-schtasks-"));
    config = join(dir, "ebbgate.yaml");
    envFile = join(dir, ".env");
    home = join(dir, "home", ".ebbgate");
    wrapperPath = join(home, "ebbgate-agent.cmd");
    writeFileSync(config, CONFIG);
    writeFileSync(envFile, `EG_NODE_MINI_TOKEN=${NODE_TOKEN}\n`, { mode: 0o600 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const install = (
    schtasks: SchtasksRunner,
    extra: Partial<Parameters<typeof installAgent>[0]> = {},
  ) =>
    installAgent({
      node: "mini",
      configPath: config,
      envFile,
      wrapperPath,
      ebbgateDir: home,
      platform: "win32",
      serviceManager: "schtasks",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\ebbgate\\dist\\cli.js",
      env: {
        PATH: "C:\\Windows\\System32",
        USERPROFILE: join(dir, "home"),
        HOME: join(dir, "home"),
      },
      exec: schtasks,
      ...extra,
    });

  it("writes the wrapper and registers an ONLOGON LIMITED task", async () => {
    const sc = fakeSchtasks();
    const result = await install(sc.run);

    expect(result.kind).toBe("schtasks");
    expect(result.path).toBe(wrapperPath);
    const wrapper = readFileSync(wrapperPath, "utf8");
    expect(wrapper).toContain(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\ebbgate\\dist\\cli.js" agent run',
    );
    expect(wrapper).toContain(`set "EBBGATE_CONFIG=${config}"`);
    expect(wrapper).toContain(`set "EBBGATE_ENV_FILE=${envFile}"`);
    expect(wrapper).toContain('set "EBBGATE_NODE=mini"');
    expect(wrapper).toContain(`cd /d "${home}"`);
    expect(wrapper).toContain('set "EBBGATE_DISPATCHER_URL=http://127.0.0.1:8790"');
    expect(wrapper).not.toContain(NODE_TOKEN);

    expect(readFileSync(join(home, "node"), "utf8")).toBe("mini\n");
    const saved = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
    expect(saved).toMatchObject({ node: "mini", configPath: config, envFile });
    expect(statSync(join(home, "agent.json")).mode & 0o777).toBe(0o600);

    expect(sc.calls).toEqual([
      `schtasks /Create /TN ${SCHTASKS_TASK_NAME} /TR ${wrapperPath} /SC ONLOGON /RL LIMITED /F`,
    ]);
  });

  it("propagates --dispatcher, --gateway, --runner-host into the wrapper", async () => {
    const sc = fakeSchtasks();
    await install(sc.run, {
      dispatcherUrl: "http://dispatcher:8790",
      gatewayUrl: "http://gw/paperclip",
      runnerHost: "0.0.0.0",
    });
    const wrapper = readFileSync(wrapperPath, "utf8");
    expect(wrapper).toContain('set "EBBGATE_DISPATCHER_URL=http://dispatcher:8790"');
    expect(wrapper).toContain('set "EBBGATE_GATEWAY_URL=http://gw/paperclip"');
    expect(wrapper).toContain('set "EBBGATE_RUNNER_HOST=0.0.0.0"');
  });

  it("keeps the wrapper and explains when schtasks is missing", async () => {
    const sc = fakeSchtasks(["ENOENT"]);
    await expect(install(sc.run)).rejects.toThrow(/schtasks was not found|Task Scheduler/);
    expect(existsSync(wrapperPath)).toBe(true);
  });

  it("defaults to schtasks on win32 without an explicit serviceManager", async () => {
    const sc = fakeSchtasks();
    const result = await installAgent({
      node: "mini",
      configPath: config,
      envFile,
      wrapperPath,
      ebbgateDir: home,
      platform: "win32",
      nodeBin: "C:\\nodejs\\node.exe",
      cliPath: "C:\\ebbgate\\dist\\cli.js",
      env: { PATH: "C:\\Windows", USERPROFILE: join(dir, "home"), HOME: join(dir, "home") },
      exec: sc.run,
    });
    expect(result.kind).toBe("schtasks");
  });

  it("refuses --schtasks on Linux before writing anything", async () => {
    const sc = fakeSchtasks();
    await expect(
      install(sc.run, { platform: "linux", serviceManager: "schtasks" }),
    ).rejects.toThrow(/only supported on Windows/);
    expect(existsSync(wrapperPath)).toBe(false);
    expect(sc.calls).toEqual([]);
  });

  it("uninstall deletes the task and removes the wrapper", async () => {
    await install(fakeSchtasks().run);
    const sc = fakeSchtasks();
    const result = await uninstallAgent({
      wrapperPath,
      exec: sc.run,
      platform: "win32",
      env: { USERPROFILE: join(dir, "home"), HOME: join(dir, "home") },
    });
    expect(result).toMatchObject({ path: wrapperPath, removed: true, kind: "schtasks" });
    expect(existsSync(wrapperPath)).toBe(false);
    expect(sc.calls).toEqual([`schtasks /Delete /TN ${SCHTASKS_TASK_NAME} /F`]);

    const again = await uninstallAgent({
      wrapperPath,
      exec: fakeSchtasks(["/Delete"]).run,
      platform: "win32",
    });
    expect(again.removed).toBe(false);
  });
});
