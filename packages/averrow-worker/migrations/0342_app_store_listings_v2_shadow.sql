-- App-store classifier v2 SHADOW columns (lib/app-store-classifier-v2.ts).
--
-- v2 is computed alongside v1 at ingest and by
-- POST /api/internal/app-store-classifier-v2/shadow-backfill, and written
-- ONLY to these columns. v1 (classification / severity / classified_by)
-- keeps driving alerts, triage and Sparrow until the owner promotes v2 from
-- GET /api/internal/app-store-classifier-v2/shadow-report.
--
--   classification_v2  suppressed | official | legitimate | unrelated |
--                      third_party | suspicious | impersonation
--   severity_v2        LOW | MEDIUM | HIGH | CRITICAL
--   rule_v2            stable rule code (S0, S1o, S1a … S3t)
--   evidence_v2        JSON object: the signals the rule read
--   classified_v2_at   datetime('now') of the last v2 computation
--
-- Additive only. app_store_listings is a core table (not telemetry), so no
-- migrations-telemetry mirror.

ALTER TABLE app_store_listings ADD COLUMN classification_v2 TEXT;
ALTER TABLE app_store_listings ADD COLUMN severity_v2 TEXT;
ALTER TABLE app_store_listings ADD COLUMN rule_v2 TEXT;
ALTER TABLE app_store_listings ADD COLUMN evidence_v2 TEXT;
ALTER TABLE app_store_listings ADD COLUMN classified_v2_at TEXT;
