// The tenant "open alerts" count — ONE definition shared by the tenant
// dashboard (handlers/tenantData.ts) and the /api/auth/me `organizations[]`
// tenant picker (handlers/auth.ts), so both count the same alerts. The picker
// reads it through cachedCount (120 s, `tenantOpenAlertsCountKey`), so it can
// lag the dashboard by up to that TTL. The tenant alert status PATCH / bulk
// handlers clear the ACTING org's cached count (`invalidateTenantOpenAlertsCount`;
// KV propagation may delay it slightly). Other orgs sharing a brand-wide
// (org_id NULL) alert, and other alert writers (ingest, ops triage), rely on
// the TTL.
//
// An alert is open for an org when its brand is one of the org's brands, its
// status is new / acknowledged / investigating, it is either brand-wide
// (org_id NULL) or that org's own, and — for `campaign_impacts_brand` — the
// org is entitled to campaign alerts (lib/campaign-alert-entitlement.ts).

import { invalidateCount } from "./cached-count";
import { campaignAlertVisibleForOrgSql } from "./campaign-alert-entitlement";
import type { Env } from "../types";

/** Alert statuses that count as open (still awaiting a decision). */
export const OPEN_ALERT_STATUSES = ["new", "acknowledged", "investigating"] as const;

/** SQL list literal of OPEN_ALERT_STATUSES: `('new', 'acknowledged', 'investigating')`. */
export const OPEN_ALERT_STATUSES_SQL = `(${OPEN_ALERT_STATUSES.map((s) => `'${s}'`).join(", ")})`;

/** Binds: (org_id, org_id). */
export const TENANT_OPEN_ALERTS_COUNT_SQL = `
    SELECT COUNT(*) AS cnt FROM alerts a
    JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
    WHERE a.status IN ${OPEN_ALERT_STATUSES_SQL}
      AND (a.org_id IS NULL OR a.org_id = ?)
      AND ${campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id")}
  `;

/** cachedCount TTL for the picker's per-org open-alert count. */
export const TENANT_OPEN_ALERTS_TTL_S = 120;

/** Count the open alerts of one org (one statement). */
export async function countTenantOpenAlerts(db: Pick<D1Database, "prepare">, orgId: number): Promise<number> {
  const row = await db.prepare(TENANT_OPEN_ALERTS_COUNT_SQL)
    .bind(orgId, orgId).first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

/** cachedCount key for one org's open-alert count. */
export function tenantOpenAlertsCountKey(orgId: number): string {
  return `count.alerts.open.org:${orgId}`;
}

/** Drop one org's cached open-alert count. Best-effort: never throws. */
export async function invalidateTenantOpenAlertsCount(env: Env, orgId: number): Promise<void> {
  await invalidateCount(env, tenantOpenAlertsCountKey(orgId));
}
