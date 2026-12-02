-- 0344 — Official-app auto-fill review list (lib/app-store-official-autofill.ts).
--
-- POST /api/internal/app-store-official-autofill proposes app-store
-- listings as a brand's official apps. The strongest matches (an
-- established, strictly-matching, anchored developer with no impersonation
-- history for the brand, on a trusted brand) are merged into
-- brands.official_apps and recorded here as 'auto_filled'; everything else
-- that looks plausibly official is recorded as 'pending' for staff review
-- (GET/POST /api/admin/app-store/official-candidates*).
--
--   status   pending | approved | rejected | auto_filled
--   reason   why the candidate was auto-filled or held for review
--   evidence JSON: the signals the decision read
--
-- A re-run never overwrites a staff decision: inserts are ON CONFLICT DO
-- NOTHING, except that a still-'pending' row may be upgraded to
-- 'auto_filled'. Additive only. Core table (not telemetry), so no
-- migrations-telemetry mirror.

CREATE TABLE IF NOT EXISTS app_store_official_candidates (
  id             TEXT PRIMARY KEY,
  brand_id       TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  listing_id     TEXT,
  platform       TEXT NOT NULL,
  app_id         TEXT NOT NULL,
  bundle_id      TEXT,
  app_name       TEXT,
  developer_name TEXT,
  developer_id   TEXT,
  reason         TEXT NOT NULL,
  evidence       TEXT,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'approved', 'rejected', 'auto_filled')),
  decided_by     TEXT,
  decided_at     TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (brand_id, platform, app_id)
);

CREATE INDEX IF NOT EXISTS idx_app_store_official_candidates_status
  ON app_store_official_candidates (status, created_at);

-- The auto-fill's established-developer check reads each candidate
-- developer's oldest listing (same store, any brand) by release_date;
-- app_store_listings had no developer_id index.
CREATE INDEX IF NOT EXISTS idx_app_store_listings_developer_release
  ON app_store_listings (developer_id, store, release_date);
