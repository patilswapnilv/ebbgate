import { describe, expect, it } from "vitest";
import {
  onBattery,
  parseUpowerBattery,
  parseUpowerDisplay,
  sampleBattery,
} from "../src/collectors/battery.js";
import {
  idleSecondsFromLoginctl,
  parseLoginctlSession,
  pickSessionFromList,
  sampleUserIdle,
  userIdleSeconds,
} from "../src/collectors/idle.js";
import { COLLECTOR_TIMEOUT_MS } from "../src/collectors/limits.js";

type ExecStub = (
  cmd: string,
  args: string[],
  opts?: { timeout?: number; killSignal?: string },
) => Promise<{ stdout: string; stderr: string }>;

describe("loginctl idle / lock", () => {
  it("parses LockedHint, IdleHint and idle-since timestamps", () => {
    const props = parseLoginctlSession(`
LockedHint=yes
IdleHint=yes
IdleSinceHint=1700000000000000
IdleSinceHintMonotonic=123456789000
`);
    expect(props).toEqual({
      locked: true,
      idleHint: true,
      idleSinceHintUs: 1_700_000_000_000_000,
      idleSinceHintMonotonicUs: 123_456_789_000,
    });
  });

  it("computes idle seconds from IdleSinceHint (wall clock)", () => {
    // IdleSinceHint is µs since epoch. At now=10_000ms, 1_000_000µs (=1_000ms) → 9s idle.
    const props = parseLoginctlSession(`IdleHint=yes\nIdleSinceHint=1000000\n`);
    expect(idleSecondsFromLoginctl(props, 10_000)).toBe(9);
  });

  it("computes idle seconds from IdleSinceHintMonotonic", () => {
    const props = parseLoginctlSession(
      `IdleHint=yes\nIdleSinceHint=0\nIdleSinceHintMonotonic=5000000\n`,
    );
    expect(idleSecondsFromLoginctl(props, 0, 8_000_000)).toBe(3);
  });

  it("treats locked/idle-without-timestamp as at least 1s idle", () => {
    const locked = {
      locked: true,
      idleHint: false,
      idleSinceHintUs: 0,
      idleSinceHintMonotonicUs: 0,
    };
    const idleOnly = {
      locked: false,
      idleHint: true,
      idleSinceHintUs: 0,
      idleSinceHintMonotonicUs: 0,
    };
    expect(idleSecondsFromLoginctl(locked, 0)).toBe(1);
    expect(idleSecondsFromLoginctl(idleOnly, 0)).toBe(1);
  });

  it("returns 0 when the session is active", () => {
    expect(
      idleSecondsFromLoginctl(
        { locked: false, idleHint: false, idleSinceHintUs: 0, idleSinceHintMonotonicUs: 0 },
        0,
      ),
    ).toBe(0);
  });

  it("picks a seat-backed session for the current user", () => {
    const list = `
2 1000 alice - -
3 1000 alice seat0 tty2
4 1001 bob seat0 tty3
`;
    expect(pickSessionFromList(list, "alice")).toBe("3");
    expect(pickSessionFromList(list)).toBe("3");
  });

  it("samples locked idle via injected loginctl", async () => {
    const exec: ExecStub = async (cmd, args) => {
      expect(cmd).toBe("loginctl");
      if (args[0] === "show-user") return { stdout: "42\n", stderr: "" };
      if (args[0] === "show-session") {
        return {
          stdout: `LockedHint=yes
IdleHint=yes
IdleSinceHint=1000000
IdleSinceHintMonotonic=0
`,
          stderr: "",
        };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const sample = await sampleUserIdle({
      platform: "linux",
      exec: exec as never,
      env: { USER: "alice" },
      nowMs: 10_000,
    });
    expect(sample).toMatchObject({ source: "loginctl", locked: true, seconds: 9 });
  });

  it("falls back cleanly when loginctl is missing (headless)", async () => {
    const exec: ExecStub = async () => {
      throw new Error("spawn loginctl ENOENT");
    };
    const sample = await sampleUserIdle({ platform: "linux", exec: exec as never });
    expect(sample.source).toBe("none");
    expect(sample.seconds).toBe(0);
    expect(sample.diagnostic).toMatch(/loginctl unavailable/);
    expect(await userIdleSeconds({ platform: "linux", exec: exec as never })).toBe(0);
  });

  it("falls back when there is no session", async () => {
    const exec: ExecStub = async (_cmd, args) => {
      if (args[0] === "show-user") return { stdout: "\n", stderr: "" };
      if (args[0] === "list-sessions") return { stdout: "\n", stderr: "" };
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const sample = await sampleUserIdle({
      platform: "linux",
      exec: exec as never,
      env: { USER: "alice" },
    });
    expect(sample.source).toBe("none");
    expect(sample.diagnostic).toMatch(/no active session/);
  });

  it("passes collector timeout + SIGKILL to loginctl", async () => {
    let seen: { timeout?: number; killSignal?: string } | undefined;
    const exec: ExecStub = async (_c, _a, opts) => {
      seen = opts;
      throw new Error("stub");
    };
    await userIdleSeconds({ platform: "linux", exec: exec as never, env: { XDG_SESSION_ID: "1" } });
    expect(seen?.timeout).toBe(COLLECTOR_TIMEOUT_MS);
    expect(seen?.killSignal).toBe("SIGKILL");
  });
});

describe("upower / sysfs battery", () => {
  it("parses DisplayDevice on-battery and percentage", () => {
    const sample = parseUpowerDisplay(`
  native-path:          /sys/devices/LNXSYSTM:00
  power supply:         yes
  has history:          yes
  present:              yes
  on-battery:           yes
  percentage:           64%
`);
    expect(sample).toMatchObject({ onBattery: true, percent: 64, source: "upower" });
  });

  it("treats AC-powered DisplayDevice as not on battery", () => {
    expect(
      parseUpowerDisplay(`on-battery:           no\n  percentage:           100%\n`).onBattery,
    ).toBe(false);
  });

  it("parses a discharging battery device", () => {
    expect(
      parseUpowerBattery(`state:               discharging\n    percentage:          42.1%\n`),
    ).toMatchObject({ onBattery: true, percent: 42, source: "upower" });
  });

  it("samples on-battery via injected upower DisplayDevice", async () => {
    const exec: ExecStub = async (cmd, args) => {
      expect(cmd).toBe("upower");
      expect(args).toEqual(["-i", "/org/freedesktop/UPower/devices/DisplayDevice"]);
      return {
        stdout: "  on-battery:           yes\n  percentage:           55%\n",
        stderr: "",
      };
    };
    const sample = await sampleBattery({ platform: "linux", exec: exec as never });
    expect(sample).toMatchObject({ onBattery: true, percent: 55, source: "upower" });
  });

  it("treats upower with no battery devices as AC (desktop)", async () => {
    const exec: ExecStub = async (_cmd, args) => {
      if (args[0] === "-i") throw new Error("DisplayDevice missing");
      if (args[0] === "-e") {
        return { stdout: "/org/freedesktop/UPower/devices/line_power_AC\n", stderr: "" };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const sample = await sampleBattery({ platform: "linux", exec: exec as never });
    expect(sample).toEqual({ onBattery: false, source: "upower" });
  });

  it("falls back to /sys/class/power_supply when upower is missing", async () => {
    const files: Record<string, string> = {
      "/sys/class/power_supply/BAT0/type": "Battery\n",
      "/sys/class/power_supply/BAT0/status": "Discharging\n",
      "/sys/class/power_supply/BAT0/capacity": "77\n",
      "/sys/class/power_supply/AC/type": "Mains\n",
      "/sys/class/power_supply/AC/online": "0\n",
    };
    const sample = await sampleBattery({
      platform: "linux",
      exec: (async () => {
        throw new Error("spawn upower ENOENT");
      }) as never,
      readdir: async () => ["BAT0", "AC"],
      readFile: async (p) => {
        const v = files[p];
        if (v === undefined) throw new Error(`missing ${p}`);
        return v;
      },
    });
    expect(sample).toMatchObject({ onBattery: true, percent: 77, source: "sysfs" });
  });

  it("treats sysfs desktop (mains only) as AC", async () => {
    const sample = await sampleBattery({
      platform: "linux",
      exec: (async () => {
        throw new Error("no upower");
      }) as never,
      readdir: async () => ["AC"],
      readFile: async (p) => {
        if (p.endsWith("/type")) return "Mains\n";
        if (p.endsWith("/online")) return "1\n";
        throw new Error(p);
      },
    });
    expect(sample).toMatchObject({ onBattery: false, source: "sysfs" });
  });

  it("never crashes when both upower and sysfs are gone", async () => {
    const sample = await sampleBattery({
      platform: "linux",
      exec: (async () => {
        throw new Error("no upower");
      }) as never,
      readdir: async () => {
        throw new Error("enoent");
      },
    });
    expect(sample.onBattery).toBe(false);
    expect(sample.source).toBe("none");
    expect(sample.diagnostic).toMatch(/unavailable/);
    expect(
      await onBattery({
        platform: "linux",
        exec: (async () => {
          throw new Error("no");
        }) as never,
        readdir: async () => {
          throw new Error("no");
        },
      }),
    ).toBe(false);
  });
});
