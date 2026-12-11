-- Persist the runner's HTTP status with each finished run so `ebbgate why`
-- can show the outcome (completed/failed + HTTP code), not only the routing
-- decision.
ALTER TABLE runs ADD COLUMN http_status INTEGER;
