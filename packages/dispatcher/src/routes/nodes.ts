import type { PresenceMode } from "@ebbgate/core";
import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { bearerMatches } from "../auth.js";

const MODES = new Set<PresenceMode>(["auto", "busy", "available"]);

const SIMULATE_REFUSED =
  "away/back need playground mode (ebbgate try) or EG_DEMO=1 on the dispatcher";

export function nodesRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/nodes/:id/mode", async (c) => {
    const id = c.req.param("id");
    const nodes = c.get("config").nodes;
    // Own keys only: ids like "constructor" must not resolve to Object.prototype members.
    const nodeCfg = Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    if (!nodeCfg) return c.json({ error: "unknown node" }, 404);
    if (!bearerMatches(c.req.header("authorization"), nodeCfg.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const mode =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as { mode?: unknown }).mode
        : undefined;
    if (typeof mode !== "string" || !MODES.has(mode as PresenceMode)) {
      return c.json({ error: "mode must be auto|busy|available" }, 400);
    }

    await c.get("presence").setMode(id, mode as PresenceMode);
    return c.json({ ok: true, mode });
  });

  app.post("/nodes/:id/away", async (c) => {
    if (!c.get("simulateAllowed")) return c.json({ error: SIMULATE_REFUSED }, 403);
    const id = c.req.param("id");
    const nodes = c.get("config").nodes;
    const nodeCfg = Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    if (!nodeCfg) return c.json({ error: "unknown node" }, 404);
    if (!bearerMatches(c.req.header("authorization"), nodeCfg.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const state = await c.get("presence").simulateAway(id);
    return c.json({ ok: true, node: id, state });
  });

  app.post("/nodes/:id/back", async (c) => {
    if (!c.get("simulateAllowed")) return c.json({ error: SIMULATE_REFUSED }, 403);
    const id = c.req.param("id");
    const nodes = c.get("config").nodes;
    const nodeCfg = Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    if (!nodeCfg) return c.json({ error: "unknown node" }, 404);
    if (!bearerMatches(c.req.header("authorization"), nodeCfg.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const state = await c.get("presence").simulateBack(id);
    return c.json({ ok: true, node: id, state });
  });

  return app;
}
