// TODO: Refactor to use handler-utils (Phase 6 continuation)
// Averrow — Invitation Handlers (hash-based tokens, email-bound)

import { json } from "../lib/cors";
import { generateInviteToken, hashToken } from "../lib/hash";
import { sendInviteEmail } from "../lib/invite-email";
import { audit } from "../lib/audit";
import { isInviteOrgActive } from "../lib/org-status";
import { store } from "../lib/db-registry";
import type { Env, UserRole } from "../types";

// NOTE: 'auditor' is intentionally absent (AUTH_AUDIT_2026-06). It's a real
// UserRole but minted-only — the users/invitations.role CHECK constraints
// don't permit it, so it can't be persisted via an invite until that CHECK
// is relaxed in a maintenance window (see the note in types.ts UserRole).
const VALID_ROLES: UserRole[] = [
  "super_admin", "admin", "analyst", "sales", "support", "billing", "client",
];
const INVITE_EXPIRY_HOURS = 72;

// ─── Create invitation (admin/super_admin only) ─────────────────

export async function handleCreateInvite(
  request: Request,
  env: Env,
  adminUserId: string,
  adminRole: UserRole,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const body = await request.json().catch(() => null) as {
    email?: string;
    role?: UserRole;
  } | null;

  if (!body?.email) return json({ success: false, error: "Email is required" }, 400, origin);

  const role = body.role ?? "analyst";
  if (!VALID_ROLES.includes(role)) {
    return json({ success: false, error: `Invalid role. Must be one of: ${VALID_ROLES.join(", ")}` }, 400, origin);
  }

  // Permission: only super_admin can invite admins/super_admins
  if ((role === "super_admin" || role === "admin") && adminRole !== "super_admin") {
    await audit(env, {
      action: "invite_create_denied",
      userId: adminUserId,
      details: { target_email: body.email, target_role: role, reason: "insufficient_role" },
      outcome: "denied",
      request,
    });
    return json({ success: false, error: "Only super admins can invite admin or super_admin roles" }, 403, origin);
  }

  // Generate secure token — only the hash is stored
  const rawToken = generateInviteToken();
  const tokenHash = await hashToken(rawToken);

  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO invitations (id, email, role, token_hash, invited_by, expires_at)
     VALUES (?, ?, ?, ?, ?, datetime('now', '+${INVITE_EXPIRY_HOURS} hours'))`,
  ).bind(id, body.email.toLowerCase(), role, tokenHash, adminUserId).run();

  await audit(env, {
    action: "invite_created",
    userId: adminUserId,
    resourceType: "invitation",
    resourceId: id,
    details: { email: body.email, role },
    request,
  });

  // Return the raw token once — it will never be retrievable again
  const inviteUrl = `${new URL(request.url).origin}/invite?token=${rawToken}`;

  // Send invitation email via Resend
  let emailSent = false;
  if (env.RESEND_API_KEY) {
    const inviterRow = await env.DB.prepare("SELECT name, email FROM users WHERE id = ?")
      .bind(adminUserId).first<{ name: string; email: string }>();

    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000).toISOString();

    const emailResult = await sendInviteEmail(env.RESEND_API_KEY, {
      recipientEmail: body.email.toLowerCase(),
      orgName: "Averrow",
      role,
      invitedByName: inviterRow?.name ?? inviterRow?.email ?? "An administrator",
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
      role,
      invite_url: inviteUrl,
      email_sent: emailSent,
      expires_in_hours: INVITE_EXPIRY_HOURS,
    },
  }, 201, origin);
}

// ─── List invitations (admin only) ──────────────────────────────

export async function handleListInvites(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 200);
  const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

  // Staff invites only (org_id IS NULL) — the same scope as the revoke below,
  // so the ops Platform Users "Pending invitations" panel never lists a row
  // its Revoke button can't act on. Org invites: GET /api/orgs/:orgId/invites.
  let sql = `SELECT i.id, i.email, i.role, i.status, i.created_at, i.expires_at, i.accepted_at,
                    u.email as invited_by_email
             FROM invitations i
             LEFT JOIN users u ON u.id = i.invited_by
             WHERE i.org_id IS NULL`;
  const params: unknown[] = [];

  if (status) {
    sql += " AND i.status = ?";
    params.push(status);
  }

  sql += " ORDER BY i.created_at DESC LIMIT ? OFFSET ?";
  params.push(limit, offset);

  const { results } = await env.DB.prepare(sql).bind(...params).all();

  return json({ success: true, data: results }, 200, origin);
}

// ─── Validate invite token (public — used by frontend) ──────────

export async function handleValidateInvite(request: Request, env: Env, rawToken: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const tokenHash = await hashToken(rawToken);

  const invite = await env.DB.prepare(
    "SELECT id, email, role, status, expires_at, org_id FROM invitations WHERE token_hash = ?",
  ).bind(tokenHash).first<{ id: string; email: string; role: string; status: string; expires_at: string; org_id: number | null }>();

  if (!invite) return json({ success: false, error: "Invalid invite token" }, 404, origin);
  if (invite.status !== "pending") return json({ success: false, error: `Invite already ${invite.status}` }, 410, origin);
  if (new Date(invite.expires_at) < new Date()) {
    await env.DB.prepare("UPDATE invitations SET status = 'expired' WHERE id = ?").bind(invite.id).run();
    return json({ success: false, error: "Invite has expired" }, 410, origin);
  }
  // Org suspension: unusable while the org is suspended; it stays pending.
  if (!(await isInviteOrgActive(store(env, "core"), invite.org_id))) {
    await audit(env, {
      action: "invite_refused_org_suspended",
      resourceType: "invitation",
      resourceId: invite.id,
      details: { via: "validate", org_id: invite.org_id },
      outcome: "denied",
      request,
    });
    return json({ success: false, error: "Organization is suspended", code: "org_suspended" }, 409, origin);
  }

  return json({
    success: true,
    data: {
      email: invite.email,
      role: invite.role,
      expires_at: invite.expires_at,
    },
  }, 200, origin);
}

// ─── Revoke invitation (admin only) ─────────────────────────────

export async function handleRevokeInvite(
  request: Request,
  env: Env,
  inviteId: string,
  adminUserId: string,
): Promise<Response> {
  const origin = request.headers.get("Origin");

  // STAFF invites only (org_id IS NULL). An org invite is revoked through
  // DELETE /api/orgs/:orgId/invites/:inviteId, which applies the owner-seat
  // rule; revoking one here let any `manage_invites` holder (sales included)
  // cancel any org's owner invite. An org invite id is a 404 here.
  const result = await env.DB.prepare(
    "UPDATE invitations SET status = 'revoked' WHERE id = ? AND status = 'pending' AND org_id IS NULL",
  ).bind(inviteId).run();

  if (!result.meta.changes) {
    return json({ success: false, error: "Staff invite not found or not pending" }, 404, origin);
  }

  await audit(env, {
    action: "invite_revoked",
    userId: adminUserId,
    resourceType: "invitation",
    resourceId: inviteId,
    request,
  });

  return json({ success: true, data: { message: "Invite revoked" } }, 200, origin);
}
