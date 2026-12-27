/**
 * Persisted pause/stop state (`proxy_state`) and an in-memory registry of
 * in-flight upstream aborts. State survives a restart because it lives in SQLite.
 */

import type { Db } from "../db/index.js";

export type ProxyStateValue = "paused" | "running";

export const PROXY_SCOPE_ALL = "all";

export function projectScope(project: string): string {
  return `project:${project}`;
}

export function setProxyState(
  db: Db,
  scope: string,
  state: ProxyStateValue,
  now: Date = new Date(),
): void {
  db.prepare(
    `INSERT INTO proxy_state (scope, state, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
  ).run(scope, state, now.toISOString());
}

export function clearProxyState(db: Db, scope: string): void {
  db.prepare("DELETE FROM proxy_state WHERE scope = ?").run(scope);
}

export interface PauseStatus {
  paused: boolean;
  /** The scope that paused this project (`all` or `project:<name>`), if any. */
  scope: string | null;
}

/** True when the proxy is paused for all requests or for this project. */
export function isProxyPaused(db: Db, project: string): PauseStatus {
  const rows = db
    .prepare("SELECT scope, state FROM proxy_state WHERE scope IN (?, ?)")
    .all(PROXY_SCOPE_ALL, projectScope(project)) as Array<{ scope: string; state: string }>;
  const paused = rows.filter((r) => r.state === "paused").map((r) => r.scope);
  if (paused.includes(PROXY_SCOPE_ALL)) return { paused: true, scope: PROXY_SCOPE_ALL };
  const projectEntry = paused.find((s) => s === projectScope(project));
  if (projectEntry) return { paused: true, scope: projectEntry };
  return { paused: false, scope: null };
}

export function listProxyState(db: Db): Array<{ scope: string; state: string; updatedAt: string }> {
  const rows = db.prepare("SELECT scope, state, updated_at FROM proxy_state").all() as Array<{
    scope: string;
    state: string;
    updated_at: string;
  }>;
  return rows.map((r) => ({ scope: r.scope, state: r.state, updatedAt: r.updated_at }));
}

/** Tracks the AbortController of each in-flight upstream request. */
export class AbortRegistry {
  readonly #entries = new Map<string, { controller: AbortController; project: string }>();
  readonly #waiters = new Set<() => void>();

  register(id: string, controller: AbortController, project = "default"): void {
    this.#entries.set(id, { controller, project });
  }

  abort(id: string): void {
    this.#entries.get(id)?.controller.abort();
  }

  /** Aborts every in-flight request; returns how many were aborted. */
  abortAll(): number {
    let n = 0;
    for (const entry of this.#entries.values()) {
      entry.controller.abort();
      n += 1;
    }
    return n;
  }

  /** Aborts every in-flight request for one project; returns how many were aborted. */
  abortProject(project: string): number {
    let n = 0;
    for (const entry of this.#entries.values()) {
      if (entry.project !== project) continue;
      entry.controller.abort();
      n += 1;
    }
    return n;
  }

  /** Number of in-flight requests, optionally for one project. */
  count(project?: string): number {
    if (project === undefined) return this.#entries.size;
    let n = 0;
    for (const entry of this.#entries.values()) if (entry.project === project) n += 1;
    return n;
  }

  release(id: string): void {
    this.#entries.delete(id);
    if (this.#entries.size === 0 && this.#waiters.size > 0) {
      for (const resolve of this.#waiters) resolve();
      this.#waiters.clear();
    }
  }

  /**
   * Resolves once every registered request has settled and released its entry
   * (or when `timeoutMs` elapses, if provided).
   */
  whenSettled(timeoutMs?: number): Promise<void> {
    if (this.#entries.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.#waiters.delete(done);
        resolve();
      };
      this.#waiters.add(done);
      if (timeoutMs !== undefined && timeoutMs >= 0) {
        timer = setTimeout(done, timeoutMs);
      }
    });
  }

  get size(): number {
    return this.#entries.size;
  }
}
