import { isEntrypoint } from "./main.js";
import { runMain } from "./start.js";

export { createApp } from "./app.js";
export { openDb } from "./db/index.js";
export {
  createDemoPaperclip,
  DEMO_NODE_TOKEN,
  DEMO_PAPERCLIP_KEY,
  DEMO_SECRET,
  type DemoOptions,
  type DemoResult,
  demoConfig,
  runDemo,
} from "./demo-scenario.js";
export { isEntrypoint } from "./main.js";
export {
  createHttpPaperclipClient,
  extractIssueLabelNames,
  normalizeLabelNames,
  PAPERCLIP_LABEL_FETCH_TIMEOUT_MS,
  PAPERCLIP_TIMEOUT_MS,
} from "./paperclip/client.js";
export { ParseError, parseRun } from "./paperclip/parse.js";
export type { PaperclipClient, TaskContextInput } from "./paperclip/types.js";
export { listen } from "./serve.js";
export {
  type DispatcherServer,
  ensureDbDir,
  formatStartupError,
  runMain,
  startDispatcher,
} from "./start.js";
export {
  DEFAULT_OLLAMA_URL,
  startTry,
  TRY_ECHO_LABEL,
  type TryHandle,
  type TryOptions,
  type TryRunnerKind,
} from "./try-scenario.js";

if (isEntrypoint(import.meta.url)) {
  void runMain().then((result) => {
    if (result.code !== 0) process.exit(result.code);
    const { server } = result;
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.once(signal, () => {
        void server.shutdown().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      });
    }
  });
}
