/**
 * In-memory registry of in-flight runner forwards, keyed by run id.
 * Stop/cancel aborts the AbortController so the HTTP forward ends promptly.
 */

export interface InflightHandle {
  /** Abort the runner forward (HTTP). */
  abort: AbortController;
  agentId: string;
  issueId?: string;
  target: "local" | "cloud";
  nodeId?: string;
}

export interface InflightRegistry {
  register(runId: string, handle: InflightHandle): void;
  /** Remove and return the handle, if any. */
  take(runId: string): InflightHandle | undefined;
  get(runId: string): InflightHandle | undefined;
  /** True when a forward is registered (does not abort). */
  has(runId: string): boolean;
  /** Abort and remove. Returns true if something was aborted. */
  abort(runId: string): boolean;
  clear(): void;
}

export function createInflightRegistry(): InflightRegistry {
  const map = new Map<string, InflightHandle>();
  return {
    register(runId, handle) {
      // A re-register replaces the previous controller (should not happen in
      // normal flow; idempotency prevents double dispatch).
      map.get(runId)?.abort.abort();
      map.set(runId, handle);
    },
    take(runId) {
      const h = map.get(runId);
      if (h) map.delete(runId);
      return h;
    },
    get(runId) {
      return map.get(runId);
    },
    has(runId) {
      return map.has(runId);
    },
    abort(runId) {
      const h = map.get(runId);
      if (!h) return false;
      h.abort.abort();
      map.delete(runId);
      return true;
    },
    clear() {
      for (const h of map.values()) h.abort.abort();
      map.clear();
    },
  };
}
