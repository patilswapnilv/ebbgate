import { DEFAULT_OLLAMA_MODEL, hasModel, probeOllamaTags } from "./ollama-setup.js";
import {
  classifyRuntimePresence,
  defaultInstallProbe,
  formatRuntimePresenceLine,
  probeLitellmInstall,
  probeLmStudioInstall,
  probeOllamaInstall,
  probePaperclipInstall,
  type RuntimeInstallEvidence,
  type RuntimeInstallProbe,
  type RuntimePresence,
  runtimeStartCommand,
} from "./runtime-install.js";
import {
  runConnectorSmokes,
  type SmokeOptions,
  type SmokeResult,
  type SmokeTarget,
  shouldSkipSmoke,
} from "./smoke.js";

export interface DetectedServices {
  ollama: string | null;
  lmstudio: string | null;
  litellm: string | null;
  paperclip: string | null;
}

const DEFAULTS = {
  ollama: "http://127.0.0.1:11434",
  lmstudio: "http://127.0.0.1:1234",
  litellm: "http://127.0.0.1:4000",
  paperclip: "http://127.0.0.1:3100",
} as const;

/** Probe common local ports. Returns the base URL when the service answers. */
export async function detectServices(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 800,
): Promise<DetectedServices> {
  const [ollama, lmstudio, litellm, paperclip] = await Promise.all([
    probe(DEFAULTS.ollama, "/api/tags", fetchFn, timeoutMs),
    probe(DEFAULTS.lmstudio, "/v1/models", fetchFn, timeoutMs),
    probe(DEFAULTS.litellm, "/health", fetchFn, timeoutMs),
    probe(DEFAULTS.paperclip, "/api/health", fetchFn, timeoutMs),
  ]);
  return { ollama, lmstudio, litellm, paperclip };
}

export { DEFAULTS as DETECT_DEFAULTS };

export type PresenceKind = "launchd" | "systemd" | "schtasks" | "mode-only" | "unsupported";

export interface PresenceMethod {
  kind: PresenceKind;
  /** Short line for the detection summary. */
  summary: string;
  /** "Mac" on darwin, "machine" elsewhere — for prompt wording. */
  machine: string;
  /** Next-step line for installing or running presence on this node. */
  installStep: (nodeId: string) => string;
}

/** How presence works on this OS (macOS launchd; Linux systemd; Windows Task Scheduler). */
export function presenceMethod(platform: NodeJS.Platform): PresenceMethod {
  if (platform === "darwin") {
    return {
      kind: "launchd",
      summary: "macOS launchd agent (idle/battery collectors)",
      machine: "Mac",
      installStep: (nodeId) =>
        `ebbgate agent install --node ${nodeId}   presence agent on this Mac (launchd)`,
    };
  }
  if (platform === "linux") {
    return {
      kind: "systemd",
      summary:
        "Linux systemd user service (loginctl/upower collectors; mode-only fallback when missing)",
      machine: "machine",
      installStep: (nodeId) =>
        `ebbgate agent install --systemd --node ${nodeId}   presence agent (systemd user service)`,
    };
  }
  if (platform === "win32") {
    return {
      kind: "schtasks",
      summary:
        "Windows Task Scheduler task (Win32 last-input/CIM collectors; mode-only fallback when missing)",
      machine: "machine",
      installStep: (nodeId) =>
        `ebbgate agent install --schtasks --node ${nodeId}   presence agent (Task Scheduler)`,
    };
  }
  return {
    kind: "unsupported",
    summary: `${platform}: no presence agent yet; run \`ebbgate agent run\` in mode-only`,
    machine: "machine",
    installStep: (nodeId) =>
      `EBBGATE_NODE=${nodeId} ebbgate agent run --node ${nodeId}   mode-only presence (limited on this OS)`,
  };
}

/**
 * Prefer the built-in default when it is already pulled; otherwise the first
 * installed model (tag stripped when it is `:latest`).
 */
export function pickDefaultModel(
  installed: readonly string[],
  preferred: string = DEFAULT_OLLAMA_MODEL,
): string {
  if (hasModel(installed, preferred)) return preferred;
  const first = installed[0];
  if (!first) return preferred;
  return first.endsWith(":latest") ? first.slice(0, -":latest".length) : first;
}

export type PaperclipKeyStatus = "valid" | "invalid" | "unset" | "unchecked" | "error";

export interface RuntimeDetection {
  url: string | null;
  presence: RuntimePresence;
  evidence?: string;
  models?: string[];
}

export interface EnvironmentDetection {
  platform: NodeJS.Platform;
  presence: PresenceMethod;
  ollama: RuntimeDetection;
  lmstudio: RuntimeDetection;
  litellm: RuntimeDetection;
  paperclip: {
    url: string | null;
    presence: RuntimePresence;
    evidence?: string;
    version: string | null;
    deploymentMode: string | null;
    key: PaperclipKeyStatus;
  };
  /** 1-token smoke results for connectors that were running (or skipped). */
  smokes: SmokeResult[];
}

export interface DetectEnvironmentOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Existing secrets (e.g. from .env) consulted for PAPERCLIP_API_KEY / LiteLLM. */
  secrets?: Record<string, string>;
  timeoutMs?: number;
  /** Disk/PATH probe for installed-but-stopped detection. */
  installProbe?: RuntimeInstallProbe;
  /**
   * Run 1-token smokes against reachable LLM connectors. Default true.
   * Pass `skip: true` / `--skip-smoke` / `EBBGATE_SKIP_SMOKE` to opt out.
   */
  smoke?: boolean | SmokeOptions;
}

/**
 * One-shot probe for `ebbgate init`: local services (ports + install evidence),
 * Ollama models, Paperclip metadata and key validity, OS presence method, and
 * optional 1-token smokes. Never returns secret values.
 */
export async function detectEnvironment(
  opts: DetectEnvironmentOptions = {},
): Promise<EnvironmentDetection> {
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 800;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const apiKey = env.PAPERCLIP_API_KEY ?? opts.secrets?.PAPERCLIP_API_KEY;
  const install =
    opts.installProbe ??
    defaultInstallProbe({
      platform,
      env,
    });

  const services = await detectServices(fetchFn, timeoutMs);
  const presence = presenceMethod(platform);

  const [ollamaInstall, lmInstall, litellmInstall, paperclipInstall] = await Promise.all([
    probeOllamaInstall(install),
    probeLmStudioInstall(install),
    probeLitellmInstall(install),
    probePaperclipInstall(install),
  ]);

  let models: string[] = [];
  if (services.ollama) {
    const probe = await probeOllamaTags(services.ollama, fetchFn, timeoutMs);
    models = probe.models;
  }

  let lmModels: string[] = [];
  if (services.lmstudio) {
    lmModels = await probeOpenAiModels(services.lmstudio, fetchFn, timeoutMs);
  }

  let version: string | null = null;
  let deploymentMode: string | null = null;
  let key: PaperclipKeyStatus = apiKey ? "unchecked" : "unset";

  if (services.paperclip) {
    const health = await probePaperclipHealth(services.paperclip, fetchFn, timeoutMs, apiKey);
    version = health.version;
    deploymentMode = health.deploymentMode;
    if (apiKey) {
      key = await probePaperclipKey(services.paperclip, apiKey, fetchFn, timeoutMs);
    }
  } else if (apiKey) {
    key = "unchecked";
  }

  const ollama = runtimeDetection(services.ollama, ollamaInstall, models);
  const lmstudio = runtimeDetection(services.lmstudio, lmInstall, lmModels);
  const litellm = runtimeDetection(services.litellm, litellmInstall);
  const paperclipPresence = classifyRuntimePresence(services.paperclip, paperclipInstall);

  const smokeOpt = resolveSmokeOptions(opts.smoke, env);
  const litellmKey = env.LITELLM_MASTER_KEY ?? opts.secrets?.LITELLM_MASTER_KEY;
  const smokes = await runSmokesForDetected(
    { ollama, lmstudio, litellm },
    {
      fetch: fetchFn,
      timeoutMs: Math.max(timeoutMs, 4_000),
      ...smokeOpt,
      ...(litellmKey ? { litellmKey } : {}),
      ollamaModel: models[0] ? stripLatest(models[0]) : DEFAULT_OLLAMA_MODEL,
      ...(lmModels[0] ? { lmModel: lmModels[0] } : {}),
    },
  );

  return {
    platform,
    presence,
    ollama,
    lmstudio,
    litellm,
    paperclip: {
      url: services.paperclip,
      presence: paperclipPresence,
      ...(paperclipInstall.evidence ? { evidence: paperclipInstall.evidence } : {}),
      version,
      deploymentMode,
      key,
    },
    smokes,
  };
}

function runtimeDetection(
  url: string | null,
  install: RuntimeInstallEvidence,
  models?: string[],
): RuntimeDetection {
  return {
    url,
    presence: classifyRuntimePresence(url, install),
    ...(install.evidence ? { evidence: install.evidence } : {}),
    ...(models ? { models } : {}),
  };
}

function resolveSmokeOptions(
  smoke: boolean | SmokeOptions | undefined,
  env: NodeJS.ProcessEnv,
): SmokeOptions {
  const fromEnv = shouldSkipSmoke({ env });
  if (smoke === false || fromEnv.skip) {
    return {
      skip: true,
      skipReason: fromEnv.reason ?? "Skipping smoke tests.",
    };
  }
  if (smoke === true || smoke === undefined) return {};
  if (smoke.skip) return smoke;
  if (fromEnv.skip) {
    return {
      ...smoke,
      skip: true,
      ...(fromEnv.reason ? { skipReason: fromEnv.reason } : {}),
    };
  }
  return smoke;
}

async function runSmokesForDetected(
  d: {
    ollama: RuntimeDetection;
    lmstudio: RuntimeDetection;
    litellm: RuntimeDetection;
  },
  opts: SmokeOptions & {
    litellmKey?: string;
    ollamaModel?: string;
    lmModel?: string;
  },
): Promise<SmokeResult[]> {
  const targets: SmokeTarget[] = [];
  if (d.ollama.url) {
    targets.push({
      id: "ollama",
      baseUrl: d.ollama.url,
      ...(opts.ollamaModel ? { model: opts.ollamaModel } : {}),
    });
  }
  if (d.lmstudio.url) {
    targets.push({
      id: "lmstudio",
      baseUrl: d.lmstudio.url,
      ...(opts.lmModel ? { model: opts.lmModel } : {}),
    });
  }
  if (d.litellm.url) {
    targets.push({
      id: "litellm",
      baseUrl: d.litellm.url,
      ...(opts.litellmKey ? { apiKey: opts.litellmKey } : {}),
    });
  }
  if (targets.length === 0) return [];
  const { litellmKey: _k, ollamaModel: _m, lmModel: _lm, ...smokeOpts } = opts;
  return runConnectorSmokes(targets, smokeOpts);
}

/** Multi-line detection block shown before init prompts. Safe to print. */
export function formatDetectionSummary(d: EnvironmentDetection): string {
  const ollamaDetail =
    d.ollama.presence === "running"
      ? d.ollama.models && d.ollama.models.length > 0
        ? d.ollama.models.join(", ")
        : "no models pulled yet"
      : undefined;
  const ollamaLine = formatRuntimePresenceLine({
    presence: d.ollama.presence,
    url: d.ollama.url,
    port: new URL(DEFAULTS.ollama).port,
    ...(d.ollama.evidence ? { evidence: d.ollama.evidence } : {}),
    ...(d.ollama.presence === "installed"
      ? { startCommand: runtimeStartCommand("ollama", d.platform) }
      : {}),
    ...(ollamaDetail ? { detail: ollamaDetail } : {}),
  });

  const lmDetail =
    d.lmstudio.presence === "running" && d.lmstudio.models && d.lmstudio.models.length > 0
      ? d.lmstudio.models.join(", ")
      : undefined;
  const lmLine = formatRuntimePresenceLine({
    presence: d.lmstudio.presence,
    url: d.lmstudio.url,
    port: new URL(DEFAULTS.lmstudio).port,
    ...(d.lmstudio.evidence ? { evidence: d.lmstudio.evidence } : {}),
    ...(d.lmstudio.presence === "installed"
      ? { startCommand: runtimeStartCommand("lmstudio", d.platform) }
      : {}),
    ...(lmDetail ? { detail: lmDetail } : {}),
  });

  const litellmLine = formatRuntimePresenceLine({
    presence: d.litellm.presence,
    url: d.litellm.url,
    port: new URL(DEFAULTS.litellm).port,
    ...(d.litellm.evidence ? { evidence: d.litellm.evidence } : {}),
    ...(d.litellm.presence === "installed"
      ? { startCommand: runtimeStartCommand("litellm", d.platform) }
      : {}),
  });

  const pcParts: string[] = [];
  if (d.paperclip.version) pcParts.push(d.paperclip.version);
  if (d.paperclip.deploymentMode) pcParts.push(d.paperclip.deploymentMode);
  pcParts.push(keyStatusLabel(d.paperclip.key));
  const paperclipRunning = formatRuntimePresenceLine({
    presence: d.paperclip.presence,
    url: d.paperclip.url,
    port: new URL(DEFAULTS.paperclip).port,
    ...(d.paperclip.evidence ? { evidence: d.paperclip.evidence } : {}),
    ...(d.paperclip.presence === "installed"
      ? { startCommand: runtimeStartCommand("paperclip", d.platform) }
      : {}),
    ...(d.paperclip.presence === "running" ? { detail: pcParts.join(", ") } : {}),
  });

  const lines = [
    "Detected:",
    `  Ollama:     ${ollamaLine}`,
    `  LM Studio:  ${lmLine}`,
    `  LiteLLM:    ${litellmLine}`,
    `  Paperclip:  ${paperclipRunning}`,
    `  Presence:   ${d.presence.summary}`,
  ];
  if (d.smokes.length > 0) {
    lines.push("  Smoke:");
    for (const s of d.smokes) {
      const mark = s.status === "pass" ? "pass" : s.status === "skipped" ? "skip" : "fail";
      lines.push(`    ${mark}  ${s.title}: ${s.message}`);
    }
  }
  return lines.join("\n");
}

function keyStatusLabel(key: PaperclipKeyStatus): string {
  switch (key) {
    case "valid":
      return "API key valid";
    case "invalid":
      return "API key invalid";
    case "unset":
      return "API key not set";
    case "unchecked":
      return "API key not verified";
    case "error":
      return "API key check failed";
  }
}

function stripLatest(name: string): string {
  return name.endsWith(":latest") ? name.slice(0, -":latest".length) : name;
}

async function probeOpenAiModels(
  base: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<string[]> {
  try {
    const res = await fetchFn(`${base.replace(/\/$/, "")}/v1/models`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const body = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id?: unknown }>;
    };
    return Array.isArray(body.data)
      ? body.data.map((m) => m?.id).filter((id): id is string => typeof id === "string" && !!id)
      : [];
  } catch {
    return [];
  }
}

async function probePaperclipHealth(
  base: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<{ version: string | null; deploymentMode: string | null }> {
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    // Authenticated deployments redact version unless a board/agent token is present.
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchFn(`${base.replace(/\/$/, "")}/api/health`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok && res.status >= 500) return { version: null, deploymentMode: null };
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const version =
      typeof body.version === "string"
        ? body.version
        : typeof body.serverVersion === "string"
          ? body.serverVersion
          : null;
    const deploymentMode = typeof body.deploymentMode === "string" ? body.deploymentMode : null;
    return { version, deploymentMode };
  } catch {
    return { version: null, deploymentMode: null };
  }
}

/**
 * Validate PAPERCLIP_API_KEY against an authenticated board route.
 * TODO(verify-paperclip): GET /api/companies is board-scoped; an agent key may
 * return 403 even when the token authenticates. Treat 2xx as valid, 401 as
 * invalid, anything else as unchecked.
 */
async function probePaperclipKey(
  base: string,
  apiKey: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<PaperclipKeyStatus> {
  try {
    const res = await fetchFn(`${base.replace(/\/$/, "")}/api/companies`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      return "invalid";
    }
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return "valid";
    }
    // 403: authenticated but not a board key for this route — still a working credential.
    if (res.status === 403) {
      await res.body?.cancel().catch(() => {});
      return "valid";
    }
    await res.body?.cancel().catch(() => {});
    return "unchecked";
  } catch {
    return "error";
  }
}

async function probe(
  base: string,
  path: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const res = await fetchFn(`${base}${path}`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Always release unread bodies so sockets can close cleanly.
    if (!(res.ok || res.status < 500)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    await res.body?.cancel().catch(() => {});
    return base;
  } catch {
    return null;
  }
}
