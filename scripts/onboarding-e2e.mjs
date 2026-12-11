#!/usr/bin/env node
// Onboarding end-to-end: CI installs the packed tarball, then this script times
// the product stages against that `ebbgate` binary and fails if any stage
// exceeds its budget (issue #36; claims in docs/getting-started.md).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Budgets: demo ≤60s; try→completed task and init+doctor ≤5 minutes. */
const BUDGETS_MS = {
  demo: 60_000,
  tryTask: 5 * 60_000,
  initDoctor: 5 * 60_000,
};

const ebbgate = process.argv[2] ?? "ebbgate";

const fail = (msg) => {
  console.error(`onboarding-e2e: FAIL: ${msg}`);
  process.exit(1);
};

const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;

/**
 * @param {string} name
 * @param {number} budgetMs
 * @param {() => Promise<void>} run
 */
async function stage(name, budgetMs, run) {
  const started = Date.now();
  console.log(`onboarding-e2e: ${name} (budget ${fmt(budgetMs)})…`);
  try {
    await run();
  } catch (err) {
    fail(`${name}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
  }
  const elapsed = Date.now() - started;
  if (elapsed > budgetMs) {
    fail(`${name}: exceeded budget (${fmt(elapsed)} > ${fmt(budgetMs)})`);
  }
  console.log(`onboarding-e2e: ${name}: ok in ${fmt(elapsed)}`);
}

/**
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 */
function runCapture(args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn(ebbgate, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out after ${fmt(timeoutMs)}\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, signal, stdout, stderr });
    });
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Start `ebbgate try --echo`, wait for the Next: line, run task add, then stop try. */
async function tryThenTask(budgetMs) {
  const stateHome = mkdtempSync(join(tmpdir(), "ebbgate-e2e-try-"));
  const child = spawn(ebbgate, ["try", "--echo"], {
    env: { ...process.env, HOME: stateHome, CI: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });

  let settled = false;
  const ready = new Promise((resolve, reject) => {
    const deadline = Date.now() + Math.min(budgetMs, 60_000);
    const tick = () => {
      const text = `${stdout}\n${stderr}`;
      const m = text.match(
        /ebbgate task add "[^"]*" --dispatcher (http:\/\/[^\s]+) --env ([^\s]+)/,
      );
      if (m) {
        settled = true;
        resolve({ dispatcher: m[1], envPath: m[2], text });
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`try did not print Next: commands in time\n${text}`));
        return;
      }
      setTimeout(tick, 50);
    };
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (!settled) {
        reject(
          new Error(`try exited early (code=${code}, signal=${signal})\n${stdout}\n${stderr}`),
        );
      }
    });
    tick();
  });

  try {
    const { dispatcher, envPath, text } = await ready;
    if (/demo-shared-secret|EG_PAPERCLIP_SECRET=/.test(text)) {
      throw new Error("try printed a secret");
    }

    const task = await runCapture(
      ["task", "add", "onboarding e2e hello", "--dispatcher", dispatcher, "--env", envPath],
      { timeoutMs: budgetMs, env: { ...process.env, HOME: stateHome, CI: "true" } },
    );
    const out = `${task.stdout}\n${task.stderr}`;
    if (task.code !== 0) throw new Error(`task add exited ${task.code}\n${out}`);
    if (!/outcome: completed \(HTTP 200\)/.test(out)) {
      throw new Error(`task add did not complete\n${out}`);
    }
    if (!/onboarding e2e hello|ebbgate-try echo/.test(out)) {
      throw new Error(`task add output missing echo payload\n${out}`);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child, 5_000);
    }
    rmSync(stateHome, { recursive: true, force: true });
  }
}

/** `init --yes --no-ollama` then `doctor --json`; setup checks must pass. */
async function initThenDoctor(budgetMs) {
  const dir = mkdtempSync(join(tmpdir(), "ebbgate-e2e-init-"));
  try {
    const init = await runCapture(["init", "--yes", "--no-ollama"], {
      cwd: dir,
      timeoutMs: budgetMs,
      env: { ...process.env, CI: "true", HOME: dir },
    });
    if (init.code !== 0) {
      throw new Error(`init exited ${init.code}\n${init.stdout}\n${init.stderr}`);
    }
    if (!/wrote:/.test(init.stdout)) {
      throw new Error(`init did not report written files\n${init.stdout}\n${init.stderr}`);
    }

    const doctor = await runCapture(["doctor", "--json"], {
      cwd: dir,
      timeoutMs: Math.max(15_000, Math.min(budgetMs, 60_000)),
      env: { ...process.env, CI: "true", HOME: dir },
    });
    let report;
    try {
      report = JSON.parse(doctor.stdout);
    } catch {
      throw new Error(`doctor --json was not JSON\n${doctor.stdout}\n${doctor.stderr}`);
    }
    if (!Array.isArray(report.checks)) throw new Error("doctor --json missing checks[]");

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    // Dispatcher is down until `serve`; Ollama/Paperclip warn without them.
    // The files init wrote must still pass.
    for (const id of ["node", "config", "secrets", "sqlite", "cloud"]) {
      const c = byId[id];
      if (!c) throw new Error(`doctor missing check ${id}`);
      if (c.status !== "pass") {
        throw new Error(`doctor ${id}: expected pass, got ${c.status} (${c.message})`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const help = await runCapture(["--help"], { timeoutMs: 15_000 });
  if (help.code !== 0 || !/ebbgate try/.test(help.stdout)) {
    fail(`ebbgate help failed (${ebbgate})\n${help.stdout}\n${help.stderr}`);
  }
  console.log(`onboarding-e2e: using ${ebbgate}`);

  // Unset CI for demo so paced step delays run; the 60s budget is the live claim.
  const demoEnv = { ...process.env };
  delete demoEnv.CI;
  await stage("demo", BUDGETS_MS.demo, async () => {
    const r = await runCapture(["demo"], { timeoutMs: BUDGETS_MS.demo + 5_000, env: demoEnv });
    if (r.code !== 0) throw new Error(`demo exited ${r.code}\n${r.stdout}\n${r.stderr}`);
    if (!/private work reached the cloud: never/.test(r.stdout)) {
      throw new Error(`demo summary missing\n${r.stdout}`);
    }
  });

  await stage("try + task add", BUDGETS_MS.tryTask, () => tryThenTask(BUDGETS_MS.tryTask));

  await stage("init --yes + doctor", BUDGETS_MS.initDoctor, () =>
    initThenDoctor(BUDGETS_MS.initDoctor),
  );

  console.log("onboarding-e2e: all stages within budget");
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
