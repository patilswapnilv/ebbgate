// The side-effect-free start API. `index.ts` re-exports this and also runs the
// server when executed directly; bundlers (the `ebbgate` CLI) import this module
// instead, so importing it never starts anything.
import { mkdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { loadConfig } from "@ebbgate/core";
import type { DestinationStream } from "pino";
import { createApp } from "./app.js";
import { openDb } from "./db/index.js";
import { createLogger } from "./logger.js";
import { createHttpPaperclipClient } from "./paperclip/client.js";
import type { ProxyAppHandle } from "./proxy/app.js";
import { createKeyResolver } from "./proxy/keys.js";
import { PROXY_HOST, startProxy } from "./proxy/server.js";
import { listen } from "./serve.js";

/** Create the database's parent directory so SQLite can create the file. */
export function ensureDbDir(dbPath: string): void {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) return;
  mkdirSync(dirname(dbPath), { recursive: true });
}

/**
 * A listening dispatcher. `shutdown()` stops it gracefully (idempotent);
 * `warnings` lists degraded features, one human-readable line each.
 */
export type DispatcherServer = Server & { shutdown(): Promise<void>; warnings: string[] };

export interface StartOptions {
  /** Where logs go. Defaults to pino JSON on stdout. */
  logDestination?: DestinationStream;
}

/** Start the dispatcher from an environment. Resolves once it is listening. */
export async function startDispatcher(
  env: NodeJS.ProcessEnv = process.env,
  opts: StartOptions = {},
): Promise<DispatcherServer> {
  const configPath = resolve(env.EBBGATE_CONFIG ?? "ebbgate.yaml");
  const config = loadConfig(readFileSync(configPath, "utf8"), env);
  const logger = createLogger(env.LOG_LEVEL ?? "info", opts.logDestination);

  const dbPath = resolve(env.EBBGATE_DB ?? "./data/ebbgate.db");
  ensureDbDir(dbPath);
  const db = openDb(dbPath);

  const paperclip = createHttpPaperclipClient({
    apiUrl: config.paperclip.apiUrl,
    ...(config.paperclip.apiKey ? { apiKey: config.paperclip.apiKey } : {}),
  });
  const warnings: string[] = [];
  if (paperclip.unavailable) {
    warnings.push(
      "PAPERCLIP_API_KEY is not set: deferred tasks are still queued, but issue comments, " +
        "labels and wakes are skipped until you set it and restart",
    );
    logger.warn({ reason: paperclip.unavailable }, "running without a Paperclip API key");
  }

  const { app, tick, presence, proxyRuntime } = createApp({ config, db, paperclip, logger });

  // Close out runs a previous process left in flight, then replay every
  // interruption it did not finish recovering. Must finish before we listen.
  await presence.reconcileAfterRestart();

  const ticker = setInterval(() => {
    void tick().catch((err: unknown) => {
      logger.warn({ err: String(err) }, "presence tick failed");
    });
  }, 5_000);
  ticker.unref?.();

  const server = await listen(app, {
    port: config.server.port,
    host: config.server.host,
    maxBodyBytes: config.server.maxBodyBytes,
  });
  server.on("close", () => clearInterval(ticker));

  // Optional localhost OpenAI-compatible proxy. Always loopback-only.
  let proxyServer: Server | null = null;
  let proxyHandle: ProxyAppHandle | null = null;
  if (config.proxy?.enabled) {
    try {
      const started = await startProxy({
        config,
        db,
        logger,
        keyResolver: createKeyResolver({ env }),
        events: proxyRuntime.events,
      });
      proxyServer = started.server;
      proxyHandle = started.handle;
      proxyRuntime.aborts = started.handle.aborts;
      logger.info(
        { host: PROXY_HOST, port: config.proxy.port },
        "ebbgate proxy listening (OpenAI-compatible)",
      );
    } catch (err) {
      server.close();
      db.close();
      throw err;
    }
  }

  // Graceful shutdown: stop the ticker and new connections, let in-flight drains
  // and requests finish within the grace period, hand any deferred-queue claims
  // back, then close the database (WAL is checkpointed on close).
  const graceMs = config.queue.shutdownGraceSeconds * 1000;
  let stopping: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    stopping ??= (async () => {
      clearInterval(ticker);
      // Stop accepting new work on *both* listeners immediately; existing
      // requests keep draining until their grace deadlines below.
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeIdleConnections();
      let proxyClosed: Promise<void> | null = null;
      if (proxyServer) {
        proxyClosed = new Promise<void>((done) => proxyServer?.close(() => done()));
        proxyServer.closeIdleConnections();
      }
      await presence.shutdown({ graceMs });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        closed,
        new Promise<void>((done) => {
          timer = setTimeout(done, graceMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      server.closeAllConnections();
      if (proxyServer && proxyClosed) {
        let proxyTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          proxyClosed,
          new Promise<void>((done) => {
            proxyTimer = setTimeout(done, graceMs);
          }),
        ]);
        if (proxyTimer) clearTimeout(proxyTimer);
        proxyHandle?.close();
        proxyServer.closeAllConnections();
        await proxyHandle?.aborts.whenSettled(5_000);
        proxyRuntime.aborts = null;
      }
      db.close();
      logger.info("ebbgate dispatcher stopped");
    })();
    return stopping;
  };

  logger.info(
    { host: config.server.host, port: config.server.port },
    "ebbgate dispatcher listening",
  );
  return Object.assign(server, { shutdown, warnings });
}

/**
 * Startup errors print the message only (no stack, no parser internals). Config
 * errors are written without quoting config content, so no secret can leak here.
 */
export function formatStartupError(err: unknown): string {
  if (err instanceof Error) return `ebbgate: ${err.message}`;
  return "ebbgate: startup failed";
}

/**
 * The process entrypoint: start, or print a safe one-line error and return exit
 * code 1. `writeErr` is injectable so tests can capture exactly what reaches stderr.
 */
export async function runMain(
  env: NodeJS.ProcessEnv = process.env,
  writeErr: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  opts: StartOptions = {},
): Promise<{ code: 0; server: DispatcherServer } | { code: 1 }> {
  try {
    return { code: 0, server: await startDispatcher(env, opts) };
  } catch (err) {
    writeErr(formatStartupError(err));
    return { code: 1 };
  }
}

export { createPrettyDestination } from "./logger.js";
