import { describe, expect, it } from "vitest";
import {
  CLIENT_TOKEN,
  controlHarness,
  jsonRequest,
  READ_TOKEN,
  SHARED_SECRET,
} from "./control-helpers.js";

describe("proxy control auth", () => {
  it("returns 401 for missing or unknown tokens on every route", async () => {
    const h = controlHarness();
    try {
      const routes: Array<["GET" | "POST", string]> = [
        ["GET", "/api/proxy/spend"],
        ["GET", "/api/proxy/events"],
        ["POST", "/api/proxy/stop"],
        ["POST", "/api/proxy/pause"],
        ["POST", "/api/proxy/resume"],
      ];
      for (const [method, path] of routes) {
        const none = await jsonRequest(h, method, path, { token: null });
        expect(none.status).toBe(401);
        expect(await none.json()).toEqual({ error: "unauthorized" });
        const unknown = await jsonRequest(h, method, path, { token: "nope-token-0000000000" });
        expect(unknown.status).toBe(401);
      }
    } finally {
      h.close();
    }
  });

  it("read token reads spend/events but gets 403 on write routes", async () => {
    const h = controlHarness();
    try {
      const spend = await jsonRequest(h, "GET", "/api/proxy/spend", { token: READ_TOKEN });
      expect(spend.status).toBe(200);

      const events = await jsonRequest(h, "GET", "/api/proxy/events", { token: READ_TOKEN });
      expect(events.status).toBe(200);
      expect(events.headers.get("content-type")).toMatch(/text\/event-stream/);
      await events.body?.cancel();

      for (const path of ["/api/proxy/stop", "/api/proxy/pause", "/api/proxy/resume"]) {
        const res = await jsonRequest(h, "POST", path, { token: READ_TOKEN, body: {} });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden: insufficient scope" });
      }
    } finally {
      h.close();
    }
  });

  it("control token and the legacy shared secret can stop/resume", async () => {
    const h = controlHarness();
    try {
      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", {
        token: SHARED_SECRET,
        body: { scope: "all" },
      });
      expect(stop.status).toBe(200);

      const resume = await jsonRequest(h, "POST", "/api/proxy/resume", { body: { scope: "all" } });
      expect(resume.status).toBe(200);

      const pause = await jsonRequest(h, "POST", "/api/proxy/pause", {
        token: "proxy-control-token-0123456",
        body: {},
      });
      expect(pause.status).toBe(200);

      const stopAgain = await jsonRequest(h, "POST", "/api/proxy/stop", { body: {} });
      expect(stopAgain.status).toBe(200);
    } finally {
      h.close();
    }
  });

  it("rejects a proxy client token on control routes (401)", async () => {
    const h = controlHarness();
    try {
      const res = await jsonRequest(h, "POST", "/api/proxy/stop", {
        token: CLIENT_TOKEN,
        body: {},
      });
      expect(res.status).toBe(401);
      const spend = await jsonRequest(h, "GET", "/api/proxy/spend", { token: CLIENT_TOKEN });
      expect(spend.status).toBe(401);
    } finally {
      h.close();
    }
  });

  it("does not expose /api/proxy/* on the proxy listener", async () => {
    const h = controlHarness();
    try {
      for (const path of ["/api/proxy/spend", "/api/proxy/events"]) {
        const res = await h.proxy.app.request(path);
        expect(res.status).toBe(404);
      }
      const stop = await h.proxy.app.request("/api/proxy/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(stop.status).toBe(404);
    } finally {
      h.close();
    }
  });
});
