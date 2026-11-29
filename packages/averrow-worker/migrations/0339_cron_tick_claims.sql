-- cron_tick_claims — one row per (scheduled_time, cron) delivery a scheduled
-- invocation claimed (lib/cron-tick-claim.ts).
--
-- Cloudflare occasionally delivers the same cron trigger twice for the same
-- scheduledTime (prod 2026-11-27 16:07 / 21:07 / 23:07, 2026-11-28 04:07: the
-- whole `7 * * * *` mesh — flight_control, analyst, sentinel, attributor and
-- every feed pull — ran twice, started within ms of each other, and spent
-- D1's 10 s overload window). handleScheduled claims each delivery with ONE
-- `INSERT … ON CONFLICT DO NOTHING`; the delivery whose insert changed 0 rows
-- is the duplicate and returns. SQLite serialises the two inserts, so exactly
-- one of two concurrent deliveries wins (KV has no compare-and-set).
--
-- scheduled_time = event.scheduledTime (epoch ms), cron = event.cron.
-- PK leads with scheduled_time so the retention DELETE (rows older than
-- 7 days, lib/cron-tick-claim.ts) is a PK range seek.
--
-- Core table (not telemetry: no migrations-telemetry mirror). Additive only.

CREATE TABLE IF NOT EXISTS cron_tick_claims (
  scheduled_time INTEGER NOT NULL,
  cron           TEXT    NOT NULL,
  claimed_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (scheduled_time, cron)
);
