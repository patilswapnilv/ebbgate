#!/usr/bin/env node

/**
 * M4 acceptance / smoke for the compose stack (no Docker daemon required for unit tests).
 *
 * Checks:
 *   1. Dispatcher /healthz
 *   2. Seeded company + agent (from seed-state.json and/or Paperclip API)
 *   3. POST /run with a private-agent wake while the node is offline → 202 defer
 *
 * Usage (stack up + seeded):
 *   node examples/compose/accept.mjs
 *
 * Env (optional):
 *   EBBGATE_URL          default http://127.0.0.1:8790
 *   PAPERCLIP_API_URL    default http://127.0.0.1:3100
 *   EG_PAPERCLIP_SECRET  from examples/compose/.env when unset
 *   SEED_STATE_PATH      default examples/compose/seed-state.json
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadDotEnv, PAPERCLIP_VERSION } from "./seed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadSeedState(path) {
  const text = readFileSync(path, "utf8");
  const state = JSON.parse(text);
  if (!state || typeof state !== "object") throw new Error("seed-state is not an object");
  for (const key of ["companyId", "agentId", "adapterUrl", "secretId"]) {
    if (typeof state[key] !== "string" || !state[key]) {
      throw new Error(`seed-state missing ${key}`);
    }
  }
  return state;
}

/** Minimal Paperclip-shaped wake body (see fixtures/paperclip/http-adapter-run.json). */
export function buildWakePayload(args) {
  const issueId = args.issueId ?? randomUUID();
  const runId = args.runId ?? randomUUID();
  return {
    agentId: args.agentId,
    runId,
    context: {
      taskId: issueId,
      issueId,
      wakeReason: args.wakeReason ?? "ebbgate_compose_accept",
      paperclipIssue: {
        id: issueId,
        identifier: "EBB-ACCEPT",
        title: args.title ?? "Ebbgate compose M4 accept",
        description: "Acceptance wake from examples/compose/accept.mjs",
      },
    },
  };
}

export async function checkHealthz(fetchFn, baseUrl, timeoutMs = 5_000) {
  const res = await fetchFn(`${baseUrl.replace(/\/$/, "")}/healthz`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`/healthz HTTP ${res.status}`);
  void res.body?.cancel?.();
  return true;
}

export async function verifySeededCompany(args) {
  const { fetchFn, apiUrl, apiKey, state, timeoutMs = 10_000 } = args;
  const headers = {
    Accept: "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const res = await fetchFn(`${apiUrl.replace(/\/$/, "")}/api/companies`, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GET /api/companies HTTP ${res.status}`);
  }
  const body = await res.json();
  const companies = Array.isArray(body)
    ? body
    : Array.isArray(body?.companies)
      ? body.companies
      : [];
  const hit = companies.find((c) => c && c.id === state.companyId);
  if (!hit) {
    throw new Error(`seeded company ${state.companyId} not visible on Paperclip`);
  }
  return hit;
}

/**
 * POST /run with EG_PAPERCLIP_SECRET. Expects defer (202) when no local node is present.
 * Returns { status, body }.
 */
export async function dispatchRun(args) {
  const { fetchFn, dispatcherUrl, sharedSecret, payload, timeoutMs = 15_000 } = args;
  const res = await fetchFn(`${dispatcherUrl.replace(/\/$/, "")}/run`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sharedSecret}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

/** Interpret a /run response as a successful deferral round-trip. */
export function assertDeferred(result) {
  if (result.status !== 202) {
    throw new Error(`expected HTTP 202 defer, got ${result.status}`);
  }
  const action = result.body && typeof result.body === "object" ? result.body.action : undefined;
  if (action !== "defer") {
    throw new Error(`expected action=defer, got ${String(action)}`);
  }
  return true;
}

/**
 * Run acceptance checks. Returns { ok, checks } without exiting.
 * `requirePaperclipApi` defaults true; set false to only use seed-state.json.
 */
export async function runAcceptance(opts = {}) {
  const fetchFn = opts.fetchFn ?? fetch;
  const out = opts.out ?? (() => {});
  const checks = [];
  const pass = (name, detail) => {
    checks.push({ name, ok: true, detail });
    out(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  };
  const fail = (name, detail) => {
    checks.push({ name, ok: false, detail });
    out(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  };

  const dispatcherUrl = opts.dispatcherUrl ?? "http://127.0.0.1:8790";
  const apiUrl = opts.apiUrl ?? "http://127.0.0.1:3100";
  const sharedSecret = opts.sharedSecret;
  if (!sharedSecret?.trim()) {
    fail("secrets", "EG_PAPERCLIP_SECRET is missing");
    return { ok: false, checks };
  }

  try {
    await checkHealthz(fetchFn, dispatcherUrl, opts.timeoutMs);
    pass("dispatcher /healthz", dispatcherUrl);
  } catch (e) {
    fail("dispatcher /healthz", e instanceof Error ? e.message : String(e));
  }

  let state = opts.state;
  if (!state && opts.statePath) {
    try {
      state = loadSeedState(opts.statePath);
      pass(
        "seed-state.json",
        `company ${state.companyId}, agent ${state.agentId}, paperclip ${state.paperclipVersion ?? "?"}`,
      );
    } catch (e) {
      fail("seed-state.json", e instanceof Error ? e.message : String(e));
    }
  } else if (state) {
    pass("seed-state", `company ${state.companyId}, agent ${state.agentId}`);
  } else {
    fail("seed-state.json", "no state and no SEED_STATE_PATH");
  }

  if (state && opts.requirePaperclipApi !== false) {
    try {
      const company = await verifySeededCompany({
        fetchFn,
        apiUrl,
        apiKey: opts.apiKey,
        state,
        timeoutMs: opts.timeoutMs,
      });
      pass(
        "paperclip company",
        `${company.name ?? state.companyName ?? state.companyId} (${state.companyId})`,
      );
    } catch (e) {
      fail("paperclip company", e instanceof Error ? e.message : String(e));
    }
  }

  if (state?.agentId) {
    try {
      const payload = buildWakePayload({
        agentId: state.agentId,
        title: "Ebbgate compose M4 accept",
      });
      const result = await dispatchRun({
        fetchFn,
        dispatcherUrl,
        sharedSecret,
        payload,
        timeoutMs: opts.timeoutMs,
      });
      assertDeferred(result);
      pass("/run deferral", `agent ${state.agentId} → 202 defer (no local node / private tier)`);
    } catch (e) {
      fail("/run deferral", e instanceof Error ? e.message : String(e));
    }
  }

  if (state?.paperclipVersion && state.paperclipVersion !== PAPERCLIP_VERSION) {
    fail(
      "paperclip pin",
      `seed-state version ${state.paperclipVersion} ≠ expected ${PAPERCLIP_VERSION}`,
    );
  } else if (state?.paperclipVersion) {
    pass("paperclip pin", PAPERCLIP_VERSION);
  }

  const ok = checks.every((c) => c.ok);
  return { ok, checks };
}

export async function main(env = process.env, fetchFn = fetch) {
  const fileEnv = loadDotEnv(resolve(HERE, ".env"));
  const merged = { ...fileEnv, ...env };
  const statePath = resolve(merged.SEED_STATE_PATH ?? resolve(HERE, "seed-state.json"));
  const result = await runAcceptance({
    fetchFn,
    dispatcherUrl: merged.EBBGATE_URL ?? "http://127.0.0.1:8790",
    apiUrl: merged.PAPERCLIP_API_URL ?? "http://127.0.0.1:3100",
    apiKey: merged.PAPERCLIP_API_KEY,
    sharedSecret: merged.EG_PAPERCLIP_SECRET,
    statePath,
    out: (line) => console.log(line),
  });
  if (!result.ok) {
    console.error("accept: FAIL");
    process.exitCode = 1;
    return result;
  }
  console.log("accept: ok (M4 compose smoke passed)");
  return result;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(`accept: FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
