import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  type AgentLocalFile,
  inferNodeId,
  readAgentLocalFile,
  resolveConfigPath,
  resolveEnvFile,
  writeAgentLocalFile,
  writeNodeId,
} from "./config.js";
import { loadEnvFile } from "./envfile.js";
import { readNodeCredentials } from "./node-credentials.js";
import {
  DEFAULT_DISPATCHER_URL,
  DEFAULT_GATEWAY_URL,
  DEFAULT_OLLAMA_URL,
  DEFAULT_RUNNER_HOST,
  DEFAULT_RUNNER_PORT,
  EBBGATE_DIR,
  LAUNCH_AGENT_LABEL,
  LAUNCH_AGENT_PLIST,
  SCHTASKS_TASK_NAME,
  SYSTEMD_USER_UNIT,
  schtasksWrapperPath,
  systemdUserUnitPath,
} from "./paths.js";

export { inferNodeId };

const execFileAsync = promisify(execFile);

/** Runs `launchctl` / `systemctl` / `schtasks` (or a stub in tests). Rejects when the command fails. */
export type LaunchctlRunner = (cmd: string, args: string[]) => Promise<unknown>;

/** Alias kept for callers that install under systemd. */
export type SystemctlRunner = LaunchctlRunner;

/** Alias kept for callers that install under Task Scheduler. */
export type SchtasksRunner = LaunchctlRunner;

export type ServiceManager = "launchd" | "systemd" | "schtasks";

export interface InstallOptions {
  node: string;
  dispatcherUrl?: string;
  gatewayUrl?: string;
  configPath?: string;
  runnerHost?: string;
  /** Env file holding this node's secrets (e.g. EG_NODE_MINI_TOKEN). */
  envFile?: string;
  /** Absolute path to the node binary that should run the CLI. */
  nodeBin?: string;
  /** Absolute path to packages/agent/dist/cli.js */
  cliPath?: string;
  plistPath?: string;
  /** systemd user unit path (default: `$XDG_CONFIG_HOME/systemd/user/ebbgate-agent.service`). */
  unitPath?: string;
  /** Task Scheduler wrapper `.cmd` path (default: `%USERPROFILE%\\.ebbgate\\ebbgate-agent.cmd`). */
  wrapperPath?: string;
  /** Task Scheduler task name (default: `EbbgateAgent`). */
  taskName?: string;
  exec?: LaunchctlRunner;
  env?: NodeJS.ProcessEnv;
  /** Where node id and agent.json go (default ~/.ebbgate). Injectable for tests. */
  ebbgateDir?: string;
  /** User id for the launchd gui domain (default: the current user). */
  uid?: number;
  /** Defaults to process.platform. */
  platform?: NodeJS.Platform;
  /**
   * Service manager to install. Defaults: darwin→launchd, linux→systemd, win32→schtasks.
   * Pass `"systemd"` / `"schtasks"` (or CLI `--systemd` / `--schtasks`) to force a backend.
   */
  serviceManager?: ServiceManager;
}

export interface InstallResult {
  settings: InstallSettings;
  kind: ServiceManager;
  /** Absolute path of the plist or unit file written. */
  path: string;
  /** @deprecated Prefer `path`; kept for launchd call sites/tests. */
  plistPath: string;
}

/**
 * `server.publicUrl` from the config: the URL presence agents are meant to reach.
 * Read as plain YAML (no env interpolation); values that need `${VAR}` expansion or
 * are not http(s) URLs are ignored, so the caller falls back to its default.
 */
export function configDispatcherUrl(configPath: string): string | undefined {
  try {
    const raw = parseYaml(readFileSync(configPath, "utf8")) as {
      server?: { publicUrl?: unknown };
    };
    const url = raw?.server?.publicUrl;
    if (typeof url !== "string" || url.includes("${")) return undefined;
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function guiDomain(uid?: number): string {
  return `gui/${uid ?? process.getuid?.() ?? 501}`;
}

export function defaultCliPath(): string {
  // Prefer built cli next to this module when running from dist/.
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

/** Everything the installed daemon needs, resolved once at install time. */
export interface InstallSettings {
  configPath: string;
  /** Absolute env-file path, or undefined if secrets come from the environment only. */
  envFile?: string;
  dispatcherUrl: string;
  gatewayUrl: string;
  ollamaUrl: string;
  runnerHost: string;
  runnerPort: number;
}

/**
 * Resolve the settings to persist. Precedence for each value:
 * explicit option -> installing shell's environment -> existing local file -> default.
 * The dispatcher URL's default is the config's `server.publicUrl` when it has one.
 * The config path is made absolute, so launchd/systemd never depends on the shell's cwd.
 */
export function resolveInstallSettings(
  opts: Pick<
    InstallOptions,
    "configPath" | "dispatcherUrl" | "gatewayUrl" | "runnerHost" | "envFile"
  >,
  env: NodeJS.ProcessEnv,
  local: AgentLocalFile,
): InstallSettings {
  let configPath: string;
  if (opts.configPath) {
    configPath = resolve(opts.configPath);
    if (!existsSync(configPath)) throw new Error(`config not found: ${configPath} (from --config)`);
  } else {
    // EBBGATE_CONFIG -> saved path -> ./ebbgate.yaml -> ~/.ebbgate; explicit ones must exist
    configPath = resolveConfigPath(env, local);
  }

  let envFile: string | undefined;
  if (opts.envFile) {
    envFile = resolve(opts.envFile);
    if (!existsSync(envFile)) throw new Error(`env file not found: ${envFile} (from --env-file)`);
  } else {
    envFile = resolveEnvFile(env, local, configPath);
  }

  return {
    configPath,
    ...(envFile ? { envFile } : {}),
    dispatcherUrl: (
      opts.dispatcherUrl ??
      env.EBBGATE_DISPATCHER_URL ??
      local.dispatcherUrl ??
      configDispatcherUrl(configPath) ??
      DEFAULT_DISPATCHER_URL
    ).replace(/\/$/, ""),
    gatewayUrl:
      opts.gatewayUrl ?? env.EBBGATE_GATEWAY_URL ?? local.gatewayUrl ?? DEFAULT_GATEWAY_URL,
    ollamaUrl: (env.EBBGATE_OLLAMA_URL ?? local.ollamaUrl ?? DEFAULT_OLLAMA_URL).replace(/\/$/, ""),
    runnerHost:
      opts.runnerHost ?? env.EBBGATE_RUNNER_HOST ?? local.runnerHost ?? DEFAULT_RUNNER_HOST,
    runnerPort: Number(env.EBBGATE_RUNNER_PORT ?? local.runnerPort ?? DEFAULT_RUNNER_PORT),
  };
}

/** Pick launchd / systemd / schtasks from platform / explicit option. */
export function resolveServiceManager(
  platform: NodeJS.Platform,
  requested?: ServiceManager,
): ServiceManager {
  if (requested) {
    if (requested === "launchd" && platform !== "darwin") {
      throw new Error("ebbgate agent install --launchd is only supported on macOS");
    }
    if (requested === "systemd" && platform !== "linux") {
      throw new Error("ebbgate agent install --systemd is only supported on Linux");
    }
    if (requested === "schtasks" && platform !== "win32") {
      throw new Error("ebbgate agent install --schtasks is only supported on Windows");
    }
    return requested;
  }
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  if (platform === "win32") return "schtasks";
  throw new Error(
    "ebbgate agent install sets up a macOS launchd agent, a Linux systemd user service, " +
      "or a Windows Task Scheduler task; on other systems run `ebbgate agent run` or " +
      "`ebbgate serve --with-agent`",
  );
}

/** Environment the installed job runs with: every resolved setting, explicitly. */
export function launchAgentEnv(
  node: string,
  settings: InstallSettings,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const vars: Record<string, string> = {
    EBBGATE_NODE: node,
    EBBGATE_CONFIG: settings.configPath,
    // A path only: secret values never go into the plist/unit/task wrapper.
    ...(settings.envFile ? { EBBGATE_ENV_FILE: settings.envFile } : {}),
    EBBGATE_DISPATCHER_URL: settings.dispatcherUrl,
    EBBGATE_GATEWAY_URL: settings.gatewayUrl,
    EBBGATE_OLLAMA_URL: settings.ollamaUrl,
    EBBGATE_RUNNER_HOST: settings.runnerHost,
    EBBGATE_RUNNER_PORT: String(settings.runnerPort),
    PATH: env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  if (env.HOME) vars.HOME = env.HOME;
  if (env.USERPROFILE) vars.USERPROFILE = env.USERPROFILE;
  if (env.APPDATA) vars.APPDATA = env.APPDATA;
  if (env.XDG_CONFIG_HOME) vars.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  return vars;
}

/** The plist the installer writes: resolved settings, explicit env, fixed working directory. */
export function buildLaunchAgentPlist(args: {
  node: string;
  settings: InstallSettings;
  env: NodeJS.ProcessEnv;
  nodeBin: string;
  cliPath: string;
  /** Defaults to ~/.ebbgate. */
  workingDirectory?: string;
}): string {
  return renderLaunchAgentPlist({
    label: LAUNCH_AGENT_LABEL,
    nodeBin: args.nodeBin,
    cliPath: args.cliPath,
    env: launchAgentEnv(args.node, args.settings, args.env),
    workingDirectory: args.workingDirectory ?? EBBGATE_DIR,
  });
}

export function renderLaunchAgentPlist(args: {
  label: string;
  nodeBin: string;
  cliPath: string;
  env: Record<string, string>;
  workingDirectory?: string;
}): string {
  const envEntries = Object.entries(args.env)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(args.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(args.nodeBin)}</string>
    <string>${escapeXml(args.cliPath)}</string>
    <string>agent</string>
    <string>run</string>
  </array>
${args.workingDirectory ? `  <key>WorkingDirectory</key>\n  <string>${escapeXml(args.workingDirectory)}</string>\n` : ""}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/ebbgate-agent.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/ebbgate-agent.err.log</string>
</dict>
</plist>
`;
}

/** systemd user unit body (no secrets — only env-file path + settings). */
export function buildSystemdUserUnit(args: {
  node: string;
  settings: InstallSettings;
  env: NodeJS.ProcessEnv;
  nodeBin: string;
  cliPath: string;
  workingDirectory?: string;
}): string {
  return renderSystemdUserUnit({
    nodeBin: args.nodeBin,
    cliPath: args.cliPath,
    env: launchAgentEnv(args.node, args.settings, args.env),
    workingDirectory: args.workingDirectory ?? EBBGATE_DIR,
  });
}

export function renderSystemdUserUnit(args: {
  nodeBin: string;
  cliPath: string;
  env: Record<string, string>;
  workingDirectory?: string;
}): string {
  const envLines = Object.entries(args.env)
    .map(([k, v]) => `Environment=${escapeSystemdEnv(k, v)}`)
    .join("\n");
  const workDir = args.workingDirectory
    ? `WorkingDirectory=${escapeSystemdPath(args.workingDirectory)}\n`
    : "";

  return `[Unit]
Description=Ebbgate presence agent
Documentation=https://github.com/patilswapnilv/ebbgate
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${workDir}ExecStart=${escapeSystemdPath(args.nodeBin)} ${escapeSystemdPath(args.cliPath)} agent run
Restart=on-failure
RestartSec=5
${envLines}

[Install]
WantedBy=default.target
`;
}

function escapeXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Quote a systemd Environment= value when it needs it (spaces, quotes, backslash). */
export function escapeSystemdEnv(key: string, value: string): string {
  if (/[\s"'\\`$]/.test(value)) {
    return `${key}=${JSON.stringify(value)}`;
  }
  return `${key}=${value}`;
}

function escapeSystemdPath(p: string): string {
  if (/[\s"'\\]/.test(p)) return JSON.stringify(p);
  return p;
}

/**
 * Quote a value for `set "KEY=value"` in a `.cmd` wrapper.
 * Doubles embedded quotes; rejects newlines/CR so the task file stays one-line-per-var.
 */
export function escapeCmdSetValue(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error("cannot embed newlines in the Task Scheduler wrapper environment");
  }
  return value.replaceAll('"', '""');
}

/** Quote a path for the `cd /d` / program invocation lines in the `.cmd` wrapper. */
export function escapeCmdPath(p: string): string {
  // cmd.exe: wrap in quotes; double any embedded quotes.
  return `"${p.replaceAll('"', '""')}"`;
}

/**
 * Build the `.cmd` Task Scheduler runs at logon. Env-file **path** only — never secrets.
 * Paths with spaces are quoted; WorkingDirectory is the ebbgate dir.
 */
export function buildSchtasksWrapper(args: {
  node: string;
  settings: InstallSettings;
  env: NodeJS.ProcessEnv;
  nodeBin: string;
  cliPath: string;
  workingDirectory?: string;
}): string {
  return renderSchtasksWrapper({
    nodeBin: args.nodeBin,
    cliPath: args.cliPath,
    env: launchAgentEnv(args.node, args.settings, args.env),
    workingDirectory: args.workingDirectory ?? EBBGATE_DIR,
  });
}

/** Exported for tests. */
export function renderSchtasksWrapper(args: {
  nodeBin: string;
  cliPath: string;
  env: Record<string, string>;
  workingDirectory?: string;
}): string {
  const lines: string[] = [
    "@echo off",
    "rem ebbgate presence agent — env-file path only; never secrets",
  ];
  for (const [k, v] of Object.entries(args.env)) {
    lines.push(`set "${k}=${escapeCmdSetValue(v)}"`);
  }
  if (args.workingDirectory) {
    lines.push(`cd /d ${escapeCmdPath(args.workingDirectory)}`);
  }
  lines.push(`${escapeCmdPath(args.nodeBin)} ${escapeCmdPath(args.cliPath)} agent run`);
  lines.push("");
  return lines.join("\r\n");
}

/**
 * Confirm the daemon will find this node's token the way the service manager will start it:
 * from the env file (plus whatever the job's environment provides).
 */
export function preflightCredentials(
  node: string,
  settings: InstallSettings,
  env: NodeJS.ProcessEnv,
): void {
  const fileVars = settings.envFile ? loadEnvFile(settings.envFile).vars : {};
  readNodeCredentials({
    yamlText: readFileSync(settings.configPath, "utf8"),
    configPath: settings.configPath,
    node,
    // The service does not inherit the installing shell, so only the file counts,
    // plus EBBGATE_* settings written into the plist/unit.
    env: { ...fileVars, ...launchAgentEnv(node, settings, env) },
    ...(settings.envFile ? { envFile: settings.envFile } : {}),
  });
}

export async function installAgent(opts: InstallOptions): Promise<InstallResult> {
  const exec = opts.exec ?? execFileAsync;
  const nodeBin = opts.nodeBin ?? process.execPath;
  const cliPath = opts.cliPath ?? defaultCliPath();
  const env = opts.env ?? process.env;
  const dir = opts.ebbgateDir ?? EBBGATE_DIR;
  const localPath = join(dir, "agent.json");
  const platform = opts.platform ?? process.platform;

  const local = readAgentLocalFile(localPath);
  // Resolve and check before writing anything: no half-install.
  const settings = resolveInstallSettings(opts, env, local);
  preflightCredentials(opts.node, settings, env);
  const kind = resolveServiceManager(platform, opts.serviceManager);

  writeNodeId(opts.node, join(dir, "node"));
  writeAgentLocalFile({ ...local, node: opts.node, ...settings }, localPath);
  mkdirSync(dir, { recursive: true });

  if (kind === "launchd") {
    const plistPath = opts.plistPath ?? LAUNCH_AGENT_PLIST;
    const xml = buildLaunchAgentPlist({
      node: opts.node,
      settings,
      env,
      nodeBin,
      cliPath,
      workingDirectory: dir,
    });
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, xml, { mode: 0o644 });

    const domain = guiDomain(opts.uid);
    try {
      await exec("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`]);
    } catch {
      try {
        await exec("launchctl", ["unload", plistPath]);
      } catch {
        // not loaded
      }
    }
    try {
      await exec("launchctl", ["bootstrap", domain, plistPath]);
    } catch {
      await exec("launchctl", ["load", plistPath]);
    }
    return { settings, kind, path: plistPath, plistPath };
  }

  if (kind === "schtasks") {
    const wrapperPath = opts.wrapperPath ?? schtasksWrapperPath(env);
    const taskName = opts.taskName ?? SCHTASKS_TASK_NAME;
    const wrapper = buildSchtasksWrapper({
      node: opts.node,
      settings,
      env,
      nodeBin,
      cliPath,
      workingDirectory: dir,
    });
    mkdirSync(dirname(wrapperPath), { recursive: true });
    writeFileSync(wrapperPath, wrapper, { mode: 0o644 });

    try {
      // Current user, at logon, least privilege — no admin / UAC elevation.
      await exec("schtasks", [
        "/Create",
        "/TN",
        taskName,
        "/TR",
        wrapperPath,
        "/SC",
        "ONLOGON",
        "/RL",
        "LIMITED",
        "/F",
      ]);
    } catch (err) {
      const msg = formatErr(err);
      if (/ENOENT|not found|not recognized/i.test(msg)) {
        throw new Error(
          `wrote ${wrapperPath} but schtasks was not found (${msg}). ` +
            `Task Scheduler is required for \`ebbgate agent install\` on Windows. ` +
            `Or run presence without a task: \`ebbgate agent run\` / \`ebbgate serve --with-agent\`.`,
        );
      }
      throw new Error(
        `wrote ${wrapperPath} but could not register Task Scheduler task ${taskName} (${msg}). ` +
          `Or run presence without a task: \`ebbgate agent run\` / \`ebbgate serve --with-agent\`.`,
      );
    }

    return { settings, kind, path: wrapperPath, plistPath: wrapperPath };
  }

  const unitPath = opts.unitPath ?? systemdUserUnitPath(env);
  const unit = buildSystemdUserUnit({
    node: opts.node,
    settings,
    env,
    nodeBin,
    cliPath,
    workingDirectory: dir,
  });
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, unit, { mode: 0o644 });

  try {
    await exec("systemctl", ["--user", "daemon-reload"]);
    await exec("systemctl", ["--user", "enable", "--now", SYSTEMD_USER_UNIT]);
  } catch (err) {
    throw new Error(
      `wrote ${unitPath} but could not enable the systemd user service (${formatErr(err)}). ` +
        `If there is no user session bus, try: loginctl enable-linger ${env.USER ?? "$(whoami)"} ` +
        `then re-run \`systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_USER_UNIT}\`. ` +
        `Or run presence without a service: \`ebbgate agent run\` / \`ebbgate serve --with-agent\`.`,
    );
  }

  return { settings, kind, path: unitPath, plistPath: unitPath };
}

export async function uninstallAgent(opts: {
  plistPath?: string;
  unitPath?: string;
  wrapperPath?: string;
  taskName?: string;
  exec?: LaunchctlRunner;
  uid?: number;
  platform?: NodeJS.Platform;
  serviceManager?: ServiceManager;
  env?: NodeJS.ProcessEnv;
}): Promise<{ path: string; removed: boolean; kind: ServiceManager; plistPath: string }> {
  const exec = opts.exec ?? execFileAsync;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  // Infer from an explicit path, else from platform.
  const kind: ServiceManager =
    opts.serviceManager ??
    (opts.unitPath
      ? "systemd"
      : opts.wrapperPath
        ? "schtasks"
        : opts.plistPath
          ? "launchd"
          : platform === "linux"
            ? "systemd"
            : platform === "win32"
              ? "schtasks"
              : "launchd");

  if (kind === "systemd") {
    const unitPath = opts.unitPath ?? systemdUserUnitPath(env);
    try {
      await exec("systemctl", ["--user", "disable", "--now", SYSTEMD_USER_UNIT]);
    } catch {
      try {
        await exec("systemctl", ["--user", "stop", SYSTEMD_USER_UNIT]);
      } catch {
        // not loaded
      }
    }
    const removed = existsSync(unitPath);
    try {
      unlinkSync(unitPath);
    } catch {
      // already gone
    }
    try {
      await exec("systemctl", ["--user", "daemon-reload"]);
    } catch {
      // unit gone; best-effort reload
    }
    return { path: unitPath, removed, kind, plistPath: unitPath };
  }

  if (kind === "schtasks") {
    const wrapperPath = opts.wrapperPath ?? schtasksWrapperPath(env);
    const taskName = opts.taskName ?? SCHTASKS_TASK_NAME;
    try {
      await exec("schtasks", ["/Delete", "/TN", taskName, "/F"]);
    } catch {
      // not registered / schtasks missing — still remove the wrapper
    }
    const removed = existsSync(wrapperPath);
    try {
      unlinkSync(wrapperPath);
    } catch {
      // already gone
    }
    return { path: wrapperPath, removed, kind, plistPath: wrapperPath };
  }

  const plistPath = opts.plistPath ?? LAUNCH_AGENT_PLIST;
  try {
    await exec("launchctl", ["bootout", `${guiDomain(opts.uid)}/${LAUNCH_AGENT_LABEL}`]);
  } catch {
    try {
      await exec("launchctl", ["unload", plistPath]);
    } catch {
      // ignore
    }
  }
  const removed = existsSync(plistPath);
  try {
    unlinkSync(plistPath);
  } catch {
    // already gone
  }
  return { path: plistPath, removed, kind, plistPath };
}

function formatErr(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message).split("\n")[0] ?? "error";
  }
  return String(err);
}
