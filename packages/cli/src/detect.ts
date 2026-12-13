import { DEFAULT_OLLAMA_MODEL, hasModel, probeOllamaTags } from "./ollama-setup.js";

export interface DetectedServices {
  ollama: string | null;
  litellm: string | null;
  paperclip: string | null;
}

const DEFAULTS = {
  ollama: "http://127.0.0.1:11434",
  litellm: "http://127.0.0.1:4000",
  paperclip: "http://127.0.0.1:3100",
} as const;

/** Probe common local ports. Returns the base URL when the service answers. */
export async function detectServices(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 800,
): Promise<DetectedServices> {
  const [ollama, litellm, paperclip] = await Promise.all([
    probe(DEFAULTS.ollama, "/api/tags", fetchFn, timeoutMs),
    probe(DEFAULTS.litellm, "/health", fetchFn, timeoutMs),
    probe(DEFAULTS.paperclip, "/api/health", fetchFn, timeoutMs),
  ]);
  return { ollama, litellm, paperclip };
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

export interface EnvironmentDetection {
  platform: NodeJS.Platform;
  presence: PresenceMethod;
  ollama: { url: string | null; models: string[] };
  litellm: string | null;
  paperclip: {
    url: string | null;
    version: string | null;
    deploymentMode: string | null;
    key: PaperclipKeyStatus;
  };
}

export interface DetectEnvironmentOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Existing secrets (e.g. from .env) consulted for PAPERCLIP_API_KEY. */
  secrets?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * One-shot probe for `ebbgate init`: local services, Ollama models, Paperclip
 * metadata and key validity, and the OS presence method. Never returns secret values.
 */
export async function detectEnvironment(
  opts: DetectEnvironmentOptions = {},
): Promise<EnvironmentDetection> {
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 800;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const apiKey = env.PAPERCLIP_API_KEY ?? opts.secrets?.PAPERCLIP_API_KEY;

  const services = await detectServices(fetchFn, timeoutMs);
  const presence = presenceMethod(platform);

  let models: string[] = [];
  if (services.ollama) {
    const probe = await probeOllamaTags(services.ollama, fetchFn, timeoutMs);
    models = probe.models;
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

  return {
    platform,
    presence,
    ollama: { url: services.ollama, models },
    litellm: services.litellm,
    paperclip: {
      url: services.paperclip,
      version,
      deploymentMode,
      key,
    },
  };
}

/** Multi-line detection block shown before init prompts. Safe to print. */
export function formatDetectionSummary(d: EnvironmentDetection): string {
  const ollamaLine = d.ollama.url
    ? d.ollama.models.length > 0
      ? `${d.ollama.url} (${d.ollama.models.join(", ")})`
      : `${d.ollama.url} (no models pulled yet)`
    : `not found on ${new URL(DEFAULTS.ollama).port}`;

  const pcParts: string[] = [];
  if (d.paperclip.version) pcParts.push(d.paperclip.version);
  if (d.paperclip.deploymentMode) pcParts.push(d.paperclip.deploymentMode);
  pcParts.push(keyStatusLabel(d.paperclip.key));
  const paperclipLine = d.paperclip.url
    ? `${d.paperclip.url} (${pcParts.join(", ")})`
    : `not found on ${new URL(DEFAULTS.paperclip).port}`;

  return [
    "Detected:",
    `  Ollama:     ${ollamaLine}`,
    `  Paperclip:  ${paperclipLine}`,
    `  Presence:   ${d.presence.summary}`,
  ].join("\n");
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
    return res.ok || res.status < 500 ? base : null;
  } catch {
    return null;
  }
}
