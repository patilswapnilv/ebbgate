/**
 * Capability / intensity helpers for two-axis routing (presence × intensity).
 *
 * Capability is a static filter on the candidate node set. It can only narrow
 * which local nodes may take a task; it never invents a cloud path for private
 * work. Absent capability means unbounded (legacy single-node behaviour).
 */

import type { Intensity, Tier } from "./types.js";
import { INTENSITIES } from "./types.js";

/** Numeric order for intensity comparisons (`light` < `medium` < `heavy`). */
export const INTENSITY_RANK: Readonly<Record<Intensity, number>> = {
  light: 1,
  medium: 2,
  heavy: 3,
} as const;

export function isIntensity(value: unknown): value is Intensity {
  return value === "light" || value === "medium" || value === "heavy";
}

/** True when `have` is at least as capable as `need`. */
export function intensityAtLeast(have: Intensity, need: Intensity): boolean {
  return INTENSITY_RANK[have] >= INTENSITY_RANK[need];
}

/**
 * Honour a payload intensity hint only by raising. A hint can never lower the
 * configured intensity (same "stricter only" rule as `issuePrivate` for tiers).
 */
export function raiseIntensity(base: Intensity, hint?: Intensity): Intensity {
  if (!hint) return base;
  return INTENSITY_RANK[hint] > INTENSITY_RANK[base] ? hint : base;
}

/**
 * Heuristic mapping from model-budget GB to max intensity (D11 in the two-axis
 * spec). Used by the hardware probe; kept here so tests share one source of truth.
 *
 * - `< 12` → light (≲ 8B at Q4)
 * - `< 48` → medium (≈ 14B–32B)
 * - `≥ 48` → heavy (≈ 70B+ at Q4)
 */
export function intensityFromBudget(modelBudgetGb: number): Intensity {
  if (!(Number.isFinite(modelBudgetGb) && modelBudgetGb >= 0)) return "light";
  if (modelBudgetGb < 12) return "light";
  if (modelBudgetGb < 48) return "medium";
  return "heavy";
}

/** The subset of a node's capability that `fits()` inspects. */
export interface CapabilityLike {
  maxIntensity: Intensity;
  models?: readonly string[];
}

/** What a task needs from a node on the capability axis. */
export interface TaskCapabilityNeed {
  intensity: Intensity;
  models?: { local?: string; cloud?: string };
}

/**
 * Axis 2: can this node ever run this task (static capability)?
 * Absent capability = unbounded (legacy).
 */
export function fits(
  capability: CapabilityLike | undefined | null,
  task: TaskCapabilityNeed,
): boolean {
  if (!capability) return true;
  if (!intensityAtLeast(capability.maxIntensity, task.intensity)) return false;
  const pinned = task.models?.local;
  return !pinned || (capability.models ?? []).includes(pinned);
}

/** A node with no `tiers` list accepts every tier. */
export function acceptsTier(tiers: readonly Tier[] | undefined | null, tier: Tier): boolean {
  return !tiers || tiers.includes(tier);
}

/** Two-axis filtering is opt-in via `routing.mode: two-axis`. */
export function isTwoAxisMode(routing: { mode?: string } | undefined | null): boolean {
  return routing?.mode === "two-axis";
}

export { INTENSITIES };
