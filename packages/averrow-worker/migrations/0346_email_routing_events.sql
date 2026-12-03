-- 0346_email_routing_events.sql
--
-- Cloudflare Email Routing events that never reached the Worker's email()
-- handler on the spam-trap domains (WORKER_ROUTED_MAIL_DOMAINS, src/honeypot.ts:
-- averrow.ca, trustradar.ca, lrxradar.com). Email Routing rejects mail that
-- fails the sender's DMARC policy or comes from RBL-listed IPs BEFORE the
-- Worker runs, so exactly the botnet / spoof traffic a trap wants never lands
-- in spam_trap_captures. The `cf_email_routing` feed (feeds/cf_email_routing.ts)
-- reads those events from the zone-scoped GraphQL Analytics dataset
-- `emailRoutingAdaptive` (docs/SPAM_TRAP_ASSESSMENT_2026-09.md roadmap #1/#5).
--
-- Stored: only events whose status is NOT delivered / forwarded / handled
-- (handled = reached the Worker, already in spam_trap_captures), and only for
-- spam-trap recipients — rejected mail for the DMARC rua address or an Abuse
-- Mailbox address (lib/inbound-mail-route.ts, the Worker's own email()
-- routing) is customer / abuse-report mail and is skipped. Attacker-controlled
-- strings are length-capped by the feed (addresses 320, ids / verdicts 256,
-- subject 300, error_detail 500). The dataset
-- carries no sender IP. Context only: never threats, alerts or triage.
-- Retention 90 days (lib/email-routing-retention.ts, Navigator hour 0).
--
-- event_key = the dataset's sessionId, or (datetime|messageId) when it is
-- empty. One row per (zone, event, recipient, status): a re-read of the
-- feed's overlap window is a no-op (INSERT ... ON CONFLICT DO NOTHING).
--
-- Additive only: one new table, one index, a feed_configs / feed_status
-- seed. The seed is mirrored on TELEMETRY_DB (the live feeds store since the
-- 2026-11-23 cut-over) by migrations-telemetry/0005_cf_email_routing_feed.sql.

CREATE TABLE IF NOT EXISTS email_routing_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id         TEXT NOT NULL,
  domain          TEXT NOT NULL,              -- the trap zone's name
  event_key       TEXT NOT NULL,              -- sessionId, else datetime|messageId
  event_at        TEXT NOT NULL,              -- 'YYYY-MM-DD HH:MM:SS' UTC
  message_id      TEXT,
  from_addr       TEXT,                       -- envelope/header address, lowercased, no display name
  from_domain     TEXT,
  to_addr         TEXT NOT NULL DEFAULT '',   -- lowercased
  to_local        TEXT,
  subject         TEXT,                       -- truncated to 300 chars
  status          TEXT NOT NULL,              -- as sent by Cloudflare, lowercased (rejected, dropped, error, deliveryfailed, ...)
  action          TEXT,
  spf             TEXT,
  dkim            TEXT,
  dmarc           TEXT,
  arc             TEXT,
  error_detail    TEXT,                       -- truncated to 500 chars
  is_spam         INTEGER,
  spam_score      REAL,
  recipient_kind  TEXT NOT NULL DEFAULT 'guessed'
                    CHECK (recipient_kind IN ('planted_seed', 'static', 'guessed')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (zone_id, event_key, to_addr, status)
);

CREATE INDEX IF NOT EXISTS idx_email_routing_events_event_at
  ON email_routing_events(event_at);
-- No from_domain index: SQLite picks a (from_domain, event_at) index for the
-- top-sender-domains stats query but walks every non-NULL sender over the
-- whole 90-day table to do it (EXPLAIN QUERY PLAN, 2026-12-03); the event_at
-- range reads only the 30-day window. Every stats read stays on event_at.

-- schedule_cron is a poll INTERVAL (parseCronIntervalMs, lib/feedRunner.ts):
-- '0 * * * *' = hourly from the orchestrator's runAllFeeds.
INSERT INTO feed_configs (feed_name, display_name, description, source_url, enabled, schedule_cron, feed_type, rate_limit, batch_size)
VALUES ('cf_email_routing', 'Cloudflare Email Routing — trap rejections',
  'Email Routing events on the spam-trap zones that never reached the Worker (rejected / dropped / error / delivery failed), from the GraphQL Analytics dataset emailRoutingAdaptive. Writes email_routing_events, not threats. Needs Zone Analytics Read (+ Zone Read) on the trap zones: CF_EMAIL_ANALYTICS_API_TOKEN, else CF_API_TOKEN.',
  'https://api.cloudflare.com/client/v4/graphql', 1, '0 * * * *', 'ingest', 60, 1000)
ON CONFLICT(feed_name) DO NOTHING;

INSERT OR IGNORE INTO feed_status (feed_name, health_status) VALUES ('cf_email_routing', 'healthy');
