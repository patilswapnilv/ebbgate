import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/index.js";

describe("migration 016: proxy_requests and proxy_state", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freshDb() {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-proxy-mig-"));
    dirs.push(dir);
    return openDb(join(dir, "e.db"));
  }

  it("applies after 015_inherited_intensity and records the migration", () => {
    const db = freshDb();
    try {
      const applied = (
        db.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as Array<{
          id: string;
        }>
      ).map((r) => r.id);
      expect(applied).toContain("014_two_axis_audit.sql");
      expect(applied).toContain("015_inherited_intensity.sql");
      expect(applied).toContain("016_proxy_requests.sql");
      expect(applied.indexOf("014_two_axis_audit.sql")).toBeLessThan(
        applied.indexOf("015_inherited_intensity.sql"),
      );
      expect(applied.indexOf("015_inherited_intensity.sql")).toBeLessThan(
        applied.indexOf("016_proxy_requests.sql"),
      );
      expect(applied.indexOf("014_two_axis_audit.sql")).toBeLessThan(
        applied.indexOf("016_proxy_requests.sql"),
      );
    } finally {
      db.close();
    }
  });

  it("creates the tables, indexes and the append-only trigger", () => {
    const db = freshDb();
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(tables).toContain("proxy_requests");
      expect(tables).toContain("proxy_state");

      const triggers = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(triggers).toContain("proxy_requests_append_only");
    } finally {
      db.close();
    }
  });

  it("rejects updates to proxy_requests", () => {
    const db = freshDb();
    try {
      db.prepare(
        `INSERT INTO proxy_requests
           (id, project, tier, provider, model, requested_model, location, outcome, usage_source, cost_source, created_at)
         VALUES ('r1','p','private','ollama','llama3.2','llama3.2','local','ok','none','local', '2026-01-01T00:00:00.000Z')`,
      ).run();
      expect(() =>
        db.prepare("UPDATE proxy_requests SET outcome = 'ok' WHERE id = 'r1'").run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("migration 017: proxy cache-token columns", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freshDb() {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-proxy-mig17-"));
    dirs.push(dir);
    return openDb(join(dir, "e.db"));
  }

  it("applies after 016 and records the migration", () => {
    const db = freshDb();
    try {
      const applied = (
        db.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as Array<{ id: string }>
      ).map((r) => r.id);
      expect(applied).toContain("016_proxy_requests.sql");
      expect(applied).toContain("017_proxy_cache_tokens.sql");
      expect(applied.indexOf("016_proxy_requests.sql")).toBeLessThan(
        applied.indexOf("017_proxy_cache_tokens.sql"),
      );
    } finally {
      db.close();
    }
  });

  it("adds the cache columns with default 0 and keeps both append-only triggers", () => {
    const db = freshDb();
    try {
      const columns = (table: string): string[] =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (r) => r.name,
        );
      expect(columns("proxy_requests")).toContain("tokens_cache_read");
      expect(columns("proxy_requests")).toContain("tokens_cache_write");
      expect(columns("spend_ledger")).toContain("tokens_cache_read");
      expect(columns("spend_ledger")).toContain("tokens_cache_write");

      const triggers = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(triggers).toContain("proxy_requests_append_only");
      expect(triggers).toContain("spend_ledger_append_only");

      // A row written without the new columns reads back 0 for them.
      db.prepare(
        `INSERT INTO proxy_requests
           (id, project, tier, provider, model, requested_model, location, outcome, usage_source, cost_source, created_at)
         VALUES ('old','p','private','ollama','llama3.2','llama3.2','local','ok','none','local', '2026-01-01T00:00:00.000Z')`,
      ).run();
      const row = db
        .prepare(
          "SELECT tokens_cache_read, tokens_cache_write FROM proxy_requests WHERE id = 'old'",
        )
        .get() as { tokens_cache_read: number; tokens_cache_write: number };
      expect(row.tokens_cache_read).toBe(0);
      expect(row.tokens_cache_write).toBe(0);

      // ALTER TABLE ... ADD COLUMN did not drop the append-only triggers.
      expect(() =>
        db.prepare("UPDATE proxy_requests SET outcome = 'ok' WHERE id = 'old'").run(),
      ).toThrow();
      db.prepare(
        `INSERT INTO spend_ledger
           (run_id, agent_id, target, kind, cost_micro_usd, created_at)
         VALUES ('run-1','agent','paid','actual',0,'2026-01-01T00:00:00.000Z')`,
      ).run();
      expect(() =>
        db.prepare("UPDATE spend_ledger SET cost_micro_usd = 1 WHERE run_id = 'run-1'").run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
