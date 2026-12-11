#!/usr/bin/env node
import { writeFileSync } from "node:fs";
/**
 * Tiny loopback stubs used by docs/*.tape recordings so `ebbgate doctor` can
 * go green without real Paperclip / Ollama / OpenClaw. Not used in production.
 *
 * Usage: node docs/scripts/vhs-mocks.mjs
 * Env: EBBGATE_VHS_PID_FILE (default /tmp/ebbgate-vhs-mocks.pid)
 */
import { createServer } from "node:http";

const pidFile = process.env.EBBGATE_VHS_PID_FILE ?? "/tmp/ebbgate-vhs-mocks.pid";

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function ok(res) {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
}

const paperclip = createServer((req, res) => {
  if (req.url?.startsWith("/api/companies")) return json(res, 200, []);
  if (req.url?.startsWith("/api/health")) return json(res, 200, { ok: true });
  return json(res, 404, { error: "not found" });
});

const ollama = createServer((req, res) => {
  if (req.url?.startsWith("/api/tags")) {
    return json(res, 200, { models: [{ name: "llama3.2:latest" }] });
  }
  return json(res, 404, { error: "not found" });
});

const gateway = createServer((_req, res) => ok(res));

await Promise.all([
  new Promise((resolve) => paperclip.listen(3100, "127.0.0.1", resolve)),
  new Promise((resolve) => ollama.listen(11434, "127.0.0.1", resolve)),
  new Promise((resolve) => gateway.listen(18789, "127.0.0.1", resolve)),
]);

writeFileSync(pidFile, String(process.pid));
process.stdout.write("vhs-mocks: paperclip :3100, ollama :11434, gateway :18789\n");

const shutdown = () => {
  paperclip.close();
  ollama.close();
  gateway.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
