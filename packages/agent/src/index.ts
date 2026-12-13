export { nextBackoffMs } from "./backoff.js";
export {
  onBattery,
  parseOnBattery,
  parseUpowerBattery,
  parseUpowerDisplay,
  parseWin32Battery,
  sampleBattery,
  WIN32_BATTERY_PS,
} from "./collectors/battery.js";
export {
  idleSecondsFromLoginctl,
  parseHidIdleSeconds,
  parseLoginctlSession,
  parseWin32IdleSeconds,
  sampleUserIdle,
  userIdleSeconds,
  WIN32_IDLE_PS,
} from "./collectors/idle.js";
export { probeOllama } from "./collectors/ollama.js";
export { freeRamGb } from "./collectors/ram.js";
export { main as runAgentCli } from "./commands.js";
export {
  inferNodeId,
  loadAgentRuntime,
  parseRunnerTimeoutMs,
  readNodeId,
  writeNodeId,
} from "./config.js";
export { postPresence, runDaemon } from "./daemon.js";
export { isEntrypoint } from "./entrypoint.js";
export { loadEnvFile, parseEnvFile } from "./envfile.js";
export {
  buildSchtasksWrapper,
  buildSystemdUserUnit,
  configDispatcherUrl,
  escapeCmdPath,
  escapeCmdSetValue,
  installAgent,
  type LaunchctlRunner,
  renderLaunchAgentPlist,
  renderSchtasksWrapper,
  renderSystemdUserUnit,
  resolveServiceManager,
  type SchtasksRunner,
  type ServiceManager,
  type SystemctlRunner,
  uninstallAgent,
} from "./install.js";
export { busyArgToMode, readMode, writeMode } from "./mode.js";
export { readNodeCredentials } from "./node-credentials.js";
export {
  AGENT_VERSION,
  DEFAULT_GATEWAY_URL,
  LAUNCH_AGENT_LABEL,
  SCHTASKS_TASK_NAME,
  SYSTEMD_USER_UNIT,
  schtasksWrapperPath,
  systemdUserUnitPath,
} from "./paths.js";
export { buildPresenceReport } from "./report.js";
export { DEFAULT_RUNNER_TIMEOUT_MS, startRunnerShim } from "./runner.js";
export { describeCollectors, printStatus } from "./status.js";
export {
  formatAge,
  formatDecisionLine,
  formatDispatcherStatus,
  formatWhy,
  type StatusDecision,
  type StatusWaiting,
} from "./status-format.js";
export {
  formatSwiftBarMenu,
  parseSwiftBarStatus,
  SWIFTBAR_DOCS_URL,
  SWIFTBAR_TEXT_MAX,
  SWIFTBAR_WAITING_LIMIT,
  type SwiftBarDispatcherState,
  type SwiftBarFormatOptions,
  scrubSwiftBarIdent,
  scrubSwiftBarText,
} from "./swiftbar-format.js";
