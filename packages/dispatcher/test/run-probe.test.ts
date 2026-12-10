import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { type Db, openDb } from "../src/db/index.js";
import { createLogger } from "../src/logger.js";
import { testConfig } from "./helpers/config.js";
import { createFakePaperclip } from "./helpers/fake-paperclip.js";

const probe = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../fixtures/paperclip/http-adapter-probe.json", import.meta.url)),
    "utf8",
  ),
) as { request: { method: string; path: string }; acceptedStatuses: Array<number | string> };

/** Paperclip's pass rule for the probe: `response.ok || 405 || 501`. */
function paperclipAccepts(status: number): boolean {
  return probe.acceptedStatuses.some((s) =>
    s === "2xx" ? status >= 200 && status < 300 : s === status,
  );
}

describe("Paperclip http adapter probe on /run", () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(":memory:");
  });
  afterEach(() => db.close());

  const app = () =>
    createApp({
      config: testConfig({ localRunner: "http://127.0.0.1:1", cloudRunner: "http://127.0.0.1:2" }),
      db,
      paperclip: createFakePaperclip(),
      logger: createLogger("silent"),
      notifier: { notify: async () => {} },
    }).app;

  it("answers the probe (HEAD, no auth) with a status Paperclip accepts and no body", async () => {
    const res = await app().request(probe.request.path, { method: probe.request.method });
    expect(res.status).toBe(405);
    expect(paperclipAccepts(res.status)).toBe(true);
    expect(res.headers.get("allow")).toBe("POST");
    expect(await res.text()).toBe("");
  });

  it("answers GET the same way", async () => {
    const res = await app().request("/run");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(await res.text()).toBe("");
  });

  it("still requires the shared secret for POST", async () => {
    const res = await app().request("/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("records no run or decision for a probe", async () => {
    await app().request("/run", { method: "HEAD" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM decision_audit").get()).toEqual({ n: 0 });
  });
});
