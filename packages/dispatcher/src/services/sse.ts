import type { EbbgateEventV1 } from "@ebbgate/core";
import { EVENT_HEARTBEAT_MS, type EventBus, formatSseComment, formatSseEvent } from "./events.js";

export interface EventStreamOptions {
  events: EventBus;
  /** Replay events strictly after this id (`Last-Event-ID` / `?cursor=`). */
  cursor?: string | null;
  /** Client disconnect signal. */
  signal?: AbortSignal;
  /** Optional allowlist; only events that pass are delivered (replay and live). */
  filter?: (event: EbbgateEventV1) => boolean;
}

/**
 * Build the shared `text/event-stream` Response used by `GET /events` and
 * `GET /api/proxy/events`: an opening `: connected` comment, filtered replay,
 * filtered live delivery, a 15 s keepalive, and cleanup on disconnect.
 */
export function createEventStream(opts: EventStreamOptions): Response {
  const { events, cursor = null, signal, filter } = opts;
  const deliver = (event: EbbgateEventV1): boolean => (filter ? filter(event) : true);
  const replay = events.recent(cursor).filter(deliver);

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

      push(formatSseComment("connected"));
      for (const event of replay) push(formatSseEvent(event));

      unsubscribe = events.subscribe((event) => {
        if (deliver(event)) push(formatSseEvent(event));
      });

      heartbeatTimer = setInterval(() => {
        push(formatSseComment("keepalive"));
      }, EVENT_HEARTBEAT_MS);
      if (typeof heartbeatTimer === "object" && "unref" in heartbeatTimer) {
        heartbeatTimer.unref();
      }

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
}
