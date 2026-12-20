import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Minimal fetch-compatible app surface (avoids Hono env generic friction). */
export type FetchApp = {
  fetch: (request: Request) => Response | Promise<Response>;
};

export interface ListenOptions {
  port: number;
  /** Bind address. Defaults to loopback for deployments behind a local reverse proxy. */
  host?: string;
  /** Largest request body read into memory, in bytes. Larger bodies get HTTP 413. */
  maxBodyBytes?: number;
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLargeError extends Error {}

/** True when the Fetch response body should be streamed (e.g. SSE). */
function isStreamingResponse(response: Response): boolean {
  const type = response.headers.get("content-type") ?? "";
  return type.includes("text/event-stream");
}

/** Serve a Hono app on Node's http without @hono/node-server. */
export function listen(app: FetchApp, opts: ListenOptions): Promise<Server> {
  const host = opts.host ?? "127.0.0.1";
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const server = createServer((incoming, outgoing) => {
    void (async () => {
      // Abort the Fetch Request signal if the client disconnects before the
      // response finishes (including while awaiting upstream headers/body).
      const requestAbort = new AbortController();
      const onClose = (): void => {
        if (!outgoing.writableEnded) requestAbort.abort();
      };
      outgoing.once("close", onClose);
      if (outgoing.destroyed) requestAbort.abort();

      try {
        // Count bytes as they arrive; never trust Content-Length alone.
        const chunks: Buffer[] = [];
        let received = 0;
        try {
          for await (const chunk of incoming) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            received += buf.length;
            if (received > maxBodyBytes) throw new BodyTooLargeError();
            chunks.push(buf);
          }
        } catch (err) {
          if (!(err instanceof BodyTooLargeError)) throw err;
          outgoing.statusCode = 413;
          outgoing.setHeader("content-type", "application/json");
          outgoing.setHeader("connection", "close");
          outgoing.end(JSON.stringify({ error: "request body too large" }));
          incoming.destroy();
          return;
        }

        if (requestAbort.signal.aborted) return;

        const rawBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const hostHeader = incoming.headers.host ?? `${host}:${opts.port}`;
        const url = new URL(incoming.url ?? "/", `http://${hostHeader}`);

        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const v of value) headers.append(key, v);
          } else {
            headers.set(key, value);
          }
        }

        const method = incoming.method ?? "GET";
        const init: RequestInit = { method, headers, signal: requestAbort.signal };
        if (rawBody && method !== "GET" && method !== "HEAD") {
          init.body = new Uint8Array(rawBody);
        }

        const response = await app.fetch(new Request(url, init));
        if (outgoing.destroyed || outgoing.writableEnded) {
          void response.body?.cancel().catch(() => {});
          return;
        }
        outgoing.statusCode = response.status;
        response.headers.forEach((value, key) => {
          // Node sets transfer-encoding itself when streaming.
          if (key.toLowerCase() === "transfer-encoding") return;
          outgoing.setHeader(key, value);
        });

        if (response.body && isStreamingResponse(response)) {
          // Disable Nagle so SSE frames flush promptly to local subscribers.
          incoming.socket?.setNoDelay?.(true);
          // Flush headers immediately. An empty stream (no replay yet) would
          // otherwise leave the client hanging on fetch() until the first event.
          if (typeof outgoing.flushHeaders === "function") outgoing.flushHeaders();
          const nodeStream = Readable.fromWeb(
            response.body as import("node:stream/web").ReadableStream,
          );
          try {
            await pipeline(nodeStream, outgoing);
          } catch {
            // Client disconnect or aborted stream — expected for SSE.
            nodeStream.destroy();
            if (!outgoing.writableEnded) outgoing.end();
          }
          return;
        }

        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        if (!outgoing.destroyed && !outgoing.headersSent) {
          outgoing.statusCode = 500;
          outgoing.setHeader("content-type", "application/json");
        }
        if (!outgoing.destroyed && !outgoing.writableEnded) {
          outgoing.end(JSON.stringify({ error: "internal error" }));
        }
      } finally {
        outgoing.off("close", onClose);
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => resolve(server));
  });
}
