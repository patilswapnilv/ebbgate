/**
 * The proxy listener. Always bound to 127.0.0.1 (never `server.host`), on
 * `proxy.port`, with `proxy.maxBodyBytes` as the body cap. Reuses the shared
 * `listen()` so it behaves like the dispatcher's own listener.
 */

import type { Server } from "node:http";
import { listen } from "../serve.js";
import { createProxyApp, type ProxyAppHandle, type ProxyOptions } from "./app.js";

/** The proxy is only ever reachable from this machine. */
export const PROXY_HOST = "127.0.0.1";
export const DEFAULT_PROXY_PORT = 8791;

export interface StartedProxy {
  server: Server;
  handle: ProxyAppHandle;
}

export async function startProxy(opts: ProxyOptions): Promise<StartedProxy> {
  const handle = createProxyApp(opts);
  const port = opts.config.proxy?.port ?? DEFAULT_PROXY_PORT;
  const maxBodyBytes = opts.config.proxy?.maxBodyBytes;
  try {
    const server = await listen(handle.app, {
      port,
      host: PROXY_HOST,
      ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    });
    return { server, handle };
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `proxy could not listen on ${PROXY_HOST}:${port} (${cause}). ` +
        "Is another process using proxy.port?",
    );
  }
}
