-- 0003_repause_spamhaus_dbl.sql  (TELEMETRY_DB only — no core counterpart)
--
-- Re-applies migrations/0326_disable_noncommercial_feeds.sql's spamhaus_dbl
-- pause on TELEMETRY_DB, the live store for the feeds family since the
-- 2026-11-23 prod cut-over. Core is already correct (0326), so there is no
-- core migration and no `mirrors` line: this repairs telemetry state only.
--
-- Why: on 2026-11-29 spamhaus_dbl was re-enabled on telemetry with no audit
-- trail (almost certainly POST /api/feeds/:id/unpause, which wrote no
-- audit_log row before 2026-12-01). It then failed every pull (Spamhaus
-- refuses public resolvers), auto-paused as 'auto:consecutive_failures', and
-- autoRecoverStalePausedFeeds (lib/feedRunner.ts) re-enabled it 4h after each
-- last failure, so it looped. Restoring the `manual:` reason takes it out of
-- the auto-recovery sweep, and the unpause endpoint now refuses a `manual:`
-- pause without ?force=1 and audits every call.
--
-- Idempotent and safe when the rows don't exist (UPDATE ... WHERE matches 0).
-- paused_reason text is byte-identical to 0326's.

UPDATE feed_configs
   SET enabled = 0,
       paused_reason = 'manual:licence_noncommercial — Spamhaus DBL free tiers are non-commercial and public resolvers are refused (127.255.255.254); re-enable only with a Spamhaus Technology subscription / DQS key',
       updated_at = datetime('now')
 WHERE feed_name = 'spamhaus_dbl';

UPDATE feed_status
   SET health_status = 'disabled',
       consecutive_failures = 0,
       next_retry_at = NULL,
       last_error = NULL
 WHERE feed_name = 'spamhaus_dbl';
