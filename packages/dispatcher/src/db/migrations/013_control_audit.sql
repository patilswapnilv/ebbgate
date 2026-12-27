-- Append-only control-plane audit (stop / cancel requests and outcomes).
-- Ids, scopes, PIDs and signal sequence only — never payloads or secrets.
--
--   actor_scope: 'control' | 'legacy' (paperclip.sharedSecret) | 'unknown'
--   result:      outcome token matching run.stop SSE `result`
--   signals_json: JSON array of signals sent, e.g. ["SIGINT","SIGTERM"]
CREATE TABLE IF NOT EXISTS control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('stop')),
  task_id TEXT NOT NULL,
  agent_id TEXT,
  actor_scope TEXT NOT NULL,
  pid INTEGER,
  signals_json TEXT,
  result TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS control_audit_task ON control_audit (task_id, id);
CREATE INDEX IF NOT EXISTS control_audit_created ON control_audit (created_at);

CREATE TRIGGER IF NOT EXISTS control_audit_append_only
BEFORE UPDATE ON control_audit
BEGIN
  SELECT RAISE(ABORT, 'control_audit is append-only');
END;
