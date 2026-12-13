import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_GATEWAY_URL, parseEnvFile } from "@ebbgate/agent";
import { ConfigError, type EbbgateConfig, loadConfig } from "@ebbgate/core";
import { SECRETS_FILE } from "./generate/secrets-file.js";
import {
  DEFAULT_OLLAMA_MODEL,
  hasModel,
  ollamaInstallHint,
  ollamaPullHint,
  ollamaStartHint,
} from "./ollama-setup.js";
import {
  defaultInstallProbe,
  litellmStartCommand,
  lmStudioStartCommand,
  probeLitellmInstall,
  probeLmStudioInstall,
  probeOllamaInstall,
  type RuntimeInstallProbe,
  runtimeStartCommand,
} from "./runtime-install.js";
import {
  runConnectorSmokes,
  type SmokeResult,
  type SmokeTarget,
  shouldSkipSmoke,
  smokeFixHint,
  smokeToCheckStatus,
} from "./smoke.js";

/** OpenClaw getting-started; gateway WARN points here so users can install it. */
const OPENCLAW_DOCS_URL = "https://docs.openclaw.ai/getting-started";

/**
 * `ebbgate doctor`: one line per check, each with a fix. Read-only by default
 * (never chmod, mkdir, or mutate config). Pass `fix: true` / `--fix` for
 * strictly safe, idempotent repairs (secrets mode 0600; SQLite parent dirs).
 * Never prints a secret: messages name variables and files, not values.
 * Fail/warn reports link to docs/troubleshooting.md (onboarding audit §3 strings).
 */

/** Checkout-relative path; also linked as a GitHub blob for npx users. */
export const TROUBLESHOOTING_DOC = "docs/troubleshooting.md";
export const TROUBLESHOOTING_URL =
  "https://github.com/patilswapnilv/ebbgate/blob/develop/docs/troubleshooting.md";

export type CheckStatus = "pass" | "warn" | "fail";
export type FixStatus = "fixed" | "skipped" | "failed";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  message: string;
  /** What to do about a warn or fail. */
  fix?: string;
}

export interface FixResult {
  id: string;
  title: string;
  status: FixStatus;
  message: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: CheckResult[];
  /** Present when `fix` / `--fix` ran; empty when there was nothing safe to change. */
  fixes?: FixResult[];
}

export interface DoctorOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Node.js version to check, e.g. "22.12.0". Defaults to the running one. */
  nodeVersion?: string;
  /** Explicit config path (--config). */
  configPath?: string;
  /** Per-request timeout for network checks. */
  timeoutMs?: number;
  /** Platform for install hints. Defaults to the running one. */
  platform?: NodeJS.Platform;
  /**
   * Apply safe automatic fixes (chmod 0600 on loose secrets files; create
   * missing SQLite parent directories). Default doctor stays read-only.
   */
  fix?: boolean;
  /** Skip 1-token connector smokes (`--skip-smoke` / `EBBGATE_SKIP_SMOKE`). */
  skipSmoke?: boolean;
  /** Injectable install probe (PATH / app paths) for tests. */
  installProbe?: RuntimeInstallProbe;
}

export const MIN_NODE_MAJOR = 22;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_LMSTUDIO_URL = "http://127.0.0.1:1234";
const DEFAULT_LITELLM_URL = "http://127.0.0.1:4000";
/** Stands in for unset ${VARS}, so the rest of the config can still be checked. */
const PLACEHOLDER = "ebbgate-doctor-placeholder-value";

interface Context {
  cwd: string;
  env: NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  now: () => Date;
  timeoutMs: number;
  platform: NodeJS.Platform;
  configPath?: string;
  secretsPath?: string;
  /** Process env plus the secrets file (process env wins, as for the agent). */
  merged: NodeJS.ProcessEnv;
  /** Parsed config; unset variables replaced by PLACEHOLDER. */
  config?: EbbgateConfig;
  missingVars: Set<string>;
  skipSmoke: boolean;
  skipSmokeReason?: string;
  installProbe: RuntimeInstallProbe;
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const report = await collectDoctorReport(opts);
  if (!opts.fix) return report;

  const fixes = applySafeFixes(report, opts);
  const after = await collectDoctorReport(opts);
  return { ...after, fixes };
}

async function collectDoctorReport(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const skip = opts.skipSmoke
    ? { skip: true as const, reason: "Skipping smoke tests (--skip-smoke)." }
    : shouldSkipSmoke({ env });
  const platform = opts.platform ?? process.platform;
  const ctx: Context = {
    cwd: resolve(opts.cwd ?? process.cwd()),
    env,
    fetchFn: opts.fetch ?? fetch,
    now: opts.now ?? (() => new Date()),
    timeoutMs: opts.timeoutMs ?? 2_000,
    platform,
    merged: { ...env },
    missingVars: new Set(),
    skipSmoke: skip.skip,
    ...(skip.reason ? { skipSmokeReason: skip.reason } : {}),
    installProbe:
      opts.installProbe ??
      defaultInstallProbe({
        platform,
        env,
      }),
  };

  const checks: CheckResult[] = [checkNode(opts.nodeVersion ?? process.versions.node)];
  checks.push(checkConfig(ctx, opts.configPath));
  checks.push(checkSecretsFile(ctx));
  const dispatcher = await checkDispatcher(ctx);
  checks.push(...dispatcher.results);
  checks.push(checkHeartbeat(ctx, dispatcher.nodes));
  checks.push(await checkRunner(ctx));
  checks.push(await checkGateway(ctx));
  const ollama = await checkOllama(ctx);
  checks.push(ollama.check);
  checks.push(await checkLmStudio(ctx));
  checks.push(await checkLitellm(ctx));
  checks.push(...(await checkConnectorSmokes(ctx, ollama)));
  checks.push(checkCloud(ctx));
  checks.push(checkSqlite(ctx));
  checks.push(await checkPaperclip(ctx));

  return { ok: checks.every((c) => c.status !== "fail"), checks };
}

/* ------------------------------------------------------------------ */

export function checkNode(version: string): CheckResult {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  const title = "Node.js";
  if (Number.isFinite(major) && major >= MIN_NODE_MAJOR) {
    return { id: "node", title, status: "pass", message: `v${version.replace(/^v/, "")}` };
  }
  return {
    id: "node",
    title,
    status: "fail",
    message: `v${version.replace(/^v/, "")} is too old; Ebbgate needs Node ${MIN_NODE_MAJOR} or newer`,
    fix: `install Node ${MIN_NODE_MAJOR}+ (e.g. \`brew install node@${MIN_NODE_MAJOR}\` or nvm)`,
  };
}

function findConfig(ctx: Context, explicit?: string): string | undefined {
  const chosen = explicit ?? ctx.env.EBBGATE_CONFIG;
  if (chosen) return resolve(ctx.cwd, chosen);
  const local = resolve(ctx.cwd, "ebbgate.yaml");
  if (existsSync(local)) return local;
  const home = ctx.env.HOME ? resolve(ctx.env.HOME, ".ebbgate", "ebbgate.yaml") : undefined;
  if (home && existsSync(home)) return home;
  return undefined;
}

function findSecrets(ctx: Context): string | undefined {
  if (ctx.env.EBBGATE_ENV_FILE) return resolve(ctx.cwd, ctx.env.EBBGATE_ENV_FILE);
  const base = ctx.configPath ? dirname(ctx.configPath) : ctx.cwd;
  const candidate = resolve(base, SECRETS_FILE);
  return existsSync(candidate) ? candidate : undefined;
}

function checkConfig(ctx: Context, explicit?: string): CheckResult {
  const title = "Config";
  const configPath = findConfig(ctx, explicit);
  if (!configPath || !existsSync(configPath)) {
    return {
      id: "config",
      title,
      status: "fail",
      message: configPath ? `${configPath} not found` : "no ebbgate.yaml in this directory",
      fix: "run `ebbgate init` (or pass --config / set EBBGATE_CONFIG)",
    };
  }
  ctx.configPath = configPath;
  const secretsPath = findSecrets(ctx);
  if (secretsPath) ctx.secretsPath = secretsPath;
  if (ctx.secretsPath && existsSync(ctx.secretsPath)) {
    try {
      ctx.merged = { ...parseEnvFile(readFileSync(ctx.secretsPath, "utf8")), ...ctx.env };
    } catch {
      // reported by the secrets check
    }
  }

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return {
      id: "config",
      title,
      status: "fail",
      message: `cannot read ${configPath}`,
      fix: `check the file's permissions: ls -l ${configPath}`,
    };
  }

  try {
    ctx.config = loadConfig(text, ctx.merged);
    return { id: "config", title, status: "pass", message: `${configPath} is valid` };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    const missing = err.issues
      .map((i) => /environment variable ([A-Z_][A-Z0-9_]*) is not set/.exec(i.message)?.[1])
      .filter((v): v is string => Boolean(v));
    const other = err.issues.filter((i) => !/environment variable .* is not set/.test(i.message));
    if (other.length === 0 && missing.length > 0) {
      // Structure is fine; check the rest with placeholders for the unset secrets.
      for (const v of missing) ctx.missingVars.add(v);
      const filled = { ...ctx.merged };
      for (const v of missing) filled[v] = PLACEHOLDER;
      try {
        ctx.config = loadConfig(text, filled);
      } catch {
        // leave config undefined
      }
      const where = ctx.secretsPath ?? resolve(dirname(configPath), SECRETS_FILE);
      return {
        id: "config",
        title,
        status: "fail",
        message: `${configPath} needs ${[...new Set(missing)].join(", ")}`,
        fix: `add ${[...new Set(missing)].map((v) => `${v}=…`).join(" and ")} to ${where}`,
      };
    }
    return {
      id: "config",
      title,
      status: "fail",
      message: `${configPath}: ${other.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`,
      fix: "fix the listed fields (see ebbgate.example.yaml), or re-run `ebbgate init --force`",
    };
  }
}

function checkSecretsFile(ctx: Context): CheckResult {
  const title = "Secrets file";
  const path = ctx.secretsPath;
  if (!path) {
    return {
      id: "secrets",
      title,
      status: "warn",
      message: "no .env next to the config; secrets must come from the environment",
      fix: "run `ebbgate init` to generate .env (mode 600), or set EBBGATE_ENV_FILE",
    };
  }
  if (!existsSync(path)) {
    return {
      id: "secrets",
      title,
      status: "fail",
      message: `${path} not found (from EBBGATE_ENV_FILE)`,
      fix: "point EBBGATE_ENV_FILE at your secrets file, or run `ebbgate init`",
    };
  }
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    return {
      id: "secrets",
      title,
      status: "fail",
      message: `${path} is readable by other users (mode ${mode.toString(8)})`,
      fix: `run \`ebbgate doctor --fix\`, or \`chmod 600 ${path}\``,
    };
  }
  return { id: "secrets", title, status: "pass", message: `${path} (mode ${mode.toString(8)})` };
}

function dispatcherBase(ctx: Context): string | undefined {
  const fromEnv = ctx.env.EBBGATE_DISPATCHER_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return ctx.config?.server.publicUrl.replace(/\/$/, "");
}

interface NodeStatusLite {
  node: string;
  state?: string;
  lastSeenAt: string | null;
}

async function checkDispatcher(
  ctx: Context,
): Promise<{ results: CheckResult[]; nodes?: NodeStatusLite[] }> {
  const title = "Dispatcher";
  const base = dispatcherBase(ctx);
  if (!base) {
    return {
      results: [
        {
          id: "dispatcher",
          title,
          status: "warn",
          message: "skipped: no valid config to find the dispatcher URL",
          fix: "fix the config check first, or set EBBGATE_DISPATCHER_URL",
        },
      ],
    };
  }
  try {
    const res = await get(ctx, `${base}/healthz`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    return {
      results: [
        {
          id: "dispatcher",
          title,
          status: "fail",
          message: `${base} not reachable (${describe(err)})`,
          fix: "start it: `ebbgate serve` in the folder with ebbgate.yaml (or set EBBGATE_DISPATCHER_URL)",
        },
      ],
    };
  }
  const reach: CheckResult = { id: "dispatcher", title, status: "pass", message: `${base} is up` };

  const secret = ctx.merged.EG_PAPERCLIP_SECRET;
  if (!secret || ctx.missingVars.has("EG_PAPERCLIP_SECRET")) {
    return {
      results: [
        reach,
        {
          id: "dispatcher-auth",
          title: "Dispatcher auth",
          status: "warn",
          message: "skipped: EG_PAPERCLIP_SECRET is not set",
          fix: "add EG_PAPERCLIP_SECRET to .env (`ebbgate init` generates one)",
        },
      ],
    };
  }
  try {
    const res = await get(ctx, `${base}/status`, { authorization: `Bearer ${secret}` });
    if (res.status === 401) {
      return {
        results: [
          reach,
          {
            id: "dispatcher-auth",
            title: "Dispatcher auth",
            status: "fail",
            message: "the running dispatcher rejects EG_PAPERCLIP_SECRET from .env",
            fix: "restart the dispatcher with this .env, or copy its EG_PAPERCLIP_SECRET here",
          },
        ],
      };
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { nodes?: NodeStatusLite[] };
    return {
      results: [
        reach,
        {
          id: "dispatcher-auth",
          title: "Dispatcher auth",
          status: "pass",
          message: "EG_PAPERCLIP_SECRET accepted",
        },
      ],
      nodes: Array.isArray(body.nodes) ? body.nodes : [],
    };
  } catch (err) {
    return {
      results: [
        reach,
        {
          id: "dispatcher-auth",
          title: "Dispatcher auth",
          status: "fail",
          message: `GET /status failed (${describe(err)})`,
          fix: "check the dispatcher logs",
        },
      ],
    };
  }
}

function checkHeartbeat(ctx: Context, nodes?: NodeStatusLite[]): CheckResult {
  const title = "Presence heartbeat";
  if (!nodes) {
    return {
      id: "heartbeat",
      title,
      status: "warn",
      message: "skipped: dispatcher status unavailable",
      fix: "fix the dispatcher checks first",
    };
  }
  const maxAge = ctx.config?.presence.offlineAfterSeconds ?? 90;
  const configured = ctx.config ? Object.keys(ctx.config.nodes) : nodes.map((n) => n.node);
  const fresh: string[] = [];
  const problems: string[] = [];
  for (const id of configured) {
    const n = nodes.find((x) => x.node === id);
    if (!n?.lastSeenAt) {
      problems.push(`${id}: never reported`);
      continue;
    }
    const ageS = Math.round((ctx.now().getTime() - Date.parse(n.lastSeenAt)) / 1000);
    if (Number.isFinite(ageS) && ageS <= maxAge) fresh.push(`${id} (${Math.max(0, ageS)}s ago)`);
    else problems.push(`${id}: last seen ${ageS}s ago`);
  }
  if (problems.length === 0) {
    return { id: "heartbeat", title, status: "pass", message: `fresh: ${fresh.join(", ")}` };
  }
  const first = problems[0]?.split(":")[0] ?? "<id>";
  return {
    id: "heartbeat",
    title,
    status: "warn",
    message: `${problems.join("; ")} (offline after ${maxAge}s)`,
    fix:
      process.platform === "darwin"
        ? `on that Mac: \`ebbgate agent install --node ${first}\`, then \`ebbgate status\``
        : process.platform === "linux"
          ? `on that machine: \`ebbgate agent install --systemd --node ${first}\` (or \`ebbgate serve --with-agent\` / \`ebbgate agent run\`), then \`ebbgate status\``
          : process.platform === "win32"
            ? `on that machine: \`ebbgate agent install --schtasks --node ${first}\` (or \`ebbgate serve --with-agent\` / \`ebbgate agent run\`), then \`ebbgate status\``
            : `on that machine: \`ebbgate serve --with-agent\` (or \`ebbgate agent run\`) with --node ${first} if needed`,
  };
}

/**
 * Local dispatch goes dispatcher → runner shim → OpenClaw gateway. Without the
 * shim every local forward is a 502 even when doctor was otherwise green.
 */
async function checkRunner(ctx: Context): Promise<CheckResult> {
  const title = "Runner shim";
  if (!ctx.config) {
    return {
      id: "runner",
      title,
      status: "warn",
      message: "skipped: no valid config",
      fix: "fix the config check first",
    };
  }
  const entries = Object.entries(ctx.config.nodes);
  if (entries.length === 0) {
    return {
      id: "runner",
      title,
      status: "warn",
      message: "skipped: no nodes configured",
      fix: "add a node under `nodes` in ebbgate.yaml (`ebbgate init`)",
    };
  }
  const up: string[] = [];
  const down: string[] = [];
  for (const [id, node] of entries) {
    // nodes.<id>.runner may include a path (e.g. /run). Probe /healthz on the
    // origin so we hit the shim, not /run/healthz (forwarded to the gateway).
    const healthz = runnerHealthzUrl(node.runner);
    const display = node.runner.replace(/\/$/, "");
    try {
      const res = await get(ctx, healthz);
      await discard(res);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      up.push(`${id} (${display})`);
    } catch (err) {
      down.push(`${id} at ${display}: ${describe(err)}`);
    }
  }
  if (down.length === 0) {
    return { id: "runner", title, status: "pass", message: `up: ${up.join(", ")}` };
  }
  return {
    id: "runner",
    title,
    status: "fail",
    message: down.join("; "),
    fix: "start the shim: `ebbgate serve --with-runner` (one machine), or `ebbgate runner` on that node",
  };
}

/**
 * The runner shim forwards to this URL. Missing gateway → 502 on every local
 * run; WARN (not FAIL) because OpenClaw is external and the docs cover install.
 */
async function checkGateway(ctx: Context): Promise<CheckResult> {
  const title = "OpenClaw gateway";
  const gatewayUrl = (ctx.merged.EBBGATE_GATEWAY_URL ?? DEFAULT_GATEWAY_URL).replace(/\/$/, "");
  try {
    const res = await get(ctx, gatewayUrl);
    await discard(res);
    return { id: "gateway", title, status: "pass", message: `${gatewayUrl} answers` };
  } catch (err) {
    return {
      id: "gateway",
      title,
      status: "warn",
      message: `${gatewayUrl} not reachable (${describe(err)}); local runs fail with 502 until it is up`,
      fix: `start OpenClaw (see ${OPENCLAW_DOCS_URL}), or set EBBGATE_GATEWAY_URL / pass --gateway to \`ebbgate serve --with-runner\``,
    };
  }
}

interface OllamaCheckContext {
  check: CheckResult;
  /** Base URL when reachable (for smoke). */
  url?: string;
  model?: string;
}

async function checkOllama(ctx: Context): Promise<OllamaCheckContext> {
  const title = "Ollama";
  const base = (
    ctx.merged.EBBGATE_OLLAMA_URL ??
    ctx.config?.local?.ollamaUrl ??
    DEFAULT_OLLAMA_URL
  ).replace(/\/$/, "");
  const model = ctx.config?.local?.model ?? DEFAULT_OLLAMA_MODEL;
  try {
    const res = await get(ctx, `${base}/api/tags`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { models?: Array<{ name?: unknown }> };
    const names = Array.isArray(body.models)
      ? body.models.map((m) => m?.name).filter((n): n is string => typeof n === "string")
      : [];
    const count = Array.isArray(body.models) ? body.models.length : 0;
    if (count === 0) {
      return {
        check: {
          id: "ollama",
          title,
          status: "warn",
          message: `${base} is up but has no models`,
          fix: ollamaPullHint(model),
        },
        url: base,
        model,
      };
    }
    if (ctx.config?.local?.model && !hasModel(names, model)) {
      return {
        check: {
          id: "ollama",
          title,
          status: "warn",
          message: `${base} (${count} model(s)), but ${model} from ebbgate.yaml is not pulled`,
          fix: ollamaPullHint(model),
        },
        url: base,
        model,
      };
    }
    const smokeModel =
      ctx.config?.local?.model && hasModel(names, model)
        ? model
        : names[0]
          ? names[0].endsWith(":latest")
            ? names[0].slice(0, -":latest".length)
            : names[0]
          : model;
    return {
      check: {
        id: "ollama",
        title,
        status: "pass",
        message: `${base} (${count} model(s))`,
      },
      url: base,
      model: smokeModel,
    };
  } catch (err) {
    const install = await probeOllamaInstall(ctx.installProbe);
    if (install.installed) {
      return {
        check: {
          id: "ollama",
          title,
          status: "warn",
          message: `${base} not reachable (${describe(err)}); installed but not running${
            install.evidence ? ` (${install.evidence})` : ""
          }`,
          fix: `${ollamaStartHint(ctx.platform)}. Or set EBBGATE_OLLAMA_URL`,
        },
      };
    }
    return {
      check: {
        id: "ollama",
        title,
        status: "warn",
        message: `${base} not reachable (${describe(err)}); Ollama is not installed`,
        fix: `${ollamaInstallHint(ctx.platform)}, or let \`ebbgate init --force\` do it (secrets are kept). Or set EBBGATE_OLLAMA_URL`,
      },
    };
  }
}

async function checkLmStudio(ctx: Context): Promise<CheckResult> {
  const title = "LM Studio";
  const base = (ctx.merged.EBBGATE_LMSTUDIO_URL ?? DEFAULT_LMSTUDIO_URL).replace(/\/$/, "");
  try {
    const res = await get(ctx, `${base}/v1/models`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }> };
    const count = Array.isArray(body.data) ? body.data.length : 0;
    return {
      id: "lmstudio",
      title,
      status: "pass",
      message: `${base} (${count} model(s))`,
    };
  } catch (err) {
    const install = await probeLmStudioInstall(ctx.installProbe);
    if (install.installed) {
      return {
        id: "lmstudio",
        title,
        status: "warn",
        message: `${base} not reachable (${describe(err)}); installed but not running${
          install.evidence ? ` (${install.evidence})` : ""
        }`,
        fix: lmStudioStartCommand(ctx.platform),
      };
    }
    // Optional connector: missing is fine when Ollama is the default local runtime.
    return {
      id: "lmstudio",
      title,
      status: "pass",
      message: `not installed (optional; default local runtime is Ollama)`,
    };
  }
}

async function checkLitellm(ctx: Context): Promise<CheckResult> {
  const title = "LiteLLM";
  const base = (ctx.merged.EBBGATE_LITELLM_URL ?? DEFAULT_LITELLM_URL).replace(/\/$/, "");
  try {
    const res = await get(ctx, `${base}/health`);
    await discard(res);
    if (!res.ok && res.status >= 500) throw new Error(`HTTP ${res.status}`);
    return {
      id: "litellm",
      title,
      status: "pass",
      message: `${base} is up`,
    };
  } catch (err) {
    const install = await probeLitellmInstall(ctx.installProbe);
    if (install.installed) {
      return {
        id: "litellm",
        title,
        status: "warn",
        message: `${base} not reachable (${describe(err)}); installed but not running${
          install.evidence ? ` (${install.evidence})` : ""
        }`,
        fix: litellmStartCommand(),
      };
    }
    return {
      id: "litellm",
      title,
      status: "pass",
      message: `not installed (optional; init writes litellm.config.yaml for when you start it)`,
    };
  }
}

async function checkConnectorSmokes(
  ctx: Context,
  ollama: OllamaCheckContext,
): Promise<CheckResult[]> {
  const targets: SmokeTarget[] = [];
  if (ollama.url) {
    targets.push({
      id: "ollama",
      baseUrl: ollama.url,
      ...(ollama.model ? { model: ollama.model } : {}),
    });
  }

  const lmBase = (ctx.merged.EBBGATE_LMSTUDIO_URL ?? DEFAULT_LMSTUDIO_URL).replace(/\/$/, "");
  try {
    const res = await get(ctx, `${lmBase}/v1/models`);
    if (res.ok || res.status < 500) {
      const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }> };
      const first = Array.isArray(body.data)
        ? body.data.map((m) => m?.id).find((id): id is string => typeof id === "string")
        : undefined;
      targets.push({
        id: "lmstudio",
        baseUrl: lmBase,
        ...(first ? { model: first } : {}),
      });
    } else {
      await discard(res);
    }
  } catch {
    // not running
  }

  const litellmBase = (ctx.merged.EBBGATE_LITELLM_URL ?? DEFAULT_LITELLM_URL).replace(/\/$/, "");
  try {
    const res = await get(ctx, `${litellmBase}/health`);
    await discard(res);
    if (res.ok || res.status < 500) {
      const key = ctx.merged.LITELLM_MASTER_KEY;
      targets.push({
        id: "litellm",
        baseUrl: litellmBase,
        ...(key && !ctx.missingVars.has("LITELLM_MASTER_KEY") ? { apiKey: key } : {}),
      });
    }
  } catch {
    // not running
  }

  if (targets.length === 0) return [];

  const results = await runConnectorSmokes(targets, {
    fetch: ctx.fetchFn,
    timeoutMs: Math.max(ctx.timeoutMs, 4_000),
    skip: ctx.skipSmoke,
    ...(ctx.skipSmokeReason ? { skipReason: ctx.skipSmokeReason } : {}),
  });
  return results.map(smokeResultToCheck);
}

function smokeResultToCheck(result: SmokeResult): CheckResult {
  const status = smokeToCheckStatus(result);
  const fix = smokeFixHint(result);
  return {
    id: `smoke-${result.id}`,
    title: result.title,
    status,
    message: result.message,
    ...(fix ? { fix } : {}),
  };
}

function checkCloud(ctx: Context): CheckResult {
  const title = "Cloud runner";
  if (!ctx.config) {
    return {
      id: "cloud",
      title,
      status: "warn",
      message: "skipped: no valid config",
      fix: "fix the config check first",
    };
  }
  const runner = ctx.config.cloud?.runner;
  if (!runner) {
    return {
      id: "cloud",
      title,
      status: "pass",
      message: "none configured: nothing leaves your machines (work waits for a local node)",
    };
  }
  let url: URL;
  try {
    url = new URL(runner);
  } catch {
    return { id: "cloud", title, status: "fail", message: "cloud.runner is not a URL" };
  }
  const local =
    url.hostname === "localhost" ||
    url.hostname.startsWith("127.") ||
    url.hostname === "[::1]" ||
    !url.hostname.includes(".");
  if (url.protocol !== "https:" && !local) {
    return {
      id: "cloud",
      title,
      status: "warn",
      message: `${url.origin} uses plain http; task payloads cross the network unencrypted`,
      fix: "use an https:// cloud runner, or reach it over a VPN such as Tailscale",
    };
  }
  return {
    id: "cloud",
    title,
    status: "pass",
    message: `${url.origin} (private tasks are never sent here)`,
  };
}

function checkSqlite(ctx: Context): CheckResult {
  const title = "SQLite queue";
  const raw = ctx.merged.EBBGATE_DB ?? "./data/ebbgate.db";
  if (raw === ":memory:" || raw.startsWith("file:")) {
    return { id: "sqlite", title, status: "warn", message: `${raw}: deferred work is not durable` };
  }
  const path = resolve(ctx.cwd, raw);
  const dir = dirname(path);
  if (!existsSync(dir)) {
    return {
      id: "sqlite",
      title,
      status: "fail",
      message: `${dir} does not exist yet`,
      fix: `run \`ebbgate doctor --fix\` (creates it), or \`mkdir -p ${dir}\``,
    };
  }
  try {
    accessSync(dir, constants.W_OK);
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(f)) accessSync(f, constants.R_OK | constants.W_OK);
    }
    if (existsSync(path) && statSync(path).size > 0) {
      const head = readFileSync(path).subarray(0, 16).toString("latin1");
      if (!head.startsWith("SQLite format 3")) {
        return {
          id: "sqlite",
          title,
          status: "fail",
          message: `${path} exists but is not a SQLite database`,
          fix: "point EBBGATE_DB at a new path, or move the file aside",
        };
      }
    }
  } catch (err) {
    return {
      id: "sqlite",
      title,
      status: "fail",
      message: `${path} is not writable (${describe(err)})`,
      fix: `make ${dir} writable by this user, or set EBBGATE_DB to a writable path`,
    };
  }
  return { id: "sqlite", title, status: "pass", message: `${path} is writable` };
}

/** Runtime / smoke checks that need a human to start a process — never auto-started. */
const RUNTIME_START_CHECK_IDS = new Set([
  "ollama",
  "lmstudio",
  "litellm",
  "smoke-ollama",
  "smoke-lmstudio",
  "smoke-litellm",
]);

/**
 * Safe, idempotent repairs only: tighten secrets-file mode to 0600, and create
 * a missing SQLite parent directory. Never overwrites secrets, deletes DBs, or
 * starts services (installed-but-stopped runtimes get a skipped fix with the
 * exact start command). Paths stay under the configured secrets / EBBGATE_DB locations.
 */
export function applySafeFixes(report: DoctorReport, opts: DoctorOptions = {}): FixResult[] {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;
  const secretsPath = resolveSecretsPathForFix(cwd, env, opts.configPath);
  // Match checkSqlite: process env wins over values from the secrets file.
  let merged: NodeJS.ProcessEnv = { ...env };
  if (secretsPath && existsSync(secretsPath)) {
    try {
      merged = { ...parseEnvFile(readFileSync(secretsPath, "utf8")), ...env };
    } catch {
      // Same as diagnose: secrets-file errors stay on the secrets check.
    }
  }
  const fixes: FixResult[] = [];

  for (const check of report.checks) {
    if (check.status === "pass") continue;
    if (check.id === "secrets") {
      fixes.push(fixSecretsPermissions(check, secretsPath));
      continue;
    }
    if (check.id === "sqlite") {
      fixes.push(fixSqliteParentDir(check, cwd, merged));
      continue;
    }
    if (RUNTIME_START_CHECK_IDS.has(check.id) && check.status === "warn") {
      fixes.push({
        id: check.id,
        title: check.title,
        status: "skipped",
        message: `not auto-fixable (starting services is unsafe): ${
          check.fix ??
          runtimeStartCommand(
            check.id.startsWith("smoke-")
              ? (check.id.slice("smoke-".length) as "ollama" | "lmstudio" | "litellm")
              : (check.id as "ollama" | "lmstudio" | "litellm"),
            opts.platform ?? process.platform,
          )
        }`,
      });
      continue;
    }
    if (check.status === "fail") {
      fixes.push({
        id: check.id,
        title: check.title,
        status: "skipped",
        message: `not auto-fixable${check.fix ? `: ${check.fix}` : ""}`,
      });
    }
  }
  return fixes;
}

function resolveSecretsPathForFix(
  cwd: string,
  env: NodeJS.ProcessEnv,
  configPath?: string,
): string | undefined {
  if (env.EBBGATE_ENV_FILE) return resolve(cwd, env.EBBGATE_ENV_FILE);
  const config = configPath
    ? resolve(cwd, configPath)
    : env.EBBGATE_CONFIG
      ? resolve(cwd, env.EBBGATE_CONFIG)
      : existsSync(resolve(cwd, "ebbgate.yaml"))
        ? resolve(cwd, "ebbgate.yaml")
        : env.HOME && existsSync(resolve(env.HOME, ".ebbgate", "ebbgate.yaml"))
          ? resolve(env.HOME, ".ebbgate", "ebbgate.yaml")
          : undefined;
  const base = config ? dirname(config) : cwd;
  const candidate = resolve(base, SECRETS_FILE);
  return existsSync(candidate) ? candidate : undefined;
}

function fixSecretsPermissions(check: CheckResult, path: string | undefined): FixResult {
  const title = check.title;
  if (!path || !existsSync(path)) {
    return {
      id: "secrets",
      title,
      status: "skipped",
      message: "not auto-fixable: no secrets file to chmod",
    };
  }
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) === 0) {
    return {
      id: "secrets",
      title,
      status: "skipped",
      message: `${path} already mode ${mode.toString(8)}`,
    };
  }
  // POSIX only meaningfully enforces 0600; still attempt chmod elsewhere.
  if (process.platform === "win32") {
    return {
      id: "secrets",
      title,
      status: "skipped",
      message: `not auto-fixable on Windows: chmod 600 ${path}`,
    };
  }
  try {
    chmodSync(path, 0o600);
    const after = statSync(path).mode & 0o777;
    if ((after & 0o077) !== 0) {
      return {
        id: "secrets",
        title,
        status: "failed",
        message: `chmod 600 ${path} did not stick (mode ${after.toString(8)})`,
      };
    }
    return {
      id: "secrets",
      title,
      status: "fixed",
      message: `tightened ${path} permissions (${mode.toString(8)} → 600)`,
    };
  } catch (err) {
    return {
      id: "secrets",
      title,
      status: "failed",
      message: `could not chmod 600 ${path} (${describe(err)})`,
    };
  }
}

function fixSqliteParentDir(check: CheckResult, cwd: string, merged: NodeJS.ProcessEnv): FixResult {
  const title = check.title;
  const raw = merged.EBBGATE_DB ?? "./data/ebbgate.db";
  if (raw === ":memory:" || raw.startsWith("file:")) {
    return {
      id: "sqlite",
      title,
      status: "skipped",
      message: `not auto-fixable: ${raw} is not a file path`,
    };
  }
  const path = resolve(cwd, raw);
  const dir = dirname(path);
  if (existsSync(dir)) {
    return {
      id: "sqlite",
      title,
      status: "skipped",
      message:
        check.status === "fail"
          ? `not auto-fixable: ${check.fix ?? check.message}`
          : `${dir} already exists`,
    };
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK);
    return {
      id: "sqlite",
      title,
      status: "fixed",
      message: `created ${dir}`,
    };
  } catch (err) {
    return {
      id: "sqlite",
      title,
      status: "failed",
      message: `could not create ${dir} (${describe(err)})`,
    };
  }
}

/**
 * `/api/health` ignores auth, so an invalid key used to pass. Hit a board
 * route that requires a bearer (`GET /api/companies`); 401 → FAIL with a fix.
 * TODO(verify-paperclip): confirm agent API keys get 401 (not 403) here; board
 * tokens are the documented credential for the dispatcher.
 */
async function checkPaperclip(ctx: Context): Promise<CheckResult> {
  const title = "Paperclip";
  const key = ctx.merged.PAPERCLIP_API_KEY;
  if (!ctx.config || !key || ctx.missingVars.has("PAPERCLIP_API_KEY")) {
    return {
      id: "paperclip",
      title,
      status: "warn",
      message:
        "PAPERCLIP_API_KEY not configured: `ebbgate serve` still queues deferred tasks, " +
        "but skips issue comments and wakes until it is set",
      fix: "add PAPERCLIP_API_KEY to .env (Paperclip → Settings → API keys)",
    };
  }
  const base = ctx.config.paperclip.apiUrl.replace(/\/$/, "");
  try {
    const res = await get(ctx, `${base}/api/companies`, { authorization: `Bearer ${key}` });
    await discard(res);
    if (res.status === 401) {
      return {
        id: "paperclip",
        title,
        status: "fail",
        message: `${base} rejected PAPERCLIP_API_KEY (HTTP 401)`,
        fix: "replace PAPERCLIP_API_KEY in .env with a valid board token (`npx paperclipai token board create --name ebbgate-dispatcher`), then restart `ebbgate serve`",
      };
    }
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    if (!res.ok) {
      return {
        id: "paperclip",
        title,
        status: "fail",
        message: `${base} returned HTTP ${res.status} for GET /api/companies`,
        fix: "check PAPERCLIP_API_KEY and paperclip.apiUrl; use a board token for the dispatcher",
      };
    }
    return { id: "paperclip", title, status: "pass", message: `${base} accepts PAPERCLIP_API_KEY` };
  } catch (err) {
    return {
      id: "paperclip",
      title,
      status: "fail",
      message: `${base} not reachable (${describe(err)})`,
      fix: "start Paperclip, or fix paperclip.apiUrl in ebbgate.yaml",
    };
  }
}

/* ------------------------------------------------------------------ */

/** Health probe URL for a node's runner: always `{origin}/healthz`, ignoring any path. */
export function runnerHealthzUrl(runner: string): string {
  try {
    return new URL("/healthz", new URL(runner).origin).href;
  } catch {
    return `${runner.replace(/\/$/, "")}/healthz`;
  }
}

async function get(
  ctx: Context,
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return ctx.fetchFn(url, {
    method: "GET",
    headers: { accept: "application/json", ...headers },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
}

/** Release a response body we do not read, so the connection can be reused. */
async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed or closed.
  }
}

/** Error text without URLs' query strings or anything echoed from a server. */
function describe(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "timed out";
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    return cause ?? err.message.split("\n")[0]?.slice(0, 120) ?? "error";
  }
  return "error";
}

const ICON: Record<CheckStatus, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };
const FIX_ICON: Record<FixStatus, string> = {
  fixed: "FIXED",
  skipped: "SKIP",
  failed: "FAILED",
};

/** Plain-text report: optional fix lines, then one line per check. */
export function formatDoctorReport(report: DoctorReport): string {
  const width = Math.max(...report.checks.map((c) => c.title.length), 1);
  const lines: string[] = [];

  if (report.fixes) {
    if (report.fixes.length === 0) {
      lines.push("No automatic fixes needed.");
    } else {
      const fixWidth = Math.max(...report.fixes.map((f) => f.title.length), width);
      for (const f of report.fixes) {
        lines.push(`${FIX_ICON[f.status].padEnd(5)}  ${f.title.padEnd(fixWidth)}  ${f.message}`);
      }
    }
    lines.push("");
  }

  for (const c of report.checks) {
    lines.push(`${ICON[c.status]}  ${c.title.padEnd(width)}  ${c.message}`);
    if (c.fix && c.status !== "pass") lines.push(`      ${" ".repeat(width)}  fix: ${c.fix}`);
  }
  const fails = report.checks.filter((c) => c.status === "fail").length;
  const warns = report.checks.filter((c) => c.status === "warn").length;
  lines.push("");
  lines.push(
    fails > 0
      ? `${fails} failed, ${warns} warning(s). Fix the FAIL lines and run \`ebbgate doctor\` again.`
      : warns > 0
        ? `All required checks passed, ${warns} warning(s).`
        : "All checks passed.",
  );
  if (fails > 0 || warns > 0) {
    lines.push(
      `See ${TROUBLESHOOTING_DOC} (${TROUBLESHOOTING_URL}) for cause and fix of each message.`,
    );
  }
  return lines.join("\n");
}

/** CLI entry: returns the exit code (0 ok, 1 any failure after optional `--fix`). */
export async function runDoctorCommand(
  args: string[],
  opts: DoctorOptions & { write?: (s: string) => void } = {},
): Promise<number> {
  const write = opts.write ?? ((s: string) => process.stdout.write(`${s}\n`));
  const i = args.indexOf("--config");
  const configPath = i >= 0 ? args[i + 1] : undefined;
  const report = await runDoctor({
    ...opts,
    ...(configPath ? { configPath } : {}),
    ...(args.includes("--fix") ? { fix: true } : {}),
    ...(args.includes("--skip-smoke") ||
    shouldSkipSmoke({ args, ...(opts.env ? { env: opts.env } : {}) }).skip
      ? { skipSmoke: true }
      : {}),
  });
  write(args.includes("--json") ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  return report.ok ? 0 : 1;
}
