// Active-org resolution — tenant switching, option B (2026-11-30).
//
// A customer (`client`) can belong to several organizations. Every token the
// worker mints carries exactly ONE org (`org_id` / `org_role` / `org_scope`),
// and this module is the single place that decides which one. Login
// (issueSession), refresh and POST /api/auth/switch-org all go through
// `resolveActiveOrg` / `listActiveMemberships`; nothing else may pick "the
// user's org" with an unordered `LIMIT 1` (test/tenant-switching.test.ts greps for
// it).
//
// A membership counts only while the seat is active AND the organization is
// active (`ACTIVE_ORG_SQL`) — a suspended / deactivated org is never resolved,
// listed, or switchable.

import { isPlatformStaff } from "../middleware/auth";
import type { UserRole } from "../types";

/** The single org-deactivation filter (alias `o` = organizations); defined in
 *  the dependency-free leaf lib/active-org-sql.ts. */
import { ACTIVE_ORG_SQL } from "./active-org-sql";
export { ACTIVE_ORG_SQL };

/** One active seat of a user, as login / refresh / /me / switch-org need it. */
export interface ActiveMembership {
  org_id: number;
  org_role: string;
  name: string;
  slug: string;
  plan: string;
  last_active_at: string | null;
}

/**
 * Every active seat of `userId` in an active org, most recently used first
 * (`org_members.last_active_at`, NULLs last), ties by org id. One statement.
 */
export async function listActiveMemberships(db: Pick<D1Database, "prepare">, userId: string): Promise<ActiveMembership[]> {
  const { results } = await db.prepare(
    `SELECT om.org_id, om.role AS org_role, o.name, o.slug, o.plan, om.last_active_at
       FROM org_members om
       JOIN organizations o ON o.id = om.org_id
      WHERE om.user_id = ? AND om.status = 'active' AND ${ACTIVE_ORG_SQL}
      ORDER BY om.last_active_at IS NULL, om.last_active_at DESC, om.org_id`,
  ).bind(userId).all<ActiveMembership>();
  return results ?? [];
}

export interface ResolveActiveOrgOptions {
  /** The org the refresh session last resolved to (sessions.active_org_id). */
  sessionOrgId?: number | null;
  /** An explicit target (invite acceptance: the invited org). */
  preferredOrgId?: number | null;
  /** users.tenant_open_last: with several orgs, open the last used one. */
  openLast: boolean;
}

export interface ResolvedActiveOrg {
  org: ActiveMembership | null;
  /** Several orgs and none chosen: the client must show the picker. */
  selectionRequired: boolean;
  memberships: ActiveMembership[];
}

/**
 * Decide the org a token is minted for. Rules, in order:
 *   1. staff (`isPlatformStaff`) → no org, no selection, no memberships
 *      (staff are global; the lead-conversion placeholder seat is ignored);
 *   2. `preferredOrgId` when it is an active membership;
 *   3. `sessionOrgId` when it is still an active membership;
 *   4. exactly one membership → it;
 *   5. several memberships: if `sessionOrgId` was set but is no longer valid
 *      (removed / org deactivated) → selection required (never a silent jump
 *      to another tenant); else `openLast` → the most recently used; else
 *      selection required;
 *   6. none → no org.
 */
export async function resolveActiveOrg(
  db: Pick<D1Database, "prepare">,
  userId: string,
  role: UserRole,
  opts: ResolveActiveOrgOptions,
): Promise<ResolvedActiveOrg> {
  if (isPlatformStaff(role)) return { org: null, selectionRequired: false, memberships: [] };
  const memberships = await listActiveMemberships(db, userId);
  return { ...pickActiveOrg(memberships, opts), memberships };
}

/** The pure decision behind `resolveActiveOrg` (non-staff). */
export function pickActiveOrg(
  memberships: ActiveMembership[],
  opts: ResolveActiveOrgOptions,
): { org: ActiveMembership | null; selectionRequired: boolean } {
  const find = (id: number | null | undefined): ActiveMembership | undefined =>
    id === null || id === undefined ? undefined : memberships.find((m) => m.org_id === id);

  const preferred = find(opts.preferredOrgId);
  if (preferred) return { org: preferred, selectionRequired: false };
  const sticky = find(opts.sessionOrgId);
  if (sticky) return { org: sticky, selectionRequired: false };
  if (memberships.length === 0) return { org: null, selectionRequired: false };
  if (memberships.length === 1) return { org: memberships[0]!, selectionRequired: false };
  const staleSessionOrg = opts.sessionOrgId !== null && opts.sessionOrgId !== undefined;
  if (opts.openLast && !staleSessionOrg) return { org: memberships[0]!, selectionRequired: false };
  return { org: null, selectionRequired: true };
}
