-- Cache-aware token accounting for the localhost proxy (PR 2.5).
-- Prompt-cached coding-agent traffic reports cache reads/writes separately; we
-- record them so they can be priced at cache rates. `tokens_in` keeps its
-- meaning (the provider's prompt token count exactly as recorded before).
--
-- ALTER TABLE ... ADD COLUMN does not fire UPDATE triggers and does not drop
-- them, so both append-only triggers survive this migration.
ALTER TABLE proxy_requests ADD COLUMN tokens_cache_read INTEGER NOT NULL DEFAULT 0;
ALTER TABLE proxy_requests ADD COLUMN tokens_cache_write INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spend_ledger ADD COLUMN tokens_cache_read INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spend_ledger ADD COLUMN tokens_cache_write INTEGER NOT NULL DEFAULT 0;
