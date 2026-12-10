-- Clone beacon: overflow reservoir + the re-check sweep index (follow-up to
-- 0351 / 0352 / 0353; still no creation route, so no clone_beacons rows exist
-- in prod). Additive only: two new tables and three indexes. Core tables
-- only (not telemetry), so no migrations-telemetry/ mirror.

-- Past the per-beacon daily new-host cap (20) a new clone host raises no
-- alert. So an attacker can't blind a beacon for the day by burning the cap
-- with forged Referers, every further new host of the day is offered to a
-- per-(beacon, UTC day) RESERVOIR SAMPLE (Algorithm R, K = 10 slots,
-- handlers/cloneBeaconHit.ts → lib/clone-beacon-sweeps.ts): the attacker
-- can't choose which hosts are kept. `seen` counts the hosts offered.
CREATE TABLE IF NOT EXISTS clone_beacon_overflow_seen (
  beacon_id TEXT NOT NULL,
  day       TEXT NOT NULL,
  seen      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (beacon_id, day)
);
CREATE INDEX IF NOT EXISTS idx_clone_beacon_overflow_seen_day ON clone_beacon_overflow_seen(day);

-- One row per reservoir slot. After the day ends, Navigator's overflow sweep
-- picks up to 5 slots per beacon-day at random and queues a target-only page
-- capture for each (capture_id / capture_queued_at; the rest get outcome
-- 'not_selected'). A capture that finalizes as live_login claims the host
-- (bypassing the daily cap) and raises the normal first-sighting alert
-- (lib/clone-beacon-alerts.ts); handled_capture_id makes that at most once
-- per capture. Retained 14 days.
CREATE TABLE IF NOT EXISTS clone_beacon_overflow (
  beacon_id          TEXT NOT NULL,
  day                TEXT NOT NULL,
  slot               INTEGER NOT NULL,
  org_id             INTEGER NOT NULL,
  brand_id           TEXT NOT NULL,
  host               TEXT NOT NULL,
  display_host       TEXT NOT NULL,
  sampled_at         TEXT NOT NULL,
  capture_id         TEXT,
  capture_queued_at  TEXT,
  handled_capture_id TEXT,
  outcome            TEXT,
  PRIMARY KEY (beacon_id, day, slot)
);
CREATE INDEX IF NOT EXISTS idx_clone_beacon_overflow_day ON clone_beacon_overflow(day);
-- Capture finalize → overflow slots: one seek, only queued slots are in it.
CREATE INDEX IF NOT EXISTS idx_clone_beacon_overflow_capture
  ON clone_beacon_overflow(capture_id) WHERE capture_id IS NOT NULL;

-- Re-check sweep (Navigator): claimed hosts with an alert, oldest re-check
-- first (NULL first in an ascending walk).
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hosts_recheck
  ON clone_beacon_hosts(last_recapture_at) WHERE alert_id IS NOT NULL;
