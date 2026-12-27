/**
 * Shared proxy runtime handed to the dispatcher app before the proxy listener
 * exists (the control routes live on the dispatcher; the AbortRegistry lives in
 * the proxy app). `start.ts` fills in `aborts` once the proxy is listening and
 * clears it on shutdown, so control routes still work when the proxy is off.
 */

import type { EventBus } from "../services/events.js";
import type { AbortRegistry } from "./state.js";

export interface ProxyRuntime {
  /** Set by start.ts once the proxy listener is up; null when disabled/failed. */
  aborts: AbortRegistry | null;
  events: EventBus;
}

export function createProxyRuntime(events: EventBus): ProxyRuntime {
  return { aborts: null, events };
}
