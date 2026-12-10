-- Clone beacon hardening (follow-up to 0351; still no creation route, so no
-- clone_beacons rows exist in prod). Additive only: one ADD COLUMN on
-- clone_beacon_hosts and one new index on clone_beacon_hits. Core tables only
-- (not telemetry), so no migrations-telemetry/ mirror.

-- The host as the visitor's browser sent it (leading `www.` kept) — the
-- capture URL and the customer-visible alert text use it; `host` (www.
-- stripped) stays the matching / claim / dedupe key. NULL on a row claimed
-- before this migration (callers fall back to `host`).
ALTER TABLE clone_beacon_hosts ADD COLUMN display_host TEXT;

-- Per-beacon per-UTC-day distinct-host cap on clone_beacon_hits
-- (CLONE_BEACON_HITS_CAPPED_UPSERT_SQL): a bounded DISTINCT walk of
-- (beacon_id, day) → host that stops at the cap.
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hits_beacon_day_host ON clone_beacon_hits(beacon_id, day, host);
