import {
  applyIntensityHint,
  type EbbgateConfig,
  type Intensity,
  resolveAgentMeta,
  resolveIntensity,
  type TaskContext,
} from "@ebbgate/core";

/**
 * Capability fields (intensity / role / models) a task needs, resolved from
 * config only — never from a stored payload (I8). Absent agent intensity means
 * `medium`; an absent capability on a node means unbounded (legacy).
 */
export interface CapabilityFields extends Pick<TaskContext, "role" | "models"> {
  intensity: Intensity;
}

export function capabilityFields(
  agentId: string,
  config: Pick<EbbgateConfig, "agents">,
): CapabilityFields {
  return { intensity: resolveIntensity(agentId, config), ...resolveAgentMeta(agentId, config) };
}

/**
 * Resolve capability fields from config, then honour an optional payload
 * intensity hint **raise-only** (D9 / mutant 8). A hint can never lower the
 * configured intensity and can never touch tier.
 */
export function capabilityFieldsWithHint(
  agentId: string,
  config: Pick<EbbgateConfig, "agents">,
  hint: unknown,
): CapabilityFields {
  const fields = capabilityFields(agentId, config);
  return { ...fields, intensity: applyIntensityHint(fields.intensity, hint) };
}

/** Read an optional `intensity` hint from an untrusted request body, safely. */
export function intensityHintFrom(body: unknown): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  return (body as Record<string, unknown>).intensity;
}

/**
 * The raise-only intensity hint stored on a deferred row's payload, or
 * `undefined`. Payload JSON that cannot be parsed (or is not an object) yields no
 * hint, so callers fall back to the configured intensity. Never used for tier.
 * Shared by recovery/replay and the hintless-wake recovery in `/run`.
 */
export function storedIntensityHint(payloadJson: string): unknown {
  try {
    return intensityHintFrom(JSON.parse(payloadJson));
  } catch {
    return undefined;
  }
}
