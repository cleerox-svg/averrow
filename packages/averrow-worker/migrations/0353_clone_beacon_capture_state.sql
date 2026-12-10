-- Clone beacon: capture-state-driven re-alert + bounded re-check (follow-up
-- to 0351 / 0352; still no creation route, so no clone_beacons rows exist in
-- prod). Additive only: three ADD COLUMNs and two indexes on
-- clone_beacon_hosts. Core tables only (not telemetry), so no
-- migrations-telemetry/ mirror. 0352's realerted_at / realert_alert_id are
-- no longer written (left in place, never dropped).

-- The host's latest page capture (page_captures.id): normally its own
-- target-only capture (threat_id NULL), or the existing capture of the page a
-- deduped enqueue pointed at. Set at the first sighting and at every re-check.
-- When a capture showing a login form finalizes (lib/page-capture.ts
-- runPageCapture → lib/clone-beacon-alerts.ts) the host row is found by this id.
ALTER TABLE clone_beacon_hosts ADD COLUMN capture_id TEXT;

-- Last time a re-check capture was queued for the host (claimed host whose
-- alert the customer closed, still receiving clone hits). At most once per
-- host per 72 h and at most 10 per beacon per UTC day, both enforced inside
-- one UPDATE (CLONE_HOST_RECHECK_CLAIM_SQL).
ALTER TABLE clone_beacon_hosts ADD COLUMN last_recapture_at TEXT;

-- The capture whose login-form verdict was last acted on (staff note on the
-- open alert, or one new alert when the customer had closed it): acting is
-- at most once per capture, so a later capture can act again.
ALTER TABLE clone_beacon_hosts ADD COLUMN login_notified_capture_id TEXT;

-- Capture finalize → host rows: one seek, and only beacon-captured hosts are
-- in it.
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hosts_capture
  ON clone_beacon_hosts(capture_id) WHERE capture_id IS NOT NULL;

-- Per-beacon per-UTC-day re-check count (bounded range seek).
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hosts_beacon_recapture
  ON clone_beacon_hosts(beacon_id, last_recapture_at) WHERE last_recapture_at IS NOT NULL;
