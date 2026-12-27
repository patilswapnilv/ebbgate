import pino, { type DestinationStream, type Logger } from "pino";

/** Paths that must never appear in log output (tokens, keys, secrets). */
const REDACT_PATHS = [
  "req.headers.authorization",
  "headers.authorization",
  "Authorization",
  "authorization",
  "token",
  "apiKey",
  "sharedSecret",
  "botToken",
  "paperclip.apiKey",
  "paperclip.sharedSecret",
  "notify.telegram.botToken",
  "*.token",
  "*.apiKey",
  "*.sharedSecret",
  "*.botToken",
  "*.telegram.botToken",
  "providers.*.apiKey",
  "*.providers.*.apiKey",
];

/**
 * The dispatcher's logger. `destination` is for tests that need to capture
 * output, and for human-readable logs (`createPrettyDestination`); production
 * writes JSON to stdout.
 */
export function createLogger(level = "info", destination?: DestinationStream): Logger {
  const options = { level, redact: { paths: REDACT_PATHS, censor: "[Redacted]" } };
  return destination ? pino(options, destination) : pino(options);
}

const LEVEL_NAMES: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};
const OMITTED_KEYS = new Set(["level", "time", "msg", "pid", "hostname", "v"]);

function formatValue(value: unknown): string {
  if (typeof value === "string") return /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
  if (value && typeof value === "object" && "message" in value) {
    return JSON.stringify(String((value as { message: unknown }).message));
  }
  return JSON.stringify(value) ?? String(value);
}

/** One pino JSON line as `12:34:56 INFO  message key=value …`. */
export function formatPrettyLine(json: string): string {
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return json;
  }
  const time = typeof entry.time === "number" ? new Date(entry.time) : new Date();
  const clock = time.toTimeString().slice(0, 8);
  const level = (LEVEL_NAMES[Number(entry.level)] ?? "LOG").padEnd(5);
  const fields = Object.entries(entry)
    .filter(([key]) => !OMITTED_KEYS.has(key))
    .map(([key, value]) => `${key}=${formatValue(value)}`);
  return [clock, level, String(entry.msg ?? ""), ...fields].join(" ").trimEnd();
}

/**
 * A pino destination that prints human-readable lines. It formats pino's output,
 * so redaction has already happened: secrets never reach it.
 */
export function createPrettyDestination(write: (line: string) => void): DestinationStream {
  return {
    write(chunk: string) {
      for (const line of chunk.split("\n")) if (line.trim()) write(formatPrettyLine(line));
    },
  };
}

export type { Logger };
