import type { EbbgateConfig } from "@ebbgate/core";
import type { Db } from "./db/index.js";
import type { DemoWriter } from "./demo.js";
import type { Logger } from "./logger.js";
import type { PaperclipClient } from "./paperclip/types.js";
import type { ProxyRuntime } from "./proxy/runtime.js";
import type { DiscoveryService } from "./services/discovery.js";
import type { EventBus } from "./services/events.js";
import type { InflightRegistry } from "./services/inflight.js";
import type { Notifier } from "./services/notifier.js";
import type { PresenceService } from "./services/presence.js";
import type { ProcessOps } from "./services/stop.js";

export type AppVariables = {
  config: EbbgateConfig;
  db: Db;
  paperclip: PaperclipClient;
  presence: PresenceService;
  discovery: DiscoveryService;
  notifier: Notifier;
  events: EventBus;
  /** Shared proxy runtime: in-flight registry + the shared event bus. */
  proxyRuntime: ProxyRuntime;
  logger: Logger;
  now: () => Date;
  fetch: typeof fetch;
  demo: DemoWriter;
  /** In-flight runner forwards; stop aborts these. */
  inflight: InflightRegistry;
  /** OS process ops for safe stop (injectable in tests). */
  processOps: ProcessOps;
  /**
   * True for `ebbgate try` / `demo`, or when EG_DEMO is set. Gates
   * `POST /nodes/:id/away|back` so production dispatchers refuse simulate
   * unless the operator explicitly opts in.
   */
  simulateAllowed: boolean;
  /**
   * True only for an actual playground (`ebbgate try` / in-process demo).
   * A production dispatcher with EG_DEMO=1 allows simulate but is not a
   * playground — `/healthz` must not advertise `playground: true` there.
   */
  playground: boolean;
};

export type AppEnv = { Variables: AppVariables };
