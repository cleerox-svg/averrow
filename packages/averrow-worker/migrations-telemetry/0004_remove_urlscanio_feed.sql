-- 0004_remove_urlscanio_feed.sql  (TELEMETRY_DB)
--
-- mirrors migrations/0341_remove_urlscanio_feed.sql
--
-- urlscanio feed deleted from the codebase (owner decision 2026-12-01).
-- Our urlscan.io plan refuses searching every verdict field the feed relied
-- on (`verdicts.overall.malicious`, then `verdicts.urlscan.score`, HTTP 403),
-- so it never had a successful pull. feeds/urlscanio.ts and its feedModules
-- registration are gone; runAllFeeds skips a config row with no registered
-- module and POST /api/feeds/:id/trigger answers 501.
--
-- The feed_configs / feed_status rows are KEPT (feed_pull_history rows have a
-- FOREIGN KEY to feed_configs, and D1 enforces FKs). The `manual:` reason
-- keeps the row out of the auto-recovery sweep and the auto-pause / stall
-- alerts, and POST /api/feeds/:id/unpause refuses it without ?force=1.
--
-- Same change as the core migration, applied to TELEMETRY_DB
-- (the live feeds store since the 2026-11-23 cut-over).
-- Idempotent; no-op when the rows don't exist.

UPDATE feed_configs
   SET enabled = 0,
       paused_reason = 'manual:removed — feed deleted 2026-12-01 (urlscan.io plan refuses verdict-field search); config kept for pull history',
       updated_at = datetime('now')
 WHERE feed_name = 'urlscanio';

UPDATE feed_status
   SET health_status = 'disabled',
       consecutive_failures = 0,
       next_retry_at = NULL,
       last_error = NULL
 WHERE feed_name = 'urlscanio';
