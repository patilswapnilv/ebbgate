import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";
import { authorizeApi } from "../auth.js";

/**
 * Read-scoped hardware / provider discovery for AgentBar.
 * Never returns API keys or other secrets.
 */
export function discoveryRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/hardware", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const discovery = c.get("discovery");
    const includeSlow = c.req.query("includeSlow") === "1" || c.req.query("includeSlow") === "true";
    const snap = discovery.getSnapshot({ includeSlow });
    return c.json({
      hardware: snap.hardware,
      models: snap.models,
      refreshedAt: snap.refreshedAt,
    });
  });

  app.get("/providers", (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const discovery = c.get("discovery");
    const includeSlow = c.req.query("includeSlow") === "1" || c.req.query("includeSlow") === "true";
    const snap = discovery.getSnapshot({ includeSlow });
    return c.json({
      providers: snap.providers,
      models: snap.models,
      refreshedAt: snap.refreshedAt,
    });
  });

  /** Force a refresh (still read-scoped: no mutation of config / secrets). */
  app.post("/discovery/refresh", async (c) => {
    const auth = authorizeApi(c.req.header("authorization"), c.get("config"), "read");
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const discovery = c.get("discovery");
    const snap = await discovery.refresh();
    return c.json({
      hardware: snap.hardware,
      providers: snap.providers,
      models: snap.models,
      refreshedAt: snap.refreshedAt,
    });
  });

  return app;
}
