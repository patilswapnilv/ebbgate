-- Durable run-id aliases for issue-linked deferrals, and a resume path for
-- CLI-origin tasks that cannot be woken through Paperclip.
--
-- When Paperclip (or task add) re-submits a new run id for an issue that already
-- has a pending/waking deferral, ingress acknowledges the new run as a duplicate
-- of the covering row. Persist that association so:
--   - a later re-submit of the aliased run id is still deduped
--   - `ebbgate why <aliased-run-id>` finds the held row
--
-- resume_via:
--   'wake'   — drain asks Paperclip to wake the agent (default, Paperclip origin)
--   'replay' — drain re-decides and forwards the stored payload (CLI origin)

ALTER TABLE deferred ADD COLUMN resume_via TEXT NOT NULL DEFAULT 'wake';

CREATE TABLE IF NOT EXISTS deferred_run_aliases (
  run_id TEXT PRIMARY KEY,
  covering_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS deferred_run_aliases_covering
  ON deferred_run_aliases (covering_run_id);
