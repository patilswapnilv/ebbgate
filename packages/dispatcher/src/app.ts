import { type EbbgateConfig, probeHardware } from "@ebbgate/core";
import { Hono } from "hono";
import type { AppEnv } from "./app-types.js";
import type { Db } from "./db/index.js";
import { createDemoWriter, type DemoWriter, isDemoMode } from "./demo.js";
import { createLogger, type Logger } from "./logger.js";
import type { PaperclipClient } from "./paperclip/types.js";
import { createProxyRuntime, type ProxyRuntime } from "./proxy/runtime.js";
import { admitRoutes } from "./routes/admit.js";
import { controlRoutes } from "./routes/control.js";
import { discoveryRoutes } from "./routes/discovery.js";
import { eventsRoutes } from "./routes/events.js";
import { healthzRoutes } from "./routes/healthz.js";
import { nodesRoutes } from "./routes/nodes.js";
import { presenceRoutes } from "./routes/presence.js";
import { proxyControlRoutes } from "./routes/proxy-control.js";
import { runRoutes } from "./routes/run.js";
import { statusRoutes } from "./routes/status.js";
import { tasksRoutes } from "./routes/tasks.js";
import { auditRetention, pruneAudit } from "./services/audit.js";
import { createDiscoveryService, type DiscoveryService } from "./services/discovery.js";
import {
  createEventBus,
  EVENT_HEARTBEAT_MS,
  type EventBus,
  emitDaemonHeartbeat,
} from "./services/events.js";
import { createInflightRegistry, type InflightRegistry } from "./services/inflight.js";
import { createNotifier, type Notifier } from "./services/notifier.js";
import { createPresenceService, type PresenceService } from "./services/presence.js";
import { countPendingDeferred } from "./services/queue.js";
import { listInFlightRuns } from "./services/runs.js";
import { createProcessOps, type ProcessOps } from "./services/stop.js";

/** How often the audit log's retention is applied. */
export const AUDIT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface CreateAppOptions {
  config: EbbgateConfig;
  db: Db;
  paperclip: PaperclipClient;
  logger?: Logger;
  now?: () => Date;
  fetch?: typeof fetch;
  notifier?: Notifier;
  /** Override the live event bus (tests). */
  events?: EventBus;
  /** Override the shared proxy runtime (tests); defaults to one on `events`. */
  proxyRuntime?: ProxyRuntime;
  /** Override in-flight registry (tests). */
  inflight?: InflightRegistry;
  /** Override process ops for safe stop (tests). */
  processOps?: ProcessOps;
  /** Override discovery service (tests). */
  discovery?: DiscoveryService;
  /** Override EG_DEMO detection; mainly for tests / try. */
  demo?: boolean;
  demoWrite?: DemoWriter;
  /**
   * True for `ebbgate try` (and the in-process demo). Distinct from EG_DEMO:
   * a production dispatcher with EG_DEMO=1 may allow simulate, but is not a
   * playground for the away/back CLI bypass.
   */
  playground?: boolean;
}

export interface AppHandle {
  app: Hono<AppEnv>;
  presence: PresenceService;
  discovery: DiscoveryService;
  notifier: Notifier;
  events: EventBus;
  proxyRuntime: ProxyRuntime;
  tick: () => Promise<void>;
}

export function createApp(opts: CreateAppOptions): AppHandle {
  const logger = opts.logger ?? createLogger();
  const now = opts.now ?? (() => new Date());
  const fetchFn = opts.fetch ?? fetch;
  const demoEnabled = opts.demo ?? isDemoMode();
  const playground = opts.playground === true;
  // Simulate endpoints: playground always; production only with EG_DEMO / demo override.
  const simulateAllowed = playground || demoEnabled;
  const demo = createDemoWriter(demoEnabled, opts.demoWrite);
  const events = opts.events ?? createEventBus({ now });
  const proxyRuntime = opts.proxyRuntime ?? createProxyRuntime(events);
  const inflight = opts.inflight ?? createInflightRegistry();
  const processOps = opts.processOps ?? createProcessOps();
  const notifier = opts.notifier ?? createNotifier(opts.config, logger, fetchFn);
  const discovery =
    opts.discovery ??
    createDiscoveryService({
      config: opts.config,
      events,
      now,
      fetch: fetchFn,
      // Real host probe; falls back to CPU-only inside discovery on failure.
      probeHardware: () => probeHardware({ fetch: fetchFn, now }),
    });
  const presence = createPresenceService({
    db: opts.db,
    config: opts.config,
    paperclip: opts.paperclip,
    notifier,
    events,
    logger,
    now,
    fetch: fetchFn,
    demo,
  });
  presence.ensureConfiguredNodes();
  // Best-effort initial discovery; failures stay on the CPU fallback profile.
  void discovery.refresh().catch(() => {
    /* probed on demand via /discovery/refresh */
  });

  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("config", opts.config);
    c.set("db", opts.db);
    c.set("paperclip", opts.paperclip);
    c.set("presence", presence);
    c.set("discovery", discovery);
    c.set("notifier", notifier);
    c.set("events", events);
    c.set("proxyRuntime", proxyRuntime);
    c.set("logger", logger);
    c.set("now", now);
    c.set("fetch", fetchFn);
    c.set("demo", demo);
    c.set("inflight", inflight);
    c.set("processOps", processOps);
    c.set("simulateAllowed", simulateAllowed);
    c.set("playground", playground);
    await next();
  });

  app.route("/", healthzRoutes());
  app.route("/", statusRoutes());
  app.route("/", discoveryRoutes());
  app.route("/", eventsRoutes());
  app.route("/", presenceRoutes());
  app.route("/", nodesRoutes());
  app.route("/", runRoutes());
  app.route("/", tasksRoutes());
  app.route("/", controlRoutes());
  app.route("/", proxyControlRoutes());
  app.route("/", admitRoutes());

  // Audit retention runs on the presence tick, at most once per interval.
  let lastPrune = Number.NEGATIVE_INFINITY;
  let lastHeartbeat = Number.NEGATIVE_INFINITY;
  const pruneIfDue = (): void => {
    const at = now();
    if (at.getTime() - lastPrune < AUDIT_PRUNE_INTERVAL_MS) return;
    lastPrune = at.getTime();
    try {
      const pruned = pruneAudit(opts.db, at, auditRetention(opts.config));
      if (pruned.byAge + pruned.byCount > 0) logger.info(pruned, "audit log pruned");
    } catch (err) {
      logger.warn({ err: String(err) }, "audit prune failed");
    }
  };

  const heartbeatIfDue = (): void => {
    const at = now();
    if (at.getTime() - lastHeartbeat < EVENT_HEARTBEAT_MS) return;
    lastHeartbeat = at.getTime();
    try {
      emitDaemonHeartbeat(events, {
        nodes: Object.keys(opts.config.nodes).length,
        queueDepth: countPendingDeferred(opts.db),
        inFlight: listInFlightRuns(opts.db).length,
        ts: at.toISOString(),
      });
    } catch (err) {
      logger.warn({ err: String(err) }, "daemon heartbeat emit failed");
    }
  };

  return {
    app,
    presence,
    discovery,
    notifier,
    events,
    proxyRuntime,
    tick: async () => {
      pruneIfDue();
      heartbeatIfDue();
      await presence.tick();
    },
  };
}
