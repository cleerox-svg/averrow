// Campaign-alert entitlement — the ONE definition of "does this org get
// `campaign_impacts_brand` alerts" (owner decision 2026-12-04).
//
// Campaign alerts are an Enterprise feature. A super_admin may turn them on
// for an org on any other plan with `organizations.campaign_alerts_override`
// (migration 0348): NULL = follow the plan, 1 = enabled regardless of plan.
//
//   entitled = billing_status <> 'cancelled'
//              AND (campaign_alerts_override = 1
//                   OR COALESCE(NULLIF(plan_id, ''), plan) = 'enterprise')
//
// Billing: the real billing_status values (lib/stripe-events.ts
// mapSubscriptionStatus, handlers/tenantModules.ts BILLING_STATUSES) are
// trialing | active | past_due | cancelled | unbilled. Only 'cancelled'
// ends the entitlement (a cancelled subscription suspends every module,
// lib/entitlements.ts). 'past_due' stays entitled: the platform keeps
// modules live through Stripe's dunning window (markOrgPastDue does not
// suspend) and so do campaign alerts. 'unbilled' is a hand-provisioned or
// not-yet-paid org and follows its plan / override. There is no
// 'suspended' billing value — org suspension is organizations.status,
// which is deliberately not part of this predicate (below). The override
// does NOT outlive a cancellation.
//
// `plan_id` is the FK-soft to pricing_plans and is the authoritative plan;
// legacy orgs created before 0164 can still carry only the `plan` column
// (plan_id NULL), so the legacy value is the fallback.
//
// Org STATUS is deliberately not part of this predicate: entitlement is a
// commercial question. A suspended org still gets alert rows (CLAUDE.md §7 —
// only outbound delivery stops), and tenant reads never run for a suspended
// org (requireOrgMember).
//
// Consumers:
//   - lib/alert-fanout.ts      — Strategist campaign fan-out (SQL twin)
//   - every tenant alert read  — campaignAlertVisibleForOrgSql
//     (handlers/tenantData.ts list / count / severity breakdown / detail /
//     PATCH / bulk / dashboard recent / brand detail, tenantInvestigations.ts,
//     takedowns.ts, brandAdminDashboard.ts, lib/tenant-open-alerts.ts,
//     lib/tenant-digest.ts). It is ONE extra predicate evaluated inside the
//     same statement (correlated on `ob.org_id`, or one extra `?` bound to the
//     org id) — no extra round trip per request, and the organizations PK
//     seek runs only for campaign rows (the OR short-circuits). A legacy
//     brand-wide (org_id NULL) campaign alert and an org-private one left
//     over from a period of entitlement are both hidden from a non-entitled
//     org. Ops `/api/alerts*` is platform-wide and unaffected.
//   - org-public.ts            — derived campaign_alerts_enabled / _reason on
//     the admin org reads
// Don't add a second definition.

export const CAMPAIGN_ALERT_TYPE = "campaign_impacts_brand" as const;

/** The plan that includes campaign alerts. */
export const CAMPAIGN_ALERTS_PLAN = "enterprise";

export type CampaignAlertsReason = "plan" | "override" | "none";

export interface CampaignAlertsOrgFields {
  campaign_alerts_override?: number | boolean | null;
  plan_id?: string | null;
  plan?: string | null;
  /** Absent / null = not cancelled. */
  billing_status?: string | null;
}

/** billing_status values that end the campaign-alert entitlement. */
export const CAMPAIGN_ALERTS_BLOCKED_BILLING_STATUSES: readonly string[] = ["cancelled"];

function billingBlocks(org: CampaignAlertsOrgFields): boolean {
  return typeof org.billing_status === "string" && CAMPAIGN_ALERTS_BLOCKED_BILLING_STATUSES.includes(org.billing_status);
}

/** The plan an org is on: plan_id when set (non-empty), else the legacy column. */
export function effectiveOrgPlan(org: CampaignAlertsOrgFields): string | null {
  const planId = typeof org.plan_id === "string" && org.plan_id.length > 0 ? org.plan_id : null;
  if (planId) return planId;
  return typeof org.plan === "string" && org.plan.length > 0 ? org.plan : null;
}

function overrideOn(v: CampaignAlertsOrgFields["campaign_alerts_override"]): boolean {
  return v === 1 || v === true;
}

/**
 * Why (or why not) the org gets campaign alerts. The override is reported
 * only when it is what grants access (an Enterprise org with the override
 * set reads 'plan' — clearing the override would change nothing).
 */
export function campaignAlertsReason(org: CampaignAlertsOrgFields): CampaignAlertsReason {
  if (billingBlocks(org)) return "none";
  if (effectiveOrgPlan(org) === CAMPAIGN_ALERTS_PLAN) return "plan";
  if (overrideOn(org.campaign_alerts_override)) return "override";
  return "none";
}

/** Pure: does this org get campaign alerts? */
export function orgHasCampaignAlerts(org: CampaignAlertsOrgFields): boolean {
  return campaignAlertsReason(org) !== "none";
}

/**
 * SQL twin of `orgHasCampaignAlerts` over an `organizations` alias. The alias
 * is a code constant, never request input.
 */
export function campaignAlertsEntitledSql(alias: string): string {
  const blocked = CAMPAIGN_ALERTS_BLOCKED_BILLING_STATUSES.map((v) => `'${v}'`).join(", ");
  return `(COALESCE(${alias}.billing_status, '') NOT IN (${blocked}) AND (${alias}.campaign_alerts_override = 1 OR COALESCE(NULLIF(${alias}.plan_id, ''), ${alias}.plan) = '${CAMPAIGN_ALERTS_PLAN}'))`;
}

/**
 * Correlated SQL form of the same visibility rule, for a statement that has
 * the org id in scope as a column (e.g. `ob.org_id`) and must keep its bind
 * arity (lib/tenant-open-alerts.ts, lib/tenant-digest.ts): a campaign alert
 * is visible only when that org is entitled. The OR short-circuits, so the
 * organizations PK seek runs for campaign rows only. Both arguments are code
 * constants, never request input.
 */
export function campaignAlertVisibleForOrgSql(alertTypeColumn: string, orgIdExpr: string): string {
  return `(${alertTypeColumn} <> '${CAMPAIGN_ALERT_TYPE}' OR EXISTS (SELECT 1 FROM organizations oca WHERE oca.id = ${orgIdExpr} AND ${campaignAlertsEntitledSql("oca")}))`;
}
