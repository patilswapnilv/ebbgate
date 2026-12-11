import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { configDispatcherUrl, loadEnvFile } from "@ebbgate/agent";
import { type EbbgateConfig, loadConfig } from "@ebbgate/core";
import { SECRETS_FILE } from "./generate/secrets-file.js";
import {
  buildCreateDispatcherSecretBody,
  buildHttpAdapterConfigWithSecretRef,
  findSecretIdByName,
  type PaperclipSecretRef,
  paperclipAdapterTimeoutMs,
  parsePaperclipSecretId,
} from "./paperclip-secret-ref.js";

/**
 * `ebbgate connect paperclip`: with consent, wire Paperclip's http adapter to
 * this Ebbgate dispatcher using documented Paperclip endpoints only:
 *   - POST .../secrets  (store Bearer Authorization as a company secret)
 *   - POST .../adapters/http/test-environment  (allowlist / probe check)
 *   - POST .../agent-hires  or  PATCH /api/agents/{id}
 *   - POST .../issues  (sample todo assigned to the agent)
 * Authorization is a Paperclip secret_ref (not a plaintext header): agent GET
 * echoes adapterConfig.headers, so plaintext would leak EG_PAPERCLIP_SECRET.
 * When the API refuses (403) or the private-origin probe fails, print the same
 * manual steps as docs/getting-started.md instead of inventing other calls.
 *
 * See fixtures/paperclip/{create-secret,http-adapter-config-secret-ref,test-environment,agent-hire-http,create-issue-sample}*.json
 * and TODO(verify-paperclip) markers below.
 */

export const CONNECT_EXIT = { OK: 0, FAILED: 1, USAGE: 2, MANUAL: 3 } as const;
export const CONNECT_USAGE =
  "usage: ebbgate connect paperclip [--yes] [--company ID] [--agent ID] [--name NAME] [--config PATH] [--env PATH] [--timeout SECONDS]";

export const DEFAULT_AGENT_NAME = "Ebbgate Worker";
export const SAMPLE_ISSUE_TITLE = "Ebbgate connect smoke test";
export const SAMPLE_ISSUE_DESCRIPTION =
  "Sample issue created by `ebbgate connect paperclip` to verify Paperclip wakes the http adapter at Ebbgate's /run.";
const DEFAULT_TIMEOUT_MS = 15_000;
const DISPATCH_POLL_MS = 400;
const DISPATCH_WAIT_MS = 4_000;

export interface ConnectPaperclipArgs {
  yes: boolean;
  companyId?: string;
  agentId?: string;
  agentName: string;
  config?: string;
  envFile?: string;
  timeoutMs: number;
}

export interface ConnectDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Interactive consent. Defaults to false (caller must pass --yes). */
  interactive?: boolean;
  confirm?: (message: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export class ConnectUsageError extends Error {}

export function parseConnectPaperclipArgs(argv: string[]): ConnectPaperclipArgs {
  if (argv[0] !== "paperclip") {
    throw new ConnectUsageError('expected "paperclip" (try: ebbgate connect paperclip)');
  }
  const out: ConnectPaperclipArgs = {
    yes: false,
    agentName: DEFAULT_AGENT_NAME,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--yes" || a === "-y") {
      out.yes = true;
      continue;
    }
    if (!a.startsWith("--")) throw new ConnectUsageError(`unexpected argument: ${a}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--"))
      throw new ConnectUsageError(`${a} needs a value`);
    i++;
    if (a === "--company") out.companyId = value;
    else if (a === "--agent") out.agentId = value;
    else if (a === "--name") out.agentName = value;
    else if (a === "--config" || a === "-c") out.config = value;
    else if (a === "--env" || a === "--env-file") out.envFile = value;
    else if (a === "--timeout") {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0)
        throw new ConnectUsageError("--timeout must be seconds");
      out.timeoutMs = Math.round(seconds * 1000);
    } else throw new ConnectUsageError(`unknown option: ${a}`);
  }
  return out;
}

/**
 * http adapterConfig pointed at Ebbgate `/run` with Authorization as a
 * documented secret_ref binding (not a plaintext Bearer string).
 * `timeoutMs` covers the dispatcher's runner bound plus a margin.
 */
export function buildHttpAdapterConfig(
  publicUrl: string,
  secretId: string,
  runnerTimeoutMs?: number,
): {
  url: string;
  method: string;
  headers: { Authorization: PaperclipSecretRef };
  timeoutMs: number;
} {
  const base = publicUrl.replace(/\/+$/, "");
  return buildHttpAdapterConfigWithSecretRef({
    url: `${base}/run`,
    secretId,
    ...(runnerTimeoutMs !== undefined ? { runnerTimeoutMs } : {}),
  });
}

export function runOrigin(publicUrl: string): string {
  const u = new URL(publicUrl);
  return u.origin;
}

export function formatManualSteps(args: {
  publicUrl: string;
  companyId?: string;
  agentId?: string;
  agentName?: string;
  /** Dispatcher `server.runnerTimeoutMs`; adapter timeout is this plus a margin. */
  runnerTimeoutMs?: number;
}): string {
  const origin = runOrigin(args.publicUrl);
  const url = `${args.publicUrl.replace(/\/+$/, "")}/run`;
  const company = args.companyId ?? "$COMPANY_ID";
  const agent = args.agentId ?? "$AGENT_ID";
  const name = args.agentName ?? DEFAULT_AGENT_NAME;
  const timeoutMs = paperclipAdapterTimeoutMs(args.runnerTimeoutMs);
  // Bodies are built with node -e so $EG_PAPERCLIP_SECRET / $SECRET_ID / $AGENT_ID
  // expand at curl time. Single-quoted -d '...' would send those names literally.
  const secretBody =
    `node -e 'const s=process.env.EG_PAPERCLIP_SECRET||"";` +
    `if(!s.trim()){console.error("EG_PAPERCLIP_SECRET is unset");process.exit(1)}` +
    `process.stdout.write(JSON.stringify({name:"ebbgate-dispatcher-authorization",value:"Bearer "+s}))'`;
  const hireBody =
    `node -e 'const id=process.env.SECRET_ID||"";` +
    `if(!id.trim()){console.error("SECRET_ID is unset");process.exit(1)}` +
    `process.stdout.write(JSON.stringify({name:${JSON.stringify(name)},role:"engineer",adapterType:"http",` +
    `adapterConfig:{url:${JSON.stringify(url)},method:"POST",` +
    `headers:{Authorization:{type:"secret_ref",secretId:id,version:"latest"}},timeoutMs:${timeoutMs}}}))'`;
  const patchBody =
    `node -e 'const id=process.env.SECRET_ID||"";` +
    `if(!id.trim()){console.error("SECRET_ID is unset");process.exit(1)}` +
    `process.stdout.write(JSON.stringify({adapterType:"http",` +
    `adapterConfig:{url:${JSON.stringify(url)},method:"POST",` +
    `headers:{Authorization:{type:"secret_ref",secretId:id,version:"latest"}},timeoutMs:${timeoutMs}}}))'`;
  const issueBody =
    `node -e 'const a=process.env.AGENT_ID||${JSON.stringify(agent === "$AGENT_ID" ? "" : agent)};` +
    `if(!a.trim()){console.error("AGENT_ID is unset");process.exit(1)}` +
    `process.stdout.write(JSON.stringify({title:${JSON.stringify(SAMPLE_ISSUE_TITLE)},` +
    `description:${JSON.stringify(SAMPLE_ISSUE_DESCRIPTION)},status:"todo",priority:"medium",assigneeAgentId:a}))'`;
  return [
    "Paperclip API was not permitted (or the private-origin probe failed). Do this by hand:",
    "",
    "1. Allowlist the dispatcher origin on the Paperclip host (exact scheme/host/port, no path):",
    `   PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=${origin}`,
    "   Then restart Paperclip. See docs/getting-started.md § Allow the local dispatcher URL.",
    "",
    "2. Store the dispatcher Bearer value as a Paperclip company secret (not in the hire JSON):",
    `   curl -X POST "$PAPERCLIP_API_URL/api/companies/${company}/secrets" \\`,
    `     -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json" \\`,
    `     -d "$(${secretBody})"`,
    "   Save the returned secret id as SECRET_ID.",
    "",
    "3. Hire an http agent (or PATCH an existing one) with headers.Authorization as that secret_ref:",
    `   curl -X POST "$PAPERCLIP_API_URL/api/companies/${company}/agent-hires" \\`,
    `     -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json" \\`,
    `     -d "$(${hireBody})"`,
    "",
    "   Or patch:",
    `   curl -X PATCH "$PAPERCLIP_API_URL/api/agents/${agent}" \\`,
    `     -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json" \\`,
    `     -d "$(${patchBody})"`,
    "",
    "4. In the Paperclip UI, open the agent and click Test Environment (HEAD probe → 405 is OK).",
    "",
    "5. Create a sample todo assigned to the agent:",
    `   AGENT_ID=${agent === "$AGENT_ID" ? '"$AGENT_ID"' : agent} curl -X POST "$PAPERCLIP_API_URL/api/companies/${company}/issues" \\`,
    `     -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json" \\`,
    `     -d "$(${issueBody})"`,
    "",
    `Full walkthrough: docs/getting-started.md (run URL would be ${url}; adapter timeoutMs=${timeoutMs}).`,
  ].join("\n");
}

interface Loaded {
  config: EbbgateConfig;
  merged: NodeJS.ProcessEnv;
  apiUrl: string;
  apiKey: string;
  sharedSecret: string;
  publicUrl: string;
  dispatcher: string;
}

function loadContext(
  args: ConnectPaperclipArgs,
  cwd: string,
  env: NodeJS.ProcessEnv,
  err: (l: string) => void,
): Loaded {
  const explicitEnv = args.envFile ?? env.EBBGATE_ENV_FILE;
  const envPath = explicitEnv ? resolve(cwd, explicitEnv) : resolve(cwd, SECRETS_FILE);
  let fileVars: Record<string, string> = {};
  if (explicitEnv || existsSync(envPath)) {
    const loaded = loadEnvFile(envPath);
    if (loaded.warning) err(`warning: ${loaded.warning}`);
    fileVars = loaded.vars;
  }
  const merged = { ...fileVars, ...env };

  const configPath = resolve(cwd, args.config ?? merged.EBBGATE_CONFIG ?? "ebbgate.yaml");
  if (!existsSync(configPath)) {
    throw new ConnectUsageError(`config not found: ${configPath} (run ebbgate init first)`);
  }
  const config = loadConfig(readFileSync(configPath, "utf8"), merged);
  const apiKey = (config.paperclip.apiKey ?? merged.PAPERCLIP_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new ConnectUsageError(
      "no PAPERCLIP_API_KEY in the environment or .env; mint a board token and add it (see docs/getting-started.md)",
    );
  }
  const sharedSecret = (config.paperclip.sharedSecret ?? merged.EG_PAPERCLIP_SECRET ?? "").trim();
  if (!sharedSecret) {
    throw new ConnectUsageError("no EG_PAPERCLIP_SECRET; run ebbgate init in this folder");
  }
  const publicUrl = config.server.publicUrl.replace(/\/+$/, "");
  const dispatcher = (
    merged.EBBGATE_DISPATCHER_URL ??
    configDispatcherUrl(configPath) ??
    publicUrl
  ).replace(/\/+$/, "");

  return {
    config,
    merged,
    apiUrl: config.paperclip.apiUrl.replace(/\/+$/, ""),
    apiKey,
    sharedSecret,
    publicUrl,
    dispatcher,
  };
}

async function apiJson(
  fetchFn: typeof fetch,
  args: {
    apiUrl: string;
    apiKey: string;
    method: string;
    path: string;
    body?: unknown;
    timeoutMs: number;
  },
): Promise<{ status: number; body: unknown; text: string }> {
  const res = await fetchFn(`${args.apiUrl}${args.path}`, {
    method: args.method,
    headers: {
      Authorization: `Bearer ${args.apiKey}`,
      Accept: "application/json",
      ...(args.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(args.body !== undefined ? { body: JSON.stringify(args.body) } : {}),
    signal: AbortSignal.timeout(args.timeoutMs),
  });
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  return { status: res.status, body, text };
}

/** TODO(verify-paperclip): company list item fields beyond id/name/status. */
function parseCompanies(body: unknown): Array<{ id: string; name?: string }> {
  const arr = Array.isArray(body)
    ? body
    : body !== null &&
        typeof body === "object" &&
        Array.isArray((body as { companies?: unknown }).companies)
      ? (body as { companies: unknown[] }).companies
      : [];
  const out: Array<{ id: string; name?: string }> = [];
  for (const item of arr) {
    if (item === null || typeof item !== "object") continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== "string" || !id) continue;
    const name = (item as { name?: unknown }).name;
    out.push({ id, ...(typeof name === "string" ? { name } : {}) });
  }
  return out;
}

interface EnvTestResult {
  status: "pass" | "warn" | "fail" | string;
  checks: Array<{ code?: string; level?: string; message?: string; hint?: string }>;
}

function parseEnvTest(body: unknown): EnvTestResult | null {
  if (body === null || typeof body !== "object") return null;
  const status = (body as { status?: unknown }).status;
  if (typeof status !== "string") return null;
  const checksRaw = (body as { checks?: unknown }).checks;
  const checks = Array.isArray(checksRaw)
    ? checksRaw.filter((c) => c !== null && typeof c === "object")
    : [];
  return {
    status,
    checks: checks as EnvTestResult["checks"],
  };
}

function allowlistLikelyFailed(test: EnvTestResult): boolean {
  if (test.status === "fail") return true;
  return test.checks.some((c) => {
    const msg = `${c.code ?? ""} ${c.message ?? ""} ${c.hint ?? ""}`.toLowerCase();
    return (
      c.code === "http_endpoint_probe_failed" ||
      msg.includes("allowlist") ||
      msg.includes("private network") ||
      msg.includes("private address") ||
      msg.includes("loopback")
    );
  });
}

/** Hire returns { agent, approval }; create/PATCH return the agent at the top level. */
function parseAgentId(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const nested = (body as { agent?: { id?: unknown } }).agent;
  if (nested && typeof nested === "object" && typeof nested.id === "string" && nested.id) {
    return nested.id;
  }
  const id = (body as { id?: unknown }).id;
  return typeof id === "string" && id ? id : undefined;
}

function parseIssueId(body: unknown): { id: string; identifier?: string } | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const id = (body as { id?: unknown }).id;
  if (typeof id !== "string" || !id) return undefined;
  const identifier = (body as { identifier?: unknown }).identifier;
  return {
    id,
    ...(typeof identifier === "string" ? { identifier } : {}),
  };
}

/**
 * Store `Bearer <EG_PAPERCLIP_SECRET>` as a company secret and return its id.
 * On name conflict, list + rotate so re-runs stay idempotent.
 * Documented: POST .../secrets, GET .../secrets, POST /api/secrets/{id}/rotate.
 */
export async function ensureDispatcherAuthorizationSecret(args: {
  fetchFn: typeof fetch;
  apiUrl: string;
  apiKey: string;
  companyId: string;
  sharedSecret: string;
  timeoutMs: number;
  out?: (line: string) => void;
}): Promise<string> {
  const createBody = buildCreateDispatcherSecretBody({ sharedSecret: args.sharedSecret });
  const createRes = await apiJson(args.fetchFn, {
    apiUrl: args.apiUrl,
    apiKey: args.apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(args.companyId)}/secrets`,
    body: createBody,
    timeoutMs: args.timeoutMs,
  });

  if (createRes.status >= 200 && createRes.status < 300) {
    const id = parsePaperclipSecretId(createRes.body);
    if (!id) {
      throw new Error("create secret response missing id");
    }
    args.out?.(`secret: created ${createBody.name} (${id})`);
    return id;
  }

  // Docs: same name in the same company → conflict. List + rotate the value.
  // TODO(verify-paperclip): confirm conflict status is always 409 (vs 422).
  if (createRes.status === 409 || createRes.status === 422) {
    const listRes = await apiJson(args.fetchFn, {
      apiUrl: args.apiUrl,
      apiKey: args.apiKey,
      method: "GET",
      path: `/api/companies/${encodeURIComponent(args.companyId)}/secrets`,
      timeoutMs: args.timeoutMs,
    });
    if (listRes.status < 200 || listRes.status >= 300) {
      throw new Error(`list secrets failed after create conflict: HTTP ${listRes.status}`);
    }
    const existingId = findSecretIdByName(listRes.body, createBody.name);
    if (!existingId) {
      throw new Error(
        `create secret conflicted but ${createBody.name} was not found in the company secret list`,
      );
    }
    const rotateRes = await apiJson(args.fetchFn, {
      apiUrl: args.apiUrl,
      apiKey: args.apiKey,
      method: "POST",
      path: `/api/secrets/${encodeURIComponent(existingId)}/rotate`,
      body: { value: createBody.value },
      timeoutMs: args.timeoutMs,
    });
    if (rotateRes.status < 200 || rotateRes.status >= 300) {
      throw new Error(`rotate secret failed: HTTP ${rotateRes.status}`);
    }
    args.out?.(`secret: rotated ${createBody.name} (${existingId})`);
    return existingId;
  }

  if (createRes.status === 401 || createRes.status === 403) {
    throw new ConnectUsageError(
      `Paperclip refused create secret (HTTP ${createRes.status}); need a board token with secrets:write`,
    );
  }
  throw new Error(`create secret failed: HTTP ${createRes.status}`);
}

async function resolveCompanyId(
  args: ConnectPaperclipArgs,
  ctx: Loaded,
  fetchFn: typeof fetch,
  out: (l: string) => void,
): Promise<string> {
  if (args.companyId) return args.companyId;
  const fromEnv = ctx.merged.PAPERCLIP_COMPANY_ID?.trim();
  if (fromEnv) return fromEnv;

  const res = await apiJson(fetchFn, {
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    method: "GET",
    path: "/api/companies",
    timeoutMs: args.timeoutMs,
  });
  if (res.status === 403 || res.status === 401) {
    throw new ConnectUsageError(
      `Paperclip refused GET /api/companies (HTTP ${res.status}); pass --company ID or set PAPERCLIP_COMPANY_ID (board token required)`,
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`list companies failed: HTTP ${res.status}`);
  }
  const companies = parseCompanies(res.body);
  if (companies.length === 0) {
    throw new ConnectUsageError("no companies visible to this API key; pass --company ID");
  }
  if (companies.length > 1) {
    out(
      `multiple companies: ${companies.map((c) => `${c.id}${c.name ? ` (${c.name})` : ""}`).join(", ")}`,
    );
    throw new ConnectUsageError("pass --company ID to pick one");
  }
  const only = companies[0];
  if (!only) throw new ConnectUsageError("no companies visible to this API key; pass --company ID");
  return only.id;
}

async function reportDispatch(args: {
  fetchFn: typeof fetch;
  dispatcher: string;
  secret: string;
  agentId: string;
  issueId: string;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  out: (l: string) => void;
}): Promise<void> {
  const deadline = Date.now() + Math.min(DISPATCH_WAIT_MS, args.timeoutMs);
  while (Date.now() < deadline) {
    try {
      const res = await args.fetchFn(
        `${args.dispatcher}/decisions?agentId=${encodeURIComponent(args.agentId)}&limit=5`,
        {
          headers: { Authorization: `Bearer ${args.secret}`, Accept: "application/json" },
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (res.ok) {
        // Public AuditEntry: taskId is the run id, issueId is the issue, decision is a string.
        const body = (await res.json()) as { decisions?: Array<Record<string, unknown>> };
        const hit = (body.decisions ?? []).find((d) => {
          if (typeof d.issueId === "string" && d.issueId === args.issueId) return true;
          const task = typeof d.taskId === "string" ? d.taskId : "";
          return task === args.issueId || task.includes(args.issueId);
        });
        if (hit) {
          const action =
            typeof hit.decision === "string"
              ? hit.decision
              : hit.decision !== null &&
                  typeof hit.decision === "object" &&
                  typeof (hit.decision as { action?: unknown }).action === "string"
                ? (hit.decision as { action: string }).action
                : typeof hit.action === "string"
                  ? hit.action
                  : "unknown";
          const reason =
            typeof hit.text === "string"
              ? hit.text
              : typeof hit.reason === "string"
                ? hit.reason
                : "";
          args.out(
            `dispatch: agent ${args.agentId} → ${action}${reason ? ` (${reason})` : ""} for issue ${args.issueId}`,
          );
          return;
        }
      } else {
        void res.body?.cancel?.();
      }
    } catch {
      // Dispatcher may not be up yet; fall through to the pending message.
    }
    await args.sleep(DISPATCH_POLL_MS);
  }
  args.out(
    `dispatch: sample issue ${args.issueId} assigned to ${args.agentId}; Paperclip should POST to ${args.dispatcher}/run — watch \`ebbgate serve\` logs or run \`ebbgate decisions --agent ${args.agentId}\``,
  );
}

export async function runConnectPaperclip(argv: string[], deps: ConnectDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const fetchFn = deps.fetch ?? fetch;
  const cwd = resolve(deps.cwd ?? process.cwd());
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const interactive =
    deps.interactive ?? (Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI);

  let args: ConnectPaperclipArgs;
  try {
    args = parseConnectPaperclipArgs(argv);
  } catch (e) {
    err(e instanceof ConnectUsageError ? e.message : CONNECT_USAGE);
    err(CONNECT_USAGE);
    return CONNECT_EXIT.USAGE;
  }

  let ctx: Loaded;
  try {
    ctx = loadContext(args, cwd, env, err);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return e instanceof ConnectUsageError ? CONNECT_EXIT.USAGE : CONNECT_EXIT.FAILED;
  }

  if (!args.yes) {
    if (!interactive) {
      err("refusing without consent: re-run with --yes, or in an interactive terminal");
      return CONNECT_EXIT.USAGE;
    }
    const confirm =
      deps.confirm ??
      (async (message: string) => {
        const { confirm: ask } = await import("@clack/prompts");
        const answer = await ask({ message });
        return answer === true;
      });
    const ok = await confirm(
      `Hire or patch a Paperclip http agent pointing at ${ctx.publicUrl}/run, run Test Environment, and create a sample issue?`,
    );
    if (!ok) {
      out("cancelled");
      return CONNECT_EXIT.OK;
    }
  }

  const manual = (companyId?: string, agentId?: string) =>
    formatManualSteps({
      publicUrl: ctx.publicUrl,
      ...(companyId ? { companyId } : {}),
      ...(agentId ? { agentId } : {}),
      agentName: args.agentName,
      runnerTimeoutMs: ctx.config.server.runnerTimeoutMs,
    });

  let companyId: string;
  try {
    companyId = await resolveCompanyId(args, ctx, fetchFn, out);
  } catch (e) {
    if (e instanceof ConnectUsageError) {
      err(e.message);
      out(manual(args.companyId, args.agentId));
      return CONNECT_EXIT.MANUAL;
    }
    err(e instanceof Error ? e.message : String(e));
    return CONNECT_EXIT.FAILED;
  }
  out(`company: ${companyId}`);

  // 0) Store Authorization as a company secret (secret_ref — never plaintext in hire).
  let secretId: string;
  try {
    secretId = await ensureDispatcherAuthorizationSecret({
      fetchFn,
      apiUrl: ctx.apiUrl,
      apiKey: ctx.apiKey,
      companyId,
      sharedSecret: ctx.sharedSecret,
      timeoutMs: args.timeoutMs,
      out,
    });
  } catch (e) {
    if (e instanceof ConnectUsageError) {
      err(e.message);
      out(manual(companyId, args.agentId));
      return CONNECT_EXIT.MANUAL;
    }
    err(e instanceof Error ? e.message : String(e));
    return CONNECT_EXIT.FAILED;
  }

  const adapterConfig = buildHttpAdapterConfig(
    ctx.publicUrl,
    secretId,
    ctx.config.server.runnerTimeoutMs,
  );

  // 1) Verify allowlist / probe via documented test-environment API.
  const testRes = await apiJson(fetchFn, {
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(companyId)}/adapters/http/test-environment`,
    body: {
      adapterConfig,
      ...(args.agentId ? { agentId: args.agentId } : {}),
    },
    timeoutMs: args.timeoutMs,
  });

  if (testRes.status === 401 || testRes.status === 403) {
    err(
      `Paperclip refused test-environment (HTTP ${testRes.status}); need agents:create on a board token`,
    );
    out(manual(companyId, args.agentId));
    return CONNECT_EXIT.MANUAL;
  }
  if (testRes.status < 200 || testRes.status >= 300) {
    err(`test-environment failed: HTTP ${testRes.status}`);
    out(manual(companyId, args.agentId));
    return CONNECT_EXIT.MANUAL;
  }

  const envTest = parseEnvTest(testRes.body);
  if (!envTest) {
    err("test-environment response missing status (unexpected shape)");
    // TODO(verify-paperclip): confirm response always includes status/checks.
    out(manual(companyId, args.agentId));
    return CONNECT_EXIT.MANUAL;
  }
  out(`test-environment: ${envTest.status}`);
  for (const c of envTest.checks) {
    if (c.level === "warn" || c.level === "error" || c.code === "http_endpoint_probe_ok") {
      out(`  ${c.level ?? "info"}: ${c.message ?? c.code ?? ""}`);
    }
  }
  if (allowlistLikelyFailed(envTest)) {
    err(
      "allowlist / endpoint probe did not pass; fix Paperclip's private-origin allowlist, then re-run",
    );
    out(manual(companyId, args.agentId));
    return CONNECT_EXIT.MANUAL;
  }

  // 2) Hire or patch the http agent (documented endpoints only).
  let agentId = args.agentId;
  if (agentId) {
    const patchRes = await apiJson(fetchFn, {
      apiUrl: ctx.apiUrl,
      apiKey: ctx.apiKey,
      method: "PATCH",
      path: `/api/agents/${encodeURIComponent(agentId)}`,
      body: {
        adapterType: "http",
        adapterConfig,
      },
      timeoutMs: args.timeoutMs,
    });
    if (patchRes.status === 401 || patchRes.status === 403) {
      err(`Paperclip refused PATCH /api/agents/{id} (HTTP ${patchRes.status})`);
      out(manual(companyId, agentId));
      return CONNECT_EXIT.MANUAL;
    }
    if (patchRes.status < 200 || patchRes.status >= 300) {
      err(`patch agent failed: HTTP ${patchRes.status}`);
      return CONNECT_EXIT.FAILED;
    }
    agentId = parseAgentId(patchRes.body) ?? agentId;
    out(`agent: patched ${agentId} (http → ${adapterConfig.url})`);
  } else {
    const hireRes = await apiJson(fetchFn, {
      apiUrl: ctx.apiUrl,
      apiKey: ctx.apiKey,
      method: "POST",
      path: `/api/companies/${encodeURIComponent(companyId)}/agent-hires`,
      body: {
        name: args.agentName,
        role: "engineer",
        adapterType: "http",
        adapterConfig,
      },
      timeoutMs: args.timeoutMs,
    });
    if (hireRes.status === 401 || hireRes.status === 403) {
      err(`Paperclip refused agent-hires (HTTP ${hireRes.status})`);
      out(manual(companyId));
      return CONNECT_EXIT.MANUAL;
    }
    if (hireRes.status < 200 || hireRes.status >= 300) {
      err(`hire agent failed: HTTP ${hireRes.status}`);
      return CONNECT_EXIT.FAILED;
    }
    agentId = parseAgentId(hireRes.body);
    if (!agentId) {
      err("hire response missing agent id");
      // TODO(verify-paperclip): hire body is { agent, approval }; confirm across versions.
      return CONNECT_EXIT.FAILED;
    }
    const approval =
      hireRes.body !== null &&
      typeof hireRes.body === "object" &&
      (hireRes.body as { approval?: unknown }).approval
        ? " (pending board approval)"
        : "";
    out(`agent: hired ${agentId}${approval} (http → ${adapterConfig.url})`);
  }

  // Re-test with agentId so Paperclip can restore redacted header values if any.
  const retest = await apiJson(fetchFn, {
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(companyId)}/adapters/http/test-environment`,
    body: { adapterConfig, agentId },
    timeoutMs: args.timeoutMs,
  });
  if (retest.status >= 200 && retest.status < 300) {
    const again = parseEnvTest(retest.body);
    if (again) out(`test-environment (saved agent): ${again.status}`);
  } else {
    void retest.text;
  }

  // 3) Sample issue → assignment wake.
  const issueRes = await apiJson(fetchFn, {
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    method: "POST",
    path: `/api/companies/${encodeURIComponent(companyId)}/issues`,
    body: {
      title: SAMPLE_ISSUE_TITLE,
      description: SAMPLE_ISSUE_DESCRIPTION,
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
    },
    timeoutMs: args.timeoutMs,
  });
  if (issueRes.status === 401 || issueRes.status === 403) {
    err(`Paperclip refused create issue (HTTP ${issueRes.status})`);
    out(manual(companyId, agentId));
    return CONNECT_EXIT.MANUAL;
  }
  if (issueRes.status < 200 || issueRes.status >= 300) {
    err(`create issue failed: HTTP ${issueRes.status}`);
    return CONNECT_EXIT.FAILED;
  }
  const issue = parseIssueId(issueRes.body);
  if (!issue) {
    err("create issue response missing id");
    return CONNECT_EXIT.FAILED;
  }
  out(`issue: ${issue.identifier ?? issue.id} (${issue.id}) assigned to ${agentId}`);
  out(
    `tip: add this agent under agents: in ebbgate.yaml, e.g.  ${agentId}: { tier: private }  (unknown agents are already treated as private)`,
  );

  await reportDispatch({
    fetchFn,
    dispatcher: ctx.dispatcher,
    secret: ctx.sharedSecret,
    agentId,
    issueId: issue.id,
    timeoutMs: args.timeoutMs,
    sleep,
    out,
  });

  return CONNECT_EXIT.OK;
}
