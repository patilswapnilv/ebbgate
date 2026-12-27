/**
 * Incremental SSE usage tap for streaming completions.
 *
 * Ebbgate asks upstream for `stream_options.include_usage = true` so the final
 * chunk carries token usage. Lines may be split across chunks, so we buffer and
 * process only complete lines. The usage-only chunk (`choices: []`) is dropped
 * unless the client itself asked for usage; everything else is relayed as-is.
 */

import type { UsageSource } from "./pricing.js";
import { parseCacheTokens } from "./usage.js";

export interface StreamUsage {
  promptTokens: number;
  completionTokens: number;
  /** Provider-reported USD cost, when present (e.g. OpenRouter). */
  costUsd?: number;
  /** Cache-read tokens reported by the provider (default 0). */
  cacheReadTokens: number;
  /** Cache-write tokens reported by the provider (default 0). */
  cacheWriteTokens: number;
  source: UsageSource;
}

export interface TapResult {
  stream: ReadableStream<Uint8Array>;
  /** Resolves with the captured usage, or null when none arrived. */
  usage: Promise<StreamUsage | null>;
  /** Bytes relayed so far (for token estimation when usage is missing). */
  byteLength: () => number;
  /** The usage captured so far, if any (for settling on an error/cancel). */
  current: () => StreamUsage | null;
}

/** Longest single SSE line the tap will buffer before failing the stream. */
export const MAX_SSE_LINE_BYTES = 1024 * 1024;

interface ParsedChunk {
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown };
  choices?: unknown;
}

function parseDataLine(line: string): ParsedChunk | null {
  if (!line.startsWith("data:")) return null;
  const data = line.slice(5).trim();
  if (data === "" || data === "[DONE]") return null;
  try {
    const parsed = JSON.parse(data) as unknown;
    if (parsed !== null && typeof parsed === "object") return parsed as ParsedChunk;
  } catch {
    /* not JSON: relay unchanged */
  }
  return null;
}

function isUsageOnly(chunk: ParsedChunk): boolean {
  return (
    Array.isArray(chunk.choices) &&
    chunk.choices.length === 0 &&
    chunk.usage !== undefined &&
    chunk.usage !== null
  );
}

function extractUsage(chunk: ParsedChunk): StreamUsage | null {
  const u = chunk.usage;
  if (
    !u ||
    typeof u !== "object" ||
    typeof u.prompt_tokens !== "number" ||
    !Number.isSafeInteger(u.prompt_tokens) ||
    u.prompt_tokens < 0 ||
    typeof u.completion_tokens !== "number" ||
    !Number.isSafeInteger(u.completion_tokens) ||
    u.completion_tokens < 0
  ) {
    return null;
  }
  const usage: StreamUsage = {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    source: "provider",
  };
  const cache = parseCacheTokens(u);
  usage.cacheReadTokens = cache.cacheReadTokens;
  usage.cacheWriteTokens = cache.cacheWriteTokens;
  if (typeof u.cost === "number" && Number.isFinite(u.cost)) usage.costUsd = u.cost;
  return usage;
}

/**
 * Wrap an upstream SSE stream. When `clientRequestedUsage` is false, the
 * usage-only chunk is removed before relaying.
 */
export function tapUsageStream(
  source: ReadableStream<Uint8Array>,
  clientRequestedUsage: boolean,
): TapResult {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let captured: StreamUsage | null = null;
  let bytes = 0;
  let resolveUsage: (usage: StreamUsage | null) => void = () => {};
  const usage = new Promise<StreamUsage | null>((resolve) => {
    resolveUsage = resolve;
  });

  const processLine = (line: string): string | null => {
    const chunk = parseDataLine(line);
    if (chunk) {
      if (Array.isArray(chunk.choices)) {
        for (const choice of chunk.choices) {
          const delta = choice?.delta;
          if (!delta || typeof delta !== "object" || Array.isArray(delta)) continue;
          const fragments: unknown[] = [
            delta.content,
            delta.refusal,
            delta.function_call?.arguments,
          ];
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) fragments.push(call?.function?.arguments);
          }
          for (const fragment of fragments) {
            if (typeof fragment === "string") bytes += encoder.encode(fragment).byteLength;
          }
        }
      }
      const parsedUsage = extractUsage(chunk);
      if (parsedUsage) captured = parsedUsage;
      if (isUsageOnly(chunk) && !clientRequestedUsage) return null;
    }
    return line;
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        if (newline > MAX_SSE_LINE_BYTES) {
          controller.error(new Error("SSE line exceeds the maximum length"));
          return;
        }
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const out = processLine(line);
        if (out !== null) controller.enqueue(encoder.encode(`${out}\n`));
        newline = buffer.indexOf("\n");
      }
      // Bound the retained line so a newline-less flood cannot make the
      // synchronous scans grow without limit; fail the stream instead.
      if (buffer.length > MAX_SSE_LINE_BYTES) {
        controller.error(new Error("SSE line exceeds the maximum length"));
        return;
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.length > MAX_SSE_LINE_BYTES) {
        controller.error(new Error("SSE line exceeds the maximum length"));
        return;
      }
      if (buffer.length > 0) {
        const out = processLine(buffer);
        if (out !== null) controller.enqueue(encoder.encode(out));
        buffer = "";
      }
      resolveUsage(captured);
    },
  });

  return {
    stream: source.pipeThrough(transform),
    usage,
    byteLength: () => bytes,
    current: () => captured,
  };
}
