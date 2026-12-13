import { homedir } from "node:os";
import { join } from "node:path";

export const EBBGATE_DIR = join(homedir(), ".ebbgate");
export const MODE_FILE = join(EBBGATE_DIR, "mode");
export const NODE_FILE = join(EBBGATE_DIR, "node");
export const AGENT_CONFIG_FILE = join(EBBGATE_DIR, "agent.json");
export const LAUNCH_AGENT_LABEL = "dev.ebbgate.agent";
export const LAUNCH_AGENT_PLIST = join(
  homedir(),
  "Library",
  "LaunchAgents",
  `${LAUNCH_AGENT_LABEL}.plist`,
);

/** systemd --user unit name written by `ebbgate agent install --systemd`. */
export const SYSTEMD_USER_UNIT = "ebbgate-agent.service";

/** `~/.config/systemd/user/ebbgate-agent.service`, honouring XDG_CONFIG_HOME. */
export function systemdUserUnitPath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  return join(configHome, "systemd", "user", SYSTEMD_USER_UNIT);
}

/** Task Scheduler task name written by `ebbgate agent install --schtasks`. */
export const SCHTASKS_TASK_NAME = "EbbgateAgent";

/**
 * Wrapper `.cmd` that Task Scheduler runs at logon.
 * Lives under `~/.ebbgate` (or `USERPROFILE\\.ebbgate` on Windows).
 */
export function schtasksWrapperPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  return join(home, ".ebbgate", "ebbgate-agent.cmd");
}

export const DEFAULT_INTERVAL_MS = 30_000;
export const DEFAULT_RUNNER_PORT = 8787;
/** TODO(verify-paperclip): confirm local OpenClaw http adapter path. */
export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:18789/paperclip";
export const DEFAULT_DISPATCHER_URL = "http://127.0.0.1:8790";
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
/**
 * Runner shim bind address. Loopback by default; set EBBGATE_RUNNER_HOST (or
 * `--runner-host` at install) to 0.0.0.0 or a private/VPN IP so a dispatcher on
 * another machine can reach http://<node>:8787.
 */
export const DEFAULT_RUNNER_HOST = "127.0.0.1";
export const AGENT_VERSION = "0.0.0";
