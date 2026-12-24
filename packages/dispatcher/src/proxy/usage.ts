/**
 * Shared cache-token parsing for provider usage payloads (streaming and
 * non-streaming). Accepts OpenAI-style and Anthropic-style / OpenRouter cache
 * fields, never throws on odd shapes, and never changes what is relayed.
 *
 * `tokens_in` (`promptTokens`) keeps storing the provider's prompt token count
 * exactly as before. OpenAI-style `prompt_tokens` *includes* cached tokens; an
 * Anthropic-style gateway may report cache tokens *in addition* to
 * `prompt_tokens`. We do not guess: cache tokens are treated as included unless
 * `cache_read + cache_write > prompt_tokens`, in which case `prompt_tokens` is
 * the uncached part. `cacheAwareUncachedInput()` applies that rule for pricing.
 */

export interface CacheTokens {
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const NONE: CacheTokens = { cacheReadTokens: 0, cacheWriteTokens: 0 };

function nonNegativeSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Parse cache read/write tokens from a usage object. Prefers the most specific
 * field present. Missing or invalid values become 0.
 */
export function parseCacheTokens(usage: unknown): CacheTokens {
  const u = asRecord(usage);
  if (!u) return { ...NONE };
  const details = asRecord(u.prompt_tokens_details);
  const cacheRead =
    (details ? nonNegativeSafeInt(details.cached_tokens) : null) ??
    nonNegativeSafeInt(u.cache_read_input_tokens) ??
    nonNegativeSafeInt(u.cached_tokens) ??
    0;
  const cacheWrite =
    nonNegativeSafeInt(u.cache_creation_input_tokens) ??
    (details ? nonNegativeSafeInt(details.cache_write_tokens) : null) ??
    0;
  return { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

/**
 * The uncached input token count to price at the input rate.
 *
 * `promptTokens` is the provider's prompt token count. When cache tokens are
 * reported *in addition* to it (`cache_read + cache_write > promptTokens`) the
 * prompt count is the uncached part; otherwise cache tokens are included and
 * are subtracted (clamped at 0).
 */
export function cacheAwareUncachedInput(
  promptTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number {
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
  const read = Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? cacheReadTokens : 0;
  const write = Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0 ? cacheWriteTokens : 0;
  if (read + write > prompt) return prompt;
  return Math.max(0, prompt - read - write);
}
