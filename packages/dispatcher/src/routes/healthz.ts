import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";

export function healthzRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      // Only an actual `ebbgate try` playground — not a production dispatcher
      // with EG_DEMO=1 — so away/back still require --allow-production there.
      ...(c.get("playground") ? { playground: true } : {}),
    }),
  );
  return app;
}
