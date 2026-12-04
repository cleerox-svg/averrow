// TODO: Refactor to use handler-utils (Phase 6 continuation)
// Averrow — Tenant Data Endpoints (org-scoped, data-isolated)

import { json } from "../lib/cors";
import { audit } from "../lib/audit";
import { emitOrgEvent } from "../lib/org-events";
import { cachedValue } from "../lib/cached-value";
import { scopeCacheSegment } from "../lib/scope-cache-key";
import { countTenantOpenAlerts, invalidateTenantOpenAlertsCount } from "../lib/tenant-open-alerts";
import { campaignAlertVisibleForOrgSql } from "../lib/campaign-alert-entitlement";
import type { Env, MonitoringConfigBody } from "../types";
import { verifyOrgAccess, canPerformHITL, isPlatformStaff, ORG_ROLE_HIERARCHY } from "../middleware/auth";
import type { AuthContext } from "../middleware/auth";
import { refuseReadOnlyGlobalWrite } from "../lib/tenant-staff-guard";
import { withDnsblVerdicts } from "../lib/dnsbl-verdict";
import { withGsbVerdict } from "../lib/web-risk-lookup";

// ─── Helpers ─────────────────────────────────────────────────
// canPerformHITL + ORG_ROLE_HIERARCHY are the shared org-role gates from
// middleware/auth.ts (consolidated in follow-up #36). isOrgAdmin stays local.

function isOrgAdmin(ctx: AuthContext): boolean {
  if (ctx.role === "super_admin") return true;
  return (ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0) >= 3;
}


/**
 * Notes starting "auto:" are reserved for automation: the official-app
 * auto-fill (lib/app-store-official-autofill.ts) and the app-store cleanup
 * read an `auto:` resolution note as "no human touched this alert", so a
 * customer note must never look like one.
 */
const AUTOMATION_NOTE_ERROR = 'Notes may not start with "auto:" (reserved for automated notes)';
function isAutomationNote(notes: unknown): boolean {
  return typeof notes === "string" && notes.trim().toLowerCase().startsWith("auto:");
}
/** Assignee label a customer sees while Averrow staff are handling an alert. */
export const AVERROW_SOC_LABEL = "Averrow SOC";

/** Label for a user id that no longer resolves to a users row. Never the raw
 *  id (it could be a deleted staff account), and never "Averrow SOC" (we
 *  can't tell it was staff). */
export const FORMER_USER_LABEL = "Former user";

/** Error a staff caller gets from the tenant alert WRITE routes. Staff triage
 *  from the ops console, where their claim/notes land in the staff-only
 *  columns — a tenant-route write would put a staff actor (and raw notes)
 *  into the customer's resolution_notes, audit log and webhooks. */
export const STAFF_TENANT_ALERT_WRITE_ERROR = "Staff must triage alerts from the Averrow console";

/** Max ids per tenant `IN (...)` statement — D1 allows at most 100 bound
 *  parameters, and the bulk UPDATE adds up to 7 more (matches the ops
 *  MAX_BULK_ALERTS convention in handlers/alerts.ts). */
const TENANT_BULK_MAX_IDS = 90;

/** A user as a CUSTOMER may see them: staff are always "Averrow SOC". */
export interface TenantUserLabel {
  name: string | null;
  isStaff: boolean;
}

/**
 * Resolve user ids to customer-facing labels. Platform staff (by their
 * STORED users.role — covers the lead-conversion placeholder super_admin who
 * holds an active org_members row) are labelled AVERROW_SOC_LABEL and never
 * named. Unknown ids are absent from the map.
 */
export async function resolveTenantUserLabels(
  env: Env,
  ids: Array<string | null | undefined>,
): Promise<Record<string, TenantUserLabel>> {
  const unique = [...new Set(ids.filter((x): x is string => typeof x === "string" && x.length > 0))];
  const out: Record<string, TenantUserLabel> = {};
  if (unique.length === 0) return out;
  // D1 caps a statement at 100 bound parameters — look ids up in ≤90 slices.
  const slices: string[][] = [];
  for (let i = 0; i < unique.length; i += TENANT_BULK_MAX_IDS) {
    slices.push(unique.slice(i, i + TENANT_BULK_MAX_IDS));
  }
  const results = await Promise.all(slices.map((slice) =>
    env.DB.prepare(
      `SELECT id, role, COALESCE(display_name, name, email) AS name FROM users WHERE id IN (${slice.map(() => "?").join(",")})`,
    ).bind(...slice).all<{ id: string; role: string | null; name: string | null }>(),
  ));
  for (const rows of results) {
    for (const u of rows.results ?? []) {
      const isStaff = isPlatformStaff(u.role);
      out[u.id] = { name: isStaff ? AVERROW_SOC_LABEL : (u.name ?? null), isStaff };
    }
  }
  return out;
}

/**
 * Customer-facing view of an alert row (owner decision 2026-10-04: staff
 * actions are visible to customers, branded as Averrow).
 *
 * The tenant reads use `SELECT a.*`, which includes the staff-only columns
 * (staff_assigned_to, staff_assigned_at, staff_notes — migration 0275).
 * Every `staff_*` key is stripped here (a prefix strip, so a future staff
 * column can't leak either) and replaced by:
 *   - handled_by_averrow: true while a staff member holds the alert — via
 *     staff_assigned_to, or (legacy / pre-0275) a staff user in assigned_to
 *   - assigned_to_name:   the customer's own assignee's name; "Averrow SOC"
 *     when that assignee is staff, or when the customer has no assignee and
 *     staff hold it. A staff member is never named.
 *   - assigned_to:        the customer's own assignee id; nulled when it is
 *     a staff user so no staff identifier reaches the customer. Also nulled
 *     (name FORMER_USER_LABEL) when it no longer resolves to a users row —
 *     an unresolvable id is never echoed raw.
 *   - user_id is dropped: it is the routed recipient (legacy brand-wide
 *     campaign alerts were routed to another org's member or the
 *     lead-conversion placeholder super_admin) or the staff user who ran a social scan
 *     (handlers/socialMonitor.ts), never a customer-meaningful field.
 */
export function toTenantAlertView(
  row: Record<string, unknown>,
  ownAssignee: TenantUserLabel | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!k.startsWith("staff_")) out[k] = v;
  }
  delete out.user_id;
  const ownIsStaff = !!row.assigned_to && ownAssignee?.isStaff === true;
  const handledByAverrow =
    (typeof row.staff_assigned_to === "string" && row.staff_assigned_to.length > 0) || ownIsStaff;
  out.handled_by_averrow = handledByAverrow;
  if (ownIsStaff) {
    out.assigned_to = null;
    out.assigned_to_name = AVERROW_SOC_LABEL;
  } else if (row.assigned_to && !ownAssignee) {
    out.assigned_to = null;
    out.assigned_to_name = FORMER_USER_LABEL;
  } else {
    out.assigned_to_name = row.assigned_to
      ? (ownAssignee?.name ?? null)
      : (handledByAverrow ? AVERROW_SOC_LABEL : null);
  }
  return out;
}

// ─── GET /api/orgs/:orgId/dashboard ──────────────────────────

/**
 * KV TTL of the tenant dashboard payload. The dashboard is the tenant app's
 * first paint; 60s keeps its counts close to live while a reload, a second
 * tab or a teammate on the same org reads KV instead of re-running five
 * queries (incl. a 7-day threats GROUP BY).
 */
export const TENANT_DASHBOARD_TTL_S = 60;

/**
 * Cache key for an org's dashboard. The payload depends only on the org
 * (every query is org_brands-scoped; no field varies by caller or role), so
 * the key is the route org plus scopeCacheSegment over the org's CURRENT
 * brand set (read from org_brands, not the caller's JWT scope — a staff
 * caller's scope is null/"global", and a client's embedded scope can lag).
 * Adding or removing a brand changes the digest, so the next load misses
 * instead of serving the old brand set for the rest of the TTL.
 */
export async function tenantDashboardCacheKey(orgId: string, brandIds: string[]): Promise<string> {
  const segment = await scopeCacheSegment({ org_id: Number(orgId), brand_ids: brandIds });
  return `tenant_dashboard:v1:${orgId}:${segment}`;
}

/**
 * Per-brand active social-profile counts, restricted to the org's brands
 * BEFORE grouping (`brand_id IN (org's brands)` seeks idx_social_profiles_brand
 * per brand). The former two subqueries grouped the WHOLE social_profiles
 * table — every brand on the platform — on each dashboard load, then joined
 * the org's handful of brands against that. `+status` keeps the planner off
 * idx_social_profiles_status (status='active' is most of the table), which
 * it otherwise prefers over the brand_id seek (plan pinned in
 * test/tenant-dashboard-cache.test.ts).
 */
export const TENANT_DASHBOARD_BRANDS_SQL = `
      SELECT b.id, b.name, b.canonical_domain, b.sector, b.threat_count,
             b.exposure_score, b.email_security_grade, b.social_risk_score,
             b.last_social_scan, b.last_threat_seen, ob.is_primary,
             b.active_threat_count AS active_threats,
             COALESCE(sp.cnt, 0) AS social_profiles_count,
             COALESCE(sp.imp_cnt, 0) AS impersonation_count
      FROM org_brands ob
      JOIN brands b ON b.id = ob.brand_id
      LEFT JOIN (
        SELECT brand_id,
               COUNT(*) AS cnt,
               SUM(CASE WHEN classification = 'impersonation' THEN 1 ELSE 0 END) AS imp_cnt
        FROM social_profiles
        WHERE +status = 'active'
          AND brand_id IN (SELECT brand_id FROM org_brands WHERE org_id = ?)
        GROUP BY brand_id
      ) sp ON sp.brand_id = b.id
      WHERE ob.org_id = ?
      ORDER BY b.threat_count DESC
      LIMIT 200
    `;

export async function handleTenantDashboard(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    // One indexed read (idx_ob_org) for the cache key's brand-set digest.
    const orgBrands = await env.DB.prepare(
      "SELECT brand_id FROM org_brands WHERE org_id = ?",
    ).bind(orgId).all<{ brand_id: string }>();
    const cacheKey = await tenantDashboardCacheKey(orgId, (orgBrands.results ?? []).map((r) => r.brand_id));

    const data = await cachedValue(env, cacheKey, TENANT_DASHBOARD_TTL_S, () => computeTenantDashboard(env, orgId));
    return json({ success: true, data }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

async function computeTenantDashboard(env: Env, orgId: string) {
  // Brands with rich data
  const brandsResult = await env.DB.prepare(TENANT_DASHBOARD_BRANDS_SQL).bind(orgId, orgId).all();

  const brands = brandsResult.results || [];

  // Aggregate stats
  let totalActiveThreats = 0;
  let totalSocialProfiles = 0;
  let totalImpersonation = 0;
  let exposureSum = 0;
  let exposureCount = 0;

  for (const b of brands as Array<Record<string, unknown>>) {
    totalActiveThreats += Number(b.active_threats) || 0;
    totalSocialProfiles += Number(b.social_profiles_count) || 0;
    totalImpersonation += Number(b.impersonation_count) || 0;
    if (b.exposure_score != null) {
      exposureSum += Number(b.exposure_score);
      exposureCount++;
    }
  }

  // Open alerts count — the shared definition (lib/tenant-open-alerts.ts),
  // also behind the /api/auth/me tenant picker's `open_alerts`.
  const openAlertCount = await countTenantOpenAlerts(env.DB, Number(orgId));

  // Recent alerts (top 5) — diversified across alert_type so one noisy
  // category (e.g. campaign_impacts_brand) can't crowd out the rest.
  // Take the 2 most recent of each type, then pick top 5 by severity + recency.
  const recentAlertsResult = await env.DB.prepare(`
    WITH ranked AS (
      SELECT a.id, a.title, a.severity, a.alert_type, a.status, a.created_at,
             b.name AS brand_name,
             ROW_NUMBER() OVER (PARTITION BY a.alert_type ORDER BY a.created_at DESC) AS type_rank
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      JOIN brands b ON b.id = a.brand_id
      WHERE a.status IN ('new', 'acknowledged', 'investigating')
        AND (a.org_id IS NULL OR a.org_id = ?)
        AND ${campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id")}
    )
    SELECT id, title, severity, alert_type, status, created_at, brand_name
    FROM ranked
    WHERE type_rank <= 2
    ORDER BY
      CASE LOWER(severity) WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
      created_at DESC
    LIMIT 5
  `).bind(orgId, Number(orgId)).all();

  // 7-day threat trend
  const trendResult = await env.DB.prepare(`
    SELECT date(t.created_at) AS date, COUNT(*) AS count
    FROM threats t
    JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
    WHERE t.created_at >= datetime('now', '-7 days')
    GROUP BY date(t.created_at)
    ORDER BY date ASC
  `).bind(orgId).all();

  return {
    total_brands: brands.length,
    total_active_threats: totalActiveThreats,
    total_alerts_open: openAlertCount,
    total_social_profiles: totalSocialProfiles,
    total_impersonation_alerts: totalImpersonation,
    avg_exposure_score: exposureCount > 0 ? Math.round(exposureSum / exposureCount) : null,
    brands,
    recent_alerts: recentAlertsResult.results || [],
    threat_trend: trendResult.results || [],
  };
}

// ─── GET /api/orgs/:orgId/alerts ─────────────────────────────

export async function handleTenantAlerts(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const severity = url.searchParams.get("severity");
    const brandId = url.searchParams.get("brand_id");
    const alertType = url.searchParams.get("alert_type");
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 100);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

    // Build dynamic WHERE clause. The org-private predicate is added up
    // front so it applies to all three queries below (list, count,
    // severity breakdown) that share this clause: brand-wide alerts
    // (org_id NULL) stay visible to every co-monitoring org, but
    // org-private ones (exec-impersonation) only to their owning org.
    // Campaign alerts (`campaign_impacts_brand`) only for an org entitled to
    // them (Enterprise or the super_admin override — lib/campaign-alert-
    // entitlement.ts); correlated on ob.org_id, so no extra bind.
    const conditions: string[] = [
      "1=1",
      "(a.org_id IS NULL OR a.org_id = ?)",
      campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id"),
    ];
    const bindings: unknown[] = [orgId, Number(orgId)];

    if (status) { conditions.push("a.status = ?"); bindings.push(status); }
    if (severity) { conditions.push("a.severity = ?"); bindings.push(severity); }
    if (brandId) { conditions.push("a.brand_id = ?"); bindings.push(brandId); }
    if (alertType) { conditions.push("a.alert_type = ?"); bindings.push(alertType); }

    const whereClause = conditions.join(" AND ");

    // Get filtered alerts
    const alertsResult = await env.DB.prepare(`
      SELECT a.*, b.name AS brand_name, b.canonical_domain AS brand_domain
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      JOIN brands b ON b.id = a.brand_id
      WHERE ${whereClause}
      ORDER BY
        CASE LOWER(a.severity) WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
        a.created_at DESC
      LIMIT ? OFFSET ?
    `).bind(...bindings, limit, offset).all();

    // Total count for pagination
    const countResult = await env.DB.prepare(`
      SELECT COUNT(*) AS total
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      WHERE ${whereClause}
    `).bind(...bindings).first<{ total: number }>();

    // Severity breakdown for filter bar
    const severityBreakdown = await env.DB.prepare(`
      SELECT a.severity, COUNT(*) AS count
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      WHERE ${whereClause}
      GROUP BY a.severity
    `).bind(...bindings).all();

    // Resolve assignee display names (cheap second query) so the queue can
    // show ownership without the client holding a member directory.
    const rawAlerts = (alertsResult.results || []) as Array<Record<string, unknown>>;
    const labels = await resolveTenantUserLabels(env, rawAlerts.map((a) => a.assigned_to as string | null));
    // toTenantAlertView strips the staff-only columns (staff_*) and labels
    // staff-handled alerts "Averrow SOC" — staff are never named here.
    const data = rawAlerts.map((a) =>
      toTenantAlertView(a, a.assigned_to ? (labels[a.assigned_to as string] ?? null) : null),
    );

    return json({
      success: true,
      data,
      total: countResult?.total ?? 0,
      severity_breakdown: severityBreakdown.results || [],
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/alerts/:alertId ────────────────────
//
// Single-signal detail for the Intelligence Card
// (TENANT_ANALYST_UX_RESEARCH_2026-06 §5.3). Same columns + brand JOIN
// as the list, plus assignee-name resolution, scoped to the org's
// owned brands via org_brands. Deep-linkable so the card survives a
// hard refresh / direct nav without the list in cache.
export async function handleTenantAlertDetail(
  request: Request,
  env: Env,
  orgId: string,
  alertId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    const alert = await env.DB.prepare(`
      SELECT a.*, b.name AS brand_name, b.canonical_domain AS brand_domain
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      JOIN brands b ON b.id = a.brand_id
      WHERE a.id = ?
        AND (a.org_id IS NULL OR a.org_id = ?)
        AND ${campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id")}
    `).bind(orgId, alertId, Number(orgId)).first<Record<string, unknown>>();

    if (!alert) {
      return json({ success: false, error: "Signal not found" }, 404, origin);
    }

    const assignee = typeof alert.assigned_to === "string" ? alert.assigned_to : null;
    const labels = await resolveTenantUserLabels(env, [assignee]);

    return json({
      success: true,
      data: toTenantAlertView(alert, assignee ? (labels[assignee] ?? null) : null),
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/audit-log ──────────────────────────
//
// Tenant-facing who/what/when of automation + human actions on the org
// (TENANT_ANALYST_UX_RESEARCH_2026-06 §5.5 — trust/defensibility). Audit
// rows live in the separate AUDIT_DB and have no org_id column; org-scoped
// actions stash org_id inside the details JSON, so we filter on
// json_extract(details,'$.org_id'). Actor display names are resolved from
// the main DB. ip_address / user_agent are intentionally NOT exposed.
export async function handleTenantAuditLog(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);
  if (!canPerformHITL(ctx)) {
    return json({ success: false, error: "Requires org role: analyst or higher" }, 403, origin);
  }

  try {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 100);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

    const rows = await env.AUDIT_DB.prepare(`
      SELECT id, timestamp, user_id, action, resource_type, resource_id, details, outcome
      FROM audit_log
      WHERE json_extract(details, '$.org_id') = ?
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `).bind(orgId, limit, offset).all<{
      id: string; timestamp: string; user_id: string | null;
      action: string; resource_type: string | null; resource_id: string | null;
      details: string | null; outcome: string;
    }>();

    const countRow = await env.AUDIT_DB.prepare(`
      SELECT COUNT(*) AS total FROM audit_log WHERE json_extract(details, '$.org_id') = ?
    `).bind(orgId).first<{ total: number }>();

    const entries = rows.results ?? [];

    // Resolve actor display names from the main DB (cross-DB, so a second
    // query). Platform-staff actors are shown as "Averrow SOC", never named;
    // actors whose users row is gone show FORMER_USER_LABEL, never the raw id.
    // For both, free-text notes are dropped from details (staff notes are
    // internal — defense in depth for rows written before tenant alert writes
    // refused staff callers; an unknown actor may have been staff). User ids
    // INSIDE details (assigned_to, staff_assigned_to, *_user_id) are masked
    // on every row, whoever the actor: see maskAuditDetails.
    const parsedDetails = entries.map((e) => parseAuditDetails(e.details));
    const detailUserIds = parsedDetails.flatMap((d) => (d ? auditDetailUserIds(d) : []));
    const labels = await resolveTenantUserLabels(env, [...entries.map((e) => e.user_id), ...detailUserIds]);

    const data = entries.map((e, i) => {
      const label = e.user_id ? labels[e.user_id] : undefined;
      const untrustedActor = !!e.user_id && (!label || label.isStaff);
      return {
        id: e.id,
        timestamp: e.timestamp,
        actor: e.user_id ? (label?.name ?? FORMER_USER_LABEL) : null,
        action: e.action,
        resource_type: e.resource_type,
        outcome: e.outcome,
        details: maskAuditDetails(e.details, parsedDetails[i] ?? null, labels, untrustedActor),
      };
    });

    return json({ success: true, data, total: countRow?.total ?? 0 }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

/** Audit-details keys whose value is a user id (assigned_to,
 *  staff_assigned_to, user_id, new_owner_user_id, ...). */
const AUDIT_USER_ID_KEY = /(^|_)(user_id|assigned_to)$/;

/** Parse an audit details string to a plain object; null when absent or not
 *  a JSON object. */
function parseAuditDetails(details: string | null): Record<string, unknown> | null {
  if (!details) return null;
  try {
    const parsed: unknown = JSON.parse(details);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function auditDetailUserIds(obj: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (AUDIT_USER_ID_KEY.test(k) && typeof v === "string" && v.length > 0) ids.push(v);
  }
  return ids;
}

/**
 * Customer-facing audit details.
 *  - Every user-id-valued key is masked on every row: a staff id becomes
 *    null + `<key>_name: "Averrow SOC"`, an id with no users row becomes
 *    null + `<key>_name: FORMER_USER_LABEL`. A customer member's id passes.
 *  - When the actor is staff or unknown (`untrustedActor`), free-text notes
 *    are dropped.
 *  - A non-empty details string that isn't a JSON object is withheld
 *    entirely (it can't be inspected for either rule).
 */
function maskAuditDetails(
  raw: string | null,
  parsed: Record<string, unknown> | null,
  labels: Record<string, TenantUserLabel>,
  untrustedActor: boolean,
): string | null {
  if (!raw) return raw;
  if (!parsed) return null;
  const obj = { ...parsed };
  for (const [k, v] of Object.entries(parsed)) {
    if (!AUDIT_USER_ID_KEY.test(k) || typeof v !== "string" || v.length === 0) continue;
    const label = labels[v];
    if (label && !label.isStaff) continue;
    obj[k] = null;
    obj[`${k}_name`] = label ? AVERROW_SOC_LABEL : FORMER_USER_LABEL;
  }
  if (untrustedActor) {
    delete obj.notes;
    delete obj.resolution_notes;
    delete obj.staff_notes;
  }
  return JSON.stringify(obj);
}

// ─── GET /api/orgs/:orgId/threats ────────────────────────────
//
// Org-wide threat browser. Lists individual threat records across
// every brand the org owns (joined through org_brands), with optional
// brand / status / severity / type filters, free-text domain search,
// pagination, and faceted breakdowns. Modeled on handleTenantAlerts.
//
// This is the surface that finally exposes the production threats-table
// volume to tenant users: the dashboard's per-brand counts now have a
// records view to drill into. Defaults to status='active'.

export async function handleTenantOrgThreats(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const severity = url.searchParams.get("severity");
    const threatType = url.searchParams.get("threat_type") ?? url.searchParams.get("type");
    const brandId = url.searchParams.get("brand_id");
    const country = url.searchParams.get("country");
    const q = url.searchParams.get("q");
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 100);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

    // Whitelisted server-side sort (column key -> SQL expression). Severity
    // ranks critical highest so dir=desc puts critical first.
    const SORT_COLUMNS: Record<string, string> = {
      severity:   "CASE t.severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END",
      last_seen:  "t.last_seen", first_seen: "t.first_seen", brand: "b.name",
      type: "t.threat_type", status: "t.status", confidence: "t.confidence_score",
      target: "t.malicious_domain", source: "t.source_feed", country: "t.country_code",
    };
    const sortParam = url.searchParams.get("sort") ?? "severity";
    const dir = (url.searchParams.get("dir") ?? "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const sortCol = SORT_COLUMNS[sortParam] ?? SORT_COLUMNS.severity;

    // org_id is bindings[0] — consumed by the org_brands JOIN in every query.
    const conditions: string[] = ["1=1"];
    const bindings: unknown[] = [orgId];

    // Default to active threats; status=all opts into every status.
    if (status && status !== "all") {
      conditions.push("t.status = ?");
      bindings.push(status);
    } else if (!status) {
      conditions.push("t.status = ?");
      bindings.push("active");
    }
    if (severity)   { conditions.push("t.severity = ?");        bindings.push(severity); }
    if (threatType) { conditions.push("t.threat_type = ?");     bindings.push(threatType); }
    if (brandId)    { conditions.push("t.target_brand_id = ?"); bindings.push(brandId); }
    if (country)    { conditions.push("t.country_code = ?");    bindings.push(country); }
    if (q)          { conditions.push("(t.malicious_domain LIKE ? OR t.malicious_url LIKE ? OR t.ip_address LIKE ?)"); bindings.push(`%${q}%`, `%${q}%`, `%${q}%`); }

    const whereClause = conditions.join(" AND ");

    const compute = async () => {
      // Rows page — curated evidence/infra/correlation columns so the
      // shared table's detail drawer can answer "why this verdict".
      const threatsResult = await env.DB.prepare(`
        SELECT t.id, t.threat_type, t.malicious_domain, t.malicious_url,
               t.target_brand_id, t.source_feed, t.severity, t.status,
               t.confidence_score, t.country_code, t.ip_address,
               t.asn, t.registrar, t.registration_date,
               t.campaign_id, t.cluster_id, t.saas_technique_id,
               t.vt_checked, t.vt_malicious, t.vt_reputation,
               (t.gsb_checked = 1) AS gsb_checked, t.gsb_flagged, t.gsb_threat_type,
               t.surbl_checked, t.surbl_listed,
               t.greynoise_checked, t.greynoise_classification,
               t.seclookup_checked, t.seclookup_risk_score,
               t.abuseipdb_checked, t.abuseipdb_score, t.abuseipdb_reports,
               t.first_seen, t.last_seen,
               hp.name AS hosting_provider, st.name AS saas_technique_name,
               b.name AS brand_name, b.canonical_domain AS brand_domain
        FROM threats t
        JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
        JOIN brands b ON b.id = t.target_brand_id
        LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
        LEFT JOIN saas_techniques st ON st.id = t.saas_technique_id
        WHERE ${whereClause}
        ORDER BY ${sortCol} ${dir}, t.last_seen DESC
        LIMIT ? OFFSET ?
      `).bind(...bindings, limit, offset).all();

      const countResult = await env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM threats t
        JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
        WHERE ${whereClause}
      `).bind(...bindings).first<{ total: number }>();

      const severityBreakdown = await env.DB.prepare(`
        SELECT t.severity, COUNT(*) AS count
        FROM threats t
        JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
        WHERE ${whereClause}
        GROUP BY t.severity
      `).bind(...bindings).all();

      const typeBreakdown = await env.DB.prepare(`
        SELECT t.threat_type, COUNT(*) AS count
        FROM threats t
        JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
        WHERE ${whereClause}
        GROUP BY t.threat_type
      `).bind(...bindings).all();

      return {
        // SURBL "not listed" is not evidence (lib/dnsbl-verdict.ts).
        data: (threatsResult.results || []).map(withDnsblVerdicts),
        total: countResult?.total ?? 0,
        severity_breakdown: severityBreakdown.results || [],
        type_breakdown: typeBreakdown.results || [],
      };
    };

    // Cache only the default shape (no filters, page 1, default sort).
    const isDefaultPage =
      !status && !severity && !threatType && !brandId && !country && !q &&
      offset === 0 && limit === 50 && sortParam === "severity" && dir === "DESC";
    const result = isDefaultPage
      ? await cachedValue(env, `tenant.threats.${orgId}`, 90, compute)
      : await compute();

    return json({
      success: true,
      data: result.data,
      total: result.total,
      severity_breakdown: result.severity_breakdown,
      type_breakdown: result.type_breakdown,
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/threats/:threatId ──────────────────
//
// Single threat record — the enrichment/infrastructure backing for a
// threat-sourced signal's Intelligence Card (DNS/WHOIS/certs +
// reputation evidence). Same curated columns as the list, org-scoped
// through org_brands. The Card calls this only when an alert carries
// source_type='threat'.
export async function handleTenantThreatDetail(
  request: Request,
  env: Env,
  orgId: string,
  threatId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    const threat = await env.DB.prepare(`
      SELECT t.id, t.threat_type, t.malicious_domain, t.malicious_url,
             t.target_brand_id, t.source_feed, t.severity, t.status,
             t.confidence_score, t.country_code, t.ip_address,
             t.asn, t.registrar, t.registration_date,
             t.campaign_id, t.cluster_id, t.saas_technique_id,
             t.vt_checked, t.vt_malicious, t.vt_reputation,
             (t.gsb_checked = 1) AS gsb_checked, t.gsb_flagged, t.gsb_threat_type,
             t.surbl_checked, t.surbl_listed,
             t.greynoise_checked, t.greynoise_classification,
             t.seclookup_checked, t.seclookup_risk_score,
             t.abuseipdb_checked, t.abuseipdb_score, t.abuseipdb_reports,
             t.first_seen, t.last_seen,
             hp.name AS hosting_provider, st.name AS saas_technique_name,
             b.name AS brand_name, b.canonical_domain AS brand_domain
      FROM threats t
      JOIN org_brands ob ON ob.brand_id = t.target_brand_id AND ob.org_id = ?
      JOIN brands b ON b.id = t.target_brand_id
      LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
      LEFT JOIN saas_techniques st ON st.id = t.saas_technique_id
      WHERE t.id = ?
    `).bind(orgId, threatId).first<Record<string, unknown>>();

    if (!threat) {
      return json({ success: false, error: "Threat not found" }, 404, origin);
    }

    return json({ success: true, data: withDnsblVerdicts(threat) }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

/**
 * A customer may assign an alert only to an active member of their org who
 * is NOT Averrow staff. The staff check reads the stored users.role, so it
 * also rejects the lead-conversion placeholder super_admin (an active org
 * `owner` row with provisioned_by='lead_conversion') — staff hold alerts via
 * the ops console's staff_assigned_to, never the customer's assigned_to.
 * Returns an error message, or null when the assignee is valid.
 */
export async function validateTenantAssignee(env: Env, orgId: string, userId: string): Promise<string | null> {
  const member = await env.DB.prepare(
    `SELECT u.role AS role
       FROM org_members om
       JOIN users u ON u.id = om.user_id
      WHERE om.org_id = ? AND om.user_id = ? AND om.status = 'active'`,
  ).bind(orgId, userId).first<{ role: string | null }>();
  if (!member) return "Assignee must be an active member of this organization";
  if (isPlatformStaff(member.role)) return "Cannot assign to Averrow staff";
  return null;
}

// ─── PATCH /api/orgs/:orgId/alerts/:alertId ──────────────────

export async function handleTenantUpdateAlert(
  request: Request,
  env: Env,
  orgId: string,
  alertId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  // Staff never write through the tenant route (owner decision 2026-10-04):
  // their status/notes/claim go through the ops console's staff-only columns.
  if (isPlatformStaff(ctx.role)) {
    return json({ success: false, error: STAFF_TENANT_ALERT_WRITE_ERROR }, 403, origin);
  }

  // Require analyst+ org role for HITL actions
  if (!canPerformHITL(ctx)) {
    return json({ success: false, error: "Requires org role: analyst or higher" }, 403, origin);
  }

  try {
    const body = await request.json() as { status?: string; notes?: string; assigned_to?: string | null };
    if (isAutomationNote(body.notes)) {
      return json({ success: false, error: AUTOMATION_NOTE_ERROR }, 400, origin);
    }
    const hasStatus = typeof body.status === "string";
    const hasAssignee = Object.prototype.hasOwnProperty.call(body, "assigned_to");

    if (!hasStatus && !hasAssignee) {
      return json({ success: false, error: "Provide a status and/or an assignee" }, 400, origin);
    }

    const validStatuses = ["acknowledged", "investigating", "resolved", "false_positive"];
    if (hasStatus && !validStatuses.includes(body.status as string)) {
      return json({ success: false, error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, 400, origin);
    }

    // Verify alert belongs to an org brand AND (if org-private) to THIS org
    // — org B must not ack/resolve/assign org A's exec-impersonation alert.
    const alert = await env.DB.prepare(`
      SELECT a.id, a.status AS current_status
      FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      WHERE a.id = ?
        AND (a.org_id IS NULL OR a.org_id = ?)
        AND ${campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id")}
    `).bind(orgId, alertId, Number(orgId)).first<{ id: string; current_status: string }>();

    if (!alert) {
      return json({ success: false, error: "Alert not found or not accessible" }, 404, origin);
    }

    // Validate the assignee (when assigning to a user, not unassigning) — must
    // be an active, non-staff member of this org.
    if (hasAssignee && body.assigned_to != null) {
      const assigneeErr = await validateTenantAssignee(env, orgId, body.assigned_to);
      if (assigneeErr) return json({ success: false, error: assigneeErr }, 400, origin);
    }

    // Update alert
    const now = new Date().toISOString();
    const updates: string[] = ["updated_at = ?"];
    const updateBindings: unknown[] = [now];

    if (hasStatus) {
      updates.push("status = ?");
      updateBindings.push(body.status);
      if (body.status === "acknowledged") {
        updates.push("acknowledged_at = ?");
        updateBindings.push(now);
      } else if (body.status === "resolved" || body.status === "false_positive") {
        updates.push("resolved_at = ?");
        updateBindings.push(now);
        if (body.notes) {
          updates.push("resolution_notes = ?");
          updateBindings.push(body.notes);
        }
      }
    }

    if (hasAssignee) {
      updates.push("assigned_to = ?");
      updateBindings.push(body.assigned_to ?? null);
      updates.push("assigned_at = ?");
      updateBindings.push(body.assigned_to ? now : null);
    }

    await env.DB.prepare(`
      UPDATE alerts SET ${updates.join(", ")} WHERE id = ?
    `).bind(...updateBindings, alertId).run();
    // The /me tenant picker's open-alert count for this org (best-effort).
    if (hasStatus) await invalidateTenantOpenAlertsCount(env, Number(orgId));

    // Audit trail
    await audit(env, {
      action: "tenant_alert_update",
      userId: ctx.userId,
      resourceType: "alert",
      resourceId: alertId,
      details: {
        org_id: orgId,
        org_role: ctx.orgRole,
        previous_status: alert.current_status,
        new_status: hasStatus ? body.status : null,
        notes: body.notes ?? null,
        assigned_to: hasAssignee ? (body.assigned_to ?? null) : undefined,
      },
      outcome: "success",
      request,
    });

    // Fire webhook only when the status actually changed.
    if (hasStatus) {
      emitOrgEvent(env, Number(orgId), "alert.status_changed", {
        alert_id: alertId,
        previous_status: alert.current_status,
        new_status: body.status,
        updated_by: ctx.userId,
        notes: body.notes ?? null,
      }).catch(() => {});
    }

    const message = hasStatus
      ? `Alert ${body.status}`
      : (body.assigned_to ? "Alert assigned" : "Alert unassigned");
    return json({ success: true, message }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── POST /api/orgs/:orgId/alerts/bulk ───────────────────────
//
// Bulk triage: apply a status transition and/or an assignee to many signals
// in one request (TENANT_ANALYST_UX_RESEARCH_2026-06 #12). Analyst+. Only
// alerts that belong to the org's brands are touched; the rest are silently
// skipped. One UPDATE, one audit row.
export async function handleTenantBulkUpdateAlerts(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);
  // Same staff refusal as the single-alert PATCH above.
  if (isPlatformStaff(ctx.role)) {
    return json({ success: false, error: STAFF_TENANT_ALERT_WRITE_ERROR }, 403, origin);
  }
  if (!canPerformHITL(ctx)) {
    return json({ success: false, error: "Requires org role: analyst or higher" }, 403, origin);
  }

  try {
    const body = await request.json() as { alert_ids?: unknown; status?: string; notes?: string; assigned_to?: string | null };
    const ids = Array.isArray(body.alert_ids)
      ? [...new Set(body.alert_ids.filter((x): x is string => typeof x === "string" && x.length > 0))]
      : [];
    if (ids.length === 0) return json({ success: false, error: "alert_ids required" }, 400, origin);
    if (isAutomationNote(body.notes)) {
      return json({ success: false, error: AUTOMATION_NOTE_ERROR }, 400, origin);
    }
    // D1 100-bind limit: SELECT binds 2 + ids, UPDATE up to 7 + ids.
    if (ids.length > TENANT_BULK_MAX_IDS) {
      return json({ success: false, error: `Too many alerts (max ${TENANT_BULK_MAX_IDS} per call)` }, 400, origin);
    }

    const hasStatus = typeof body.status === "string";
    const hasAssignee = Object.prototype.hasOwnProperty.call(body, "assigned_to");
    if (!hasStatus && !hasAssignee) {
      return json({ success: false, error: "Provide a status and/or an assignee" }, 400, origin);
    }
    const validStatuses = ["acknowledged", "investigating", "resolved", "false_positive"];
    if (hasStatus && !validStatuses.includes(body.status as string)) {
      return json({ success: false, error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, 400, origin);
    }
    if (hasAssignee && body.assigned_to != null) {
      const assigneeErr = await validateTenantAssignee(env, orgId, body.assigned_to);
      if (assigneeErr) return json({ success: false, error: assigneeErr }, 400, origin);
    }

    // Restrict to alerts actually owned by this org — including the
    // org-private guard so a bulk update can't touch another org's
    // exec-impersonation alert on a shared brand.
    const ph = ids.map(() => "?").join(",");
    const owned = await env.DB.prepare(`
      SELECT a.id FROM alerts a
      JOIN org_brands ob ON ob.brand_id = a.brand_id AND ob.org_id = ?
      WHERE a.id IN (${ph})
        AND (a.org_id IS NULL OR a.org_id = ?)
        AND ${campaignAlertVisibleForOrgSql("a.alert_type", "ob.org_id")}
    `).bind(orgId, ...ids, Number(orgId)).all<{ id: string }>();
    const ownedIds = (owned.results ?? []).map((r) => r.id);
    if (ownedIds.length === 0) {
      return json({ success: true, data: { updated: 0 } }, 200, origin);
    }

    const now = new Date().toISOString();
    const updates: string[] = ["updated_at = ?"];
    const binds: unknown[] = [now];
    if (hasStatus) {
      updates.push("status = ?");
      binds.push(body.status);
      if (body.status === "acknowledged") {
        updates.push("acknowledged_at = ?");
        binds.push(now);
      } else if (body.status === "resolved" || body.status === "false_positive") {
        updates.push("resolved_at = ?");
        binds.push(now);
        if (body.notes) {
          updates.push("resolution_notes = ?");
          binds.push(body.notes);
        }
      }
    }
    if (hasAssignee) {
      updates.push("assigned_to = ?");
      binds.push(body.assigned_to ?? null);
      updates.push("assigned_at = ?");
      binds.push(body.assigned_to ? now : null);
    }

    const oph = ownedIds.map(() => "?").join(",");
    await env.DB.prepare(`
      UPDATE alerts SET ${updates.join(", ")} WHERE id IN (${oph})
    `).bind(...binds, ...ownedIds).run();
    if (hasStatus) await invalidateTenantOpenAlertsCount(env, Number(orgId));

    await audit(env, {
      action: "tenant_alert_bulk_update",
      userId: ctx.userId,
      resourceType: "alert",
      details: {
        org_id: orgId,
        org_role: ctx.orgRole,
        count: ownedIds.length,
        new_status: hasStatus ? body.status : null,
        assigned_to: hasAssignee ? (body.assigned_to ?? null) : undefined,
      },
      outcome: "success",
      request,
    });

    return json({ success: true, data: { updated: ownedIds.length } }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/brands/:brandId ────────────────────

export async function handleTenantBrandDetail(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    // Get brand (only if assigned to org)
    const brand = await env.DB.prepare(`
      SELECT b.*, ob.is_primary, ob.monitoring_config_json
      FROM brands b
      JOIN org_brands ob ON ob.brand_id = b.id AND ob.org_id = ?
      WHERE b.id = ?
    `).bind(orgId, brandId).first();

    if (!brand) {
      return json({ success: false, error: "Brand not found or not assigned to your organization" }, 404, origin);
    }

    // Active threats (top 5)
    const threatsResult = await env.DB.prepare(`
      SELECT id, threat_type, malicious_domain, malicious_url, status, severity, confidence_score, first_seen, last_seen
      FROM threats
      WHERE target_brand_id = ? AND status = 'active'
      ORDER BY
        CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
        last_seen DESC
      LIMIT 5
    `).bind(brandId).all();

    const activeThreatsCount = await env.DB.prepare(`
      SELECT COUNT(*) AS cnt FROM threats WHERE target_brand_id = ? AND status = 'active'
    `).bind(brandId).first<{ cnt: number }>();

    // Social profiles
    const socialResult = await env.DB.prepare(`
      SELECT id, platform, handle, display_name, classification, confidence_score, status, last_scanned
      FROM social_profiles
      WHERE brand_id = ? AND status = 'active'
      ORDER BY classification DESC, confidence_score DESC
    `).bind(brandId).all();

    // Recent alerts for this brand. No org_brands join here (already scoped
    // to this org's brand), so gate org-private alerts directly: brand-wide
    // (org_id NULL) stay visible; exec-impersonation only to its owning org.
    const alertsResult = await env.DB.prepare(`
      SELECT id, title, severity, alert_type, status, created_at, summary
      FROM alerts
      WHERE brand_id = ?
        AND (org_id IS NULL OR org_id = ?)
        AND ${campaignAlertVisibleForOrgSql("alert_type", "?")}
      ORDER BY created_at DESC
      LIMIT 10
    `).bind(brandId, Number(orgId), Number(orgId)).all();

    return json({
      success: true,
      data: {
        brand,
        active_threats_count: activeThreatsCount?.cnt ?? 0,
        top_threats: threatsResult.results || [],
        social_profiles: socialResult.results || [],
        recent_alerts: alertsResult.results || [],
      },
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/brands/:brandId/threats ────────────

export async function handleTenantBrandThreats(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    // Verify brand belongs to org
    const orgBrand = await env.DB.prepare(
      "SELECT 1 FROM org_brands WHERE org_id = ? AND brand_id = ?"
    ).bind(orgId, brandId).first();

    if (!orgBrand) {
      return json({ success: false, error: "Brand not assigned to your organization" }, 404, origin);
    }

    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 100);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

    let statusFilter = "";
    const bindings: unknown[] = [brandId];
    if (status) {
      statusFilter = " AND status = ?";
      bindings.push(status);
    }

    const threats = await env.DB.prepare(`
      SELECT * FROM threats
      WHERE target_brand_id = ?${statusFilter}
      ORDER BY
        CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
        last_seen DESC
      LIMIT ? OFFSET ?
    `).bind(...bindings, limit, offset).all();

    const countResult = await env.DB.prepare(`
      SELECT COUNT(*) AS total FROM threats WHERE target_brand_id = ?${statusFilter}
    `).bind(...bindings).first<{ total: number }>();

    return json({
      success: true,
      // SURBL / DBL "not listed" is not evidence (lib/dnsbl-verdict.ts).
      data: (threats.results || []).map((r) => withGsbVerdict(withDnsblVerdicts(r))),
      total: countResult?.total ?? 0,
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/brands/:brandId/social-profiles ────

export async function handleTenantBrandSocialProfiles(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    // Verify brand belongs to org
    const orgBrand = await env.DB.prepare(
      "SELECT 1 FROM org_brands WHERE org_id = ? AND brand_id = ?"
    ).bind(orgId, brandId).first();

    if (!orgBrand) {
      return json({ success: false, error: "Brand not assigned to your organization" }, 404, origin);
    }

    const profiles = await env.DB.prepare(`
      SELECT id, platform, handle, display_name, url, classification,
             confidence_score, status, follower_count, post_count,
             account_created_at, last_scanned, notes
      FROM social_profiles
      WHERE brand_id = ?
      ORDER BY
        CASE classification WHEN 'impersonation' THEN 1 WHEN 'suspicious' THEN 2 WHEN 'parody' THEN 3 ELSE 4 END,
        confidence_score DESC
    `).bind(brandId).all();

    return json({
      success: true,
      data: profiles.results || [],
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/orgs/:orgId/brands/:brandId/monitoring-config ──

const DEFAULT_MONITORING_CONFIG = {
  alert_severity_filter: ["CRITICAL", "HIGH", "MEDIUM", "LOW"],
  auto_acknowledge_low_days: 0,
  social_platforms_monitored: ["twitter", "linkedin", "instagram"],
  email_notifications: true,
  email_notification_threshold: "HIGH",
  weekly_digest: false,
  custom_keywords: [] as string[],
  excluded_domains: [] as string[],
};

export async function handleGetMonitoringConfig(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);

  try {
    const row = await env.DB.prepare(
      "SELECT monitoring_config_json FROM org_brands WHERE org_id = ? AND brand_id = ?"
    ).bind(orgId, brandId).first<{ monitoring_config_json: string | null }>();

    if (!row) {
      return json({ success: false, error: "Brand not assigned to your organization" }, 404, origin);
    }

    let config = { ...DEFAULT_MONITORING_CONFIG };
    if (row.monitoring_config_json) {
      try {
        config = { ...config, ...JSON.parse(row.monitoring_config_json) };
      } catch { /* use defaults */ }
    }

    return json({ success: true, data: config }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── PATCH /api/orgs/:orgId/brands/:brandId/monitoring-config

export async function handleUpdateMonitoringConfig(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessErr = verifyOrgAccess(ctx, orgId);
  if (accessErr) return json({ success: false, error: accessErr }, 403, origin);
  const roErr = refuseReadOnlyGlobalWrite(ctx, origin);
  if (roErr) return roErr;
  // Staff crossover allowance (owner decision 2026-10-04,
  // lib/tenant-staff-guard.ts): staff that pass canPerformHITL may edit
  // monitoring rules for the customer. The config JSON carries no actor; the
  // audit row's staff user id is masked by handleTenantAuditLog.

  if (!canPerformHITL(ctx)) {
    return json({ success: false, error: "Requires org role: analyst or higher" }, 403, origin);
  }

  try {
    const body = await request.json() as MonitoringConfigBody;

    // Verify brand belongs to org
    const row = await env.DB.prepare(
      "SELECT monitoring_config_json FROM org_brands WHERE org_id = ? AND brand_id = ?"
    ).bind(orgId, brandId).first<{ monitoring_config_json: string | null }>();

    if (!row) {
      return json({ success: false, error: "Brand not assigned to your organization" }, 404, origin);
    }

    // Merge existing config with updates
    let existing = { ...DEFAULT_MONITORING_CONFIG };
    if (row.monitoring_config_json) {
      try {
        existing = { ...existing, ...JSON.parse(row.monitoring_config_json) };
      } catch { /* use defaults */ }
    }

    const updated = { ...existing };
    if (body.alert_severity_filter) updated.alert_severity_filter = body.alert_severity_filter;
    if (body.auto_acknowledge_low_days != null) updated.auto_acknowledge_low_days = body.auto_acknowledge_low_days;
    if (body.social_platforms_monitored) updated.social_platforms_monitored = body.social_platforms_monitored;
    if (body.email_notifications != null) updated.email_notifications = body.email_notifications;
    if (body.email_notification_threshold) updated.email_notification_threshold = body.email_notification_threshold;
    if (body.weekly_digest != null) updated.weekly_digest = body.weekly_digest;
    if (body.custom_keywords) updated.custom_keywords = body.custom_keywords;
    if (body.excluded_domains) updated.excluded_domains = body.excluded_domains;

    await env.DB.prepare(
      "UPDATE org_brands SET monitoring_config_json = ? WHERE org_id = ? AND brand_id = ?"
    ).bind(JSON.stringify(updated), orgId, brandId).run();

    await audit(env, {
      action: "monitoring_config_update",
      userId: ctx.userId,
      resourceType: "org_brand",
      resourceId: `${orgId}:${brandId}`,
      details: { org_id: orgId, brand_id: brandId },
      outcome: "success",
      request,
    });

    return json({ success: true, data: updated, message: "Monitoring config saved" }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
