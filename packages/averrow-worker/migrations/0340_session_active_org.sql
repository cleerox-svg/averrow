-- Tenant switching, option B (2026-11-30).
--
-- sessions.active_org_id: the org a refresh session last resolved to (login,
-- POST /api/auth/switch-org, or the refresh rotation). NULL = staff, no
-- membership, or several memberships with none chosen yet. Read by
-- POST /api/auth/refresh so a multi-org customer stays in the tenant they
-- picked (lib/active-org.ts resolveActiveOrg).
--
-- users.tenant_open_last: account preference — 1 = sign-in opens the most
-- recently used tenant (org_members.last_active_at) instead of the picker.
-- Written only by POST /api/auth/switch-org when `remember` is sent.
--
-- Both tables are core (not telemetry); additive only.
ALTER TABLE sessions ADD COLUMN active_org_id INTEGER;
ALTER TABLE users ADD COLUMN tenant_open_last INTEGER NOT NULL DEFAULT 0;
