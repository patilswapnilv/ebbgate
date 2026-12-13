import { describe, expect, it } from "vitest";
import {
  onBattery,
  parseWin32Battery,
  sampleBattery,
  WIN32_BATTERY_PS,
} from "../src/collectors/battery.js";
import {
  parseWin32IdleSeconds,
  sampleUserIdle,
  userIdleSeconds,
  WIN32_IDLE_PS,
} from "../src/collectors/idle.js";
import { COLLECTOR_TIMEOUT_MS } from "../src/collectors/limits.js";

type ExecStub = (
  cmd: string,
  args: string[],
  opts?: { timeout?: number; killSignal?: string },
) => Promise<{ stdout: string; stderr: string }>;

describe("Win32 idle (GetLastInputInfo)", () => {
  it("embeds GetLastInputInfo / GetTickCount64 in the PowerShell probe", () => {
    expect(WIN32_IDLE_PS).toMatch(/GetLastInputInfo/);
    expect(WIN32_IDLE_PS).toMatch(/GetTickCount64/);
    expect(WIN32_IDLE_PS).toMatch(/idleSeconds=/);
  });

  it("parses idleSeconds=N from PowerShell output", () => {
    expect(parseWin32IdleSeconds("idleSeconds=42\r\n")).toBe(42);
    expect(parseWin32IdleSeconds("idleSeconds=0")).toBe(0);
    expect(parseWin32IdleSeconds("garbage")).toBe(0);
  });

  it("samples idle via injected powershell.exe", async () => {
    const exec: ExecStub = async (cmd, args, opts) => {
      expect(cmd).toBe("powershell.exe");
      expect(args).toEqual([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        WIN32_IDLE_PS,
      ]);
      expect(opts?.timeout).toBe(COLLECTOR_TIMEOUT_MS);
      expect(opts?.killSignal).toBe("SIGKILL");
      return { stdout: "idleSeconds=17\r\n", stderr: "" };
    };
    const sample = await sampleUserIdle({ platform: "win32", exec: exec as never });
    expect(sample).toMatchObject({ source: "lastinput", locked: false, seconds: 17 });
    expect(await userIdleSeconds({ platform: "win32", exec: exec as never })).toBe(17);
  });

  it("falls back cleanly when PowerShell / last-input fails (headless / CI)", async () => {
    const exec: ExecStub = async () => {
      throw new Error("spawn powershell.exe ENOENT");
    };
    const sample = await sampleUserIdle({ platform: "win32", exec: exec as never });
    expect(sample.source).toBe("none");
    expect(sample.seconds).toBe(0);
    expect(sample.diagnostic).toMatch(/Win32 idle unavailable/);
  });
});

describe("Win32 battery (Win32_Battery CIM)", () => {
  it("embeds Get-CimInstance Win32_Battery in the PowerShell probe", () => {
    expect(WIN32_BATTERY_PS).toMatch(/Get-CimInstance/);
    expect(WIN32_BATTERY_PS).toMatch(/Win32_Battery/);
    expect(WIN32_BATTERY_PS).toMatch(/onBattery=/);
  });

  it("parses discharging laptop output", () => {
    expect(parseWin32Battery("onBattery=true\r\npercent=64\r\n")).toMatchObject({
      onBattery: true,
      percent: 64,
      source: "cim",
    });
  });

  it("parses charging / AC laptop output", () => {
    expect(parseWin32Battery("onBattery=false\npercent=100\n")).toMatchObject({
      onBattery: false,
      percent: 100,
      source: "cim",
    });
  });

  it("treats desktop with no battery as AC", () => {
    expect(parseWin32Battery("onBattery=false\r\n")).toEqual({
      onBattery: false,
      source: "cim",
    });
  });

  it("samples on-battery via injected powershell.exe", async () => {
    const exec: ExecStub = async (cmd, args) => {
      expect(cmd).toBe("powershell.exe");
      expect(args[args.length - 1]).toBe(WIN32_BATTERY_PS);
      return { stdout: "onBattery=true\r\npercent=55\r\n", stderr: "" };
    };
    const sample = await sampleBattery({ platform: "win32", exec: exec as never });
    expect(sample).toMatchObject({ onBattery: true, percent: 55, source: "cim" });
  });

  it("treats empty CIM (desktop) as AC through the collector", async () => {
    const exec: ExecStub = async () => ({ stdout: "onBattery=false\r\n", stderr: "" });
    const sample = await sampleBattery({ platform: "win32", exec: exec as never });
    expect(sample).toEqual({ onBattery: false, source: "cim" });
    expect(await onBattery({ platform: "win32", exec: exec as never })).toBe(false);
  });

  it("never crashes when PowerShell / CIM is unavailable", async () => {
    const exec: ExecStub = async () => {
      throw new Error("spawn powershell.exe ENOENT");
    };
    const sample = await sampleBattery({ platform: "win32", exec: exec as never });
    expect(sample.onBattery).toBe(false);
    expect(sample.source).toBe("none");
    expect(sample.diagnostic).toMatch(/Win32 battery unavailable/);
  });

  it("passes collector timeout + SIGKILL to powershell.exe", async () => {
    let seen: { timeout?: number; killSignal?: string } | undefined;
    const exec: ExecStub = async (_c, _a, opts) => {
      seen = opts;
      throw new Error("stub");
    };
    await onBattery({ platform: "win32", exec: exec as never });
    expect(seen?.timeout).toBe(COLLECTOR_TIMEOUT_MS);
    expect(seen?.killSignal).toBe("SIGKILL");
  });
});
