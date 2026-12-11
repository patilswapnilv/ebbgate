-- At most one pending/waking deferral per issue. Paperclip re-wakes create new
-- run ids for the same issue; ingress links those to the existing row instead of
-- queuing again. Terminal rows (done/expired/dead) leave the index so a later
-- deferral of the same issue can be stored.
--
-- Collapse any pre-existing duplicate held rows (oldest kept) before the unique
-- index is applied, so upgrades of live databases succeed.
UPDATE deferred
SET status = 'done',
    terminal_reason = 'covered by an earlier pending deferral for the same issue (migration 008)',
    finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE id IN (
  SELECT d.id
  FROM deferred d
  WHERE d.issue_id IS NOT NULL
    AND d.status IN ('pending', 'waking')
    AND d.id NOT IN (
      SELECT MIN(d2.id)
      FROM deferred d2
      WHERE d2.issue_id IS NOT NULL
        AND d2.status IN ('pending', 'waking')
      GROUP BY d2.issue_id
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS deferred_active_issue
  ON deferred (issue_id)
  WHERE issue_id IS NOT NULL AND status IN ('pending', 'waking');
