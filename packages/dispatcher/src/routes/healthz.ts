import { Hono } from "hono";
import type { AppEnv } from "../app-types.js";

export function healthzRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      ...(c.get("simulateAllowed") ? { playground: true } : {}),
    }),
  );
  return app;
}
