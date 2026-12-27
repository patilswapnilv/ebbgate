import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import * as p from "@clack/prompts";
import { DEFAULT_GATEWAY_URL } from "@ebbgate/agent";
import {
  DETECT_DEFAULTS,
  detectEnvironment,
  type EnvironmentDetection,
  formatDetectionSummary,
  pickDefaultModel,
  presenceMethod,
} from "./detect.js";
import { type InitAnswers, renderEbbgateYaml, type Tier } from "./generate/ebbgate-yaml.js";
import { renderEnvExample } from "./generate/env-example.js";
import { renderLitellmConfig } from "./generate/litellm.js";
import { envKeyForNodeToken, generateSecret } from "./generate/secrets.js";
import {
  maskSecret,
  readExistingSecrets,
  renderSecretsFile,
  SECRETS_FILE,
  writeSecretsFile,
} from "./generate/secrets-file.js";
import {
  DEFAULT_OLLAMA_MODEL,
  isValidModelName,
  type OllamaSetupMode,
  type OllamaSetupResult,
  type ProcessRunner,
  setupOllama,
  systemRunner,
} from "./ollama-setup.js";
import { listPaperclipAgents } from "./paperclip-agents.js";

export interface InitOptions {
  cwd?: string;
  /** Non-interactive: secure defaults, no prompts. For scripts, CI and tests. */
  yes?: boolean;
  /** Replace existing files. Secrets already in .env are kept. */
  force?: boolean;
  fetch?: typeof fetch;
  /** Process environment (PAPERCLIP_API_KEY is picked up from here). */
  env?: NodeJS.ProcessEnv;
  /** Override platform for wording and presence next steps (tests). */
  platform?: NodeJS.Platform;
  answers?: Partial<InitAnswers> & { companyId?: string; paperclipApiKey?: string };
  /**
   * Offer to install/start Ollama and pull the default model. Defaults to "skip"
   * so library callers and tests never run installers; the CLI picks the mode.
   */
  ollama?: {
    mode: OllamaSetupMode;
    skipReason?: string;
    runner?: ProcessRunner;
    platform?: NodeJS.Platform;
    log?: (line: string) => void;
    confirm?: (message: string, opts?: { initialValue?: boolean }) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
    waitMs?: number;
  };
  /**
   * 1-token connector smokes during detection. Default true; pass false /
   * `--skip-smoke` / `EBBGATE_SKIP_SMOKE` for offline or non-interactive runs.
   */
  smoke?: boolean;
}

export interface InitResult {
  files: string[];
  answers: InitAnswers;
  /** Absolute path of the 0600 secrets file. */
  secretsFile: string;
  sharedSecret: string;
  nodeSecrets: Record<string, string>;
  /** Human-readable summary with every secret masked. Safe to print. */
  summary: string;
  /** Result of the Ollama/model step (undefined if it was not run). */
  ollama?: OllamaSetupResult;
  /** What init detected before asking (undefined when detection was skipped). */
  detection?: EnvironmentDetection;
}

const TIERS: Tier[] = ["private", "internal", "public"];
const NODE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const INIT_FILES = [
  "ebbgate.yaml",
  SECRETS_FILE,
  ".env.example",
  "litellm.config.yaml",
] as const;

export class ExistingConfigError extends Error {
  constructor(readonly existing: string[]) {
    super(
      `refusing to overwrite existing ${existing.join(", ")}; ` +
        "re-run with --force to replace them (secrets in .env are kept), or run init in an empty directory",
    );
    this.name = "ExistingConfigError";
  }
}

/** A node id from this machine's hostname, e.g. "Swapnils-MacBook-Pro.local" → "swapnils-macbook-pro". */
export function defaultNodeId(host: string = hostname()): string {
  const id = host
    .split(".")[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return id && NODE_ID.test(id) ? id : "mini";
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "[::1]" || h.startsWith("127.");
  } catch {
    return false;
  }
}

export async function runInit(opts: InitOptions = {}): Promise<InitResult> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const fetchFn = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? opts.ollama?.platform ?? process.platform;
  const presence = presenceMethod(platform);
  const secretsPath = resolve(cwd, SECRETS_FILE);

  // Check before asking anything: never lose node definitions, tiers or model settings.
  const existing = INIT_FILES.filter((f) => existsSync(resolve(cwd, f)));
  if (existing.length > 0 && !opts.force) {
    if (opts.yes) throw new ExistingConfigError(existing);
    p.intro("ebbgate init");
    const ok = await p.confirm({
      message: `${existing.join(", ")} already exist in ${cwd}. Replace them? (secrets in .env are kept)`,
      initialValue: false,
    });
    if (p.isCancel(ok) || !ok) return cancel();
  } else if (!opts.yes) {
    p.intro("ebbgate init");
  }

  const existingSecrets = readExistingSecrets(secretsPath);
  const detection = await detectEnvironment({
    fetch: fetchFn,
    platform,
    env,
    secrets: existingSecrets,
    ...(opts.smoke === false ? { smoke: false } : {}),
  });

  if (!opts.yes) {
    p.note(formatDetectionSummary(detection), "Detected");
  }

  let ollamaUrl = opts.answers?.ollamaUrl ?? detection.ollama.url ?? DETECT_DEFAULTS.ollama;
  const litellmUrl = opts.answers?.litellmUrl ?? detection.litellm.url ?? DETECT_DEFAULTS.litellm;
  let paperclipApiUrl =
    opts.answers?.paperclipApiUrl ?? detection.paperclip.url ?? DETECT_DEFAULTS.paperclip;

  if (!opts.yes) {
    // Ask only what wasn't detected.
    if (!detection.ollama.url && !opts.answers?.ollamaUrl) {
      ollamaUrl = await askText("Ollama URL (not detected on :11434)", DETECT_DEFAULTS.ollama);
    }
    if (!detection.paperclip.url && !opts.answers?.paperclipApiUrl) {
      paperclipApiUrl = await askText(
        "Paperclip API URL (not detected on :3100)",
        DETECT_DEFAULTS.paperclip,
      );
    }
  }

  const model =
    opts.answers?.model ?? pickDefaultModel(detection.ollama.models ?? [], DEFAULT_OLLAMA_MODEL);
  if (!isValidModelName(model)) throw new Error(`invalid model name: ${model}`);

  let ollama: OllamaSetupResult | undefined;
  if (opts.ollama) {
    const o = opts.ollama;
    ollama = await setupOllama({
      ollamaUrl,
      model,
      mode: o.mode,
      ...(o.skipReason ? { skipReason: o.skipReason } : {}),
      runner: o.runner ?? systemRunner,
      platform: o.platform ?? platform,
      fetch: fetchFn,
      log: o.log ?? (opts.yes ? (l) => console.log(l) : (l) => p.log.info(l)),
      confirm:
        o.confirm ??
        (async (message, confirmOpts) => {
          const ok = await p.confirm({
            message,
            initialValue: confirmOpts?.initialValue ?? true,
          });
          return !p.isCancel(ok) && ok === true;
        }),
      ...(o.sleep ? { sleep: o.sleep } : {}),
      ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}),
    });
  }

  let nodeIds = opts.answers?.nodes?.map((n) => n.id) ?? [defaultNodeId()];
  if (!opts.yes && !opts.answers?.nodes) {
    const nodesRaw = await p.text({
      message: `Node id for this ${presence.machine} (comma-separate to add more machines)`,
      initialValue: nodeIds.join(","),
      defaultValue: nodeIds.join(","),
      validate: (v) => {
        const parts = splitCsv(v ?? "");
        if (parts.length === 0) return "add at least one node";
        for (const id of parts) {
          if (!NODE_ID.test(id))
            return `invalid node id: ${id} (lowercase letters, digits, dashes)`;
        }
      },
    });
    if (p.isCancel(nodesRaw)) return cancel();
    nodeIds = splitCsv(nodesRaw);
  }

  const publicUrl =
    opts.answers?.publicUrl ??
    (opts.yes
      ? "http://127.0.0.1:8790"
      : await askText(
          `Dispatcher URL (Paperclip calls <url>/run; keep 127.0.0.1 if it runs on this ${presence.machine})`,
          "http://127.0.0.1:8790",
        ));

  // Secure default: no cloud runner, so nothing leaves your machines.
  let cloudRunner = opts.answers?.cloudRunner;
  if (!opts.yes && cloudRunner === undefined) {
    const v = await p.text({
      message: "Cloud runner URL (optional; leave blank to keep all work local)",
      placeholder: `blank = no cloud: non-private work waits for your ${presence.machine} too`,
      defaultValue: "",
      validate: (raw) => {
        const s = (raw ?? "").trim();
        if (!s) return;
        try {
          new URL(s);
        } catch {
          return "enter a full URL, or leave blank";
        }
      },
    });
    if (p.isCancel(v)) return cancel();
    cloudRunner = blankToEmpty(v) || undefined;
  }

  let paperclipApiKey =
    opts.answers?.paperclipApiKey ?? env.PAPERCLIP_API_KEY ?? existingSecrets.PAPERCLIP_API_KEY;
  const agents: Array<{ id: string; tier: Tier }> = opts.answers?.agents
    ? [...opts.answers.agents]
    : [];

  if (!opts.yes) {
    // Skip the key prompt when detection already confirmed a working credential.
    if (!paperclipApiKey || detection.paperclip.key === "invalid") {
      const key = await p.password({
        message:
          detection.paperclip.key === "invalid"
            ? "Paperclip API key (current key is invalid; stored only in .env, mode 600)"
            : "Paperclip API key (optional; stored only in .env, mode 600)",
      });
      if (p.isCancel(key)) return cancel();
      paperclipApiKey = blankToEmpty(key) || paperclipApiKey || undefined;
    }

    if (!opts.answers?.agents) {
      const companyId =
        opts.answers?.companyId ??
        (await askText(
          "Paperclip company id (optional, to list your agents)",
          "",
          "blank = skip; list agents by hand next",
        ));
      if (companyId.trim() && paperclipApiKey) {
        const listed = await listPaperclipAgents(
          paperclipApiUrl,
          paperclipApiKey,
          companyId.trim(),
          fetchFn,
        );
        if (listed.length > 0) {
          p.log.info(`Found ${listed.length} agent(s). Anything you skip stays private.`);
          for (const ag of listed) {
            const tier = await p.select({
              message: `Tier for ${ag.name ?? ag.id}`,
              initialValue: "private" as Tier,
              options: TIERS.map((t) => ({ value: t, label: t })),
            });
            if (p.isCancel(tier)) return cancel();
            agents.push({ id: ag.id, tier: tier as Tier });
          }
        } else {
          p.log.warn("No agents returned. You can list them by hand below.");
        }
      }

      if (agents.length === 0) {
        const manual = await p.text({
          message: "Non-private agents as id:tier (optional; unlisted agents stay private)",
          placeholder: "e.g. agent_research:public,agent_ops:internal",
          defaultValue: "",
          validate: (v) => {
            if (!(v ?? "").trim()) return;
            try {
              parseAgents(v ?? "");
            } catch (e) {
              return (e as Error).message;
            }
          },
        });
        if (p.isCancel(manual)) return cancel();
        const manualAgents = blankToEmpty(manual);
        if (manualAgents) agents.push(...parseAgents(manualAgents));
      }
    }
  }

  const loopback = isLoopbackUrl(publicUrl);
  const answers: InitAnswers = {
    publicUrl,
    dispatcherPort: opts.answers?.dispatcherPort ?? 8790,
    nodes: (
      opts.answers?.nodes ??
      nodeIds.map((id, i): InitAnswers["nodes"][number] => ({ id, prefer: i === 0 }))
    ).map((n, i) =>
      // One-machine setup: the dispatcher reaches this machine's runner on loopback.
      i === 0 && loopback && !n.runner ? { ...n, runner: "http://127.0.0.1:8787" } : n,
    ),
    ...(cloudRunner ? { cloudRunner } : {}),
    paperclipApiUrl,
    ollamaUrl,
    model,
    litellmUrl,
    agents,
    includeNotifyPlaceholders: opts.answers?.includeNotifyPlaceholders ?? true,
  };

  // Keep secrets that already exist, so nodes and Paperclip keep working after --force.
  const sharedSecret = existingSecrets.EG_PAPERCLIP_SECRET || generateSecret();
  const nodeSecrets: Record<string, string> = {};
  for (const n of answers.nodes) {
    const key = envKeyForNodeToken(n.id);
    nodeSecrets[key] = existingSecrets[key] || generateSecret();
  }

  mkdirSync(cwd, { recursive: true });
  // Default EBBGATE_DB is ./data/ebbgate.db; create the parent so `doctor` (read-only)
  // passes without requiring `--fix` right after init. Mode 0700 matches --fix.
  mkdirSync(resolve(cwd, "data"), { recursive: true, mode: 0o700 });
  writeSecretsFile(
    secretsPath,
    renderSecretsFile({
      sharedSecret,
      nodeTokens: nodeSecrets,
      ...(paperclipApiKey ? { paperclipApiKey } : {}),
    }),
  );
  const files = [
    write(cwd, "ebbgate.yaml", renderEbbgateYaml(answers)),
    secretsPath,
    write(cwd, ".env.example", renderEnvExample(answers.nodes)),
    write(cwd, "litellm.config.yaml", renderLitellmConfig(answers.ollamaUrl, model)),
  ];
  const gitignored = ensureGitignored(cwd, SECRETS_FILE);

  const summary = renderSummary({
    answers,
    secretsPath,
    sharedSecret,
    nodeSecrets,
    hasPaperclipKey: Boolean(paperclipApiKey),
    gitignored,
    presence,
    ...(ollama ? { ollama } : {}),
  });

  if (!opts.yes) {
    p.note(summary, "Configured");
    p.outro("Next: ebbgate doctor");
  }

  return {
    files,
    answers,
    secretsFile: secretsPath,
    sharedSecret,
    nodeSecrets,
    summary,
    detection,
    ...(ollama ? { ollama } : {}),
  };
}

function renderSummary(a: {
  answers: InitAnswers;
  secretsPath: string;
  sharedSecret: string;
  nodeSecrets: Record<string, string>;
  hasPaperclipKey: boolean;
  gitignored: boolean;
  presence: ReturnType<typeof presenceMethod>;
  ollama?: OllamaSetupResult;
}): string {
  const firstNode = a.answers.nodes[0]?.id ?? "mini";
  const lines = [
    `Secrets written to ${a.secretsPath} (mode 600, never printed in full):`,
    `  EG_PAPERCLIP_SECRET=${maskSecret(a.sharedSecret)}`,
    ...Object.entries(a.nodeSecrets).map(([k, v]) => `  ${k}=${maskSecret(v)}`),
    `  PAPERCLIP_API_KEY=${a.hasPaperclipKey ? "(set)" : "(not set: add it to .env)"}`,
    ...(a.gitignored ? ["  (.env added to .gitignore)"] : []),
    "",
    a.answers.cloudRunner
      ? `Cloud runner: ${a.answers.cloudRunner} (non-private work may run there)`
      : "Cloud runner: none. Nothing leaves your machines; work waits for a local node.",
    "Unknown agents: treated as private.",
    `Local model: ${a.answers.model ?? DEFAULT_OLLAMA_MODEL} on ${a.answers.ollamaUrl}${
      a.ollama?.outcome === "ready" ? " (ready)" : ""
    }`,
    ...(a.ollama?.hints ?? []).map((h) => `  to do: ${h}`),
    "",
    "Paperclip http adapter (prefer a secret_ref, not a plaintext header):",
    `  url: ${a.answers.publicUrl.replace(/\/$/, "")}/run`,
    "  1. POST /api/companies/{id}/secrets with value: Bearer <EG_PAPERCLIP_SECRET from .env>",
    '  2. headers.Authorization: { type: "secret_ref", secretId, version: "latest" }',
    "  (Paperclip echoes adapterConfig.headers on agent GET; plaintext would leak the secret.)",
    "  See docs/getting-started.md and fixtures/paperclip/http-adapter-config-secret-ref.json.",
    "",
    "Next steps:",
    "  1. ebbgate doctor                       check everything, with a fix for each problem",
    "  2. ebbgate serve --with-runner           dispatcher + runner (needs OpenClaw gateway)",
    `       gateway default: ${DEFAULT_GATEWAY_URL}`,
    `  3. ${a.presence.installStep(firstNode)}`,
    "  4. ebbgate doctor                       all green",
  ];
  return lines.join("\n");
}

/** Add `entry` to an existing .gitignore. Never creates one. Returns true if it added it. */
function ensureGitignored(cwd: string, entry: string): boolean {
  const path = resolve(cwd, ".gitignore");
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(entry) || lines.includes(`/${entry}`)) return false;
  appendFileSync(path, `${text.endsWith("\n") || text === "" ? "" : "\n"}${entry}\n`);
  return true;
}

function write(cwd: string, name: string, body: string): string {
  const path = resolve(cwd, name);
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`, "utf8");
  return path;
}

function splitCsv(v: string): string[] {
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseAgents(raw: string): Array<{ id: string; tier: Tier }> {
  const out: Array<{ id: string; tier: Tier }> = [];
  for (const part of splitCsv(raw)) {
    const [id, tier] = part.split(":").map((s) => s.trim());
    if (!id || !tier) throw new Error(`expected id:tier, got ${part}`);
    if (!TIERS.includes(tier as Tier)) throw new Error(`bad tier for ${id}: ${tier}`);
    out.push({ id, tier: tier as Tier });
  }
  return out;
}

async function askText(
  message: string,
  initialValue: string,
  placeholder?: string,
): Promise<string> {
  // A blank submit finalizes to `defaultValue` (undefined unless set) and is echoed
  // as `value || placeholder`, so an optional prompt needs both.
  const v = await p.text({
    message,
    initialValue,
    defaultValue: initialValue,
    ...(placeholder ? { placeholder } : {}),
  });
  if (p.isCancel(v)) return cancel();
  return blankToEmpty(v);
}

/** Prompt answers are `undefined` when submitted blank without a default. */
function blankToEmpty(v: string | undefined): string {
  return (v ?? "").trim();
}

function cancel(): never {
  p.cancel("Init cancelled.");
  process.exit(0);
}
