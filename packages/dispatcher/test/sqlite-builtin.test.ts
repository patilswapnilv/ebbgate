import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUSY_TIMEOUT_MS, configureDb, openDb, openSqlite } from "../src/db/index.js";

describe("node:sqlite facade", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("opens file databases in WAL mode with synchronous=FULL and a busy timeout", () => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-sqlite-"));
    const db = openDb(join(dir, "e.db"));
    try {
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db.pragma("synchronous", { simple: true })).toBe(2);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(BUSY_TIMEOUT_MS);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it("rolls back a failed IMMEDIATE transaction and supports nested savepoints", () => {
    const db = openSqlite(":memory:");
    configureDb(db);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL UNIQUE)");
    db.prepare("INSERT INTO t (n) VALUES (?)").run(1);

    expect(() =>
      db
        .transaction(() => {
          db.prepare("INSERT INTO t (n) VALUES (?)").run(2);
          db.transaction(() => {
            db.prepare("INSERT INTO t (n) VALUES (?)").run(1); // UNIQUE fail
          }).immediate();
        })
        .immediate(),
    ).toThrow(/UNIQUE|constraint/i);

    expect(db.prepare("SELECT n FROM t ORDER BY n").all()).toEqual([{ n: 1 }]);

    db.transaction(() => {
      db.prepare("INSERT INTO t (n) VALUES (?)").run(2);
      db.transaction(() => {
        db.prepare("INSERT INTO t (n) VALUES (?)").run(3);
      })();
    }).immediate();
    expect(db.prepare("SELECT n FROM t ORDER BY n").all()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    db.close();
  });

  it("exposes changes on Statement.run like better-sqlite3", () => {
    const db = openSqlite(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    expect(db.prepare("INSERT INTO t (name) VALUES (?)").run("a")).toMatchObject({
      changes: 1,
      lastInsertRowid: 1,
    });
    expect(db.prepare("UPDATE t SET name = ?").run("b").changes).toBe(1);
    expect(db.prepare("DELETE FROM t WHERE id = ?").run(1).changes).toBe(1);
    db.close();
  });

  it("rejects async and thenable transaction callbacks before commit", () => {
    const db = openSqlite(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    expect(() => db.transaction(async () => undefined)).toThrow(/cannot be async/i);
    expect(() =>
      db
        .transaction(() => {
          db.prepare("INSERT INTO t DEFAULT VALUES").run();
          return Promise.resolve(1);
        })
        .immediate(),
    ).toThrow(/cannot return a promise/i);
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 0 });
    db.close();
  });
});
