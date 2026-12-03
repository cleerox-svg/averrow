-- 0347_alerts_operation_movement.sql
--
-- G27 (alert half): register the `operation_movement` alert type at the DB
-- level, so NEXUS can raise an org-private customer alert when the
-- infrastructure behind a customer's active threats moves to new hosting
-- (lib/operation-movement-alerts.ts, fed by the infra_movement pivot in
-- lib/cluster-infra-movement.ts).
--
-- Extends the `alerts.alert_type` CHECK constraint with one new key. No
-- other change: every previously-allowed alert_type stays allowed, and the
-- column set, column order, types, defaults, NOT NULLs and the severity
-- CHECK are preserved byte-for-byte.
--
-- SQLite can't ALTER a CHECK constraint in place, so this uses the same
-- temp-table-swap pattern as migrations 0121 / 0122 / 0192 / 0245.
--
-- Schema baseline for the recreate (every migration touching `alerts`):
--   * columns + CHECKs + defaults: migration 0245 (the last recreate)
--   * PLUS org_id INTEGER (0247) and staff_assigned_to / staff_assigned_at /
--     staff_notes TEXT (0275), added after 0245 by ADD COLUMN — carried in
--     the same position production has them (prod column order verified
--     2026-12-03: … assigned_to, assigned_at, org_id, staff_assigned_to,
--     staff_assigned_at, staff_notes).
--   * indexes (6, prod-verified 2026-12-03): the four from 0029 (carried
--     through every recreate), idx_alerts_org (0247, partial) and
--     idx_alerts_source (0271). No triggers, and no foreign keys in either
--     direction (brand_id / user_id are plain TEXT; no table REFERENCES
--     alerts).
--
-- Foreign-key checks are deferred for the swap so cascades from other
-- tables don't fire mid-recreation (matches 0121 / 0122 / 0192 / 0245).
-- ~27K rows in prod (2026-12-03): one INSERT … SELECT copy.

PRAGMA defer_foreign_keys = ON;

-- 1. Replacement table: identical to the live schema, with
--    `operation_movement` appended to the alert_type CHECK whitelist.
CREATE TABLE alerts_new (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  alert_type TEXT NOT NULL CHECK (alert_type IN (
    'social_impersonation',
    'phishing_detected',
    'email_grade_change',
    'lookalike_domain_active',
    'ct_certificate_issued',
    'threat_feed_match',
    'dark_web_mention',
    'app_store_impersonation',
    'geopolitical_threat',
    'bimi_removed',
    'dmarc_downgraded',
    'vmc_expiring',
    'typosquat_bimi',
    'takedown_resurrected',
    'campaign_impacts_brand',
    'threat_actor_targeting_brand',
    'executive_impersonation',
    'operation_movement',
    'unknown'
  )),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN (
    'critical', 'high', 'medium', 'low'
  )),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT,
  source_type TEXT,
  source_id TEXT,
  ai_assessment TEXT,
  ai_recommendations TEXT,
  status TEXT DEFAULT 'new',
  acknowledged_at TEXT,
  resolved_at TEXT,
  resolution_notes TEXT,
  email_sent INTEGER DEFAULT 0,
  webhook_sent INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  assigned_to TEXT,
  assigned_at TEXT,
  org_id INTEGER,
  staff_assigned_to TEXT,
  staff_assigned_at TEXT,
  staff_notes TEXT
);

-- 2. Copy every row, every column (explicit lists on both sides).
INSERT INTO alerts_new (
  id, brand_id, user_id, alert_type, severity,
  title, summary, details, source_type, source_id,
  ai_assessment, ai_recommendations, status,
  acknowledged_at, resolved_at, resolution_notes,
  email_sent, webhook_sent, created_at, updated_at,
  assigned_to, assigned_at, org_id,
  staff_assigned_to, staff_assigned_at, staff_notes
)
SELECT
  id, brand_id, user_id, alert_type,
  LOWER(severity) AS severity,
  title, summary, details, source_type, source_id,
  ai_assessment, ai_recommendations, status,
  acknowledged_at, resolved_at, resolution_notes,
  email_sent, webhook_sent, created_at, updated_at,
  assigned_to, assigned_at, org_id,
  staff_assigned_to, staff_assigned_at, staff_notes
FROM alerts;

-- 3. Swap.
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;

-- 4. Recreate all six indexes with their original definitions.
CREATE INDEX IF NOT EXISTS idx_alerts_user_status ON alerts(user_id, status);
CREATE INDEX IF NOT EXISTS idx_alerts_brand ON alerts(brand_id);
CREATE INDEX IF NOT EXISTS idx_alerts_severity ON alerts(severity) WHERE status = 'new';
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_org ON alerts(org_id) WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_alerts_source ON alerts(source_type, source_id);

PRAGMA defer_foreign_keys = OFF;
