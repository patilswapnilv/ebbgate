import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CollectorExec, TextReader } from "./idle.js";
import { COLLECTOR_EXEC_OPTIONS } from "./limits.js";

const execFileAsync = promisify(execFile);

export interface BatterySample {
  /** True when drawing from battery (not AC). Desktops without a battery → false. */
  onBattery: boolean;
  /** Battery percentage 0–100 when known. */
  percent?: number;
  source: "pmset" | "upower" | "sysfs" | "none";
  /** Why battery could not be measured (for `ebbgate status`). */
  diagnostic?: string;
}

export interface BatteryCollectorOptions {
  exec?: CollectorExec;
  platform?: NodeJS.Platform;
  readFile?: TextReader;
  /** List directory names under a path (tests stub `/sys/class/power_supply`). */
  readdir?: (path: string) => Promise<string[]>;
  /** Override sysfs power_supply root (default `/sys/class/power_supply`). */
  sysfsRoot?: string;
}

/** True when drawing from battery (not AC). */
export async function onBattery(
  execOrOpts: CollectorExec | BatteryCollectorOptions = {},
): Promise<boolean> {
  const opts: BatteryCollectorOptions =
    typeof execOrOpts === "function" ? { exec: execOrOpts } : execOrOpts;
  return (await sampleBattery(opts)).onBattery;
}

/** Full battery sample including source and a diagnostic when unavailable. */
export async function sampleBattery(opts: BatteryCollectorOptions = {}): Promise<BatterySample> {
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin") return sampleDarwinBattery(opts);
  if (platform === "linux") return sampleLinuxBattery(opts);
  return {
    onBattery: false,
    source: "none",
    diagnostic: `battery collector unavailable on ${platform}`,
  };
}

async function sampleDarwinBattery(opts: BatteryCollectorOptions): Promise<BatterySample> {
  const exec = opts.exec ?? execFileAsync;
  try {
    const { stdout } = await exec("pmset", ["-g", "batt"], {
      encoding: "utf8",
      ...COLLECTOR_EXEC_OPTIONS,
    });
    return { onBattery: parseOnBattery(stdout), source: "pmset" };
  } catch {
    return { onBattery: false, source: "none", diagnostic: "pmset unavailable" };
  }
}

async function sampleLinuxBattery(opts: BatteryCollectorOptions): Promise<BatterySample> {
  const exec = opts.exec ?? execFileAsync;
  const upower = await sampleUpower(exec);
  if (upower) return upower;

  const sysfs = await sampleSysfsBattery(opts);
  if (sysfs) return sysfs;

  return {
    onBattery: false,
    source: "none",
    diagnostic: "upower and /sys/class/power_supply unavailable",
  };
}

async function sampleUpower(exec: CollectorExec): Promise<BatterySample | null> {
  try {
    // DisplayDevice aggregates AC + battery on desktops and laptops.
    const { stdout } = await exec(
      "upower",
      ["-i", "/org/freedesktop/UPower/devices/DisplayDevice"],
      { encoding: "utf8", ...COLLECTOR_EXEC_OPTIONS },
    );
    return parseUpowerDisplay(stdout);
  } catch {
    // Fall through to enumerating battery devices, then sysfs.
  }

  try {
    const { stdout: listed } = await exec("upower", ["-e"], {
      encoding: "utf8",
      ...COLLECTOR_EXEC_OPTIONS,
    });
    const batteries = listed
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /battery/i.test(l));
    if (batteries.length === 0) {
      // upower works but there is no battery → desktop AC.
      return { onBattery: false, source: "upower" };
    }
    const { stdout } = await exec("upower", ["-i", batteries[0] as string], {
      encoding: "utf8",
      ...COLLECTOR_EXEC_OPTIONS,
    });
    return parseUpowerBattery(stdout);
  } catch {
    return null;
  }
}

async function sampleSysfsBattery(opts: BatteryCollectorOptions): Promise<BatterySample | null> {
  const root = opts.sysfsRoot ?? "/sys/class/power_supply";
  const read = opts.readFile ?? ((p) => readFile(p, "utf8"));
  const list = opts.readdir ?? ((p) => readdir(p));

  let names: string[];
  try {
    names = await list(root);
  } catch {
    return null;
  }

  let sawBattery = false;
  let discharging = false;
  let percent: number | undefined;
  let mainsOnline: boolean | undefined;

  for (const name of names) {
    let type: string;
    try {
      type = (await read(join(root, name, "type"))).trim();
    } catch {
      continue;
    }

    if (/^Battery$/i.test(type)) {
      sawBattery = true;
      try {
        const status = (await read(join(root, name, "status"))).trim();
        if (/^Discharging$/i.test(status)) discharging = true;
      } catch {
        // ignore
      }
      if (percent === undefined) {
        try {
          const raw = (await read(join(root, name, "capacity"))).trim();
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 0 && n <= 100) percent = Math.round(n);
        } catch {
          // ignore
        }
      }
    } else if (/^(Mains|ADP|AC)$/i.test(type) || /^(AC|ADP)/i.test(name)) {
      try {
        const online = (await read(join(root, name, "online"))).trim();
        mainsOnline = online === "1" || /^yes$/i.test(online);
      } catch {
        // ignore
      }
    }
  }

  if (!sawBattery && mainsOnline === undefined && names.length === 0) {
    return null;
  }

  // Desktop with no battery → AC. Laptop discharging → on battery.
  // If we saw batteries and mains is explicitly offline, treat as on battery.
  let onBatt = discharging;
  if (!onBatt && sawBattery && mainsOnline === false) onBatt = true;

  return {
    onBattery: onBatt,
    ...(percent !== undefined ? { percent } : {}),
    source: "sysfs",
  };
}

/** Exported for tests. */
export function parseOnBattery(pmsetOutput: string): boolean {
  // "Now drawing from 'Battery Power'" vs "'AC Power'"
  if (/drawing from ['"]Battery Power['"]/i.test(pmsetOutput)) return true;
  if (/drawing from ['"]AC Power['"]/i.test(pmsetOutput)) return false;
  // No battery line at all (desktop) → treat as plugged in.
  if (!/InternalBattery/i.test(pmsetOutput) && !/Battery/i.test(pmsetOutput)) return false;
  return /Battery Power/i.test(pmsetOutput) && !/AC Power/i.test(pmsetOutput);
}

/** Exported for tests: DisplayDevice / battery device dump from `upower -i`. */
export function parseUpowerDisplay(output: string): BatterySample {
  const onBatt = readUpowerBool(output, "on-battery");
  const percent = readUpowerPercent(output);
  // No battery present (desktop): on-battery is false / absent.
  if (!/battery|percentage|percentage:/i.test(output) && onBatt === false) {
    return { onBattery: false, source: "upower" };
  }
  return {
    onBattery: onBatt,
    ...(percent !== undefined ? { percent } : {}),
    source: "upower",
  };
}

/** Exported for tests. */
export function parseUpowerBattery(output: string): BatterySample {
  const state = readUpowerString(output, "state")?.toLowerCase() ?? "";
  const percent = readUpowerPercent(output);
  const onBattery =
    state === "discharging" ||
    (readUpowerBool(output, "on-battery") && state !== "charging" && state !== "fully-charged");
  return {
    onBattery,
    ...(percent !== undefined ? { percent } : {}),
    source: "upower",
  };
}

function readUpowerBool(text: string, key: string): boolean {
  const m = new RegExp(`^\\s*${key}:\\s*(yes|no|true|false)\\s*$`, "im").exec(text);
  if (!m) return false;
  return /^(yes|true)$/i.test(m[1] ?? "");
}

function readUpowerString(text: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*${key}:\\s*(.+)\\s*$`, "im").exec(text);
  return m?.[1]?.trim();
}

function readUpowerPercent(text: string): number | undefined {
  const m = /^\s*percentage:\s*(\d+(?:\.\d+)?)\s*%?\s*$/im.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0 || n > 100) return undefined;
  return Math.round(n);
}
