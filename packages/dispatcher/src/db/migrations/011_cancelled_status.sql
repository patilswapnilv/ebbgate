-- Add `cancelled` to runs.status and optional PID tracking for safe stop.
-- SQLite cannot alter a CHECK in place, so the table is rebuilt
-- (same 12-step pattern as migration 005 for deferred).
--
--   pid: OS process id of a verified local child, when a runner or operator
--        registered one. Stop verifies this PID before signalling.
--   process_name: short name used with PID verification (never a payload).
CREATE TABLE runs_v11 (
  run_id TEXT PRIMARY KEY,
  issue_id TEXT,
  agent_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('local', 'cloud')),
  node_id TEXT,
  priority TEXT CHECK (priority IN ('normal', 'low')),
  status TEXT NOT NULL
    CHECK (status IN ('running', 'interrupted', 'completed', 'failed', 'cancelled')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  payload_json TEXT NOT NULL,
  recovered_at TEXT,
  origin TEXT NOT NULL DEFAULT 'ingress',
  dispatched_at TEXT,
  interrupted_reason TEXT,
  http_status INTEGER,
  pid INTEGER,
  process_name TEXT
);

INSERT INTO runs_v11 (
  run_id, issue_id, agent_id, company_id, target, node_id, priority, status,
  started_at, finished_at, payload_json, recovered_at, origin, dispatched_at,
  interrupted_reason, http_status
)
SELECT
  run_id, issue_id, agent_id, company_id, target, node_id, priority, status,
  started_at, finished_at, payload_json, recovered_at, origin, dispatched_at,
  interrupted_reason, http_status
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_v11 RENAME TO runs;

CREATE INDEX IF NOT EXISTS runs_status_started ON runs (status, started_at);
CREATE INDEX IF NOT EXISTS runs_issue_status ON runs (issue_id, status);

-- Deferred rows can also be cancelled while still held at the gate.
CREATE TABLE deferred_v11 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL UNIQUE,
  issue_id TEXT,
  agent_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'waking', 'done', 'expired', 'dead', 'cancelled')),
  wake_idempotency_key TEXT NOT NULL,
  claimed_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT,
  last_error TEXT,
  expires_at TEXT,
  terminal_reason TEXT,
  finished_at TEXT,
  annotation_pending TEXT,
  resume_via TEXT NOT NULL DEFAULT 'wake'
    CHECK (resume_via IN ('wake', 'replay'))
);

INSERT INTO deferred_v11 (
  id, run_id, issue_id, agent_id, company_id, tier, reason, payload_json, created_at,
  status, wake_idempotency_key, claimed_at, lease_owner, lease_expires_at, attempts,
  next_attempt_at, last_error, expires_at, terminal_reason, finished_at,
  annotation_pending, resume_via
)
SELECT
  id, run_id, issue_id, agent_id, company_id, tier, reason, payload_json, created_at,
  status, wake_idempotency_key, claimed_at, lease_owner, lease_expires_at, attempts,
  next_attempt_at, last_error, expires_at, terminal_reason, finished_at,
  annotation_pending, COALESCE(resume_via, 'wake')
FROM deferred;

DROP TABLE deferred;
ALTER TABLE deferred_v11 RENAME TO deferred;

CREATE INDEX deferred_pending_created ON deferred (status, created_at);
CREATE INDEX deferred_status_lease ON deferred (status, lease_expires_at);
CREATE UNIQUE INDEX deferred_wake_idempotency_key ON deferred (wake_idempotency_key);
CREATE UNIQUE INDEX deferred_active_issue
  ON deferred (issue_id)
  WHERE issue_id IS NOT NULL AND status IN ('pending', 'waking');
