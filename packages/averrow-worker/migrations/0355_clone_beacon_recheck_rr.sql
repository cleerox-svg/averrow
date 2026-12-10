-- Clone beacon: per-beacon round-robin re-check walk + overflow rescue
-- retries (follow-up to 0351 – 0354; still no creation route, so no
-- clone_beacons rows exist in prod). Additive only: one ADD COLUMN and one
-- index. Core tables only (not telemetry), so no migrations-telemetry/ mirror.

-- Navigator's re-check sweep (lib/clone-beacon-sweeps.ts) walks ONE beacon's
-- alerted hosts at a time, oldest first by COALESCE(last_recapture_at,
-- first_seen) (so a host never re-checked doesn't permanently outrank one
-- re-checked long ago), as a keyset from a per-beacon KV cursor, at most 200
-- rows per visit. Partial: only hosts with an alert are ever re-checked.
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hosts_beacon_recheck_key
  ON clone_beacon_hosts(beacon_id, COALESCE(last_recapture_at, first_seen), host)
  WHERE alert_id IS NOT NULL;

-- Failed overflow rescues (lib/clone-beacon-alerts.ts): counted here; the
-- slot goes to outcome 'rescue_pending' (retried by the sweeps) and is settled
-- 'failed' after 3 attempts.
ALTER TABLE clone_beacon_overflow ADD COLUMN rescue_attempts INTEGER NOT NULL DEFAULT 0;
