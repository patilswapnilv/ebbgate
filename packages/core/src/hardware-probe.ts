/**
 * Cross-platform hardware probe for `ebbgate probe` / init.
 *
 * Injectable I/O (exec, fetch, readFile, platform) — never throws; missing
 * binaries and offline hosts degrade to CPU-only / lower tier with notes.
 */

import { execFile as execFileCb } from "node:child_process";
import { readFile as readFileCb } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { promisify } from "node:util";
import {
  type AcceleratorKind,
  buildHardwareProfile,
  type HardwareProfile,
  type MemoryKind,
} from "./hardware.js";
import { LOCAL_OPENAI_COMPAT_CANDIDATES } from "./providers.js";

const execFile = promisify(execFileCb);

export interface ProbeExecResult {
  stdout: string;
  stderr: string;
}

export interface HardwareProbeDeps {
  exec?: (
    file: string,
    args: string[],
    opts: { timeout: number; encoding: "utf8" },
  ) => Promise<ProbeExecResult>;
  fetch?: typeof fetch;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  platform?: NodeJS.Platform;
  arch?: string;
  totalRamBytes?: () => number;
  freeRamBytes?: () => number;
  cpuCount?: () => number;
  timeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 5_000;

export async function probeHardware(deps: HardwareProbeDeps = {}): Promise<HardwareProfile> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exec =
    deps.exec ??
    (async (file, args, opts) => {
      const r = await execFile(file, args, { timeout: opts.timeout, encoding: "utf8" });
      return { stdout: String(r.stdout), stderr: String(r.stderr) };
    });
  const readFile =
    deps.readFile ?? ((path, encoding) => readFileCb(path, encoding) as Promise<string>);
  const totalRamBytes = deps.totalRamBytes ?? (() => totalmem());
  const freeRamBytes = deps.freeRamBytes ?? (() => freemem());
  const cpuCount = deps.cpuCount ?? (() => cpus().length);
  const notes: string[] = [];

  const ramGb = bytesToGb(totalRamBytes());
  const freeRamGb = bytesToGb(freeRamBytes());
  const cpuCores = cpuCount();

  let vramGb = 0;
  let memory: MemoryKind = "system";
  let accelerator: AcceleratorKind = "cpu";
  let gpu: string | undefined;
  let simd: string[] = [];

  if (platform === "darwin" && arch === "arm64") {
    memory = "unified";
    accelerator = "metal";
    const brand = await safeExec(exec, "sysctl", ["-n", "machdep.cpu.brand_string"], timeoutMs);
    if (brand) gpu = brand.trim() || undefined;
    const memsize = await safeExec(exec, "sysctl", ["-n", "hw.memsize"], timeoutMs);
    // Prefer sysctl when available (more accurate than os.totalmem on some hosts).
    let measuredRam = ramGb;
    if (memsize) {
      const n = Number(memsize.trim());
      if (Number.isFinite(n) && n > 0) measuredRam = bytesToGb(n);
    }
    simd = ["neon"];
    notes.push("Apple Silicon unified memory; Metal assumed available");
    return buildHardwareProfile({
      platform,
      arch,
      ramGb: measuredRam,
      freeRamGb,
      vramGb: 0,
      memory,
      gpu,
      accelerator,
      cpuCores,
      simd,
      notes,
      now: deps.now,
    });
  }

  if (platform === "darwin") {
    memory = "system";
    accelerator = "cpu";
    notes.push("Intel macOS: treating as system RAM / CPU (no Metal unified budget)");
    simd = ["sse4"];
  } else if (platform === "linux") {
    const meminfo = await safeRead(readFile, "/proc/meminfo");
    let measuredRam = ramGb;
    let measuredFree = freeRamGb;
    if (meminfo) {
      const total = parseMeminfoKb(meminfo, "MemTotal");
      const available =
        parseMeminfoKb(meminfo, "MemAvailable") ?? parseMeminfoKb(meminfo, "MemFree");
      if (total !== undefined) measuredRam = kbToGb(total);
      if (available !== undefined) measuredFree = kbToGb(available);
    }

    const nvidia = await probeNvidia(exec, timeoutMs);
    if (nvidia) {
      accelerator = "cuda";
      memory = "discrete";
      vramGb = nvidia.vramGb;
      gpu = nvidia.name;
      notes.push(...nvidia.notes);
    } else {
      const amd = await probeAmd(exec, readFile, timeoutMs);
      if (amd) {
        accelerator = "rocm";
        memory = "discrete";
        vramGb = amd.vramGb;
        gpu = amd.name;
        notes.push(...amd.notes);
      } else {
        notes.push("no nvidia-smi / rocm-smi (or empty); CPU-only fallback");
      }
    }

    simd = await probeLinuxSimd(readFile);
    return buildHardwareProfile({
      platform,
      arch,
      ramGb: measuredRam,
      freeRamGb: measuredFree,
      vramGb,
      memory,
      gpu,
      accelerator,
      cpuCores,
      simd,
      notes,
      now: deps.now,
    });
  } else if (platform === "win32") {
    notes.push("Windows hardware probe is best-effort (os.totalmem / freemem; no GPU SMI yet)");
  } else {
    notes.push(`unsupported platform ${platform}; CPU-only profile`);
  }

  return buildHardwareProfile({
    platform,
    arch,
    ramGb,
    freeRamGb,
    vramGb,
    memory,
    gpu,
    accelerator,
    cpuCores,
    simd,
    notes,
    now: deps.now,
  });
}

export interface DiscoveredRuntime {
  id: string;
  kind: "ollama" | "openai-compat";
  baseUrl: string;
  models: string[];
}

/** Probe Ollama + common local OpenAI-compatible ports. Never throws. */
export async function discoverLocalRuntimes(
  deps: Pick<HardwareProbeDeps, "fetch" | "timeoutMs"> & {
    ollamaUrl?: string;
    extra?: Array<{ id: string; baseUrl: string }>;
  } = {},
): Promise<DiscoveredRuntime[]> {
  const fetchFn = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 800;
  const found: DiscoveredRuntime[] = [];

  const ollamaUrl = deps.ollamaUrl ?? "http://127.0.0.1:11434";
  const ollamaModels = await probeOllamaModels(fetchFn, ollamaUrl, timeoutMs);
  if (ollamaModels) {
    found.push({ id: "ollama", kind: "ollama", baseUrl: ollamaUrl, models: ollamaModels });
  }

  const candidates = [
    ...LOCAL_OPENAI_COMPAT_CANDIDATES.map((c) => ({ id: c.id, baseUrl: c.baseUrl })),
    ...(deps.extra ?? []),
  ];
  for (const c of candidates) {
    const models = await probeOpenAiCompatModels(fetchFn, c.baseUrl, timeoutMs);
    if (models) {
      found.push({ id: c.id, kind: "openai-compat", baseUrl: c.baseUrl, models });
    }
  }
  return found;
}

async function probeNvidia(
  exec: NonNullable<HardwareProbeDeps["exec"]>,
  timeoutMs: number,
): Promise<{ vramGb: number; name: string; notes: string[] } | null> {
  const out = await safeExec(
    exec,
    "nvidia-smi",
    ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
    timeoutMs,
  );
  if (!out) return null;
  const notes: string[] = [];
  let totalMiB = 0;
  const names: string[] = [];
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map((p) => p.trim());
    if (parts.length < 2) continue;
    const name = parts[0] ?? "";
    const miB = Number(parts[1]);
    if (name) names.push(name);
    if (Number.isFinite(miB) && miB > 0) totalMiB += miB;
  }
  if (totalMiB <= 0 && names.length === 0) {
    notes.push("nvidia-smi present but returned no GPUs");
    return null;
  }
  notes.push("NVIDIA GPU detected via nvidia-smi");
  return {
    vramGb: Math.round((totalMiB / 1024) * 10) / 10,
    name: names.join(" + ") || "NVIDIA GPU",
    notes,
  };
}

async function probeAmd(
  exec: NonNullable<HardwareProbeDeps["exec"]>,
  readFile: NonNullable<HardwareProbeDeps["readFile"]>,
  timeoutMs: number,
): Promise<{ vramGb: number; name: string; notes: string[] } | null> {
  const jsonOut = await safeExec(exec, "rocm-smi", ["--showmeminfo", "vram", "--json"], timeoutMs);
  if (jsonOut) {
    const parsed = parseRocmJsonVram(jsonOut);
    if (parsed) {
      return {
        ...parsed,
        notes: ["AMD GPU detected via rocm-smi --json"],
      };
    }
  }
  const textOut = await safeExec(exec, "rocm-smi", ["--showmeminfo", "vram"], timeoutMs);
  if (textOut) {
    const m = textOut.match(/(\d+)\s*(MiB|GiB|MB|GB)/i);
    if (m) {
      const n = Number(m[1]);
      const unit = (m[2] ?? "").toLowerCase();
      const gb = unit.startsWith("g") ? n : Math.round((n / 1024) * 10) / 10;
      if (Number.isFinite(gb) && gb > 0) {
        return { vramGb: gb, name: "AMD GPU", notes: ["AMD GPU detected via rocm-smi text"] };
      }
    }
  }
  // sysfs fallback (card0)
  const sysfs = await safeRead(readFile, "/sys/class/drm/card0/device/mem_info_vram_total");
  if (sysfs) {
    const bytes = Number(sysfs.trim());
    if (Number.isFinite(bytes) && bytes > 0) {
      return {
        vramGb: bytesToGb(bytes),
        name: "AMD GPU",
        notes: ["AMD VRAM from sysfs mem_info_vram_total"],
      };
    }
  }
  return null;
}

function parseRocmJsonVram(raw: string): { vramGb: number; name: string } | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    let total = 0;
    for (const value of Object.values(data)) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(row)) {
        if (!/vram/i.test(k) || !/total/i.test(k)) continue;
        const n = typeof v === "number" ? v : Number(String(v).replace(/[^\d.]/g, ""));
        if (Number.isFinite(n) && n > 0) {
          // rocm-smi JSON is usually bytes
          total += n > 1_000_000 ? n : n * 1024 * 1024;
        }
      }
    }
    if (total <= 0) return null;
    return { vramGb: bytesToGb(total), name: "AMD GPU" };
  } catch {
    return null;
  }
}

async function probeLinuxSimd(
  readFile: NonNullable<HardwareProbeDeps["readFile"]>,
): Promise<string[]> {
  const cpuinfo = await safeRead(readFile, "/proc/cpuinfo");
  if (!cpuinfo) return [];
  const flagsLine = cpuinfo
    .split("\n")
    .find((l) => l.startsWith("flags") || l.startsWith("Features"));
  if (!flagsLine) return [];
  const flags = new Set(flagsLine.split(":")[1]?.toLowerCase().trim().split(/\s+/) ?? []);
  const out: string[] = [];
  for (const f of ["avx512f", "avx2", "avx", "sse4_2", "neon", "asimd"]) {
    if (flags.has(f)) out.push(f === "asimd" ? "neon" : f);
  }
  return [...new Set(out)];
}

async function probeOllamaModels(
  fetchFn: typeof fetch,
  baseUrl: string,
  timeoutMs: number,
): Promise<string[] | null> {
  try {
    const res = await fetchFn(new URL("/api/tags", baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (body.models ?? [])
      .map((m) => m.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    return models;
  } catch {
    return null;
  }
}

async function probeOpenAiCompatModels(
  fetchFn: typeof fetch,
  baseUrl: string,
  timeoutMs: number,
): Promise<string[] | null> {
  try {
    const url = baseUrl.endsWith("/models") ? baseUrl : `${baseUrl.replace(/\/+$/, "")}/models`;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = (body.data ?? [])
      .map((m) => m.id)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    return models;
  } catch {
    return null;
  }
}

async function safeExec(
  exec: NonNullable<HardwareProbeDeps["exec"]>,
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  try {
    const r = await exec(file, args, { timeout: timeoutMs, encoding: "utf8" });
    return r.stdout;
  } catch {
    return null;
  }
}

async function safeRead(
  readFile: NonNullable<HardwareProbeDeps["readFile"]>,
  path: string,
): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parseMeminfoKb(text: string, key: string): number | undefined {
  const re = new RegExp(`^${key}:\\s+(\\d+)`, "m");
  const m = text.match(re);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function bytesToGb(n: number): number {
  return Math.round((n / 1024 ** 3) * 10) / 10;
}

function kbToGb(kb: number): number {
  return Math.round((kb / 1024 ** 2) * 10) / 10;
}
