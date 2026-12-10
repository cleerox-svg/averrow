-- 0007_restore_urlscanio_feed.sql  (TELEMETRY_DB)
--
-- mirrors migrations/0350_restore_urlscanio_feed.sql
--
-- Re-enable the urlscanio ingest feed (owner decision 2026-12-10).
--
-- Migration 0341 parked it as `manual:removed` after feeds/urlscanio.ts was
-- deleted: our urlscan.io plan refuses searching every `verdicts.*` field
-- (HTTP 403), so the old query never had a successful pull. The module is
-- restored with a verdict-free query on public-submitter tags
-- (`task.tags:(phishing OR malicious) AND date:>now-3h`), verified (with a 2 h window) to answer
-- HTTP 200 on the live search API; a 403 on the search fails the pull with a
-- "plan restriction" error so the circuit breaker backs off.
--
-- Same shape as POST /api/feeds/:id/unpause: enabled = 1, paused_reason NULL,
-- breaker cleared, health 'healthy'. The source_url / description are reset to
-- the search endpoint and the new query's meaning.
--
-- Same change as the core migration, applied to TELEMETRY_DB
-- (the live feeds store since the 2026-11-23 cut-over).
-- Idempotent; no-op when the rows don't exist.

UPDATE feed_configs
   SET enabled = 1,
       paused_reason = NULL,
       source_url = 'https://urlscan.io/api/v1/search/',
       description = 'Recent public urlscan.io scans tagged phishing / malicious by their submitter (verdict-free query; our plan cannot search verdicts.*). URLSCAN_API_KEY optional.',
       updated_at = datetime('now')
 WHERE feed_name = 'urlscanio';

UPDATE feed_status
   SET health_status = 'healthy',
       consecutive_failures = 0,
       next_retry_at = NULL,
       last_error = NULL
 WHERE feed_name = 'urlscanio';
