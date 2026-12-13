#!/usr/bin/env node
/**
 * Idempotent Paperclip seed for the Ebbgate compose stack (M4 / N7).
 *
 * Creates (or reuses) a demo company, stores EG_PAPERCLIP_SECRET as a company
 * secret, and hires (or reuses) an http adapter agent pointed at Ebbgate /run
 * with Authorization as a secret_ref — never plaintext in adapterConfig.
 *
 * Documented Paperclip endpoints only (fixtures/paperclip/*):
 *   GET/POST /api/companies
 *   GET/POST /api/companies/{id}/secrets (+ rotate on conflict)
 *   GET /api/companies/{id}/agents
 *   POST /api/companies/{id}/agent-hires  |  PATCH /api/agents/{id}
 *   POST /api/companies/{id}/adapters/http/test-environment
 *
 * Usage (from repo root, after compose is up):
 *   docker compose -f examples/compose/docker-compose.yml --profile seed run --rm seed
 *   # or, when Paperclip is reachable with board access on the host:
 *   node examples/compose/seed.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PAPERCLIP_VERSION = "2026.1207.0";
export const PAPERCLIP_IMAGE = `ghcr.io/paperclipai/paperclip:${PAPERCLIP_VERSION}`;
export const PAPERCLIP_IMAGE_DIGEST =
  "sha256:587d4519df5ddeb56b1f23f69692211f959b6ce7ed64dab8c91e8bec89d114f2";

export const DEMO_COMPANY_NAME = "Ebbgate Demo";
export const DEMO_COMPANY_DESCRIPTION =
  "Seeded company for Ebbgate M4 compose acceptance (private work waits at the gate).";
export const DEMO_AGENT_NAME = "Ebbgate Worker";
export const SECRET_NAME = "ebbgate-dispatcher-authorization";
export const DEFAULT_ADAPTER_URL = "http://dispatcher:8790/run";
export const DEFAULT_ADAPTER_TIMEOUT_MS = 630_000;

const HERE = dirname(fileURLToPath(import.meta.url));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Full Authorization header value stored in the Paperclip secret (never logged). */
export function authorizationHeaderValue(sharedSecret) {
  const secret = String(sharedSecret ?? "").trim();
  if (!secret) throw new Error("EG_PAPERCLIP_SECRET is empty");
  return `Bearer ${secret}`;
}

/** POST .../secrets body — value is the full Authorization header. */
export function buildCreateSecretBody(sharedSecret, name = SECRET_NAME) {
  return { name, value: authorizationHeaderValue(sharedSecret) };
}

/** http adapterConfig with Authorization as secret_ref (fixtures/paperclip). */
export function buildHttpAdapterConfig(args) {
  const secretId = String(args.secretId ?? "").trim();
  if (!UUID_RE.test(secretId)) throw new Error("secretId must be a UUID");
  return {
    url: args.url ?? DEFAULT_ADAPTER_URL,
    method: "POST",
    headers: {
      Authorization: {
        type: "secret_ref",
        secretId,
        version: args.version ?? "latest",
      },
    },
    timeoutMs: args.timeoutMs ?? DEFAULT_ADAPTER_TIMEOUT_MS,
  };
}

/** Hire body matching fixtures/paperclip/agent-hire-http-request.json. */
export function buildHireBody(args) {
  return {
    name: args.name ?? DEMO_AGENT_NAME,
    role: "engineer",
    adapterType: "http",
    adapterConfig: buildHttpAdapterConfig(args),
  };
}

export function parseCompanies(body) {
  const arr = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray(body.companies)
      ? body.companies
      : [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !item.id) continue;
    out.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name : undefined,
    });
  }
  return out;
}

export function findCompanyIdByName(body, name) {
  return parseCompanies(body).find((c) => c.name === name)?.id;
}

export function parseSecretId(body) {
  if (!body || typeof body !== "object") return undefined;
  if (typeof body.id === "string" && UUID_RE.test(body.id)) return body.id;
  const nested = body.secret;
  if (
    nested &&
    typeof nested === "object" &&
    typeof nested.id === "string" &&
    UUID_RE.test(nested.id)
  ) {
    return nested.id;
  }
  return undefined;
}

export function findSecretIdByName(body, name) {
  const arr = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray(body.secrets)
      ? body.secrets
      : [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    if (item.name !== name) continue;
    const id = parseSecretId(item);
    if (id) return id;
  }
  return undefined;
}

export function parseAgents(body) {
  const arr = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray(body.agents)
      ? body.agents
      : [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !item.id) continue;
    out.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name : undefined,
      adapterType: typeof item.adapterType === "string" ? item.adapterType : undefined,
      adapterConfig: item.adapterConfig,
    });
  }
  return out;
}

export function findAgentByName(body, name) {
  return parseAgents(body).find((a) => a.name === name);
}

export function parseAgentId(body) {
  if (!body || typeof body !== "object") return undefined;
  if (typeof body.id === "string" && body.id) return body.id;
  const nested = body.agent;
  if (nested && typeof nested === "object" && typeof nested.id === "string" && nested.id) {
    return nested.id;
  }
  return undefined;
}

/** True when adapterConfig.headers.Authorization is a secret_ref (not plaintext). */
export function authorizationIsSecretRef(adapterConfig) {
  const headers = adapterConfig?.headers;
  if (!headers || typeof headers !== "object") return false;
  const auth = headers.Authorization ?? headers.authorization;
  return (
    auth &&
    typeof auth === "object" &&
    auth.type === "secret_ref" &&
    typeof auth.secretId === "string" &&
    UUID_RE.test(auth.secretId)
  );
}

/** Fail closed if a shared secret appears in serialized adapter config. */
export function adapterConfigLeaksSecret(adapterConfig, sharedSecret) {
  const secret = String(sharedSecret ?? "").trim();
  if (!secret) return false;
  const dumped = JSON.stringify(adapterConfig);
  if (!dumped) return false;
  return dumped.includes(secret) || dumped.includes(authorizationHeaderValue(secret));
}

export function loadDotEnv(filePath) {
  const out = {};
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

async function apiJson(fetchFn, args) {
  const headers = {
    Accept: "application/json",
    ...(args.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(args.apiKey ? { Authorization: `Bearer ${args.apiKey}` } : {}),
  };
  const res = await fetchFn(`${args.apiUrl.replace(/\/$/, "")}${args.path}`, {
    method: args.method,
    headers,
    body: args.body !== undefined ? JSON.stringify(args.body) : undefined,
    signal: AbortSignal.timeout(args.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  let body;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body, text };
}

/**
 * Ensure company + secret + http agent exist. Safe to re-run.
 * Never logs secret values — only names and ids.
 */
export async function seedPaperclip(opts) {
  const fetchFn = opts.fetchFn ?? fetch;
  const out = opts.out ?? (() => {});
  const apiUrl = (opts.apiUrl ?? "http://127.0.0.1:3100").replace(/\/$/, "");
  const apiKey = opts.apiKey?.trim() || undefined;
  const sharedSecret = opts.sharedSecret;
  if (!sharedSecret?.trim()) throw new Error("EG_PAPERCLIP_SECRET is required");
  const adapterUrl = opts.adapterUrl ?? DEFAULT_ADAPTER_URL;
  const companyName = opts.companyName ?? DEMO_COMPANY_NAME;
  const agentName = opts.agentName ?? DEMO_AGENT_NAME;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const listCompanies = await apiJson(fetchFn, {
    apiUrl,
    apiKey,
    method: "GET",
    path: "/api/companies",
    timeoutMs,
  });
  if (listCompanies.status < 200 || listCompanies.status >= 300) {
    throw new Error(`list companies failed: HTTP ${listCompanies.status}`);
  }

  let companyId = findCompanyIdByName(listCompanies.body, companyName);
  if (companyId) {
    out(`company: reuse ${companyName} (${companyId})`);
  } else {
    const created = await apiJson(fetchFn, {
      apiUrl,
      apiKey,
      method: "POST",
      path: "/api/companies",
      body: {
        name: companyName,
        description: DEMO_COMPANY_DESCRIPTION,
        budgetMonthlyCents: 50_000,
      },
      timeoutMs,
    });
    if (created.status < 200 || created.status >= 300) {
      throw new Error(`create company failed: HTTP ${created.status}`);
    }
    companyId =
      created.body && typeof created.body === "object" && typeof created.body.id === "string"
        ? created.body.id
        : undefined;
    if (!companyId) throw new Error("create company response missing id");
    out(`company: created ${companyName} (${companyId})`);
  }

  const createBody = buildCreateSecretBody(sharedSecret);
  const createSecret = await apiJson(fetchFn, {
    apiUrl,
    apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(companyId)}/secrets`,
    body: createBody,
    timeoutMs,
  });

  let secretId;
  if (createSecret.status >= 200 && createSecret.status < 300) {
    secretId = parseSecretId(createSecret.body);
    if (!secretId) throw new Error("create secret response missing id");
    out(`secret: created ${SECRET_NAME} (${secretId})`);
  } else if (createSecret.status === 409 || createSecret.status === 422) {
    const listed = await apiJson(fetchFn, {
      apiUrl,
      apiKey,
      method: "GET",
      path: `/api/companies/${encodeURIComponent(companyId)}/secrets`,
      timeoutMs,
    });
    if (listed.status < 200 || listed.status >= 300) {
      throw new Error(`list secrets failed: HTTP ${listed.status}`);
    }
    secretId = findSecretIdByName(listed.body, SECRET_NAME);
    if (!secretId) {
      throw new Error(`secret conflict but ${SECRET_NAME} not found in list`);
    }
    const rotated = await apiJson(fetchFn, {
      apiUrl,
      apiKey,
      method: "POST",
      path: `/api/secrets/${encodeURIComponent(secretId)}/rotate`,
      body: { value: createBody.value },
      timeoutMs,
    });
    if (rotated.status < 200 || rotated.status >= 300) {
      throw new Error(`rotate secret failed: HTTP ${rotated.status}`);
    }
    out(`secret: rotated ${SECRET_NAME} (${secretId})`);
  } else {
    throw new Error(`create secret failed: HTTP ${createSecret.status}`);
  }

  const adapterConfig = buildHttpAdapterConfig({ secretId, url: adapterUrl });
  if (adapterConfigLeaksSecret(adapterConfig, sharedSecret)) {
    throw new Error("refusing to hire: adapterConfig would leak EG_PAPERCLIP_SECRET");
  }
  if (!authorizationIsSecretRef(adapterConfig)) {
    throw new Error("refusing to hire: Authorization must be a secret_ref");
  }

  const agentsRes = await apiJson(fetchFn, {
    apiUrl,
    apiKey,
    method: "GET",
    path: `/api/companies/${encodeURIComponent(companyId)}/agents`,
    timeoutMs,
  });
  if (agentsRes.status < 200 || agentsRes.status >= 300) {
    throw new Error(`list agents failed: HTTP ${agentsRes.status}`);
  }

  const agent = findAgentByName(agentsRes.body, agentName);
  let agentId = agent?.id;
  if (agentId) {
    const patch = await apiJson(fetchFn, {
      apiUrl,
      apiKey,
      method: "PATCH",
      path: `/api/agents/${encodeURIComponent(agentId)}`,
      body: { adapterType: "http", adapterConfig },
      timeoutMs,
    });
    if (patch.status < 200 || patch.status >= 300) {
      throw new Error(`patch agent failed: HTTP ${patch.status}`);
    }
    agentId = parseAgentId(patch.body) ?? agentId;
    out(`agent: patched ${agentName} (${agentId}) → ${adapterUrl}`);
  } else {
    const hire = await apiJson(fetchFn, {
      apiUrl,
      apiKey,
      method: "POST",
      path: `/api/companies/${encodeURIComponent(companyId)}/agent-hires`,
      body: buildHireBody({ secretId, url: adapterUrl, name: agentName }),
      timeoutMs,
    });
    if (hire.status < 200 || hire.status >= 300) {
      throw new Error(`hire agent failed: HTTP ${hire.status}`);
    }
    agentId = parseAgentId(hire.body);
    if (!agentId) throw new Error("hire response missing agent id");
    out(`agent: hired ${agentName} (${agentId}) → ${adapterUrl}`);
  }

  // Optional allowlist / probe check (non-fatal if Paperclip refuses).
  const probe = await apiJson(fetchFn, {
    apiUrl,
    apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(companyId)}/adapters/http/test-environment`,
    body: { adapterConfig, agentId },
    timeoutMs,
  });
  if (probe.status >= 200 && probe.status < 300) {
    const status =
      probe.body && typeof probe.body === "object" && typeof probe.body.status === "string"
        ? probe.body.status
        : "ok";
    out(`test-environment: ${status}`);
  } else {
    out(`test-environment: skipped (HTTP ${probe.status})`);
  }

  const state = {
    paperclipVersion: PAPERCLIP_VERSION,
    paperclipImage: `${PAPERCLIP_IMAGE}@${PAPERCLIP_IMAGE_DIGEST}`,
    companyId,
    companyName,
    secretId,
    secretName: SECRET_NAME,
    agentId,
    agentName,
    adapterUrl,
    authorization: "secret_ref",
    seededAt: new Date().toISOString(),
  };
  return state;
}

export function writeSeedState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export async function main(env = process.env, fetchFn = fetch) {
  const cwd = HERE;
  const fileEnv = loadDotEnv(resolve(cwd, ".env"));
  const merged = { ...fileEnv, ...env };
  const apiUrl = merged.PAPERCLIP_API_URL ?? "http://127.0.0.1:3100";
  const apiKey = merged.PAPERCLIP_API_KEY;
  const sharedSecret = merged.EG_PAPERCLIP_SECRET;
  const adapterUrl = merged.EBBGATE_ADAPTER_URL ?? DEFAULT_ADAPTER_URL;
  const statePath = resolve(merged.SEED_STATE_PATH ?? resolve(cwd, "seed-state.json"));

  const lines = [];
  const state = await seedPaperclip({
    fetchFn,
    apiUrl,
    apiKey,
    sharedSecret,
    adapterUrl,
    out: (line) => {
      lines.push(line);
      console.log(line);
    },
  });
  writeSeedState(statePath, state);
  console.log(`seed-state: wrote ${statePath}`);
  console.log(`seed: ok (company ${state.companyId}, agent ${state.agentId})`);
  return { state, lines, statePath };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(`seed: FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
