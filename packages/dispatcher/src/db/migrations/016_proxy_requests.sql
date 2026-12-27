-- Localhost OpenAI-compatible proxy: one row per proxied request, plus the
-- persisted pause/stop state. Never stores prompts, messages, completions or
-- header values — ids, enums and counters only.
--
--   location:     'local' | 'hosted' — which side the request ran on
--   outcome:      ok | upstream_error | blocked_budget | blocked_privacy |
--                 blocked_paused | client_abort
--   usage_source: provider | estimated | none
--   cost_source:  provider | table | local | unpriced
CREATE TABLE IF NOT EXISTS proxy_requests (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('private','internal','public')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('local','hosted')),
  stream INTEGER NOT NULL DEFAULT 0,
  status INTEGER,
  outcome TEXT NOT NULL,
  block_reason TEXT,
  rerouted_local INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  usage_source TEXT NOT NULL,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  local_cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  cost_source TEXT NOT NULL,
  latency_ms INTEGER,
  ttfb_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS proxy_requests_created ON proxy_requests (created_at);
CREATE INDEX IF NOT EXISTS proxy_requests_project_created
  ON proxy_requests (project, created_at);

-- Persisted pause/stop state. scope is 'all' or 'project:<name>'.
CREATE TABLE IF NOT EXISTS proxy_state (
  scope TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Append-only: never rewrite proxy request history.
CREATE TRIGGER IF NOT EXISTS proxy_requests_append_only
BEFORE UPDATE ON proxy_requests
BEGIN
  SELECT RAISE(ABORT, 'proxy_requests is append-only');
END;
