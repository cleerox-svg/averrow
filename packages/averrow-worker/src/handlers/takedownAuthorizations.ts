// Averrow — takedown authorization endpoints
//
// `GET /api/orgs/:orgId/takedown-authorization`
//   Tenant + super_admin can read the org's active authorization
//   (or null if not signed). Tenant client uses this to decide
//   whether to show the "sign authorization" CTA on the takedowns
//   page.
//
// `POST /api/admin/orgs/:orgId/takedown-authorization`
//   Super-admin-only. Records a freshly signed authorization on
//   behalf of a tenant. Once the tenant-side signing UI lands
//   (averrow-tenant Settings → Takedown Authorization page in
//   Phase B), the tenant route below replaces this admin path.
//
// `DELETE /api/orgs/:orgId/takedown-authorization`
//   Tenant admin or super_admin can revoke an active authorization.
//   Idempotent.

import { json } from "../lib/cors";
import type { Env } from "../types";
import { verifyOrgAccess } from "../middleware/auth";
import type { AuthContext } from "../middleware/auth";
import { refuseStaffTenantWrite } from "../lib/tenant-staff-guard";
import { audit } from "../lib/audit";
import { isOrgActive } from "../lib/org-status";
import { store } from "../lib/db-registry";
import { maskTenantUserRefsForRows } from "./tenantUserMasking";
import { MODULE_KEYS, type ModuleKey } from "../lib/entitlements";
import {
  getActiveAuthorization,
  recordSignedAuthorization,
  revokeAuthorization,
  normalizeScope,
  CURRENT_AGREEMENT_VERSION,
  type AuthorizationScope,
  type EscalationMode,
} from "../lib/takedown-authorizations";
import {
  POLICY_SEVERITIES,
  POLICY_TARGET_TYPES,
  POLICY_PROVIDER_TYPES,
} from "../lib/takedown-policy";

// ─── Org-access guard ──────────────────────────────────────────
// Members must be admin/owner to revoke; analyst/viewer are read-only.
const ADMIN_ROLES = new Set(["admin", "owner"]);

// The org role is read from org_members (D1), never the JWT claim, so a
// demoted or removed admin holding an old token is refused immediately.
async function canMutateAuthorization(env: Env, orgId: string, ctx: AuthContext): Promise<boolean> {
  if (ctx.role === "super_admin") return true;
  const row = await store(env, "core").prepare(
    "SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' LIMIT 1",
  ).bind(orgId, ctx.userId).first<{ role: string }>();
  return ADMIN_ROLES.has(row?.role ?? "");
}

// ─── GET /api/orgs/:orgId/takedown-authorization ───────────────

export async function handleGetActiveAuthorization(
  request: Request,
  env:     Env,
  orgId:   string,
  ctx:     AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessError = verifyOrgAccess(ctx, orgId);
  if (accessError) return json({ success: false, error: accessError }, 403, origin);

  const orgIdNum = Number(orgId);
  if (!Number.isFinite(orgIdNum)) {
    return json({ success: false, error: "Invalid organization id" }, 400, origin);
  }

  // Cached value stays raw; masking happens per response below.
  const auth = await getActiveAuthorization(env, orgIdNum);
  // Staff signer/revoker ids never reach the customer: null + "Averrow SOC".
  const [masked] = auth
    ? await maskTenantUserRefsForRows(
        env,
        [auth as unknown as Record<string, unknown>],
        { signed_by_user_id: "signed_by_name", revoked_by_user_id: "revoked_by_name" },
      )
    : [null];
  // A masked signer (staff or Former user — masking nulled the id) also
  // drops the signing IP / user agent: they identify the person behind the
  // "Averrow SOC" label. The revoke path records no ip/ua columns.
  let authorization = masked && auth && masked.signed_by_user_id === null && auth.signed_by_user_id
    ? { ...masked, signed_ip: null, signed_user_agent: null }
    : masked;
  // A staff-recorded Manual authorization never reads as customer-signed:
  // no customer signer, no ip/ua, and an explicit marker for the UI.
  if (authorization && auth?.scope.recorded_by === "averrow_staff") {
    authorization = {
      ...authorization, signed_by_user_id: null, signed_by_name: "Averrow SOC",
      signed_ip: null, signed_user_agent: null, recorded_by: "averrow_staff",
    };
  }
  return json({
    success: true,
    data: {
      org_id: orgIdNum,
      authorization,
    },
  }, 200, origin);
}

// ─── POST /api/admin/orgs/:orgId/takedown-authorization ─────────
// Body: { agreement_version, signed_by_user_id, scope: AuthorizationScope, signed_ip?, signed_user_agent? }

interface AdminRecordAuthorizationBody {
  agreement_version: string;
  signed_by_user_id: string;
  scope:             AuthorizationScope;
  signed_ip?:        string;
  signed_user_agent?: string;
}

function isModuleKey(k: unknown): k is ModuleKey {
  return typeof k === "string" && (MODULE_KEYS as readonly string[]).includes(k);
}

function isSubsetOf(arr: unknown, allowed: readonly string[]): boolean {
  return Array.isArray(arr) && arr.every((v) => typeof v === "string" && allowed.includes(v));
}

// Loose validation of an inbound scope body. Only `mode` is the new REQUIRED
// field (explicit consent) alongside at least one module; semi_auto_rules and
// the legacy boolean are optional (normalizeScope() derives the boolean from
// mode and backfills the rules before persistence).
function validateScope(scope: unknown): boolean {
  if (!scope || typeof scope !== "object") return false;
  const s = scope as Record<string, unknown>;
  if (!Array.isArray(s.modules) || !s.modules.every(isModuleKey)) return false;
  if (s.max_takedowns_per_month !== null && typeof s.max_takedowns_per_month !== "number") return false;
  if (s.escalation !== "auto_resubmit_on_pivot" && s.escalation !== "manual_only") return false;
  // Follow-up resubmission is automation: null (off) or a whole number of hours, 1-720.
  const fu = s.auto_followup_breached_sla_hours;
  if (fu !== null && (typeof fu !== "number" || !Number.isInteger(fu) || fu < 1 || fu > 720)) return false;
  if (s.high_risk_requires_per_takedown_approval !== undefined
      && typeof s.high_risk_requires_per_takedown_approval !== "boolean") return false;
  // Canonical posture is REQUIRED on signing (owner decision 2026-12-01):
  // automation is never implied, the signer must choose it explicitly.
  if (s.mode !== "off" && s.mode !== "semi_auto" && s.mode !== "auto") return false;
  // At least one module must be covered.
  if (s.modules.length === 0) return false;
  // Optional semi-auto criteria — each list, if present, must be a subset of
  // the canonical domain.
  if (s.semi_auto_rules !== undefined) {
    if (!s.semi_auto_rules || typeof s.semi_auto_rules !== "object") return false;
    const r = s.semi_auto_rules as Record<string, unknown>;
    if (r.auto_severities !== undefined && !isSubsetOf(r.auto_severities, POLICY_SEVERITIES)) return false;
    if (r.auto_target_types !== undefined && !isSubsetOf(r.auto_target_types, POLICY_TARGET_TYPES)) return false;
    if (r.auto_provider_types !== undefined && !isSubsetOf(r.auto_provider_types, POLICY_PROVIDER_TYPES)) return false;
  }
  return true;
}

const SCOPE_ERROR = `Invalid scope. modules must be a non-empty subset of [${MODULE_KEYS.join(", ")}]; max_takedowns_per_month, auto_followup_breached_sla_hours must be null or a whole number of hours from 1 to 720; escalation must be 'auto_resubmit_on_pivot' or 'manual_only'; mode is required and must be 'off', 'semi_auto' or 'auto'`;

export async function handleAdminRecordAuthorization(
  request: Request,
  env:     Env,
  orgId:   string,
  ctx:     AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (ctx.role !== "super_admin") {
    return json({ success: false, error: "Super admin required" }, 403, origin);
  }

  const orgIdNum = Number(orgId);
  if (!Number.isFinite(orgIdNum)) {
    return json({ success: false, error: "Invalid organization id" }, 400, origin);
  }

  let body: AdminRecordAuthorizationBody;
  try {
    body = await request.json<AdminRecordAuthorizationBody>();
  } catch {
    return json({ success: false, error: "Invalid JSON body" }, 400, origin);
  }

  if (typeof body.agreement_version !== "string" || !body.agreement_version.trim()) {
    return json({ success: false, error: "agreement_version is required" }, 400, origin);
  }
  if (typeof body.signed_by_user_id !== "string" || !body.signed_by_user_id.trim()) {
    return json({ success: false, error: "signed_by_user_id is required" }, 400, origin);
  }
  if (!validateScope(body.scope)) {
    return json({ success: false, error: SCOPE_ERROR }, 400, origin);
  }
  if (body.agreement_version !== CURRENT_AGREEMENT_VERSION) {
    return json({
      success: false,
      error: `agreement_version must be the current version (${CURRENT_AGREEMENT_VERSION})`,
    }, 409, origin);
  }
  // Staff may only record Manual: opting a customer into automation is the
  // customer's own explicit choice (owner decision 2026-12-01).
  if (body.scope.mode !== "off") {
    await audit(env, {
      action: "takedown_authorization_staff_record_refused", userId: ctx.userId,
      resourceType: "organization", resourceId: String(orgIdNum),
      details: { reason: "mode_not_off", mode: body.scope.mode }, outcome: "denied", request,
    });
    return json({
      success: false,
      error: "Staff can only record a Manual (off) authorization; the customer chooses automation themselves",
    }, 400, origin);
  }
  let orgActive = false;
  try { orgActive = await isOrgActive(env, orgIdNum); } catch { orgActive = false; }
  if (!orgActive) {
    return json({ success: false, error: "Organization not found or not active" }, 404, origin);
  }
  // The signer must be an active, non-staff admin/owner of THIS org.
  const signer = await store(env, "core").prepare(
    `SELECT om.role FROM org_members om JOIN users u ON u.id = om.user_id
     WHERE om.org_id = ? AND om.user_id = ? AND om.status = 'active'
       AND om.role IN ('admin', 'owner') AND u.status = 'active' AND u.role = 'client'
     LIMIT 1`,
  ).bind(orgIdNum, body.signed_by_user_id).first<{ role: string }>();
  if (!signer) {
    await audit(env, {
      action: "takedown_authorization_staff_record_refused", userId: ctx.userId,
      resourceType: "organization", resourceId: String(orgIdNum),
      details: { reason: "signer_not_customer_admin", signed_by_user_id: body.signed_by_user_id },
      outcome: "denied", request,
    });
    return json({
      success: false,
      error: "signed_by_user_id must be an active customer admin or owner of this organization",
    }, 400, origin);
  }

  // Never replace a customer's own choice: refuse while any authorization is active.
  const existing = await getActiveAuthorization(env, orgIdNum);
  if (existing) {
    await audit(env, {
      action: "takedown_authorization_staff_record_refused", userId: ctx.userId,
      resourceType: "organization", resourceId: String(orgIdNum),
      details: { reason: "active_authorization_exists", authorization_id: existing.id },
      outcome: "denied", request,
    });
    return json({
      success: false,
      error: "This organization already has an active authorization; the customer must revoke it first",
    }, 409, origin);
  }

  // Not customer-signed: no signing ip / user agent, and an explicit marker.
  const auth = await recordSignedAuthorization(env, {
    orgId:            orgIdNum,
    agreementVersion: body.agreement_version,
    signedByUserId:   body.signed_by_user_id,
    scope:            { ...body.scope, recorded_by: "averrow_staff" },
    signedIp:         null,
    signedUserAgent:  null,
  });

  await audit(env, {
    action: "takedown_authorization_staff_recorded", userId: ctx.userId,
    resourceType: "organization", resourceId: String(orgIdNum),
    details: {
      authorization_id: auth.id, signed_by_user_id: body.signed_by_user_id,
      agreement_version: body.agreement_version, mode: "off", modules: auth.scope.modules,
    },
    request,
  });

  return json({
    success: true,
    data: { authorization: auth },
  }, 200, origin);
}

// ─── POST /api/orgs/:orgId/takedown-authorization ───────────────
//
// Tenant-side signing. Gated to org admin/owner (or super_admin).
// signed_by_user_id is derived from ctx.userId — the tenant can't
// claim to sign on someone else's behalf. signed_ip and
// signed_user_agent are pulled from the request so the audit
// record reflects the actual signing browser.

interface RecordAuthorizationBody {
  agreement_version: string;
  scope:             AuthorizationScope;
}

export async function handleRecordAuthorization(
  request: Request,
  env:     Env,
  orgId:   string,
  ctx:     AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessError = verifyOrgAccess(ctx, orgId);
  if (accessError) return json({ success: false, error: accessError }, 403, origin);
  // The customer signs/revokes their own consent; staff record a signed
  // agreement via POST /api/admin/orgs/:orgId/takedown-authorization.
  const staffErr = refuseStaffTenantWrite(ctx, origin);
  if (staffErr) return staffErr;
  if (!(await canMutateAuthorization(env, orgId, ctx))) {
    return json({
      success: false,
      error:   "Org admin / owner required to sign takedown authorization",
    }, 403, origin);
  }

  const orgIdNum = Number(orgId);
  if (!Number.isFinite(orgIdNum)) {
    return json({ success: false, error: "Invalid organization id" }, 400, origin);
  }

  let body: RecordAuthorizationBody;
  try {
    body = await request.json<RecordAuthorizationBody>();
  } catch {
    return json({ success: false, error: "Invalid JSON body" }, 400, origin);
  }

  if (typeof body.agreement_version !== "string" || !body.agreement_version.trim()) {
    return json({ success: false, error: "agreement_version is required" }, 400, origin);
  }
  if (body.agreement_version !== CURRENT_AGREEMENT_VERSION) {
    return json({
      success: false,
      error: "This page is out of date. Reload the page to sign the current authorization agreement.",
    }, 409, origin);
  }
  if (!validateScope(body.scope)) {
    return json({
      success: false,
      error: SCOPE_ERROR,
    }, 400, origin);
  }

  // Extract signing IP from CF/standard headers. CF-Connecting-IP
  // is the public source IP behind Cloudflare's edge; falling back
  // to X-Forwarded-For for non-CF dev contexts.
  const signedIp =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    null;
  const signedUserAgent = request.headers.get("User-Agent") ?? null;

  const auth = await recordSignedAuthorization(env, {
    orgId:            orgIdNum,
    agreementVersion: body.agreement_version,
    signedByUserId:   ctx.userId,
    scope:            { ...body.scope, recorded_by: undefined },
    signedIp,
    signedUserAgent,
  });

  return json({
    success: true,
    data: { authorization: auth },
  }, 200, origin);
}

// ─── DELETE /api/orgs/:orgId/takedown-authorization ─────────────
// Tenant admin/owner or super_admin. Idempotent.

interface RevokeAuthorizationBody {
  reason?: string;
}

export async function handleRevokeAuthorization(
  request: Request,
  env:     Env,
  orgId:   string,
  ctx:     AuthContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const accessError = verifyOrgAccess(ctx, orgId);
  if (accessError) return json({ success: false, error: accessError }, 403, origin);
  // The customer signs/revokes their own consent; staff record a signed
  // agreement via POST /api/admin/orgs/:orgId/takedown-authorization.
  const staffErr = refuseStaffTenantWrite(ctx, origin);
  if (staffErr) return staffErr;
  if (!(await canMutateAuthorization(env, orgId, ctx))) {
    return json({
      success: false,
      error: "Org admin / owner required to revoke takedown authorization",
    }, 403, origin);
  }

  const orgIdNum = Number(orgId);
  if (!Number.isFinite(orgIdNum)) {
    return json({ success: false, error: "Invalid organization id" }, 400, origin);
  }

  let body: RevokeAuthorizationBody = {};
  try {
    const parsed = await request.json<RevokeAuthorizationBody>().catch(() => ({}));
    body = parsed ?? {};
  } catch { /* ignore */ }

  await revokeAuthorization(env, orgIdNum, {
    revokedByUserId: ctx.userId,
    reason:          body.reason,
  });

  return json({ success: true, data: { org_id: orgIdNum, action: "revoked" } }, 200, origin);
}
