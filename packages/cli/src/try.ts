import type { TryHandle, TryOptions, TryRunnerKind } from "@ebbgate/dispatcher/try";
import { startTry } from "@ebbgate/dispatcher/try";

/**
 * `ebbgate try`: one-command playground. No config file, no Paperclip, no
 * OpenClaw. Starts the dispatcher, a mock Paperclip (demo fake), a local runner
 * (Ollama if available, else a labelled echo), and in-process presence on any OS.
 * Prints the next commands. Secrets stay in a mode-600 env file and are never printed.
 */

export const TRY_EXIT = { OK: 0, ERROR: 1, USAGE: 2 } as const;

export interface TryCliArgs {
  forceEcho?: boolean;
  ollamaUrl?: string;
  port?: number;
  host?: string;
}

export const TRY_USAGE = "usage: ebbgate try [--echo] [--ollama-url URL] [--port N] [--host HOST]";

export function parseTryArgs(args: string[]): TryCliArgs {
  const out: TryCliArgs = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--echo") {
      out.forceEcho = true;
      continue;
    }
    const next = args[i + 1];
    const takeValue = (): string => {
      if (!next || next.startsWith("--")) throw new Error(`${a} needs a value`);
      i++;
      return next;
    };
    if (a === "--ollama-url") out.ollamaUrl = takeValue();
    else if (a === "--port") {
      const n = Number(takeValue());
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("--port must be 0–65535");
      out.port = n;
    } else if (a === "--host") out.host = takeValue();
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

export interface TryCliOptions {
  write?: (line: string) => void;
  signals?: Pick<NodeJS.Process, "once" | "off">;
  stateDir?: string;
  forceEcho?: boolean;
  presenceIntervalMs?: number;
  fetch?: typeof fetch;
  ollamaUrl?: string;
  port?: number;
  host?: string;
}

export interface TryCliHandle {
  code: number;
  dispatcherUrl: string;
  envPath: string;
  runnerKind: TryRunnerKind;
  playground?: TryHandle;
  /** Resolves with the exit code once the playground has shut down. */
  done: Promise<number>;
}

/**
 * Start the playground and return a handle. Stays up until SIGINT/SIGTERM
 * (or `playground.shutdown()`). Injectable signals so tests never touch process.
 */
export async function startTryCommand(
  args: string[],
  opts: TryCliOptions = {},
): Promise<TryCliHandle> {
  const write = opts.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const fail = (code: number, message: string): TryCliHandle => {
    write(`ebbgate try: ${message}`);
    return {
      code,
      dispatcherUrl: "",
      envPath: "",
      runnerKind: "echo",
      done: Promise.resolve(code),
    };
  };

  let parsed: TryCliArgs;
  try {
    parsed = parseTryArgs(args);
  } catch (err) {
    return fail(TRY_EXIT.USAGE, `${(err as Error).message}\n${TRY_USAGE}`);
  }

  const forceEcho = opts.forceEcho ?? parsed.forceEcho;
  const ollamaUrl = opts.ollamaUrl ?? parsed.ollamaUrl;
  const port = opts.port ?? parsed.port;
  const host = opts.host ?? parsed.host;
  const tryOpts: TryOptions = {
    write,
    ...(forceEcho !== undefined ? { forceEcho } : {}),
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.presenceIntervalMs !== undefined
      ? { presenceIntervalMs: opts.presenceIntervalMs }
      : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(ollamaUrl ? { ollamaUrl } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(host ? { host } : {}),
  };

  let playground: TryHandle;
  try {
    playground = await startTry(tryOpts);
  } catch (err) {
    return fail(TRY_EXIT.ERROR, (err as Error).message);
  }

  const signals = opts.signals ?? process;
  const done = new Promise<number>((settle) => {
    const stop = (signal: NodeJS.Signals) => {
      for (const s of ["SIGINT", "SIGTERM"] as const) signals.off(s, stop);
      write(`ebbgate try: ${signal} received, shutting down`);
      playground.shutdown().then(
        () => settle(TRY_EXIT.OK),
        (err: unknown) => {
          write(`ebbgate try: shutdown failed: ${(err as Error)?.message ?? String(err)}`);
          settle(TRY_EXIT.ERROR);
        },
      );
    };
    signals.once("SIGINT", stop);
    signals.once("SIGTERM", stop);
  });

  return {
    code: TRY_EXIT.OK,
    dispatcherUrl: playground.dispatcherUrl,
    envPath: playground.envPath,
    runnerKind: playground.runnerKind,
    playground,
    done,
  };
}

/** CLI entry: resolves with the exit code once the playground has stopped. */
export async function runTryCommand(args: string[], opts: TryCliOptions = {}): Promise<number> {
  const handle = await startTryCommand(args, opts);
  if (handle.code !== TRY_EXIT.OK) return handle.code;
  return handle.done;
}
