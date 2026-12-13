import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { COLLECTOR_EXEC_OPTIONS } from "./limits.js";

const execFileAsync = promisify(execFile);

/** Runs a collector command (or a stub in tests). */
export type CollectorExec = typeof execFileAsync;

/** Reads a small text file (or a stub in tests). */
export type TextReader = (path: string) => Promise<string>;

export interface IdleSample {
  /** Idle time in whole seconds (0 when active / unknown). */
  seconds: number;
  /** True when the session reports LockedHint=yes (Linux only). */
  locked: boolean;
  source: "ioreg" | "loginctl" | "none";
  /** Why idle could not be measured (for `ebbgate status`). */
  diagnostic?: string;
}

export interface IdleCollectorOptions {
  exec?: CollectorExec;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Wall-clock now in ms (tests). */
  nowMs?: number;
  /** CLOCK_MONOTONIC now in µs (tests); defaults to `/proc/uptime`. */
  monotonicUs?: number;
  readFile?: TextReader;
  /** Override the login user name (defaults to USER / LOGNAME). */
  user?: string;
}

/** User idle time in seconds (HIDIdleTime on macOS; loginctl on Linux). */
export async function userIdleSeconds(
  execOrOpts: CollectorExec | IdleCollectorOptions = {},
): Promise<number> {
  // Back-compat: tests historically passed a bare exec stub as the first arg.
  const opts: IdleCollectorOptions =
    typeof execOrOpts === "function" ? { exec: execOrOpts } : execOrOpts;
  return (await sampleUserIdle(opts)).seconds;
}

/** Full idle sample including lock state and a diagnostic when unavailable. */
export async function sampleUserIdle(opts: IdleCollectorOptions = {}): Promise<IdleSample> {
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin") return sampleDarwinIdle(opts);
  if (platform === "linux") return sampleLinuxIdle(opts);
  return {
    seconds: 0,
    locked: false,
    source: "none",
    diagnostic: `idle collector unavailable on ${platform}`,
  };
}

async function sampleDarwinIdle(opts: IdleCollectorOptions): Promise<IdleSample> {
  const exec = opts.exec ?? execFileAsync;
  try {
    const { stdout } = await exec("ioreg", ["-c", "IOHIDSystem"], {
      encoding: "utf8",
      ...COLLECTOR_EXEC_OPTIONS,
    });
    return { seconds: parseHidIdleSeconds(stdout), locked: false, source: "ioreg" };
  } catch {
    return {
      seconds: 0,
      locked: false,
      source: "none",
      diagnostic: "ioreg unavailable",
    };
  }
}

async function sampleLinuxIdle(opts: IdleCollectorOptions): Promise<IdleSample> {
  const exec = opts.exec ?? execFileAsync;
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? ((p) => readFile(p, "utf8"));

  let sessionId: string | null;
  try {
    sessionId = await resolveLoginctlSessionId(exec, env, opts.user);
  } catch (err) {
    return {
      seconds: 0,
      locked: false,
      source: "none",
      diagnostic: `loginctl unavailable (${formatErr(err)})`,
    };
  }
  if (!sessionId) {
    return {
      seconds: 0,
      locked: false,
      source: "none",
      diagnostic: "loginctl: no active session (headless / no systemd-logind)",
    };
  }

  let stdout: string;
  try {
    const result = await exec(
      "loginctl",
      [
        "show-session",
        sessionId,
        "-p",
        "LockedHint",
        "-p",
        "IdleHint",
        "-p",
        "IdleSinceHint",
        "-p",
        "IdleSinceHintMonotonic",
      ],
      { encoding: "utf8", ...COLLECTOR_EXEC_OPTIONS },
    );
    stdout = result.stdout;
  } catch (err) {
    return {
      seconds: 0,
      locked: false,
      source: "none",
      diagnostic: `loginctl show-session failed (${formatErr(err)})`,
    };
  }

  const props = parseLoginctlSession(stdout);
  const nowMs = opts.nowMs ?? Date.now();
  let monotonicUs = opts.monotonicUs;
  if (monotonicUs === undefined && props.idleSinceHintMonotonicUs > 0) {
    monotonicUs = await readMonotonicUs(read);
  }
  const seconds = idleSecondsFromLoginctl(props, nowMs, monotonicUs);
  return { seconds, locked: props.locked, source: "loginctl" };
}

/**
 * Pick a session id for idle/lock queries: XDG_SESSION_ID, then the user's
 * Display session, then the first seat-backed session from `list-sessions`.
 */
export async function resolveLoginctlSessionId(
  exec: CollectorExec,
  env: NodeJS.ProcessEnv = process.env,
  user?: string,
): Promise<string | null> {
  const fromEnv = env.XDG_SESSION_ID?.trim();
  if (fromEnv) return fromEnv;

  const login = user ?? env.USER ?? env.LOGNAME;
  if (login) {
    try {
      const { stdout } = await exec("loginctl", ["show-user", login, "-p", "Display", "--value"], {
        encoding: "utf8",
        ...COLLECTOR_EXEC_OPTIONS,
      });
      const display = stdout.trim();
      if (display) return display;
    } catch {
      // fall through to list-sessions
    }
  }

  const { stdout } = await exec("loginctl", ["list-sessions", "--no-legend"], {
    encoding: "utf8",
    ...COLLECTOR_EXEC_OPTIONS,
  });
  return pickSessionFromList(stdout, login);
}

/** Exported for tests: first seat-backed (or any) session id from list-sessions. */
export function pickSessionFromList(listOutput: string, user?: string): string | null {
  const rows = listOutput
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      // SESSION UID USER SEAT TTY  (columns may be "-" for seat/tty)
      const parts = line.split(/\s+/);
      return {
        id: parts[0] ?? "",
        user: parts[2] ?? "",
        seat: parts[3] && parts[3] !== "-" ? parts[3] : "",
      };
    })
    .filter((r) => r.id);
  if (rows.length === 0) return null;
  const forUser = user ? rows.filter((r) => r.user === user) : rows;
  const pool = forUser.length > 0 ? forUser : rows;
  return pool.find((r) => r.seat)?.id ?? pool[0]?.id ?? null;
}

export interface LoginctlSessionProps {
  locked: boolean;
  idleHint: boolean;
  /** IdleSinceHint in microseconds (CLOCK_REALTIME), or 0. */
  idleSinceHintUs: number;
  /** IdleSinceHintMonotonic in microseconds, or 0. */
  idleSinceHintMonotonicUs: number;
}

/** Exported for tests. */
export function parseLoginctlSession(output: string): LoginctlSessionProps {
  return {
    locked: readBoolProp(output, "LockedHint"),
    idleHint: readBoolProp(output, "IdleHint"),
    idleSinceHintUs: readUintProp(output, "IdleSinceHint"),
    idleSinceHintMonotonicUs: readUintProp(output, "IdleSinceHintMonotonic"),
  };
}

/**
 * Idle seconds from loginctl properties. Prefers IdleSinceHint (wall clock),
 * then IdleSinceHintMonotonic vs current monotonic time. A locked session with
 * no timestamp still counts as idle (at least 1s) so presence can treat the
 * machine as away.
 */
export function idleSecondsFromLoginctl(
  props: LoginctlSessionProps,
  nowMs: number,
  monotonicUs?: number,
): number {
  if (props.idleSinceHintUs > 0) {
    const idleMs = nowMs - props.idleSinceHintUs / 1000;
    if (Number.isFinite(idleMs) && idleMs >= 0) return Math.floor(idleMs / 1000);
  }
  if (props.idleSinceHintMonotonicUs > 0 && monotonicUs !== undefined && monotonicUs > 0) {
    const idleUs = monotonicUs - props.idleSinceHintMonotonicUs;
    if (Number.isFinite(idleUs) && idleUs >= 0) return Math.floor(idleUs / 1e6);
  }
  if (props.locked || props.idleHint) return 1;
  return 0;
}

/** Exported for tests. */
export function parseHidIdleSeconds(ioregOutput: string): number {
  // "HIDIdleTime" = 12345678900  or  "HIDIdleTime" = <bigint>
  const m =
    /"HIDIdleTime"\s*=\s*(\d+)/.exec(ioregOutput) ?? /HIDIdleTime.*?=\s*(\d+)/.exec(ioregOutput);
  if (!m) return 0;
  const ns = Number(m[1]);
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return Math.floor(ns / 1e9);
}

async function readMonotonicUs(read: TextReader): Promise<number | undefined> {
  try {
    const text = await read("/proc/uptime");
    const seconds = Number(text.trim().split(/\s+/)[0]);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.floor(seconds * 1e6);
  } catch {
    return undefined;
  }
}

function readBoolProp(text: string, key: string): boolean {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  if (!m) return false;
  return /^(yes|true|1)$/i.test(m[1]?.trim() ?? "");
}

function readUintProp(text: string, key: string): number {
  const m = new RegExp(`^${key}=(\\d+)$`, "m").exec(text);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function formatErr(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message).split("\n")[0] ?? "error";
  }
  return String(err);
}
