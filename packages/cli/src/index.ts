export { ADMIT_EXIT, DEFAULT_ADMIT_TIMEOUT_MS, parseAdmitArgs, runAdmit } from "./admit.js";
export { DEMO_STEP_DELAY_MS, runDemoCommand } from "./demo.js";
export { DETECT_DEFAULTS, detectServices } from "./detect.js";
export {
  type CheckResult,
  type CheckStatus,
  type DoctorOptions,
  type DoctorReport,
  formatDoctorReport,
  runDoctor,
  runDoctorCommand,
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
  isPaperclipSecretRef,
  type PaperclipSecretRef,
} from "./paperclip-secret-ref.js";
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
