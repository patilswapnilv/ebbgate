-- Spend ledger for budget enforcement (paid / hosted runs).
-- Amounts are stored as integer micro-USD (1e-6 USD) to avoid float drift.
-- Never stores prompts, wake bodies or secrets — ids and counters only.
--
--   kind: 'estimated' (pre-dispatch) or 'actual' (runner-reported / settled)
--   target: 'local' | 'cloud' | 'paid' — local spend is ignored by caps unless
--           budgets.applyToLocal is true
CREATE TABLE IF NOT EXISTS spend_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider TEXT,
  target TEXT NOT NULL CHECK (target IN ('local', 'cloud', 'paid')),
  kind TEXT NOT NULL CHECK (kind IN ('estimated', 'actual')),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  -- Cost in micro-USD (usd * 1_000_000).
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS spend_ledger_created ON spend_ledger (created_at);
CREATE INDEX IF NOT EXISTS spend_ledger_run ON spend_ledger (run_id);
CREATE INDEX IF NOT EXISTS spend_ledger_agent_created ON spend_ledger (agent_id, created_at);
CREATE INDEX IF NOT EXISTS spend_ledger_provider_created ON spend_ledger (provider, created_at);

-- Append-only: never rewrite spend history.
CREATE TRIGGER IF NOT EXISTS spend_ledger_append_only
BEFORE UPDATE ON spend_ledger
BEGIN
  SELECT RAISE(ABORT, 'spend_ledger is append-only');
END;
