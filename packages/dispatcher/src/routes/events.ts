import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";
import { createEventStream } from "../services/sse.js";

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

    const cursor = c.req.header("last-event-id")?.trim() || c.req.query("cursor")?.trim() || null;
    return createEventStream({
      events: c.get("events"),
      cursor,
      signal: c.req.raw.signal,
    });
  });

  return app;
}
