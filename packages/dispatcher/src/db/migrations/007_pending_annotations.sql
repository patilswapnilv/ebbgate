-- Degraded mode (no Paperclip API key): the deferral comment that could not be
-- posted is kept here and sent once a key is configured.
--   annotation_pending  comment body still to post on the issue; NULL = nothing owed
ALTER TABLE deferred ADD COLUMN annotation_pending TEXT;
