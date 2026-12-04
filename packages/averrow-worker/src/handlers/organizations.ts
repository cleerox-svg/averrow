// TODO: Refactor to use handler-utils (Phase 6 continuation)
// Averrow — Organization CRUD, Member Management, Brand Assignment, API Keys, Integrations

import { json } from "../lib/cors";
import { getDbContext, getReadSession } from "../lib/db";
import { audit } from "../lib/audit";
import { generateInviteToken, hashToken } from "../lib/hash";
import { sendInviteEmail } from "../lib/invite-email";
import { sendTestWebhook } from "../lib/webhooks";
import { validateOutboundWebhookUrl } from "../lib/url-guard";
import { syncOrgModulesToPlan } from "../lib/entitlements";
import { store } from "../lib/db-registry";
import { scheduleBrandAlertBackfill } from "../lib/alert-backfill";
import { scheduleOwnedLookalikeDrafts } from "../lib/lookalike-ownership-drafts";
import { ORG_PUBLIC_SELECT_SQL, orgReadSelectSql, toPublicOrg, redactWebhookUrl } from "../lib/org-public";
import { orgHasCampaignAlerts } from "../lib/campaign-alert-entitlement";
import { cachedValueKvKey } from "../lib/cached-value";
import { invalidateTenantOpenAlertsCount } from "../lib/tenant-open-alerts";
import { tenantDashboardCacheKey } from "./tenantData";
import type { Env } from "../types";
import type { AuthContext } from "../middleware/auth";
import { LEAD_CONVERSION_PROVISIONED_BY, deactivateOrgPlaceholdersStmt } from "../lib/lead-conversion-placeholder";
import { isPlatformStaff } from "../middleware/auth";
import { writeForcedLogout } from "../lib/forced-logout";
import {
  ORG_STATUSES, isOrgStatus, normalizeOrgId, writeOrgStatusCache, isInviteOrgActive, listOrgMembersForSuspension,
  type OrgStatus, type SuspendedOrgMember,
} from "../lib/org-status";
import { AVERROW_SOC_LABEL, maskTenantUserRefsForRows } from "./tenantUserMasking";

// ─── SHA-256 helper ─────────────────────────────────────────
async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ─── Helpers ─────────────────────────────────────────────────

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

function generateInviteCode(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let code = "";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  for (const b of bytes) code += chars[b % chars.length];
  return code;
}

const ORG_ROLE_HIERARCHY: Record<string, number> = {
  viewer: 1, analyst: 2, admin: 3, owner: 4,
};

const VALID_ORG_ROLES = ["viewer", "analyst", "admin", "owner"];
const INVITE_EXPIRY_HOURS = 72;

/**
 * May the caller create, grant, change, remove, resend or revoke an org OWNER
 * seat in this org? A platform super_admin (customer onboarding), or a caller
 * whose CURRENT org_members row in this org is an active owner — read from
 * D1, not the JWT's org_role claim, which can be stale after an ownership
 * transfer. An org-level `admin` (a customer) never can: inviting/promoting
 * an owner would be self-escalation. A global `admin` is not listed: every
 * caller of this already passed the handler's "super_admin, or a member of
 * this org" gate, and staff are never org members (PR-F). (Appsec review of
 * #1765 / #1766.)
 */
async function canManageOrgOwners(env: Env, orgId: string, ctx: AuthContext): Promise<boolean> {
  if (ctx.role === "super_admin") return true;
  const row = await env.DB.prepare(
    "SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, ctx.userId).first<{ role: string }>();
  return row?.role === "owner";
}

const OWNER_SEAT_FORBIDDEN = "Only an organization owner can invite, assign, change or remove an owner";
const LAST_OWNER_CONFLICT = "Cannot remove or demote the organization's last active owner. Transfer ownership first.";
const CONCURRENT_CHANGE_CONFLICT = "Membership was changed concurrently; reload and retry";
const PLACEHOLDER_ROLE_CONFLICT = "This is the lead-conversion placeholder owner seat; it can only be replaced (invite or promote a customer owner, or transfer ownership) or removed, not given another role";

/** Explain why a role-pinned org_members UPDATE matched 0 rows: the row is
 *  gone (404), its role changed since it was read (409, retry), or it is the
 *  last active owner (409). */
async function memberWriteConflict(
  env: Env, orgId: string, userId: string, readRole: string, notFound: string, origin: string | null,
): Promise<Response> {
  const still = await env.DB.prepare(
    "SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, userId).first<{ role: string }>();
  if (!still) return json({ success: false, error: notFound }, 404, origin);
  if (still.role !== readRole) return json({ success: false, error: CONCURRENT_CHANGE_CONFLICT }, 409, origin);
  if (still.role === "owner") return json({ success: false, error: LAST_OWNER_CONFLICT }, 409, origin);
  return json({ success: false, error: CONCURRENT_CHANGE_CONFLICT }, 409, origin);
}

/**
 * Insert an org_brands row. With `isPrimary`, the org's other primaries are
 * cleared in the SAME batch (single primary per org; a UNIQUE conflict rolls
 * the clear back too). Throws on a duplicate like the bare INSERT did.
 */
async function insertOrgBrand(env: Env, orgId: string, brandId: string, isPrimary: boolean): Promise<void> {
  const db = store(env, "core");
  const insert = db.prepare(
    "INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (?, ?, ?)",
  ).bind(orgId, brandId, isPrimary ? 1 : 0);
  if (!isPrimary) {
    await insert.run();
    return;
  }
  await db.batch([
    db.prepare("UPDATE org_brands SET is_primary = 0 WHERE org_id = ? AND is_primary <> 0").bind(orgId),
    insert,
  ]);
}

// ─── Admin: Create Organization (super_admin) ────────────────

export async function handleCreateOrg(
  request: Request,
  env: Env,
  adminUserId: string,
  workerCtx?: ExecutionContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const body = await request.json().catch(() => null) as {
    name?: string;
    slug?: string;
    plan?: string;
    max_brands?: number;
    max_members?: number;
    brands?: { brand_id: string; is_primary?: boolean }[];
    services?: string[];
    admin_email?: string;
    admin_name?: string;
  } | null;

  if (!body?.name) {
    return json({ success: false, error: "Organization name is required" }, 400, origin);
  }

  // Generate unique slug (use provided slug or auto-generate)
  let slug = body.slug ? generateSlug(body.slug) : generateSlug(body.name);
  const existing = await env.DB.prepare("SELECT id FROM organizations WHERE slug = ?")
    .bind(slug).first();
  if (existing) {
    slug += "-" + Date.now().toString(36).slice(-4);
  }

  const inviteCode = generateInviteCode();
  const plan = body.plan ?? "starter";

  // Resolve plan_id exactly like the PATCH path (handleUpdateOrg): the legacy
  // `plan` string is kept, and plan_id is the matching active pricing_plans
  // row or NULL ('free' / the 'starter' default have no row → no modules).
  // Without plan_id + the module sync below a new org had zero org_modules
  // rows and every tenant module route 403'd (2026-11-30).
  const planRow = await store(env, "core").prepare(
    `SELECT id FROM pricing_plans WHERE id = ? AND is_active = 1 LIMIT 1`,
  ).bind(plan).first<{ id: string }>();
  const resolvedPlanId = planRow?.id ?? null;

  await env.DB.prepare(`
    INSERT INTO organizations (name, slug, plan, plan_id, invite_code, max_brands, max_members)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    body.name,
    slug,
    plan,
    resolvedPlanId,
    inviteCode,
    body.max_brands ?? 5,
    body.max_members ?? 10,
  ).run();

  const org = await env.DB.prepare(`SELECT ${ORG_PUBLIC_SELECT_SQL} FROM organizations WHERE slug = ?`)
    .bind(slug).first<Record<string, unknown>>();

  if (!org) {
    return json({ success: false, error: "Failed to create organization" }, 500, origin);
  }

  const orgId = String(org.id);

  // ─── Provision plan modules ──────────────────────────────
  // Same semantics as handleUpdateOrg: a super-admin choosing a plan means
  // "this org gets this plan", so billing_status is overridden to 'active'.
  // Skipped when no plan resolved (a new org has nothing to suspend). Never
  // fails the create: a sync error is logged and reported as
  // `module_sync_failed: true`; retry with POST
  // /api/admin/orgs/:orgId/sync-plan-modules body { "billing_status": "active" }
  // (a no-body call on a hand-provisioned org — 'unbilled' with no Stripe
  // subscription, i.e. every new org — is a no-op that returns
  // `skipped: 'unbilled'` plus a `warning`, so it would not provision anything).
  let moduleSyncFailed = false;
  if (resolvedPlanId) {
    try {
      await syncOrgModulesToPlan(env, Number(orgId), {
        planId:                resolvedPlanId,
        billingStatusOverride: "active",
      });
    } catch (err) {
      moduleSyncFailed = true;
      console.error(`[org_create] module sync failed org=${orgId} plan=${resolvedPlanId}:`, err);
    }
  }

  // ─── Assign brands ───────────────────────────────────────
  if (body.brands && body.brands.length > 0) {
    for (const brand of body.brands) {
      try {
        await insertOrgBrand(env, orgId, brand.brand_id, brand.is_primary === true);
        // NX2: backfill 90 days of alerts on claim — queued for Navigator
        // (lib/alert-backfill.ts), never run inline.
        await scheduleBrandAlertBackfill(env, workerCtx, brand.brand_id, "org_create");
        // Owned now → start lookalike takedown drafting immediately
        // (best-effort, deferred, never throws).
        scheduleOwnedLookalikeDrafts(env, workerCtx, brand.brand_id, orgId, 'org_create');
      } catch { /* skip duplicates */ }
    }
  }

  // ─── Create integration records for selected services ────
  const SERVICE_MAP: Record<string, { type: string; category: string; name: string }> = {
    sso: { type: "sso", category: "auth", name: "SSO (SAML/OIDC)" },
    siem_splunk: { type: "splunk", category: "siem", name: "Splunk" },
    siem_elastic: { type: "elastic", category: "siem", name: "Elastic SIEM" },
    siem_sentinel: { type: "sentinel", category: "siem", name: "Microsoft Sentinel" },
    siem_qradar: { type: "qradar", category: "siem", name: "IBM QRadar" },
    webhook: { type: "webhook", category: "notification", name: "Webhook Notifications" },
    api_access: { type: "api", category: "access", name: "API Access" },
    email_notifications: { type: "email", category: "notification", name: "Email Notifications" },
    takedown_service: { type: "takedown", category: "service", name: "Takedown Service" },
    custom_threat_feeds: { type: "threat_feeds", category: "inbound", name: "Custom Threat Feeds" },
  };

  if (body.services && body.services.length > 0) {
    for (const svc of body.services) {
      const def = SERVICE_MAP[svc];
      if (def) {
        try {
          await env.DB.prepare(`
            INSERT INTO org_integrations (org_id, type, category, name, status)
            VALUES (?, ?, ?, ?, 'pending_setup')
          `).bind(orgId, def.type, def.category, def.name).run();
        } catch { /* skip if duplicate */ }
      }
    }
  }

  // Tier 3: reserve the per-tenant verify-<slug>@averrow.com abuse alias.
  // Idempotent + non-fatal — the org is usable even if this hiccups, and
  // an operator can re-run it via POST /abuse-alias.
  try {
    const { provisionAbuseAlias } = await import("../lib/abuse-alias-provision");
    await provisionAbuseAlias(env, Number(orgId), slug);
  } catch { /* non-fatal */ }

  // ─── Invite first admin ──────────────────────────────────
  let inviteData: Record<string, unknown> | null = null;
  if (body.admin_email) {
    const rawToken = generateInviteToken();
    const tokenHash = await hashToken(rawToken);
    const inviteId = crypto.randomUUID();

    await env.DB.prepare(
      `INSERT INTO invitations (id, email, role, token_hash, invited_by, expires_at, org_id, org_role)
       VALUES (?, ?, 'client', ?, ?, datetime('now', '+${INVITE_EXPIRY_HOURS} hours'), ?, 'admin')`,
    ).bind(inviteId, body.admin_email.toLowerCase(), tokenHash, adminUserId, orgId).run();

    const inviteUrl = `${new URL(request.url).origin}/invite?token=${rawToken}`;

    let emailSent = false;
    if (env.RESEND_API_KEY) {
      const emailResult = await sendInviteEmail(env.RESEND_API_KEY, {
        recipientEmail: body.admin_email.toLowerCase(),
        orgName: body.name,
        role: "admin",
        // The creator is always Averrow staff (never named to a customer —
        // owner decision 2026-10-04); admin_name is the INVITEE's own name.
        invitedByName: AVERROW_SOC_LABEL,
        acceptUrl: inviteUrl,
        expiresAt: new Date(Date.now() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000).toISOString(),
      });
      emailSent = emailResult.ok;
    }

    inviteData = {
      invite_id: inviteId,
      email: body.admin_email,
      org_role: "admin",
      invite_url: inviteUrl,
      email_sent: emailSent,
    };
  }

  await audit(env, {
    action: "org_created",
    userId: adminUserId,
    resourceType: "organization",
    resourceId: orgId,
    details: {
      name: body.name, slug, plan: body.plan ?? "starter",
      brands_assigned: body.brands?.length ?? 0,
      services_enabled: body.services?.length ?? 0,
      admin_invited: !!body.admin_email,
    },
    request,
  });

  return json({
    success: true,
    data: {
      ...toPublicOrg(org),
      invite: inviteData,
      ...(moduleSyncFailed ? { module_sync_failed: true } : {}),
    },
  }, 201, origin);
}

// ─── Admin: Search Brands for Assignment (super_admin) ──────

export async function handleSearchBrands(
  request: Request,
  env: Env,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  const query = url.searchParams.get("q") ?? "";
  const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "10", 10), 50);

  if (query.length < 1) {
    return json({ success: true, data: [] }, 200, origin);
  }

  // threat_count reads the pre-computed brands.threat_count column
  // (maintained by cube_healer / brand-count-reconciler) — the threats
  // table (691K rows) is never touched here. See CLAUDE.md §8.
  const session = getReadSession(env, getDbContext(request));
  const { results } = await session.prepare(`
    SELECT b.id, b.name, b.canonical_domain, b.sector, b.threat_count
    FROM brands b
    WHERE b.name LIKE ? OR b.canonical_domain LIKE ?
    ORDER BY b.threat_count DESC
    LIMIT ?
  `).bind(`%${query}%`, `%${query}%`, limit).all();

  return json({ success: true, data: results }, 200, origin);
}

// ─── Admin: List Organizations (super_admin) ─────────────────

export async function handleListOrgs(
  request: Request,
  env: Env,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 200);
  const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

  // Explicit column list + toPublicOrg allowlist: never `o.*` — the row
  // carries webhook_secret / webhook_url (see lib/org-public.ts) and this
  // route is readable by every `read_customers` role.
  const { results } = await env.DB.prepare(`
    SELECT ${orgReadSelectSql("o")},
      (SELECT COUNT(*) FROM org_members om WHERE om.org_id = o.id AND om.status = 'active') AS member_count,
      (SELECT COUNT(*) FROM org_brands ob WHERE ob.org_id = o.id) AS brand_count
    FROM organizations o
    ORDER BY o.created_at DESC
    LIMIT ? OFFSET ?
  `).bind(limit, offset).all<Record<string, unknown>>();

  const data = results.map((r) => toPublicOrg(r, ["member_count", "brand_count"]));
  return json({ success: true, data }, 200, origin);
}

// ─── Admin: Get Organization Detail (super_admin) ────────────

export async function handleGetOrg(
  request: Request,
  env: Env,
  orgId: string,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  const org = await env.DB.prepare(`SELECT ${ORG_PUBLIC_SELECT_SQL} FROM organizations WHERE id = ?`)
    .bind(orgId).first<Record<string, unknown>>();
  if (!org) return json({ success: false, error: "Organization not found" }, 404, origin);

  const { results: members } = await env.DB.prepare(`
    SELECT om.*, u.email, u.name AS user_name, u.role AS platform_role
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ? AND om.status = 'active'
    ORDER BY om.created_at
  `).bind(orgId).all();

  const { results: brands } = await env.DB.prepare(`
    SELECT ob.*, b.name AS brand_name, b.canonical_domain
    FROM org_brands ob
    JOIN brands b ON b.id = ob.brand_id
    WHERE ob.org_id = ?
    ORDER BY ob.created_at
  `).bind(orgId).all();

  return json({ success: true, data: { ...toPublicOrg(org), members, brands } }, 200, origin);
}

// ─── Admin: Update Organization (super_admin) ────────────────

export async function handleUpdateOrg(
  request: Request,
  env: Env,
  orgIdParam: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  // One integer id for every bind and the org_status:<id> cache key.
  const orgId = normalizeOrgId(orgIdParam);
  if (orgId === null) return json({ success: false, error: "Organization not found" }, 404, origin);
  const body = await request.json().catch(() => null) as {
    plan?: string;
    max_brands?: number;
    max_members?: number;
    status?: string;
    webhook_url?: string;
    name?: string;
    campaign_alerts_override?: unknown;
  } | null;

  if (!body) return json({ success: false, error: "No update data provided" }, 400, origin);

  const sets: string[] = [];
  const vals: unknown[] = [];

  // Campaign-alert override (migration 0348, lib/campaign-alert-entitlement.ts):
  // true → 1 (enabled regardless of plan); false / null → NULL (follow plan).
  const hasCampaignOverride = Object.prototype.hasOwnProperty.call(body, "campaign_alerts_override");
  let campaignOverrideValue: 1 | null = null;
  if (hasCampaignOverride) {
    const v = body.campaign_alerts_override;
    if (v !== true && v !== false && v !== null) {
      return json({ success: false, error: "campaign_alerts_override must be true, false or null" }, 400, origin);
    }
    campaignOverrideValue = v === true ? 1 : null;
    sets.push("campaign_alerts_override = ?");
    vals.push(campaignOverrideValue);
  }

  if (body.name !== undefined) { sets.push("name = ?"); vals.push(body.name); }
  if (body.max_brands !== undefined) { sets.push("max_brands = ?"); vals.push(body.max_brands); }
  if (body.max_members !== undefined) { sets.push("max_members = ?"); vals.push(body.max_members); }
  // Org suspension (lib/org-status.ts): 'active' | 'suspended' only.
  if (body.status !== undefined) {
    if (!isOrgStatus(body.status)) {
      return json({ success: false, error: `Invalid status. Must be one of: ${ORG_STATUSES.join(", ")}` }, 400, origin);
    }
    sets.push("status = ?");
    vals.push(body.status);
  }
  if (body.webhook_url !== undefined) {
    // SSRF guard (audit M1): reject private/internal/platform targets.
    if (body.webhook_url) {
      const guard = validateOutboundWebhookUrl(body.webhook_url);
      if (!guard.ok) return json({ success: false, error: guard.reason }, 400, origin);
    }
    sets.push("webhook_url = ?");
    vals.push(body.webhook_url || null);
  }

  // Plan changes flow through plan_id (the FK-soft to pricing_plans).
  // 'free' has no pricing_plans row, so plan_id goes NULL for that
  // tier and syncOrgModulesToPlan suspends everything. The legacy
  // `plan` column is kept in sync so older readers don't break.
  let planChanged = false;
  let resolvedPlanId: string | null = null;
  if (body.plan !== undefined) {
    sets.push("plan = ?");
    vals.push(body.plan);
    planChanged = true;

    const planRow = await env.DB.prepare(
      `SELECT id FROM pricing_plans WHERE id = ? AND is_active = 1 LIMIT 1`,
    ).bind(body.plan).first<{ id: string }>();
    resolvedPlanId = planRow?.id ?? null;

    sets.push("plan_id = ?");
    vals.push(resolvedPlanId);
  }

  if (sets.length === 0) return json({ success: false, error: "No valid fields to update" }, 400, origin);

  // Previous state, for the suspend / reactivate side effects, the audit
  // rows and the campaign-alert entitlement change below.
  const before = await store(env, "core").prepare(
    "SELECT status, campaign_alerts_override, plan, plan_id, billing_status, stripe_subscription_id FROM organizations WHERE id = ?",
  ).bind(orgId).first<{
    status: string | null;
    campaign_alerts_override: number | null;
    plan: string | null;
    plan_id: string | null;
    billing_status: string | null;
    stripe_subscription_id: string | null; // entitlement check only — never returned
  }>();
  if (!before) return json({ success: false, error: "Organization not found" }, 404, origin);

  sets.push("updated_at = datetime('now')");
  vals.push(orgId);

  await env.DB.prepare(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...vals).run();

  // Status side effects. The KV status is overwritten with what was just
  // written (not only deleted) so a reader refilling from a pre-UPDATE read is
  // corrected at once — residual window documented at writeOrgStatusCache.
  // Re-sending 'suspended' for an already-suspended org re-runs the session
  // revocation (idempotent retry after a `revocation_pending` response).
  let revocationPending = false;
  if (body.status !== undefined && isOrgStatus(body.status)) {
    await writeOrgStatusCache(env, orgId, body.status);
    const statusChanged = body.status !== before.status;
    if (statusChanged || body.status === "suspended") {
      revocationPending = await applyOrgStatusChange(request, env, orgId, ctx, before.status, body.status, statusChanged);
    }
  }

  // Audited only when the stored value actually changes (re-sending the
  // current value writes no row).
  const previousOverride = before.campaign_alerts_override ?? null;
  if (hasCampaignOverride && previousOverride !== campaignOverrideValue) {
    await audit(env, {
      action: campaignOverrideValue === 1 ? "org_campaign_alerts_override_set" : "org_campaign_alerts_override_cleared",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: String(orgId),
      details: {
        org_id: orgId,
        previous_value: previousOverride,
        new_value: campaignOverrideValue,
      },
      request,
    });
  }

  // A plan change flips plan-bound entitlements (campaign alerts are
  // Enterprise-only), so it is audited too — only on an actual change.
  const planActuallyChanged = planChanged
    && ((before.plan ?? null) !== (body.plan ?? null) || (before.plan_id ?? null) !== resolvedPlanId);
  if (planActuallyChanged) {
    await audit(env, {
      action: "org_plan_changed",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: String(orgId),
      details: {
        org_id: orgId,
        previous_plan: before.plan ?? null,
        previous_plan_id: before.plan_id ?? null,
        new_plan: body.plan ?? null,
        new_plan_id: resolvedPlanId,
      },
      request,
    });
  }


  // Auto-sync module entitlements when the plan changed. This is a
  // super-admin action that explicitly says "this org gets this
  // plan", so we override billing_status to 'active' — the Stripe
  // webhook still owns the live billing state for orgs that have a
  // subscription. Idempotent and safe to call when no plan row
  // matched (resolvedPlanId === null) — the helper suspends every
  // active module in that case, which is the right "moved to free"
  // semantics.
  if (planChanged) {
    try {
      await syncOrgModulesToPlan(env, Number(orgId), {
        planId:                resolvedPlanId,
        billingStatusOverride: "active",
      });
    } catch {
      // Don't fail the PATCH on a sync error — the plan itself
      // saved. Retry with POST /api/admin/orgs/:orgId/sync-plan-modules
      // (plan_id is read from the org row):
      //  - hand-provisioned org ('unbilled', no Stripe subscription): body
      //    { "billing_status": "active" } — a no-body retry is a no-op that
      //    returns `skipped: 'unbilled'`;
      //  - Stripe-billed org: NO body, so the stored billing_status decides.
      //    Never send "active" for it — that would activate modules for a
      //    past_due / cancelled subscription against Stripe's state.
    }
  }

  const org = await env.DB.prepare(`SELECT ${ORG_PUBLIC_SELECT_SQL} FROM organizations WHERE id = ?`)
    .bind(orgId).first<Record<string, unknown>>();

  // Campaign-alert visibility is evaluated inside the tenant reads, but two
  // of them are KV-cached per org: drop both when the entitlement flipped so
  // a toggle shows at once (best-effort; KV propagation can still lag ~60 s,
  // and both TTLs are ≤ 120 s anyway). "After" is the row as it stands now —
  // after the UPDATE and the plan-module sync — so whatever wrote plan,
  // override or billing_status in this request is reflected. With no row
  // to compare, flush whenever plan or override was written.
  const entitlementInputsWritten = hasCampaignOverride || planChanged;
  if (entitlementInputsWritten) {
    const flipped = org
      ? orgHasCampaignAlerts(before) !== orgHasCampaignAlerts({
        campaign_alerts_override: org.campaign_alerts_override as number | null,
        plan: typeof org.plan === "string" ? org.plan : null,
        plan_id: typeof org.plan_id === "string" ? org.plan_id : null,
        billing_status: typeof org.billing_status === "string" ? org.billing_status : null,
        hand_provisioned: typeof org.hand_provisioned === "number" ? org.hand_provisioned : null,
      })
      : true;
    if (flipped) await invalidateTenantCampaignAlertCaches(env, orgId);
  }

  if (revocationPending) {
    return json({
      success: true,
      data: org ? toPublicOrg(org) : null,
      revocation_pending: true,
      warning: "Organization suspended, but some members' existing sessions could not be revoked. Force-logout the affected users to end their current sessions.",
    }, 200, origin);
  }
  return json({ success: true, data: org ? toPublicOrg(org) : null }, 200, origin);
}

/**
 * Drop the per-org KV caches that hold campaign alerts: the tenant dashboard
 * (`tenantDashboardCacheKey`, its recent_alerts / counts) and the picker's
 * open-alert count (`tenantOpenAlertsCountKey`). Both keys are deterministic
 * per org. Best-effort: never throws.
 */
async function invalidateTenantCampaignAlertCaches(env: Env, orgId: number): Promise<void> {
  try {
    const brands = await env.DB.prepare("SELECT brand_id FROM org_brands WHERE org_id = ?")
      .bind(orgId).all<{ brand_id: string }>();
    const key = await tenantDashboardCacheKey(String(orgId), (brands.results ?? []).map((r) => r.brand_id));
    await env.CACHE.delete(cachedValueKvKey(key));
  } catch {
    // Expires on its 60 s TTL.
  }
  await invalidateTenantOpenAlertsCount(env, orgId);
}

/**
 * Side effects of a status write (PATCH above, after the row and the KV
 * status are written): audit `org_suspended` / `org_reactivated` on an actual
 * change — or `org_suspension_revocation_retry` when 'suspended' is re-sent
 * for an already-suspended org — and on suspension sign the org's customers
 * out. The audit lists the signed-out user ids (first SIGNED_OUT_AUDIT_CAP)
 * plus the full count.
 *
 * Revocation, per active NON-staff member (staff — incl. the lead-conversion
 * placeholder — are global and unaffected):
 *   - no other active org → forced_logout `ts` stamp (every token and refresh
 *     session issued so far is rejected; sign-in is refused while the only
 *     seats are suspended — issueSession);
 *   - other active orgs → only the sessions whose `active_org_id` is this org
 *     (or NULL: legacy / unresolved — they may carry it) are revoked:
 *     `sessions.revoked_at` (refresh can never resume them — a listed sid
 *     alone only blocks refresh while the sid is retained, ~32 min) plus
 *     their sids on the forced_logout gate (live access tokens).
 * A failure here never undoes the committed status (requireOrgMember already
 * refuses the org): it is audited and reported as `revocation_pending`.
 * Returns true when revocation is pending.
 */
/** Cap on user ids listed in the org_suspended audit row (count is always full). */
const SIGNED_OUT_AUDIT_CAP = 200;

async function applyOrgStatusChange(
  request: Request,
  env: Env,
  orgId: number,
  ctx: AuthContext,
  previousStatus: string | null,
  newStatus: OrgStatus,
  statusChanged: boolean,
): Promise<boolean> {
  let membersSignedOut = 0;
  const signedOutUserIds: string[] = [];
  let sessionsRevoked = 0;
  const failures: Array<{ user_id: string; error: string }> = [];

  if (newStatus === "suspended") {
    let members: SuspendedOrgMember[] = [];
    try {
      members = (await listOrgMembersForSuspension(store(env, "core"), orgId)).filter((m) => !isPlatformStaff(m.role));
    } catch (err) {
      failures.push({ user_id: "*", error: err instanceof Error ? err.message : String(err) });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    for (const m of members) {
      try {
        if (Number(m.other_active_orgs) === 0) {
          await writeForcedLogout(env, m.user_id, { ts: nowSec });
        } else {
          const res = await store(env, "core").prepare(
            `UPDATE sessions SET revoked_at = datetime('now')
              WHERE user_id = ? AND revoked_at IS NULL AND (active_org_id = ? OR active_org_id IS NULL)
              RETURNING id`,
          ).bind(m.user_id, orgId).all<{ id: string }>();
          const sids = (res.results ?? []).map((r) => String(r.id));
          sessionsRevoked += sids.length;
          if (sids.length > 0) await writeForcedLogout(env, m.user_id, { revokeSids: sids });
        }
        membersSignedOut++;
        if (signedOutUserIds.length < SIGNED_OUT_AUDIT_CAP) signedOutUserIds.push(m.user_id);
      } catch (err) {
        failures.push({ user_id: m.user_id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  const action = !statusChanged
    ? "org_suspension_revocation_retry"
    : newStatus === "suspended" ? "org_suspended" : "org_reactivated";
  await audit(env, {
    action,
    userId: ctx.userId,
    resourceType: "organization",
    resourceId: String(orgId),
    details: {
      org_id: orgId,
      previous_status: previousStatus,
      new_status: newStatus,
      ...(newStatus === "suspended"
        ? {
          members_signed_out: membersSignedOut,
          signed_out_user_ids: signedOutUserIds,
          signed_out_user_ids_truncated: membersSignedOut > signedOutUserIds.length,
          sessions_revoked: sessionsRevoked,
        }
        : {}),
    },
    request,
  });

  if (failures.length > 0) {
    await audit(env, {
      action: "org_suspension_revocation_failed",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: String(orgId),
      details: { org_id: orgId, failures },
      outcome: "failure",
      request,
    });
    return true;
  }
  return false;
}

// ─── Org Member: Get Own Org ──────────────────────────────────

export async function handleGetOwnOrg(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  // Superadmins can access any org; members must match
  if (ctx.role !== "super_admin" && ctx.orgId !== orgId) {
    return json({ success: false, error: "Not a member of this organization" }, 403, origin);
  }

  const org = await env.DB.prepare(
    "SELECT id, name, slug, plan, status, max_brands, max_members, created_at FROM organizations WHERE id = ?",
  ).bind(orgId).first();

  if (!org) return json({ success: false, error: "Organization not found" }, 404, origin);

  return json({ success: true, data: org }, 200, origin);
}

// ─── Org Admin: List Members ──────────────────────────────────

export async function handleListOrgMembers(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  // Check access: super_admin or org admin+
  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const { results } = await env.DB.prepare(`
    SELECT om.id, om.user_id, om.role, om.status, om.invited_at, om.accepted_at, om.last_active_at,
           u.email, u.name AS user_name, u.role AS global_role
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ? AND om.status = 'active'
    ORDER BY om.created_at
  `).bind(orgId).all<Record<string, unknown> & { global_role: string | null }>();

  // Staff callers (ops org admin) see real ids. A CUSTOMER never sees a staff
  // member (e.g. the lead-conversion placeholder super_admin owner) by id,
  // name or email — the row is shown as "Averrow SOC" (owner decision
  // 2026-10-04). The stored users.role is never returned.
  const callerIsStaff = isPlatformStaff(ctx.role);
  const data = (results ?? []).map(({ global_role, ...row }) => {
    if (callerIsStaff || !isPlatformStaff(global_role)) return { ...row, is_averrow: false };
    return { ...row, user_id: null, email: null, user_name: AVERROW_SOC_LABEL, is_averrow: true };
  });

  return json({ success: true, data }, 200, origin);
}

// ─── Org Admin: Invite User ──────────────────────────────────

export async function handleOrgInvite(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  // Check access: super_admin or org admin+
  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const body = await request.json().catch(() => null) as {
    email?: string;
    org_role?: string;
  } | null;

  if (!body?.email) return json({ success: false, error: "Email is required" }, 400, origin);

  const orgRole = body.org_role ?? "viewer";
  if (!VALID_ORG_ROLES.includes(orgRole)) {
    return json({ success: false, error: `Invalid org role. Must be one of: ${VALID_ORG_ROLES.join(", ")}` }, 400, origin);
  }
  if (orgRole === "owner" && !(await canManageOrgOwners(env, orgId, ctx))) {
    return json({ success: false, error: OWNER_SEAT_FORBIDDEN }, 403, origin);
  }

  // Check member limit
  const org = await env.DB.prepare("SELECT max_members, status FROM organizations WHERE id = ?")
    .bind(orgId).first<{ max_members: number; status: string | null }>();
  // Org suspension: no new invitations (it reaches here only for super_admin —
  // requireOrgMember refuses members of a suspended org).
  if (org && org.status !== "active") {
    await audit(env, {
      action: "invite_refused_org_suspended",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: String(orgId),
      details: { via: "create", org_id: orgId, email: body.email, org_role: orgRole },
      outcome: "denied",
      request,
    });
    return json({ success: false, error: "Organization is suspended" }, 409, origin);
  }
  if (org) {
    const memberCount = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM org_members WHERE org_id = ? AND status = 'active'",
    ).bind(orgId).first<{ cnt: number }>();
    if (memberCount && memberCount.cnt >= org.max_members) {
      return json({ success: false, error: "Organization has reached its member limit" }, 400, origin);
    }
  }

  // Generate invite token
  const rawToken = generateInviteToken();
  const tokenHash = await hashToken(rawToken);
  const id = crypto.randomUUID();

  // The invitation has platform role "client" and org context
  await env.DB.prepare(
    `INSERT INTO invitations (id, email, role, token_hash, invited_by, expires_at, org_id, org_role)
     VALUES (?, ?, 'client', ?, ?, datetime('now', '+${INVITE_EXPIRY_HOURS} hours'), ?, ?)`,
  ).bind(id, body.email.toLowerCase(), tokenHash, ctx.userId, orgId, orgRole).run();

  await audit(env, {
    action: "org_invite_created",
    userId: ctx.userId,
    resourceType: "invitation",
    resourceId: id,
    details: { email: body.email, org_id: orgId, org_role: orgRole },
    request,
  });

  const inviteUrl = `${new URL(request.url).origin}/invite?token=${rawToken}`;

  // Send invitation email via Resend
  let emailSent = false;
  if (env.RESEND_API_KEY) {
    // Look up org name and inviter name for the email
    const orgRow = await env.DB.prepare("SELECT name FROM organizations WHERE id = ?")
      .bind(orgId).first<{ name: string }>();
    const inviterRow = await env.DB.prepare("SELECT name, email FROM users WHERE id = ?")
      .bind(ctx.userId).first<{ name: string; email: string }>();

    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000).toISOString();

    const emailResult = await sendInviteEmail(env.RESEND_API_KEY, {
      recipientEmail: body.email.toLowerCase(),
      orgName: orgRow?.name ?? "your organization",
      role: orgRole,
      // Staff are never named to a customer (owner decision 2026-10-04).
      invitedByName: isPlatformStaff(ctx.role)
        ? AVERROW_SOC_LABEL
        : (inviterRow?.name ?? inviterRow?.email ?? "A team member"),
      acceptUrl: inviteUrl,
      expiresAt,
    });
    emailSent = emailResult.ok;
  }

  return json({
    success: true,
    data: {
      id,
      email: body.email,
      org_role: orgRole,
      invite_url: inviteUrl,
      email_sent: emailSent,
      expires_in_hours: INVITE_EXPIRY_HOURS,
    },
  }, 201, origin);
}

// ─── Org Admin: Remove Member ─────────────────────────────────

export async function handleRemoveOrgMember(
  request: Request,
  env: Env,
  orgId: string,
  userId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  // Prevent removing yourself
  if (userId === ctx.userId) {
    return json({ success: false, error: "Cannot remove yourself from the organization" }, 400, origin);
  }

  const target = await env.DB.prepare(
    "SELECT role, provisioned_by FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, userId).first<{ role: string; provisioned_by: string | null }>();
  if (!target) {
    return json({ success: false, error: "Member not found or already removed" }, 404, origin);
  }
  if (target.role === "owner" && !(await canManageOrgOwners(env, orgId, ctx))) {
    return json({ success: false, error: OWNER_SEAT_FORBIDDEN }, 403, origin);
  }

  // Never leave the org with zero active owners. The guard lives in the
  // UPDATE itself so a concurrent removal can't race past a separate read;
  // removing the lead-conversion placeholder while a customer owner exists
  // (the normal hand-off) still passes.
  // `AND role = ?` pins the write to the role the owner-seat check above was
  // decided on (optimistic concurrency): a member promoted to owner between
  // that read and this write isn't removed by a caller who may not touch owners.
  const result = await env.DB.prepare(
    `UPDATE org_members SET status = 'removed', deprovisioned_at = datetime('now')
     WHERE org_id = ? AND user_id = ? AND status = 'active' AND role = ?
       AND (role <> 'owner' OR EXISTS (
         SELECT 1 FROM org_members o2
         WHERE o2.org_id = ? AND o2.role = 'owner' AND o2.status = 'active' AND o2.user_id <> ?))`,
  ).bind(orgId, userId, target.role, orgId, userId).run();

  if (!result.meta.changes) {
    return memberWriteConflict(env, orgId, userId, target.role, "Member not found or already removed", origin);
  }

  await audit(env, {
    action: "org_member_removed",
    userId: ctx.userId,
    resourceType: "org_member",
    resourceId: userId,
    details: { org_id: orgId, role: target.role, provisioned_by: target.provisioned_by },
    request,
  });

  return json({ success: true, data: { message: "Member removed" } }, 200, origin);
}

// ─── Org Admin: Update Member Role ────────────────────────────

export async function handleUpdateOrgMember(
  request: Request,
  env: Env,
  orgId: string,
  userId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const body = await request.json().catch(() => null) as { role?: string } | null;
  if (!body?.role || !VALID_ORG_ROLES.includes(body.role)) {
    return json({ success: false, error: `Invalid role. Must be one of: ${VALID_ORG_ROLES.join(", ")}` }, 400, origin);
  }

  // Same owner-seat rule as handleOrgInvite — otherwise an org admin could
  // PATCH themselves (or anyone) to owner, or demote the owner.
  const target = await env.DB.prepare(
    "SELECT role, provisioned_by FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, userId).first<{ role: string; provisioned_by: string | null }>();
  if (!target) {
    return json({ success: false, error: "Member not found" }, 404, origin);
  }
  if ((body.role === "owner" || target.role === "owner") && !(await canManageOrgOwners(env, orgId, ctx))) {
    return json({ success: false, error: OWNER_SEAT_FORBIDDEN }, 403, origin);
  }
  // The lead-conversion placeholder is a temporary staff OWNER seat, never a
  // working membership: demoting it would leave a staff account holding a
  // customer admin/analyst/viewer role. It ends by being replaced (owner
  // invite, PATCH a real member → owner, transfer) or removed.
  if (target.provisioned_by === LEAD_CONVERSION_PROVISIONED_BY && body.role !== "owner") {
    return json({ success: false, error: PLACEHOLDER_ROLE_CONFLICT }, 409, origin);
  }

  // Demoting an owner must leave another active owner (atomic, as in remove).
  // `AND role = ?` pins the write to the role the owner-seat check was
  // decided on (optimistic concurrency → 409 on a concurrent change).
  const updateRole = env.DB.prepare(
    `UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ? AND status = 'active' AND role = ?
       AND (role <> 'owner' OR ? = 'owner' OR EXISTS (
         SELECT 1 FROM org_members o2
         WHERE o2.org_id = ? AND o2.role = 'owner' AND o2.status = 'active' AND o2.user_id <> ?))`,
  ).bind(body.role, orgId, userId, target.role, body.role, orgId, userId);

  // Promoting a real (non-placeholder) member to owner ends the
  // lead-conversion placeholder's job, as transfer-ownership and owner-invite
  // acceptance already do: deactivate this org's placeholder rows in the same
  // batch. The statement re-checks that the new owner row is active, so it is
  // a no-op when the guarded role write matched 0 rows.
  const promotesRealOwner = body.role === "owner" && target.provisioned_by !== LEAD_CONVERSION_PROVISIONED_BY;
  const results = promotesRealOwner
    ? await env.DB.batch([updateRole, deactivateOrgPlaceholdersStmt(env.DB, orgId, userId)])
    : [await updateRole.run()];

  // The placeholder statement re-checks its own precondition, so it can
  // apply even when the role write matched 0 rows (the target was made owner
  // concurrently) — audit whatever it actually changed, on either branch.
  const placeholdersRemoved = promotesRealOwner ? Number(results[1]?.meta?.changes ?? 0) : 0;
  if (placeholdersRemoved > 0) {
    await audit(env, {
      action: "lead_conversion_placeholder_removed",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: orgId,
      details: { reason: "member_promoted_to_owner", new_owner_user_id: userId, placeholders_removed: placeholdersRemoved },
      request,
    });
  }

  if (!Number(results[0]?.meta?.changes ?? 0)) {
    return memberWriteConflict(env, orgId, userId, target.role, "Member not found", origin);
  }

  await audit(env, {
    action: "org_member_role_updated",
    userId: ctx.userId,
    resourceType: "org_member",
    resourceId: userId,
    details: { org_id: orgId, new_role: body.role },
    request,
  });

  return json({ success: true, data: { message: "Member role updated" } }, 200, origin);
}

// ─── Super Admin: Assign Brand ────────────────────────────────

/**
 * Owner decision 2026-11-30: ONLY a platform `super_admin` may add or remove
 * an organization's brands. `org_brands` has no brand_id uniqueness, so an org
 * owner/admin who could claim a brand could claim ANY brand (even one another
 * org holds) and then read its threats / alerts / lookalikes / takedowns
 * through the tenant routes and queue its 90-day alert backfill. Every other
 * caller (org owner/admin, client, and every other staff role: admin,
 * analyst, auditor, ...) gets a 403. The route keeps `requireOrgMember` as the
 * outer net; this check is the gate. (Setting the primary brand only reorders
 * an org's existing brands and stays `requireOrgAdmin`.)
 */
export const ORG_BRAND_CHANGE_FORBIDDEN_ERROR =
  "Only Averrow can add or remove an organization's brands. Contact support.";

function refuseNonSuperAdminBrandChange(ctx: AuthContext, origin: string | null): Response | null {
  if (ctx.role === "super_admin") return null;
  return json({ success: false, error: ORG_BRAND_CHANGE_FORBIDDEN_ERROR }, 403, origin);
}


export async function handleAssignOrgBrand(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
  workerCtx?: ExecutionContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  const denied = refuseNonSuperAdminBrandChange(ctx, origin);
  if (denied) return denied;

  const body = await request.json().catch(() => null) as {
    brand_id?: string;
    is_primary?: boolean;
  } | null;

  if (!body?.brand_id) return json({ success: false, error: "brand_id is required" }, 400, origin);

  // Check max_brands limit
  const org = await env.DB.prepare("SELECT max_brands FROM organizations WHERE id = ?")
    .bind(orgId).first<{ max_brands: number }>();
  if (org) {
    const brandCount = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM org_brands WHERE org_id = ?",
    ).bind(orgId).first<{ cnt: number }>();
    if (brandCount && brandCount.cnt >= org.max_brands) {
      return json({ success: false, error: "Organization has reached its brand limit" }, 400, origin);
    }
  }

  try {
    await insertOrgBrand(env, orgId, body.brand_id, body.is_primary === true);

    // Enroll in the monitoring watchlist so the dark-web + app-store scanners
    // pick the brand up (their needsSeed step then creates the per-platform
    // brand_monitor_schedule rows). Without this, an org-assigned brand was
    // never monitored by those scanners. Best-effort — never block assignment.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO monitored_brands (brand_id, tenant_id, added_by, status)
       VALUES (?, '__internal__', ?, 'active')`,
    ).bind(body.brand_id, ctx.userId).run().catch((err) =>
      console.error('[assign_org_brand] monitored_brands enroll failed:', err));

    // NX2: same backfill-on-claim as handleCreateOrg / handleConvertLeadToTenant,
    // queued for Navigator (lib/alert-backfill.ts); idempotent.
    await scheduleBrandAlertBackfill(env, workerCtx, body.brand_id, "assign_org_brand");
    // Owned now → start lookalike takedown drafting immediately
    // (best-effort, deferred, never throws).
    scheduleOwnedLookalikeDrafts(env, workerCtx, body.brand_id, orgId, 'assign_org_brand');
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("UNIQUE")) {
      return json({ success: false, error: "Brand already assigned to this organization" }, 409, origin);
    }
    throw err;
  }

  await audit(env, {
    action: "org_brand_assigned",
    userId: ctx.userId,
    resourceType: "org_brand",
    resourceId: body.brand_id,
    details: { org_id: orgId, is_primary: body.is_primary },
    request,
  });

  return json({ success: true, data: { message: "Brand assigned" } }, 201, origin);
}

// ─── Super Admin: Remove Brand ────────────────────────────────

export async function handleRemoveOrgBrand(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  const denied = refuseNonSuperAdminBrandChange(ctx, origin);
  if (denied) return denied;

  const result = await env.DB.prepare(
    "DELETE FROM org_brands WHERE org_id = ? AND brand_id = ?",
  ).bind(orgId, brandId).run();

  if (!result.meta.changes) {
    return json({ success: false, error: "Brand not found in organization" }, 404, origin);
  }

  await audit(env, {
    action: "org_brand_removed",
    userId: ctx.userId,
    resourceType: "org_brand",
    resourceId: brandId,
    details: { org_id: orgId },
    request,
  });

  return json({ success: true, data: { message: "Brand removed" } }, 200, origin);
}

// ─── Org Admin: Set Primary Brand ─────────────────────────────

/**
 * PATCH /api/orgs/:orgId/brands/:brandId — body `{ "is_primary": true }`.
 * Makes this brand the org's single primary brand: one batch clears every
 * other brand's flag and sets this one. Only `is_primary: true` is accepted
 * (an org always keeps a primary once one is chosen; to move it, mark a
 * different brand) — anything else is 400. Gate: `requireOrgAdmin`
 * (super_admin, or an org admin/owner of THIS org). Looser than assign /
 * remove brand (super_admin only, owner decision 2026-11-30) on purpose: it
 * only reorders brands the org already holds and never claims one.
 * `is_primary` only drives sort order in tenant module views.
 */
export async function handleSetOrgBrandPrimary(
  request: Request,
  env: Env,
  orgId: string,
  brandId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const body = await request.json().catch(() => null) as { is_primary?: unknown } | null;
  if (body?.is_primary !== true) {
    return json({ success: false, error: "Body must be { is_primary: true }" }, 400, origin);
  }

  // Both statements are guarded on the brand being assigned to the org, so an
  // unassigned brand changes nothing (the org's current primary survives).
  const assigned = "EXISTS (SELECT 1 FROM org_brands WHERE org_id = ? AND brand_id = ?)";
  const db = store(env, "core");
  const [, setRes] = await db.batch([
    db.prepare(
      `UPDATE org_brands SET is_primary = 0
        WHERE org_id = ? AND brand_id <> ? AND ${assigned}`,
    ).bind(orgId, brandId, orgId, brandId),
    db.prepare(
      `UPDATE org_brands SET is_primary = 1
        WHERE org_id = ? AND brand_id = ? AND ${assigned}`,
    ).bind(orgId, brandId, orgId, brandId),
  ]);

  if (!Number(setRes?.meta?.changes ?? 0)) {
    return json({ success: false, error: "Brand not found in organization" }, 404, origin);
  }

  await audit(env, {
    action: "org_brand_primary_set",
    userId: ctx.userId,
    resourceType: "org_brand",
    resourceId: brandId,
    details: { org_id: orgId, is_primary: true },
    request,
  });

  return json({
    success: true,
    data: { org_id: Number(orgId), brand_id: brandId, is_primary: true },
  }, 200, origin);
}

// ─── Org Member: List Brands ──────────────────────────────────

export async function handleListOrgBrands(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin" && ctx.orgId !== orgId) {
    return json({ success: false, error: "Not a member of this organization" }, 403, origin);
  }

  const { results } = await env.DB.prepare(`
    SELECT ob.id, ob.brand_id, ob.is_primary, ob.created_at,
           b.name AS brand_name, b.canonical_domain, b.sector, b.threat_count
    FROM org_brands ob
    JOIN brands b ON b.id = ob.brand_id
    WHERE ob.org_id = ?
    ORDER BY ob.created_at
  `).bind(orgId).all();

  return json({ success: true, data: results }, 200, origin);
}

// ─── Org Admin: List Pending Invites ─────────────────────────

export async function handleListOrgInvites(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const { results } = await env.DB.prepare(`
    SELECT id, email, org_role, created_at, expires_at
    FROM invitations
    WHERE org_id = ? AND status = 'pending'
    ORDER BY created_at DESC
  `).bind(orgId).all();

  return json({ success: true, data: results }, 200, origin);
}

// ─── Org Admin: Revoke Pending Invite ────────────────────────

export async function handleRevokeOrgInvite(
  request: Request,
  env: Env,
  orgId: string,
  inviteId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  // Verify invitation belongs to this org
  const invite = await env.DB.prepare(
    "SELECT id, org_role FROM invitations WHERE id = ? AND org_id = ? AND status = 'pending'",
  ).bind(inviteId, orgId).first<{ id: string; org_role: string | null }>();

  if (!invite) {
    return json({ success: false, error: "Invitation not found or already used" }, 404, origin);
  }
  // An owner invite is an owner seat: same rule as creating one.
  if (invite.org_role === "owner" && !(await canManageOrgOwners(env, orgId, ctx))) {
    return json({ success: false, error: OWNER_SEAT_FORBIDDEN }, 403, origin);
  }

  await env.DB.prepare(
    "UPDATE invitations SET status = 'revoked' WHERE id = ?",
  ).bind(inviteId).run();

  await audit(env, {
    action: "org_invite_revoked",
    userId: ctx.userId,
    resourceType: "invitation",
    resourceId: inviteId,
    details: { org_id: orgId },
    request,
  });

  return json({ success: true, data: { message: "Invitation revoked" } }, 200, origin);
}

// ─── Org Admin: Resend Pending Invite ────────────────────────
//
// Rotates the invite token + bumps expires_at, then re-sends the
// email. Old token-bearing links stop working — that's deliberate;
// it bounds the blast radius if an earlier link leaked.

export async function handleResendOrgInvite(
  request: Request,
  env: Env,
  orgId: string,
  inviteId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const invite = await env.DB.prepare(
    `SELECT id, email, org_role FROM invitations
     WHERE id = ? AND org_id = ? AND status = 'pending'`,
  ).bind(inviteId, orgId).first<{ id: string; email: string; org_role: string }>();

  if (!invite) {
    return json({ success: false, error: "Invitation not found or already used" }, 404, origin);
  }
  // Org suspension: re-sending would mail a link that can't be used.
  if (!(await isInviteOrgActive(store(env, "core"), Number(orgId)))) {
    await audit(env, {
      action: "invite_refused_org_suspended",
      userId: ctx.userId,
      resourceType: "invitation",
      resourceId: invite.id,
      details: { via: "resend", org_id: orgId },
      outcome: "denied",
      request,
    });
    return json({ success: false, error: "Organization is suspended" }, 409, origin);
  }
  // Re-sending rotates the token and extends the expiry — for an owner
  // invite that re-grants an owner seat, so it needs the owner-seat rule.
  if (invite.org_role === "owner" && !(await canManageOrgOwners(env, orgId, ctx))) {
    return json({ success: false, error: OWNER_SEAT_FORBIDDEN }, 403, origin);
  }

  const rawToken = generateInviteToken();
  const tokenHash = await hashToken(rawToken);

  await env.DB.prepare(
    `UPDATE invitations
     SET token_hash = ?,
         expires_at = datetime('now', '+${INVITE_EXPIRY_HOURS} hours')
     WHERE id = ?`,
  ).bind(tokenHash, inviteId).run();

  await audit(env, {
    action: "org_invite_resent",
    userId: ctx.userId,
    resourceType: "invitation",
    resourceId: inviteId,
    details: { org_id: orgId, email: invite.email },
    request,
  });

  const inviteUrl = `${new URL(request.url).origin}/invite?token=${rawToken}`;

  let emailSent = false;
  if (env.RESEND_API_KEY) {
    const orgRow = await env.DB.prepare("SELECT name FROM organizations WHERE id = ?")
      .bind(orgId).first<{ name: string }>();
    const inviterRow = await env.DB.prepare("SELECT name, email FROM users WHERE id = ?")
      .bind(ctx.userId).first<{ name: string; email: string }>();
    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000).toISOString();
    const emailResult = await sendInviteEmail(env.RESEND_API_KEY, {
      recipientEmail: invite.email,
      orgName: orgRow?.name ?? "your organization",
      role: invite.org_role,
      // Staff are never named to a customer (owner decision 2026-10-04).
      invitedByName: isPlatformStaff(ctx.role)
        ? AVERROW_SOC_LABEL
        : (inviterRow?.name ?? inviterRow?.email ?? "A team member"),
      acceptUrl: inviteUrl,
      expiresAt,
    });
    emailSent = emailResult.ok;
  }

  return json({
    success: true,
    data: {
      id: inviteId,
      email: invite.email,
      org_role: invite.org_role,
      invite_url: inviteUrl,
      email_sent: emailSent,
      expires_in_hours: INVITE_EXPIRY_HOURS,
    },
  }, 200, origin);
}

// ─── Org Owner: Transfer Ownership ────────────────────────────
//
// Atomically: promotes the target member to 'owner' and demotes the
// transferring owner to 'admin'. Caller must be an active owner of this org
// (read from D1) or a super_admin; the target must be an active member.
// An org can hold several owners (owner invites, PATCH → owner), so the
// transferring owner is the CALLER's own row when the caller is an owner;
// a super_admin without one transfers from a deterministic pick that
// prefers a real (non-placeholder) owner.

export async function handleTransferOwnership(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin" && ctx.orgId !== orgId) {
    return json({ success: false, error: "Not a member of this organization" }, 403, origin);
  }

  const body = await request.json().catch(() => null) as { new_owner_user_id?: string } | null;
  if (!body?.new_owner_user_id) {
    return json({ success: false, error: "new_owner_user_id is required" }, 400, origin);
  }
  const targetUserId = body.new_owner_user_id;

  // The caller's own CURRENT row (D1, not the JWT org_role claim, which is
  // stale after a PATCH → owner until the next refresh, and after a transfer).
  const callerRow = await env.DB.prepare(
    "SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, ctx.userId).first<{ role: string }>();

  let currentOwnerId: string;
  if (callerRow?.role === "owner") {
    currentOwnerId = ctx.userId;
  } else if (ctx.role === "super_admin") {
    const pick = await env.DB.prepare(
      `SELECT user_id FROM org_members
       WHERE org_id = ? AND role = 'owner' AND status = 'active'
       ORDER BY (provisioned_by IS ?) ASC, id ASC
       LIMIT 1`,
    ).bind(orgId, LEAD_CONVERSION_PROVISIONED_BY).first<{ user_id: string }>();
    if (!pick) {
      return json({ success: false, error: "No active owner found for this organization" }, 409, origin);
    }
    currentOwnerId = String(pick.user_id);
  } else {
    return json({ success: false, error: "Only the current owner can transfer ownership" }, 403, origin);
  }

  if (currentOwnerId === targetUserId) {
    return json({ success: false, error: "Target user is already the owner" }, 400, origin);
  }

  const target = await env.DB.prepare(
    `SELECT user_id, role, provisioned_by FROM org_members
     WHERE org_id = ? AND user_id = ? AND status = 'active'
     LIMIT 1`,
  ).bind(orgId, targetUserId).first<{ user_id: string; role: string; provisioned_by: string | null }>();

  if (!target) {
    return json({ success: false, error: "Target user is not an active member of this organization" }, 404, origin);
  }
  // Never hand ownership TO the lead-conversion placeholder (a staff
  // account's temporary seat): the transferring real owner would be demoted
  // and the org left owned by staff only.
  if (target.provisioned_by === LEAD_CONVERSION_PROVISIONED_BY) {
    return json({ success: false, error: "Cannot transfer ownership to the lead-conversion placeholder; transfer to a customer member" }, 400, origin);
  }

  // One D1 batch = one transaction, executed serially with no other writer
  // interleaving. Rows can still change between the reads above and the
  // batch (concurrent remove / demote), so every statement re-checks the
  // state it depends on IN SQL, chained so they land all-or-nothing:
  //   1. promote: target still an active member AND the transferring owner
  //      still an active owner;
  //   2. demote: transferring owner still an active owner AND the target is
  //      now an active owner (i.e. 1 applied);
  //   3. placeholders: target is an active owner (it is never itself a
  //      placeholder — refused above).
  // A 0-row write isn't an error, so D1 won't roll back on it — the chaining
  // is what makes "1 matched 0 rows" imply "nothing changed". We detect that
  // from results[0].meta.changes and return 409; the org never loses its
  // last active owner.
  // (These UPDATEs used to also set `updated_at`, a column org_members has
  // never had — every transfer threw "no such column". Removed.)
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE org_members SET role = 'owner'
       WHERE org_id = ? AND user_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM org_members co
                     WHERE co.org_id = ? AND co.user_id = ? AND co.role = 'owner' AND co.status = 'active')`,
    ).bind(orgId, targetUserId, orgId, currentOwnerId),
    env.DB.prepare(
      `UPDATE org_members SET role = 'admin'
       WHERE org_id = ? AND user_id = ? AND role = 'owner' AND status = 'active'
         AND EXISTS (SELECT 1 FROM org_members nw
                     WHERE nw.org_id = ? AND nw.user_id = ? AND nw.role = 'owner' AND nw.status = 'active')`,
    ).bind(orgId, currentOwnerId, orgId, targetUserId),
    deactivateOrgPlaceholdersStmt(env.DB, orgId, targetUserId),
  ]);
  // Statement 3 re-checks its own precondition, so it can apply even when
  // the promote matched 0 rows (target made owner concurrently) — audit what
  // it actually changed before the 409 too.
  const placeholdersRemoved = Number(results[2]?.meta?.changes ?? 0);
  if (placeholdersRemoved > 0) {
    await audit(env, {
      action: "lead_conversion_placeholder_removed",
      userId: ctx.userId,
      resourceType: "organization",
      resourceId: orgId,
      details: { reason: "ownership_transferred", new_owner_user_id: targetUserId, placeholders_removed: placeholdersRemoved },
      request,
    });
  }
  if (!Number(results[0]?.meta?.changes ?? 0)) {
    return json({ success: false, error: "Ownership changed concurrently (the target or the current owner is no longer active); reload and retry" }, 409, origin);
  }

  await audit(env, {
    action: "org_ownership_transferred",
    userId: ctx.userId,
    resourceType: "organization",
    resourceId: orgId,
    details: {
      previous_owner_user_id: currentOwnerId,
      new_owner_user_id: targetUserId,
      previous_role_of_new_owner: target.role,
    },
    request,
  });

  return json({
    success: true,
    data: {
      org_id: orgId,
      previous_owner_user_id: currentOwnerId,
      new_owner_user_id: targetUserId,
    },
  }, 200, origin);
}

// ─── Org Admin: Update Webhook Config ────────────────────────

export async function handleUpdateWebhook(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const body = await request.json().catch(() => null) as {
    webhook_url?: string;
    webhook_events?: string[];
  } | null;

  if (!body) return json({ success: false, error: "No update data provided" }, 400, origin);

  const sets: string[] = [];
  const vals: unknown[] = [];

  if (body.webhook_url !== undefined) {
    // SSRF guard (audit M1): reject private/internal/platform targets.
    // Empty string / null clears the webhook, which is always allowed.
    if (body.webhook_url) {
      const guard = validateOutboundWebhookUrl(body.webhook_url);
      if (!guard.ok) return json({ success: false, error: guard.reason }, 400, origin);
    }
    sets.push("webhook_url = ?");
    vals.push(body.webhook_url || null);
  }

  if (body.webhook_events !== undefined) {
    sets.push("webhook_events = ?");
    vals.push(JSON.stringify(body.webhook_events));
  }

  if (sets.length === 0) return json({ success: false, error: "No valid fields to update" }, 400, origin);

  // Auto-generate secret if setting webhook_url for the first time
  let newSecret: string | null = null;
  if (body.webhook_url) {
    const existing = await env.DB.prepare(
      "SELECT webhook_secret FROM organizations WHERE id = ?",
    ).bind(orgId).first<{ webhook_secret: string | null }>();

    if (!existing?.webhook_secret) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      newSecret = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
      sets.push("webhook_secret = ?");
      vals.push(newSecret);
    }
  }

  sets.push("updated_at = datetime('now')");
  vals.push(orgId);

  await env.DB.prepare(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...vals).run();

  await audit(env, {
    action: "webhook_config_updated",
    userId: ctx.userId,
    resourceType: "organization",
    resourceId: orgId,
    // Never log the full URL: Slack/Teams-style webhook URLs embed their
    // credential, and audit_log is readable by view_audit roles.
    // undefined (unchanged) is dropped by JSON; "" (cleared) logs null.
    details: {
      webhook_url: body.webhook_url === undefined ? undefined : redactWebhookUrl(body.webhook_url),
      webhook_events: body.webhook_events,
    },
    request,
  });

  const responseData: Record<string, unknown> = { message: "Webhook configuration updated" };
  if (newSecret) {
    responseData.webhook_secret = newSecret;
  }

  return json({ success: true, data: responseData }, 200, origin);
}

// ─── Org Owner: Regenerate Webhook Secret ────────────────────

export async function handleRegenerateSecret(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    if (ctx.orgRole !== "owner") return json({ success: false, error: "Only the org owner can regenerate the webhook secret" }, 403, origin);
  }

  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const newSecret = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");

  await env.DB.prepare(
    "UPDATE organizations SET webhook_secret = ?, updated_at = datetime('now') WHERE id = ?",
  ).bind(newSecret, orgId).run();

  await audit(env, {
    action: "webhook_secret_regenerated",
    userId: ctx.userId,
    resourceType: "organization",
    resourceId: orgId,
    details: {},
    request,
  });

  return json({ success: true, data: { webhook_secret: newSecret } }, 200, origin);
}

// ─── Org Admin: Test Webhook ─────────────────────────────────

export async function handleTestWebhook(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const result = await sendTestWebhook(env, Number(orgId));

  return json({
    success: result.success,
    data: {
      status: result.status,
      error: result.error,
    },
  }, result.success ? 200 : 502, origin);
}

// ─── Org Admin: Get Webhook Config ───────────────────────────

export async function handleGetWebhookConfig(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }

  const org = await env.DB.prepare(
    "SELECT webhook_url, webhook_secret, webhook_events, webhook_failures_24h, webhook_last_success, webhook_last_failure FROM organizations WHERE id = ?",
  ).bind(orgId).first<{
    webhook_url: string | null;
    webhook_secret: string | null;
    webhook_events: string | null;
    webhook_failures_24h: number;
    webhook_last_success: string | null;
    webhook_last_failure: string | null;
  }>();

  if (!org) return json({ success: false, error: "Organization not found" }, 404, origin);

  let events: string[] = [];
  if (org.webhook_events) {
    try { events = JSON.parse(org.webhook_events); } catch { /* default empty */ }
  }

  return json({
    success: true,
    data: {
      webhook_url: org.webhook_url,
      has_secret: !!org.webhook_secret,
      webhook_events: events,
      webhook_failures_24h: org.webhook_failures_24h ?? 0,
      webhook_last_success: org.webhook_last_success,
      webhook_last_failure: org.webhook_last_failure,
    },
  }, 200, origin);
}

// ═══════════════════════════════════════════════════════════════
// API KEYS
// ═══════════════════════════════════════════════════════════════

export function requireOrgAdmin(ctx: AuthContext, orgId: string, origin: string | null): Response | null {
  if (ctx.role !== "super_admin") {
    if (ctx.orgId !== orgId) return json({ success: false, error: "Not a member of this organization" }, 403, origin);
    const level = ORG_ROLE_HIERARCHY[ctx.orgRole ?? ""] ?? 0;
    if (level < (ORG_ROLE_HIERARCHY.admin ?? 3)) return json({ success: false, error: "Requires org role: admin or higher" }, 403, origin);
  }
  return null;
}

// ─── List API Keys ──────────────────────────────────────────

export async function handleListApiKeys(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const { results } = await env.DB.prepare(`
    SELECT id, name, key_prefix, scopes, last_used_at, expires_at, created_by, created_at, revoked_at
    FROM org_api_keys
    WHERE org_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC
  `).bind(orgId).all<Record<string, unknown>>();

  // A customer never sees a staff creator's id ("Averrow SOC" instead).
  const data = isPlatformStaff(ctx.role)
    ? (results ?? [])
    : await maskTenantUserRefsForRows(env, results ?? [], { created_by: "created_by_name" });

  return json({ success: true, data }, 200, origin);
}

// ─── Create API Key ─────────────────────────────────────────

export async function handleCreateApiKey(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const body = await request.json().catch(() => null) as {
    name?: string;
    scopes?: string[];
    expires_at?: string;
  } | null;

  if (!body?.name) return json({ success: false, error: "Key name is required" }, 400, origin);

  const fullKey = `avr_live_${crypto.randomUUID().replace(/-/g, "")}`;
  const prefix = fullKey.slice(0, 16);
  const keyHash = await sha256(fullKey);
  const scopes = body.scopes ?? ["threats:read"];

  await env.DB.prepare(`
    INSERT INTO org_api_keys (org_id, name, key_prefix, key_hash, scopes, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    orgId,
    body.name,
    prefix,
    keyHash,
    JSON.stringify(scopes),
    body.expires_at ?? null,
    ctx.userId,
  ).run();

  await audit(env, {
    action: "api_key_created",
    userId: ctx.userId,
    resourceType: "api_key",
    resourceId: prefix,
    details: { org_id: orgId, name: body.name, scopes },
    request,
  });

  return json({
    success: true,
    data: {
      key: fullKey,
      prefix,
      name: body.name,
      scopes,
      message: "Store this key securely. It will not be shown again.",
    },
  }, 201, origin);
}

// ─── Revoke API Key ─────────────────────────────────────────

export async function handleRevokeApiKey(
  request: Request,
  env: Env,
  orgId: string,
  keyId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const result = await env.DB.prepare(
    "UPDATE org_api_keys SET revoked_at = datetime('now') WHERE id = ? AND org_id = ? AND revoked_at IS NULL",
  ).bind(keyId, orgId).run();

  if (!result.meta.changes) {
    return json({ success: false, error: "API key not found or already revoked" }, 404, origin);
  }

  await audit(env, {
    action: "api_key_revoked",
    userId: ctx.userId,
    resourceType: "api_key",
    resourceId: keyId,
    details: { org_id: orgId },
    request,
  });

  return json({ success: true, data: { message: "API key revoked" } }, 200, origin);
}

// ═══════════════════════════════════════════════════════════════
// INTEGRATIONS
// ═══════════════════════════════════════════════════════════════

// ─── List Integrations ──────────────────────────────────────

export async function handleListIntegrations(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const { results } = await env.DB.prepare(`
    SELECT id, type, category, name, status, last_sync_at, last_error, events_sent, created_at, updated_at
    FROM org_integrations
    WHERE org_id = ?
    ORDER BY created_at DESC
  `).bind(orgId).all();

  return json({ success: true, data: results }, 200, origin);
}

// ─── Create Integration ─────────────────────────────────────

export async function handleCreateIntegration(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const body = await request.json().catch(() => null) as {
    type?: string;
    category?: string;
    name?: string;
    config?: Record<string, unknown>;
  } | null;

  if (!body?.type || !body?.category || !body?.name) {
    return json({ success: false, error: "type, category, and name are required" }, 400, origin);
  }

  // WS-B #4: config is wrapped via AES-GCM before storage. The helper
  // throws if INTEGRATION_CONFIG_KEY isn't set so we never silently
  // store plaintext.
  const { encryptConfig } = await import("../lib/integration-secret");
  const configStr = await encryptConfig(env, body.config ?? null);

  await env.DB.prepare(`
    INSERT INTO org_integrations (org_id, type, category, name, config_encrypted, status)
    VALUES (?, ?, ?, ?, ?, 'connected')
  `).bind(orgId, body.type, body.category, body.name, configStr).run();

  const integration = await env.DB.prepare(
    "SELECT * FROM org_integrations WHERE org_id = ? ORDER BY created_at DESC LIMIT 1",
  ).bind(orgId).first();

  await audit(env, {
    action: "integration_created",
    userId: ctx.userId,
    resourceType: "integration",
    resourceId: integration?.id as string,
    details: { org_id: orgId, type: body.type, category: body.category },
    request,
  });

  return json({ success: true, data: integration }, 201, origin);
}

// ─── Update Integration ─────────────────────────────────────

export async function handleUpdateIntegration(
  request: Request,
  env: Env,
  orgId: string,
  integrationId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const body = await request.json().catch(() => null) as {
    config?: Record<string, unknown>;
    status?: string;
  } | null;

  if (!body) return json({ success: false, error: "No update data provided" }, 400, origin);

  const sets: string[] = [];
  const vals: unknown[] = [];

  if (body.config !== undefined) {
    const { encryptConfig } = await import("../lib/integration-secret");
    sets.push("config_encrypted = ?");
    vals.push(await encryptConfig(env, body.config));
  }
  if (body.status !== undefined) {
    sets.push("status = ?");
    vals.push(body.status);
  }

  if (sets.length === 0) return json({ success: false, error: "No valid fields to update" }, 400, origin);

  sets.push("updated_at = datetime('now')");
  vals.push(integrationId, orgId);

  await env.DB.prepare(`UPDATE org_integrations SET ${sets.join(", ")} WHERE id = ? AND org_id = ?`)
    .bind(...vals).run();

  return json({ success: true, data: { message: "Integration updated" } }, 200, origin);
}

// ─── Delete Integration ─────────────────────────────────────

export async function handleDeleteIntegration(
  request: Request,
  env: Env,
  orgId: string,
  integrationId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const result = await env.DB.prepare(
    "DELETE FROM org_integrations WHERE id = ? AND org_id = ?",
  ).bind(integrationId, orgId).run();

  if (!result.meta.changes) {
    return json({ success: false, error: "Integration not found" }, 404, origin);
  }

  await audit(env, {
    action: "integration_deleted",
    userId: ctx.userId,
    resourceType: "integration",
    resourceId: integrationId,
    details: { org_id: orgId },
    request,
  });

  return json({ success: true, data: { message: "Integration removed" } }, 200, origin);
}

// ─── Test Integration Connection ────────────────────────────

export async function handleTestIntegration(
  request: Request,
  env: Env,
  orgId: string,
  integrationId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  const integration = await env.DB.prepare(
    "SELECT * FROM org_integrations WHERE id = ? AND org_id = ?",
  ).bind(integrationId, orgId).first();

  if (!integration) {
    return json({ success: false, error: "Integration not found" }, 404, origin);
  }

  // Connector-backed types (Splunk HEC, …) get a real connection test —
  // a live POST of a synthetic event. Other types keep the legacy
  // "config present → connected" behavior until they get a connector.
  const { testIntegrationConnection, CONNECTOR_INTEGRATION_TYPES } = await import("../lib/integration-delivery");
  const intType = integration.type as string;

  if (CONNECTOR_INTEGRATION_TYPES.has(intType)) {
    const result = await testIntegrationConnection(
      env, intType, integration.config_encrypted as string | null,
    );
    if (result.ok) {
      await env.DB.prepare(
        "UPDATE org_integrations SET status = 'connected', last_sync_at = datetime('now'), last_error = NULL, updated_at = datetime('now') WHERE id = ?",
      ).bind(integrationId).run();
      return json({ success: true, data: { status: "connected", message: "Connection test successful" } }, 200, origin);
    }
    const err = (result.error ?? "Connection test failed").slice(0, 500);
    await env.DB.prepare(
      "UPDATE org_integrations SET status = 'error', last_error = ?, updated_at = datetime('now') WHERE id = ?",
    ).bind(err, integrationId).run();
    return json({ success: false, data: { status: "error", message: err } }, 400, origin);
  }

  // Legacy fallback for types without a connector yet.
  if (integration.config_encrypted) {
    await env.DB.prepare(
      "UPDATE org_integrations SET status = 'connected', last_sync_at = datetime('now'), last_error = NULL, updated_at = datetime('now') WHERE id = ?",
    ).bind(integrationId).run();

    return json({ success: true, data: { status: "connected", message: "Connection test successful" } }, 200, origin);
  }

  return json({ success: false, data: { status: "error", message: "No configuration found" } }, 400, origin);
}

// ─── Integration Activity (data-out proof / compliance trail) ───

export async function handleIntegrationActivity(
  request: Request,
  env: Env,
  orgId: string,
  ctx: AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const denied = requireOrgAdmin(ctx, orgId, origin);
  if (denied) return denied;

  let deliveries: unknown[] = [];
  let tickets: unknown[] = [];

  try {
    const d = await env.DB.prepare(`
      SELECT d.id, d.event_type, d.status, d.http_status, d.error, d.created_at,
             i.name AS integration_name, i.type AS integration_type
      FROM integration_deliveries d
      JOIN org_integrations i ON i.id = d.integration_id
      WHERE d.org_id = ?
      ORDER BY d.created_at DESC
      LIMIT 50
    `).bind(orgId).all();
    deliveries = d.results;
  } catch {
    // integration_deliveries may not exist in this environment yet
  }

  try {
    const t = await env.DB.prepare(`
      SELECT t.id, t.source_type, t.source_id, t.external_key, t.external_url,
             t.status, t.created_at, t.updated_at,
             i.name AS integration_name, i.type AS integration_type
      FROM integration_tickets t
      JOIN org_integrations i ON i.id = t.integration_id
      WHERE t.org_id = ?
      ORDER BY t.updated_at DESC
      LIMIT 50
    `).bind(orgId).all();
    tickets = t.results;
  } catch {
    // integration_tickets may not exist in this environment yet
  }

  return json({ success: true, data: { deliveries, tickets } }, 200, origin);
}

// ─── Bulk Re-Encrypt (WS-B #4 migration) ────────────────────
//
// One-shot admin endpoint: walks org_integrations, decrypts each
// row (falling back to legacy plaintext for un-prefixed values),
// and writes it back encrypted with the current key. Idempotent —
// already-encrypted rows round-trip with a fresh nonce, plaintext
// rows get wrapped, malformed rows are skipped and reported in the
// response so the operator can investigate them.
//
// Intended to be called once after the encryption helper ships,
// while INTEGRATION_CONFIG_KEY is configured. Returns a summary:
//   { total, encrypted, skipped_already_encrypted, errors[] }

export async function handleBulkRewrapIntegrations(
  request: Request,
  env: Env,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const { encryptConfig, decryptConfig, isEncrypted } = await import("../lib/integration-secret");

  const { results } = await env.DB.prepare(
    `SELECT id, config_encrypted FROM org_integrations WHERE config_encrypted IS NOT NULL`
  ).all<{ id: number; config_encrypted: string }>();

  let total = 0;
  let rewrapped = 0;
  const errors: Array<{ id: number; error: string }> = [];

  for (const row of results) {
    total += 1;
    try {
      // Decrypt handles both legacy plaintext and v1 ciphertext; the
      // re-encrypt step always writes a fresh nonce so rotating the
      // key later is a single call away.
      const cfg = await decryptConfig(env, row.config_encrypted);
      if (cfg == null) continue; // empty or unparseable — leave alone
      const next = await encryptConfig(env, cfg);
      await env.DB.prepare(
        `UPDATE org_integrations SET config_encrypted = ?, updated_at = datetime('now') WHERE id = ?`
      ).bind(next, row.id).run();
      rewrapped += 1;
    } catch (err) {
      errors.push({ id: row.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return json({
    success: true,
    data: {
      total,
      rewrapped,
      // Sanity-check breakdown: how many rows the operator was
      // looking at and which ones were already v1 to begin with.
      already_v1: results.filter((r) => isEncrypted(r.config_encrypted)).length,
      errors,
    },
  }, 200, origin);
}

// ─── Tier 3: abuse-mailbox responder branding + alias provisioning ───

interface AbuseBrandingInput {
  enabled?: unknown;
  from_name?: unknown;
  product_name?: unknown;
  tagline?: unknown;
  accent_color?: unknown;
  header_bg_color?: unknown;
  logo_url?: unknown;
  logo_alt?: unknown;
  subject_prefix?: unknown;
  website_url?: unknown;
  website_label?: unknown;
  report_url?: unknown;
  report_label?: unknown;
  footer_note?: unknown;
}

/**
 * GET the stored branding row for an org plus the RESOLVED branding the
 * responder would actually use (defaults merged + validated). Lets the
 * operator preview exactly what a reporter would receive.
 */
export async function handleGetAbuseBranding(
  request: Request,
  env: Env,
  orgId: string,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const id = Number(orgId);
  if (!Number.isInteger(id)) return json({ success: false, error: "Invalid org id" }, 400, origin);

  const { loadAbuseBranding } = await import("../lib/abuse-mailbox-branding");
  const row = await env.DB.prepare(
    `SELECT enabled, from_name, product_name, tagline, accent_color, header_bg_color,
            logo_url, logo_alt, subject_prefix, website_url, website_label,
            report_url, report_label, footer_note, updated_at
     FROM org_abuse_branding WHERE org_id = ?`,
  ).bind(id).first();
  const resolved = await loadAbuseBranding(env, id);

  const alias = await env.DB.prepare(
    "SELECT alias FROM org_abuse_aliases WHERE org_id = ? ORDER BY alias LIMIT 1",
  ).bind(id).first<{ alias: string }>().catch(() => null);

  return json({ success: true, data: { stored: row ?? null, resolved, alias: alias?.alias ?? null } }, 200, origin);
}

/**
 * Upsert the branding row. Stores raw values; validation/sanitization
 * happens at render time in lib/abuse-mailbox-branding so a bad value
 * degrades to the Averrow default for that field rather than 500-ing a
 * reporter's email.
 */
export async function handlePutAbuseBranding(
  request: Request,
  env: Env,
  orgId: string,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const id = Number(orgId);
  if (!Number.isInteger(id)) return json({ success: false, error: "Invalid org id" }, 400, origin);

  const org = await env.DB.prepare("SELECT id FROM organizations WHERE id = ?").bind(id).first();
  if (!org) return json({ success: false, error: "Organization not found" }, 404, origin);

  const body = await request.json().catch(() => null) as AbuseBrandingInput | null;
  if (!body) return json({ success: false, error: "Invalid body" }, 400, origin);

  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, 400) : null;
  const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;

  await env.DB.prepare(
    `INSERT INTO org_abuse_branding
       (org_id, enabled, from_name, product_name, tagline, accent_color, header_bg_color,
        logo_url, logo_alt, subject_prefix, website_url, website_label, report_url,
        report_label, footer_note, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(org_id) DO UPDATE SET
       enabled=excluded.enabled, from_name=excluded.from_name, product_name=excluded.product_name,
       tagline=excluded.tagline, accent_color=excluded.accent_color, header_bg_color=excluded.header_bg_color,
       logo_url=excluded.logo_url, logo_alt=excluded.logo_alt, subject_prefix=excluded.subject_prefix,
       website_url=excluded.website_url, website_label=excluded.website_label, report_url=excluded.report_url,
       report_label=excluded.report_label, footer_note=excluded.footer_note, updated_at=datetime('now')`,
  ).bind(
    id, enabled, str(body.from_name), str(body.product_name), str(body.tagline),
    str(body.accent_color), str(body.header_bg_color), str(body.logo_url), str(body.logo_alt),
    str(body.subject_prefix), str(body.website_url), str(body.website_label), str(body.report_url),
    str(body.report_label), str(body.footer_note),
  ).run();

  const { loadAbuseBranding } = await import("../lib/abuse-mailbox-branding");
  const resolved = await loadAbuseBranding(env, id);
  return json({ success: true, data: { resolved } }, 200, origin);
}

/**
 * Provision the per-tenant verify-<slug>@averrow.com inbound alias for an
 * org. Idempotent; reports a collision rather than hijacking an alias.
 */
export async function handleProvisionAbuseAlias(
  request: Request,
  env: Env,
  orgId: string,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const id = Number(orgId);
  if (!Number.isInteger(id)) return json({ success: false, error: "Invalid org id" }, 400, origin);

  const body = await request.json().catch(() => null) as { slug?: unknown } | null;
  const slugHint = body && typeof body.slug === "string" ? body.slug : null;

  const { provisionAbuseAlias } = await import("../lib/abuse-alias-provision");
  const result = await provisionAbuseAlias(env, id, slugHint);
  if (!result.ok) {
    return json({ success: false, error: result.reason ?? "provision-failed", alias: result.alias }, 400, origin);
  }
  return json({ success: true, data: result }, 200, origin);
}
