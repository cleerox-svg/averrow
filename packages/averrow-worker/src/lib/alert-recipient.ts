// Org-scoped alert routing: the single "which user does an org-private alert
// go to" resolver. Used by the executive monitor (scanners/
// executive-monitor-batch.ts, re-exported there) and the operation_movement
// alerts (lib/operation-movement-alerts.ts).

import type { Env } from '../types';

/**
 * Route the alert STRICTLY inside the executive's OWN org.
 *
 * Exec-impersonation alerts embed the executive's full name (PII) in their
 * title/summary, so they must never reach an org that isn't the exec's.
 * Brand-scoped routing (monitored_brands, as the social scanner uses) is
 * WRONG here: a brand is many-to-many with orgs (org_brands
 * UNIQUE(org_id, brand_id)), and for org-enrolled brands monitored_brands
 * is stamped tenant_id='__internal__'/super_admin (migration 0203) — it has
 * no clean org correspondence at all. org_members is the authoritative
 * org↔user map, so we resolve the highest-privilege ACTIVE member of the
 * exec's org_id. The `org_id = ?` predicate guarantees the routed user
 * belongs to the exec's own org; an org with no active member yields null
 * → the caller drops the candidate rather than leaking cross-org.
 *
 * Note: org_members.user_id is declared INTEGER but stores TEXT user ids in
 * practice (SQLite type affinity — same as every other org_members read in
 * the codebase), so the returned id matches users.id / alerts.user_id.
 * Reads the primary DB directly; no replica lag on the routing decision.
 */
export async function resolveAlertUserForOrg(
  env: Env,
  orgId: number,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT user_id
       FROM org_members
      WHERE org_id = ? AND status = 'active'
      ORDER BY CASE role
                 WHEN 'owner'   THEN 0
                 WHEN 'admin'   THEN 1
                 WHEN 'analyst' THEN 2
                 ELSE 3
               END, user_id
      LIMIT 1`,
  )
    .bind(orgId)
    .first<{ user_id: string | null }>();
  return row?.user_id ?? null;
}
