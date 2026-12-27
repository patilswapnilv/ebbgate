/**
 * Hardware profiles, five-tier classification, and local model fit / speed
 * estimates for AgentBar and `ebbgate probe`.
 *
 * Pure: callers (CLI probe, dispatcher) supply measured numbers. Missing
 * accelerators degrade gracefully — never invent GPU capacity.
 */

/** Five hardware tiers by usable model budget (unified RAM or VRAM), up to 96–128 GB class. */
export const HARDWARE_TIERS = ["t1", "t2", "t3", "t4", "t5"] as const;
export type HardwareTier = (typeof HARDWARE_TIERS)[number];

/**
 * Budget thresholds in GB (modelBudgetGb → tier):
 * - t1: < 12   (CPU / entry; ~7–8B Q4)
 * - t2: 12–24  (≈ 14B)
 * - t3: 24–48  (≈ 32B)
 * - t4: 48–96  (≈ 70B)
 * - t5: ≥ 96   (96–128+ GB unified / VRAM class)
 */
export const HARDWARE_TIER_THRESHOLDS_GB = {
  t2: 12,
  t3: 24,
  t4: 48,
  t5: 96,
} as const;

/** Models predicted slower than this are hidden by default. */
export const SLOW_MODEL_TOK_PER_SEC = 10;

export type MemoryKind = "unified" | "discrete" | "system";
export type AcceleratorKind = "metal" | "cuda" | "rocm" | "cpu";

/** Measured / derived host profile (no secrets, safe for /status and SSE). */
export interface HardwareProfile {
  platform: string;
  arch: string;
  ramGb: number;
  freeRamGb?: number;
  vramGb: number;
  memory: MemoryKind;
  gpu?: string;
  accelerator: AcceleratorKind;
  cpuCores?: number;
  /** Detectable SIMD hints (e.g. avx2, avx512, neon). */
  simd?: string[];
  /** Memory usable for weights + KV (heuristic; operator-editable in config). */
  modelBudgetGb: number;
  tier: HardwareTier;
  notes: string[];
  /** ISO 8601 timestamp when this profile was built. */
  probedAt: string;
}

/** A local model with fit and predicted throughput for the current host. */
export interface LocalModelEstimate {
  id: string;
  providerId: string;
  /** Parameter count in billions when parsed from the tag (e.g. `:7b` → 7). */
  parameterCountB?: number;
  /** Rough weight+KV memory need at Q4 (GB). */
  estimatedMemGb: number;
  fits: boolean;
  /** Heuristic tokens/sec on this host. */
  predictedTokPerSec: number;
  /** True when predictedTokPerSec < {@link SLOW_MODEL_TOK_PER_SEC}. */
  slow: boolean;
}

export interface ClassifyHardwareInput {
  platform: string;
  arch: string;
  ramGb: number;
  freeRamGb?: number | undefined;
  vramGb?: number | undefined;
  memory?: MemoryKind | undefined;
  gpu?: string | undefined;
  accelerator?: AcceleratorKind | undefined;
  cpuCores?: number | undefined;
  simd?: string[] | undefined;
  /** Override derived budget (e.g. operator-edited). */
  modelBudgetGb?: number | undefined;
  notes?: string[] | undefined;
  probedAt?: string | undefined;
  now?: (() => Date) | undefined;
}

/** Map modelBudgetGb to one of the five tiers. */
export function classifyHardwareTier(modelBudgetGb: number): HardwareTier {
  const b = Number.isFinite(modelBudgetGb) ? Math.max(0, modelBudgetGb) : 0;
  if (b >= HARDWARE_TIER_THRESHOLDS_GB.t5) return "t5";
  if (b >= HARDWARE_TIER_THRESHOLDS_GB.t4) return "t4";
  if (b >= HARDWARE_TIER_THRESHOLDS_GB.t3) return "t3";
  if (b >= HARDWARE_TIER_THRESHOLDS_GB.t2) return "t2";
  return "t1";
}

/**
 * Derive a model-memory budget from measured RAM/VRAM.
 * Apple unified: ~67% below 48 GB, ~75% above (GPU working-set heuristic).
 * Discrete GPU: 90% of VRAM. CPU-only: 50% of system RAM.
 */
export function deriveModelBudgetGb(input: {
  ramGb: number;
  vramGb: number;
  memory: MemoryKind;
  accelerator: AcceleratorKind;
}): number {
  const ram = Math.max(0, input.ramGb);
  const vram = Math.max(0, input.vramGb);
  if (input.memory === "unified" || input.accelerator === "metal") {
    const factor = ram >= 48 ? 0.75 : 0.67;
    return round1(ram * factor);
  }
  if (input.accelerator === "cuda" || input.accelerator === "rocm" || input.memory === "discrete") {
    if (vram > 0) return round1(vram * 0.9);
  }
  return round1(ram * 0.5);
}

/** Build a complete {@link HardwareProfile} from measured fields. */
export function buildHardwareProfile(input: ClassifyHardwareInput): HardwareProfile {
  const memory = input.memory ?? (input.accelerator === "metal" ? "unified" : "system");
  const accelerator =
    input.accelerator ??
    (memory === "unified" ? "metal" : input.vramGb && input.vramGb > 0 ? "cuda" : "cpu");
  const vramGb = Math.max(0, input.vramGb ?? 0);
  const ramGb = Math.max(0, input.ramGb);
  const notes = [...(input.notes ?? [])];
  let modelBudgetGb =
    input.modelBudgetGb ?? deriveModelBudgetGb({ ramGb, vramGb, memory, accelerator });
  if (!Number.isFinite(modelBudgetGb) || modelBudgetGb <= 0) {
    modelBudgetGb = 0;
    notes.push("could not measure memory; budget set to 0 (fail safe → t1)");
  }
  // CPU-only hosts stay at most mid-tier interactive budgets for classification notes.
  if (accelerator === "cpu" && modelBudgetGb >= HARDWARE_TIER_THRESHOLDS_GB.t4) {
    notes.push("CPU-only: large RAM does not imply interactive 70B+ throughput");
  }
  const now = input.now ?? (() => new Date());
  const profile: HardwareProfile = {
    platform: input.platform,
    arch: input.arch,
    ramGb: round1(ramGb),
    vramGb: round1(vramGb),
    memory,
    accelerator,
    modelBudgetGb: round1(modelBudgetGb),
    tier: classifyHardwareTier(modelBudgetGb),
    notes,
    probedAt: input.probedAt ?? now().toISOString(),
  };
  if (input.freeRamGb !== undefined) profile.freeRamGb = round1(Math.max(0, input.freeRamGb));
  if (input.gpu) profile.gpu = input.gpu;
  if (input.cpuCores !== undefined) profile.cpuCores = input.cpuCores;
  if (input.simd && input.simd.length > 0) profile.simd = [...input.simd];
  return profile;
}

/**
 * Parse a parameter count in billions from common model tags
 * (`llama3.1:8b`, `qwen2.5-72b`, `Mixtral-8x7B` → first/largest hint).
 */
export function parseParameterCountB(modelId: string): number | undefined {
  const lower = modelId.toLowerCase();
  const moe = lower.match(/(\d+)\s*x\s*(\d+)\s*b\b/);
  if (moe) {
    const experts = Number(moe[1]);
    const each = Number(moe[2]);
    if (Number.isFinite(experts) && Number.isFinite(each)) {
      // Active params ≈ one expert for throughput; memory ≈ dense of total/2 heuristic.
      return round1(experts * each * 0.5);
    }
  }
  const m = lower.match(/(\d+(?:\.\d+)?)\s*b\b/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Q4 weight+KV rough need: ~0.6 GB per billion params + 1.5 GB overhead. */
export function estimateModelMemGb(parameterCountB: number): number {
  return round1(parameterCountB * 0.6 + 1.5);
}

/**
 * Heuristic tokens/sec from host accelerator, budget headroom and model size.
 * Conservative: CPU is slow; Metal/CUDA scale with leftover budget.
 */
export function predictTokPerSec(opts: {
  parameterCountB: number;
  estimatedMemGb: number;
  profile: Pick<HardwareProfile, "modelBudgetGb" | "accelerator" | "cpuCores" | "simd">;
}): number {
  const params = Math.max(0.1, opts.parameterCountB);
  const budget = Math.max(0.1, opts.profile.modelBudgetGb);
  const headroom = Math.max(0.05, (budget - opts.estimatedMemGb) / budget);
  const cores = Math.max(1, opts.profile.cpuCores ?? 4);
  let base: number;
  switch (opts.profile.accelerator) {
    case "metal":
      base = 55;
      break;
    case "cuda":
      base = 70;
      break;
    case "rocm":
      base = 50;
      break;
    default: {
      const avx = opts.profile.simd?.some((s) => s.startsWith("avx")) ? 1.3 : 1;
      base = 4 * Math.min(cores / 4, 2) * avx;
      break;
    }
  }
  // Throughput falls roughly with parameter count; headroom dampens swapping.
  const raw = (base * headroom * 8) / params;
  return round1(Math.max(0.5, Math.min(200, raw)));
}

/** Estimate fit + speed for one installed local model on a host profile. */
export function estimateLocalModel(
  modelId: string,
  providerId: string,
  profile: HardwareProfile,
  parameterCountB?: number,
): LocalModelEstimate {
  const params = parameterCountB ?? parseParameterCountB(modelId) ?? 7;
  const estimatedMemGb = estimateModelMemGb(params);
  const fits = estimatedMemGb <= profile.modelBudgetGb + 0.05;
  const predictedTokPerSec = fits
    ? predictTokPerSec({ parameterCountB: params, estimatedMemGb, profile })
    : 0;
  return {
    id: modelId,
    providerId,
    parameterCountB: params,
    estimatedMemGb,
    fits,
    predictedTokPerSec,
    slow: predictedTokPerSec < SLOW_MODEL_TOK_PER_SEC,
  };
}

export interface FilterLocalModelsOptions {
  /** Include models predicted < {@link SLOW_MODEL_TOK_PER_SEC} (default false). */
  includeSlow?: boolean;
  /** Include models that do not fit the budget (default false). */
  includeNoFit?: boolean;
}

/** Filter discovered local models for UI defaults (hide slow / no-fit). */
export function filterLocalModels(
  models: readonly LocalModelEstimate[],
  opts: FilterLocalModelsOptions = {},
): LocalModelEstimate[] {
  const includeSlow = opts.includeSlow === true;
  const includeNoFit = opts.includeNoFit === true;
  return models.filter((m) => {
    if (!includeNoFit && !m.fits) return false;
    if (!includeSlow && m.slow) return false;
    return true;
  });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
