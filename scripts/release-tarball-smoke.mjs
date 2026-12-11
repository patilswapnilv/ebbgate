#!/usr/bin/env node
// Install an ebbgate tarball in a temp dir and exercise the commands the
// Release workflow must cover before publish (issue #46):
//   demo, init --yes, doctor --json, serve start/stop, and try when it exists.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tarball = process.argv[2];
if (!tarball) {
  console.error("usage: node scripts/release-tarball-smoke.mjs <ebbgate-*.tgz>");
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "ebbgate-release-smoke-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdio: opts.stdio ?? "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !opts.allowFail) {
    const out = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(`${cmd} ${args.join(" ")} exited ${result.status}\n${out}`);
  }
  return result;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("could not bind an ephemeral port"));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on("error", reject);
  });
}

async function waitForHealthz(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        await res.arrayBuffer();
        return;
      }
      last = `HTTP ${res.status}`;
      await res.arrayBuffer();
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dispatcher did not become healthy at ${url}/healthz (${last})`);
}

function helpListsTry() {
  const help = run(npx, ["ebbgate", "--help"], { allowFail: true });
  const text = `${help.stdout}\n${help.stderr}`;
  return /^\s*ebbgate try\b/m.test(text);
}

async function serveStartStop(publicUrl) {
  // Prefer the installed bin entry over `npx` so SIGTERM reaches the Node process.
  const cliJs = join(root, "node_modules", "ebbgate", "dist", "cli.js");
  const child = spawn(process.execPath, [cliJs, "serve"], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  try {
    await waitForHealthz(publicUrl);
    if (!/listening on/.test(output)) {
      throw new Error(`serve started but never printed listen line:\n${output}`);
    }
  } catch (err) {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    throw new Error(`${err instanceof Error ? err.message : err}\n--- serve output ---\n${output}`);
  }

  child.kill("SIGTERM");
  const result = await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("serve did not exit after SIGTERM")), 15_000),
    ),
  ]);
  // Clean shutdown exits 0; a direct SIGTERM before the handler runs reports signal.
  if (result.code !== 0 && result.signal !== "SIGTERM") {
    throw new Error(`serve exited code=${result.code} signal=${result.signal}\n${output}`);
  }
  if (!/shutting down|listening on/.test(output)) {
    throw new Error(`serve stop left unexpected output:\n${output}`);
  }
}

/**
 * `ebbgate try` stays up until SIGINT/SIGTERM. Start it async, wait for the
 * playground healthz (and Next: line), then stop it — same pattern as serve.
 */
async function tryStartStop() {
  const cliJs = join(root, "node_modules", "ebbgate", "dist", "cli.js");
  const port = await freePort();
  const child = spawn(process.execPath, [cliJs, "try", "--echo", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, CI: "true", HOME: join(root, ".try-home") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const publicUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealthz(publicUrl, 30_000);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !/Next:|playground|dispatcher/.test(output)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!/ebbgate try|playground|dispatcher/.test(output)) {
      throw new Error(`try started but never printed playground banner:\n${output}`);
    }
  } catch (err) {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    throw new Error(`${err instanceof Error ? err.message : err}\n--- try output ---\n${output}`);
  }

  child.kill("SIGTERM");
  const result = await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("try did not exit after SIGTERM")), 15_000),
    ),
  ]);
  if (result.code !== 0 && result.signal !== "SIGTERM") {
    throw new Error(`try exited code=${result.code} signal=${result.signal}\n${output}`);
  }
}

try {
  run(npm, ["init", "-y"]);
  run(npm, ["install", tarball], { timeout: 180_000 });

  console.log("release-tarball-smoke: demo --fast");
  run(npx, ["ebbgate", "demo", "--fast"], { timeout: 180_000 });

  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  console.log(`release-tarball-smoke: init --yes --no-ollama (${publicUrl})`);
  run(npx, [
    "ebbgate",
    "init",
    "--yes",
    "--no-ollama",
    "--force",
    "--node",
    "smoke",
    "--public-url",
    publicUrl,
  ]);
  // init's --public-url sets publicUrl but leaves server.port at 8790; align them
  // so serve binds the ephemeral port we reserved.
  const configPath = join(root, "ebbgate.yaml");
  const patched = readFileSync(configPath, "utf8").replace(/^(\s*port:\s*)\d+/m, `$1${port}`);
  writeFileSync(configPath, patched);

  console.log("release-tarball-smoke: doctor --json");
  const doctor = run(npx, ["ebbgate", "doctor", "--json"], { allowFail: true });
  const doctorOut = doctor.stdout.trim() || doctor.stderr.trim();
  let report;
  try {
    report = JSON.parse(doctorOut);
  } catch {
    throw new Error(`doctor --json did not print JSON:\n${doctorOut}`);
  }
  if (!Array.isArray(report.checks) || report.checks.length === 0) {
    throw new Error(`doctor --json missing checks: ${doctorOut.slice(0, 500)}`);
  }
  writeFileSync(join(root, "doctor.json"), `${JSON.stringify(report, null, 2)}\n`);

  console.log("release-tarball-smoke: serve start/stop");
  await serveStartStop(publicUrl);

  if (helpListsTry()) {
    console.log("release-tarball-smoke: try");
    await tryStartStop();
  } else {
    console.log("release-tarball-smoke: try not listed in --help; skipping");
  }

  console.log("release-tarball-smoke: ok");
} catch (err) {
  console.error(`release-tarball-smoke: FAIL: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
