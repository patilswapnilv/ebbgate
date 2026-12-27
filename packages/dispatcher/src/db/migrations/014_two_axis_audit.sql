-- Two-axis routing audit: record what a task needed and the model hint chosen, so
-- every decision stays explainable after the fact ("needs heavy").
--
-- Both columns are nullable and only set when two-axis routing contributed:
--   intensity: the resolved task intensity (light | medium | heavy)
--   model:     the model hint chosen for the placement, if any
-- Ids, enums and model names only — never payloads, prompts or secrets.
ALTER TABLE decision_audit ADD COLUMN intensity TEXT;
ALTER TABLE decision_audit ADD COLUMN model TEXT;

-- The `decisions` table feeds `/status`'s recentDecisions, so mirror the columns
-- there to keep both read paths consistent.
ALTER TABLE decisions ADD COLUMN intensity TEXT;
ALTER TABLE decisions ADD COLUMN model TEXT;
