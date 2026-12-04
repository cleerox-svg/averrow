-- 0348_org_campaign_alerts_override.sql
--
-- Campaign alerts (`campaign_impacts_brand`) are an Enterprise feature
-- (owner decision 2026-12-04). A super_admin can turn them on for an org on
-- another plan with this per-org override:
--
--   NULL = follow the plan (enabled only when COALESCE(plan_id, plan) is
--          'enterprise')
--   1    = enabled regardless of plan
--
-- Read by lib/campaign-alert-entitlement.ts (the single definition) — the
-- Strategist fan-out (lib/alert-fanout.ts) and the tenant alert reads.
-- Written only by PATCH /api/admin/organizations/:orgId (super_admin).
--
-- Additive, nullable, no default, no backfill: every existing org keeps
-- following its plan.

ALTER TABLE organizations ADD COLUMN campaign_alerts_override INTEGER;
