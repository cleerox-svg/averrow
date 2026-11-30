// The tenant "open alerts" count — ONE definition shared by the tenant
// dashboard (handlers/tenantData.ts) and the /api/auth/me `organizations[]`
// tenant picker (handlers/auth.ts), so the number on the picker card always
// matches the number on that tenant's dashboard.
//
// An alert is open for an org when its brand is one of the org's brands, its
// status is new / acknowledged / investigating, and it is either brand-wide
// (org_id NULL) or that org's own.

/** Binds: (org_id, org_id). */
export const TENANT_OPEN_ALERTS_COUNT_SQL = `
    SELECT COUNT(*) AS cnt FROM alerts a
    JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
    WHERE a.status IN ('new', 'acknowledged', 'investigating')
      AND (a.org_id IS NULL OR a.org_id = ?)
  `;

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
