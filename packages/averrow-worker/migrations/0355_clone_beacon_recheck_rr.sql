-- Clone beacon: per-beacon round-robin re-check walk + overflow rescue
-- retries (follow-up to 0351 – 0354; still no creation route, so no
-- clone_beacons rows exist in prod). Additive only: two ADD COLUMNs and two
-- indexes. Core tables only (not telemetry), so no migrations-telemetry/ mirror.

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

-- When the last failed rescue attempt ran: the sweeps retry a pending rescue
-- only >= 6 h after it, so a persistent cause gets time to clear.
ALTER TABLE clone_beacon_overflow ADD COLUMN rescue_last_attempt_at TEXT;

-- The sweeps' pending-rescue read (lib/clone-beacon-sweeps.ts
-- RESCUE_PENDING_SQL, pinned): partial, so it is an empty seek when nothing
-- is pending (the normal case).
CREATE INDEX IF NOT EXISTS idx_clone_beacon_overflow_rescue_pending
  ON clone_beacon_overflow(day)
  WHERE outcome = 'rescue_pending';
