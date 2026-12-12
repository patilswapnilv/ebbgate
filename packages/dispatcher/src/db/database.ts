/**
 * Thin synchronous SQLite facade over Node's built-in `node:sqlite` (DatabaseSync).
 * Matches the better-sqlite3 surface ebbgate already uses: prepare/exec/close,
 * pragma (including `{ simple: true }`), and nested transaction() with
 * .immediate() / .deferred() / .exclusive().
 *
 * `node:sqlite` is loaded with a dynamic import (after the ExperimentalWarning
 * suppress side-effect). A static `import` would be hoisted above that patch in
 * the CLI bundle and print the warning on stderr.
 */
import "./suppress-sqlite-warning.js";
import type { DatabaseSync as DatabaseSyncType, StatementSync } from "node:sqlite";

const { DatabaseSync } = (await import("node:sqlite")) as {
  DatabaseSync: typeof DatabaseSyncType;
};

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * Parameter / row typing matches the previous better-sqlite3 usage site: callers
 * bind values and cast rows. Keep this loose so existing `as Row` casts typecheck.
 */
export interface Statement {
  run(...params: unknown[]): RunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export type TransactionFn<T extends unknown[], R> = {
  (...args: T): R;
  deferred(...args: T): R;
  immediate(...args: T): R;
  exclusive(...args: T): R;
};

export interface Db {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  transaction<T extends unknown[], R>(fn: (...args: T) => R): TransactionFn<T, R>;
}

function wrapStatement(stmt: StatementSync): Statement {
  return {
    run(...params: unknown[]): RunResult {
      const result = stmt.run(...(params as Parameters<StatementSync["run"]>));
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    },
    get(...params: unknown[]): unknown {
      return stmt.get(...(params as Parameters<StatementSync["get"]>));
    },
    all(...params: unknown[]): unknown[] {
      return stmt.all(...(params as Parameters<StatementSync["all"]>)) as unknown[];
    },
  };
}

type BeginMode = "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE";

/** better-sqlite3 rejects async/thenable transaction callbacks (sync SQLite only). */
function assertSyncTransactionFn(fn: (...args: never[]) => unknown): void {
  // AsyncFunction constructor name is stable across engines.
  if (fn.constructor?.name === "AsyncFunction") {
    throw new TypeError(
      "Transaction function cannot be async (SQLite transactions are synchronous)",
    );
  }
}

function assertSyncTransactionResult(result: unknown): void {
  if (
    typeof result === "object" &&
    result !== null &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    throw new TypeError(
      "Transaction function cannot return a promise (SQLite transactions are synchronous)",
    );
  }
}

export class SqliteDb implements Db {
  readonly #db: DatabaseSyncType;
  #depth = 0;
  #savepoint = 0;

  constructor(path: string, timeoutMs?: number) {
    // `timeout` (busy wait, ms) exists on Node 22.16+ / 24+; older 22.x still
    // get busy_timeout via configureDb()'s PRAGMA.
    this.#db =
      timeoutMs === undefined
        ? new DatabaseSync(path)
        : new DatabaseSync(path, { timeout: timeoutMs });
  }

  prepare(sql: string): Statement {
    return wrapStatement(this.#db.prepare(sql));
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  close(): void {
    this.#db.close();
  }

  /**
   * better-sqlite3-compatible pragma helper.
   * - default: all rows from `PRAGMA <source>`
   * - `{ simple: true }`: first column of the first row (or undefined)
   */
  pragma(source: string, options?: { simple?: boolean }): unknown {
    const rows = this.#db.prepare(`PRAGMA ${source}`).all() as Record<string, unknown>[];
    if (options?.simple) {
      const row = rows[0];
      if (!row) return undefined;
      return Object.values(row)[0];
    }
    return rows;
  }

  transaction<T extends unknown[], R>(fn: (...args: T) => R): TransactionFn<T, R> {
    assertSyncTransactionFn(fn as (...args: never[]) => unknown);
    const run = (mode: BeginMode, args: T): R => {
      if (this.#depth > 0) {
        const name = `ebbgate_sp_${++this.#savepoint}`;
        this.#db.exec(`SAVEPOINT ${name}`);
        this.#depth++;
        try {
          const result = fn(...args);
          assertSyncTransactionResult(result);
          this.#db.exec(`RELEASE ${name}`);
          return result;
        } catch (err) {
          try {
            this.#db.exec(`ROLLBACK TO ${name}`);
            this.#db.exec(`RELEASE ${name}`);
          } catch {
            // Connection may already be rolled back; rethrow the original error.
          }
          throw err;
        } finally {
          this.#depth--;
        }
      }

      this.#db.exec(`BEGIN ${mode}`);
      this.#depth++;
      try {
        const result = fn(...args);
        assertSyncTransactionResult(result);
        this.#db.exec("COMMIT");
        return result;
      } catch (err) {
        // `isTransaction` exists on Node 22.16+ / 24+. Older runtimes (if any)
        // still need ROLLBACK so we do not leave the connection mid-transaction
        // after resetting `#depth`.
        try {
          if (typeof this.#db.isTransaction !== "boolean" || this.#db.isTransaction) {
            this.#db.exec("ROLLBACK");
          }
        } catch {
          // ignore rollback failure; surface the original error
        }
        throw err;
      } finally {
        this.#depth--;
      }
    };

    const wrap = ((...args: T) => run("DEFERRED", args)) as TransactionFn<T, R>;
    wrap.deferred = (...args: T) => run("DEFERRED", args);
    wrap.immediate = (...args: T) => run("IMMEDIATE", args);
    wrap.exclusive = (...args: T) => run("EXCLUSIVE", args);
    return wrap;
  }
}

/** Open a file or `:memory:` database without running migrations. */
export function openSqlite(path: string, timeoutMs?: number): Db {
  return new SqliteDb(path, timeoutMs);
}
