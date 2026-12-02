-- 0343 — app_store_alert_cleanup_log: undo record for the app-store alert
-- cleanup tool (lib/app-store-alert-cleanup.ts,
-- POST /api/internal/app-store-classifier-v2/alert-cleanup).
--
-- Additive only: a new table. No existing table or column changes.
--
-- Every applied call stamps ONE run_at (ISO-8601 ms) and, in the same
-- db.batch as each alert write, records the row it changed here — the log
-- INSERT … SELECT and the UPDATE carry the same guard, so a row is logged
-- exactly when it was changed:
--   relink   — alerts.source_id: old_source_id (a listing id that no longer
--              exists) → new_source_id (the listing matched by details)
--   collapse — a duplicate open alert closed as 'resolved', 'auto: duplicate
--              of <kept_alert_id>'
--   retriage — an open alert dismissed as 'false_positive' with a short
--              customer-safe reason (refused until v2 is promoted,
--              APP_STORE_V2_PROMOTED)
-- old_status / old_resolved_at / old_resolution_notes / old_updated_at hold
-- what a status change overwrote; new_updated_at is the run's own stamp
-- (computed once per call, also written to resolved_at / updated_at).
-- `step=undo&run_at=…` restores them, only where the alert still holds
-- exactly what that run wrote (status, notes and updated_at = new_updated_at),
-- and stamps undone_at. Undo runs newest first when one alert was touched
-- twice.
-- No FK (alerts rows may be deleted; the log must not cascade).

CREATE TABLE IF NOT EXISTS app_store_alert_cleanup_log (
  run_at                TEXT NOT NULL,
  alert_id              TEXT NOT NULL,
  step                  TEXT NOT NULL CHECK (step IN ('relink', 'collapse', 'retriage')),
  old_source_id         TEXT,
  new_source_id         TEXT,
  old_status            TEXT,
  new_status            TEXT,
  old_resolved_at       TEXT,
  old_resolution_notes  TEXT,
  new_resolution_notes  TEXT,
  old_updated_at        TEXT,
  new_updated_at        TEXT,
  kept_alert_id         TEXT,
  undone_at             TEXT,
  PRIMARY KEY (run_at, alert_id)
);
