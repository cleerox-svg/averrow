-- 0006_redisable_retired_feeds.sql  (TELEMETRY_DB)
--
-- mirrors migrations/0349_redisable_retired_feeds.sql
--
-- Re-disable the six feeds retired on 2026-10-30 whose modules were removed:
-- phishtank, phishstats, cryptoscamdb, talos_ips, c2_tracker (migration 0311,
-- dead upstreams) and hibp_stealer_logs (migration 0310, HIBP integration
-- removed). All six were switched back on (enabled = 1,
-- paused_reason NULL) on 2026-11-09 12:59 UTC, before feed enable/disable was
-- audited. With no module they never run, so Flight Control's silent-ingest
-- watchdog raised "Ingest stalled" for them.
--
-- The paused_reason now carries the 'manual:' prefix, so the unpause / PATCH
-- routes refuse it without ?force=1 (0311's 'retired-…' reason did not), and
-- both routes now refuse enabling any feed with no registered module
-- (certstream, run by its Durable Object, is the one module-less feed allowed).
-- The rows are kept (feed_pull_history has a FOREIGN KEY to feed_configs).
-- Idempotent; no-op when the rows don't exist.
--
-- Same change as the core migration, applied to TELEMETRY_DB
-- (the live feeds store since the 2026-11-23 cut-over).

UPDATE feed_configs
   SET enabled = 0,
       paused_reason = 'manual:retired-2026-10-30 — upstream dead, ingestion module removed (migration 0311); re-disabled after an unaudited re-enable on 2026-11-09',
       updated_at = datetime('now')
 WHERE feed_name IN ('phishtank', 'phishstats', 'cryptoscamdb', 'talos_ips', 'c2_tracker');

UPDATE feed_configs
   SET enabled = 0,
       paused_reason = 'manual:retired-2026-10-30 — HIBP integration removed, paid subscription will not be purchased (migration 0310); re-disabled after an unaudited re-enable on 2026-11-09',
       updated_at = datetime('now')
 WHERE feed_name = 'hibp_stealer_logs';

UPDATE feed_status
   SET health_status = 'disabled',
       consecutive_failures = 0,
       next_retry_at = NULL,
       last_error = NULL
 WHERE feed_name IN ('phishtank', 'phishstats', 'cryptoscamdb', 'talos_ips', 'c2_tracker', 'hibp_stealer_logs');
