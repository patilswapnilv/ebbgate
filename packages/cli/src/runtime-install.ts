import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ProcessRunner, systemRunner } from "./ollama-setup.js";

/**
 * Disk-side detection for local model runtimes: distinguish "installed but not
 * running" from "not installed" when the HTTP probe fails. Injectable for tests
 * (PATH, app paths, platform). Never prints secret values.
 */

export type RuntimeId = "ollama" | "lmstudio" | "litellm" | "paperclip";

export type RuntimePresence = "running" | "installed" | "missing";

export interface RuntimeInstallEvidence {
  /** True when a CLI binary or known app path is present. */
  installed: boolean;
  /** Short, printable evidence (e.g. "`ollama` on PATH"). Never a secret. */
  evidence?: string;
}

export interface RuntimeInstallProbe {
  which(cmd: string): Promise<boolean>;
  pathExists(path: string): boolean;
  homedir(): string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

export function defaultInstallProbe(
  opts: {
    runner?: ProcessRunner;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homedirFn?: () => string;
    pathExistsFn?: (path: string) => boolean;
  } = {},
): RuntimeInstallProbe {
  const runner = opts.runner ?? systemRunner;
  return {
    which: (cmd) => runner.which(cmd),
    pathExists: opts.pathExistsFn ?? existsSync,
    homedir: opts.homedirFn ?? homedir,
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
  };
}

/** Known install locations for Ollama (CLI + macOS app). */
export async function probeOllamaInstall(
  probe: RuntimeInstallProbe,
): Promise<RuntimeInstallEvidence> {
  if (await probe.which("ollama")) {
    return { installed: true, evidence: "`ollama` on PATH" };
  }
  if (probe.platform === "darwin") {
    const app = "/Applications/Ollama.app";
    if (probe.pathExists(app)) {
      return { installed: true, evidence: app };
    }
  }
  if (probe.platform === "win32") {
    const local = probe.env.LOCALAPPDATA;
    if (local) {
      const exe = join(local, "Programs", "Ollama", "ollama.exe");
      if (probe.pathExists(exe)) return { installed: true, evidence: exe };
    }
    const pf = probe.env.PROGRAMFILES ?? "C:\\Program Files";
    const exe = join(pf, "Ollama", "ollama.exe");
    if (probe.pathExists(exe)) return { installed: true, evidence: exe };
  }
  return { installed: false };
}

/**
 * LM Studio: `lms` CLI, macOS app bundle, and common Linux/Windows install dirs.
 * TODO(verify): Linux AppImage / Flatpak paths vary by user; PATH + ~/.lmstudio cover the CLI.
 */
export async function probeLmStudioInstall(
  probe: RuntimeInstallProbe,
): Promise<RuntimeInstallEvidence> {
  if (await probe.which("lms")) {
    return { installed: true, evidence: "`lms` on PATH" };
  }
  if (probe.platform === "darwin") {
    const app = "/Applications/LM Studio.app";
    if (probe.pathExists(app)) {
      return { installed: true, evidence: app };
    }
  }
  const home = probe.homedir();
  const lmstudioHome = join(home, ".lmstudio");
  const lmsBin = join(lmstudioHome, "bin", probe.platform === "win32" ? "lms.exe" : "lms");
  if (probe.pathExists(lmsBin)) {
    return { installed: true, evidence: lmsBin };
  }
  if (probe.platform === "win32") {
    const local = probe.env.LOCALAPPDATA;
    if (local) {
      const exe = join(local, "Programs", "LM Studio", "LM Studio.exe");
      if (probe.pathExists(exe)) return { installed: true, evidence: exe };
    }
  }
  if (probe.platform === "linux") {
    // Desktop entry left by the AppImage / .deb when the user installs it.
    const desktop = join(home, ".local", "share", "applications", "lm-studio.desktop");
    if (probe.pathExists(desktop)) {
      return { installed: true, evidence: desktop };
    }
  }
  return { installed: false };
}

/** LiteLLM proxy CLI (`pip install 'litellm[proxy]'` → `litellm` on PATH). */
export async function probeLitellmInstall(
  probe: RuntimeInstallProbe,
): Promise<RuntimeInstallEvidence> {
  if (await probe.which("litellm")) {
    return { installed: true, evidence: "`litellm` on PATH" };
  }
  return { installed: false };
}

/**
 * Paperclip is typically started via `npx paperclipai`; treat the CLI as installed
 * when `paperclipai` is on PATH (optional nicety for doctor messaging).
 */
export async function probePaperclipInstall(
  probe: RuntimeInstallProbe,
): Promise<RuntimeInstallEvidence> {
  if (await probe.which("paperclipai")) {
    return { installed: true, evidence: "`paperclipai` on PATH" };
  }
  return { installed: false };
}

export function ollamaStartCommand(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? "open -a Ollama, or `brew services start ollama`, or `ollama serve`"
    : platform === "win32"
      ? "start the Ollama app, or `ollama serve`"
      : "`ollama serve` (or `systemctl --user start ollama` if installed as a service)";
}

export function lmStudioStartCommand(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? "open -a 'LM Studio' (then start the local server), or `lms server start`"
    : platform === "win32"
      ? "start LM Studio and enable the local server, or `lms server start`"
      : "start LM Studio and enable the local server, or `lms server start`";
}

export function litellmStartCommand(): string {
  return "`litellm --config litellm.config.yaml` (or your usual LiteLLM proxy command)";
}

export function paperclipStartCommand(): string {
  return "`npx paperclipai run` (or restart your Paperclip compose/stack)";
}

export function runtimeStartCommand(id: RuntimeId, platform: NodeJS.Platform): string {
  switch (id) {
    case "ollama":
      return ollamaStartCommand(platform);
    case "lmstudio":
      return lmStudioStartCommand(platform);
    case "litellm":
      return litellmStartCommand();
    case "paperclip":
      return paperclipStartCommand();
  }
}

/**
 * Combine an HTTP reachability result with disk evidence.
 * `url` set ⇒ running; else installed-or-missing from disk.
 */
export function classifyRuntimePresence(
  url: string | null,
  install: RuntimeInstallEvidence,
): RuntimePresence {
  if (url) return "running";
  return install.installed ? "installed" : "missing";
}

/** One-line status for detection summaries and doctor messages. */
export function formatRuntimePresenceLine(opts: {
  presence: RuntimePresence;
  url: string | null;
  port: string | number;
  evidence?: string;
  detail?: string;
  startCommand?: string;
}): string {
  const { presence, url, port, evidence, detail, startCommand } = opts;
  if (presence === "running" && url) {
    return detail ? `${url} (${detail})` : url;
  }
  if (presence === "installed") {
    const where = evidence ? ` (${evidence})` : "";
    const start = startCommand ? `; start: ${startCommand}` : "";
    return `installed but not running on :${port}${where}${start}`;
  }
  return `not installed (nothing on :${port})`;
}
