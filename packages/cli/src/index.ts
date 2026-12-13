export {
  ADMIT_EXIT,
  ADMIT_USAGE,
  DEFAULT_ADMIT_TIMEOUT_MS,
  PAPERCLIP_ADMISSION_TIMEOUT_MS,
  parseAdmitArgs,
  runAdmit,
} from "./admit.js";
export {
  AWAY_EXIT,
  AWAY_USAGE,
  type AwayArgs,
  type AwayDeps,
  parseAwayArgs,
  runAwayCommand,
  runBackCommand,
} from "./away.js";
export {
  buildHttpAdapterConfig,
  CONNECT_EXIT,
  CONNECT_USAGE,
  DEFAULT_AGENT_NAME,
  ensureDispatcherAuthorizationSecret,
  formatManualSteps,
  parseConnectPaperclipArgs,
  runConnectPaperclip,
  SAMPLE_ISSUE_DESCRIPTION,
  SAMPLE_ISSUE_TITLE,
} from "./connect-paperclip.js";

export { DEMO_STEP_DELAY_MS, runDemoCommand } from "./demo.js";
export {
  DETECT_DEFAULTS,
  detectEnvironment,
  detectServices,
  type EnvironmentDetection,
  formatDetectionSummary,
  type PaperclipKeyStatus,
  type PresenceKind,
  type PresenceMethod,
  pickDefaultModel,
  presenceMethod,
  type RuntimeDetection,
} from "./detect.js";
export {
  applySafeFixes,
  type CheckResult,
  type CheckStatus,
  type DoctorOptions,
  type DoctorReport,
  type FixResult,
  type FixStatus,
  formatDoctorReport,
  runDoctor,
  runDoctorCommand,
  runnerHealthzUrl,
  TROUBLESHOOTING_DOC,
  TROUBLESHOOTING_URL,
} from "./doctor.js";
export {
  EXPLAIN_EXIT,
  parseExplainArgs,
  runDecisions,
  runStatusCommand,
  runWhy,
} from "./explain.js";
export { type InitAnswers, renderEbbgateYaml, type Tier } from "./generate/ebbgate-yaml.js";
export { renderEnvExample } from "./generate/env-example.js";
export { renderLitellmConfig } from "./generate/litellm.js";
export { envKeyForNodeToken, generateSecret } from "./generate/secrets.js";
export { maskSecret, SECRETS_FILE } from "./generate/secrets-file.js";
export {
  defaultNodeId,
  ExistingConfigError,
  INIT_FILES,
  type InitOptions,
  type InitResult,
  runInit,
} from "./init.js";
export {
  DEFAULT_OLLAMA_MODEL,
  type InstallPlan,
  type OllamaSetupMode,
  type OllamaSetupOptions,
  type OllamaSetupResult,
  ollamaInstallHint,
  type ProcessRunner,
  planOllamaInstall,
  setupOllama,
  systemRunner,
} from "./ollama-setup.js";
export { listPaperclipAgents } from "./paperclip-agents.js";
export {
  adapterConfigLeaksSharedSecret,
  authorizationHeaderIsPlaintext,
  authorizationHeaderIsSecretRef,
  authorizationHeaderValue,
  buildAuthorizationSecretRef,
  buildCreateDispatcherSecretBody,
  buildHttpAdapterConfigWithSecretRef,
  DEFAULT_RUNNER_TIMEOUT_MS,
  findSecretIdByName,
  isPaperclipSecretRef,
  PAPERCLIP_ADAPTER_TIMEOUT_MARGIN_MS,
  type PaperclipSecretRef,
  paperclipAdapterTimeoutMs,
  parsePaperclipSecretId,
} from "./paperclip-secret-ref.js";
export {
  classifyRuntimePresence,
  defaultInstallProbe,
  formatRuntimePresenceLine,
  probeLitellmInstall,
  probeLmStudioInstall,
  probeOllamaInstall,
  probePaperclipInstall,
  type RuntimeId,
  type RuntimeInstallEvidence,
  type RuntimeInstallProbe,
  type RuntimePresence,
  runtimeStartCommand,
} from "./runtime-install.js";
export {
  listenUrl,
  parseServeArgs,
  type ResolvedServe,
  resolveServePaths,
  runServeCommand,
  SERVE_EXIT,
  type ServeArgs,
  type ServeHandle,
  type ServeOptions,
  startServe,
} from "./serve.js";
export {
  runConnectorSmokes,
  type SmokeConnectorId,
  type SmokeFailureKind,
  type SmokeOptions,
  type SmokeResult,
  type SmokeStatus,
  type SmokeTarget,
  shouldSkipSmoke,
  smokeFixHint,
  smokeToCheckStatus,
} from "./smoke.js";
export {
  parseTryArgs,
  runTryCommand,
  startTryCommand,
  TRY_EXIT,
  TRY_USAGE,
  type TryCliArgs,
  type TryCliHandle,
  type TryCliOptions,
} from "./try.js";
