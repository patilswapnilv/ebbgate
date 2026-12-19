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
