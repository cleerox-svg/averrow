-- 0005_cf_email_routing_feed.sql  (TELEMETRY_DB)
--
-- mirrors migrations/0346_email_routing_events.sql
--
-- Seeds the `cf_email_routing` feed (feeds/cf_email_routing.ts) on
-- TELEMETRY_DB, the live feeds store since the 2026-11-23 cut-over. The
-- core migration also creates email_routing_events, a CORE table — it is
-- not created here. Same feed_configs / feed_status rows as the core
-- migration; idempotent.

INSERT INTO feed_configs (feed_name, display_name, description, source_url, enabled, schedule_cron, feed_type, rate_limit, batch_size)
VALUES ('cf_email_routing', 'Cloudflare Email Routing — trap rejections',
  'Email Routing events on the spam-trap zones that never reached the Worker (rejected / dropped / error / delivery failed), from the GraphQL Analytics dataset emailRoutingAdaptive. Writes email_routing_events, not threats. Needs Zone Analytics Read (+ Zone Read) on the trap zones: CF_EMAIL_ANALYTICS_API_TOKEN, else CF_API_TOKEN.',
  'https://api.cloudflare.com/client/v4/graphql', 1, '0 * * * *', 'ingest', 60, 1000)
ON CONFLICT(feed_name) DO NOTHING;

INSERT OR IGNORE INTO feed_status (feed_name, health_status) VALUES ('cf_email_routing', 'healthy');
