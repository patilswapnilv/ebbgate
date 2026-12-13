import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import { EVENT_HEARTBEAT_MS, formatSseComment, formatSseEvent } from "../services/events.js";

/**
 * Live operational event stream for local subscribers (e.g. AgentBar).
 *
 * `GET /events` — Server-Sent Events, schemaVersion "1" JSON in `data:`.
 * Auth: `read` scope (or legacy `paperclip.sharedSecret`).
 *
 * Reconnect: send `Last-Event-ID` (SSE standard) or `?cursor=<id>` to replay
 * buffered events strictly after that id, then continue live.
 */
export function eventsRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/events", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const events = c.get("events");
    const cursor = c.req.header("last-event-id")?.trim() || c.req.query("cursor")?.trim() || null;
    const replay = events.recent(cursor);

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const push = (chunk: string): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };

        // Opening comment so proxies / Node flush headers even with an empty replay.
        push(formatSseComment("connected"));
        for (const event of replay) push(formatSseEvent(event));

        unsubscribe = events.subscribe((event) => {
          push(formatSseEvent(event));
        });

        heartbeatTimer = setInterval(() => {
          push(formatSseComment("keepalive"));
        }, EVENT_HEARTBEAT_MS);
        // Allow the process to exit in tests even if a client is still subscribed.
        if (typeof heartbeatTimer === "object" && "unref" in heartbeatTimer) {
          heartbeatTimer.unref();
        }

        // When listen() attaches a signal, client disconnect aborts it.
        const signal = c.req.raw.signal;
        if (signal) {
          if (signal.aborted) {
            cleanup();
            try {
              controller.close();
            } catch {
              /* already closed */
            }
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              cleanup();
              try {
                controller.close();
              } catch {
                /* already closed */
              }
            },
            { once: true },
          );
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });

  return app;
}
