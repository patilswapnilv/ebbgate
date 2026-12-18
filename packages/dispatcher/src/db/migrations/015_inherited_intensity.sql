-- Inherited intensity: the raise-only intensity a task inherited from an earlier
-- hold on the same issue, carried separately from the stored (hintless) body so a
-- second deferral or an interrupted-run recovery cannot silently lose it.
--
-- Both columns are nullable and only set when two-axis routing contributed:
--   deferred.inherited_intensity: the inherited intensity carried on the hold
--   runs.inherited_intensity:     the inherited intensity carried on the run
-- Ids/enums only ('light' | 'medium' | 'heavy') — never payloads, prompts or secrets.
ALTER TABLE deferred ADD COLUMN inherited_intensity TEXT;
ALTER TABLE runs ADD COLUMN inherited_intensity TEXT;
