// Organization suspension (owner request 2026-11-30).
//
// `organizations.status` is free TEXT (default 'active'). The only values the
// platform writes are `ORG_STATUSES` ('active' | 'suspended'); the super-admin
// PATCH /api/admin/organizations/:orgId rejects anything else. Suspending an
// org disables TENANT access to it — the platform keeps monitoring its brands
// (org_brands, brands.tier, org_modules and alert creation are untouched).
//
// Where suspension is enforced:
//   - token minting (login / refresh / switch-org / /me) — ACTIVE_ORG_SQL in
//     lib/active-org.ts never resolves a non-active org;
//   - issueSession refuses a client whose only seats are in non-active orgs
//     (`hasOnlyInactiveOrgSeats`);
//   - requireOrgMember refuses a live token for a non-active route org
//     (`isOrgActive`, KV-cached ≤ ORG_STATUS_CACHE_TTL);
//   - invitations to a non-active org cannot be created, resent or accepted;
//   - the suspend PATCH revokes the members' live sessions.
//
// The KV cache (`org_status:<id>`, integer id → {"status": "...",
// "checked_at": ms}) is overwritten with the new status by the PATCH right
// after its UPDATE (see writeOrgStatusCache for the residual ≤60 s race). A
// status change made outside the app (a manual UPDATE) takes effect within
// ORG_STATUS_CACHE_TTL.

import { AUTH_ERROR_COPY } from "@averrow/shared";
import { ACTIVE_ORG_SQL } from "./active-org-sql";
import { logger } from "./logger";
import { store } from "./db-registry";
import type { Env } from "../types";

export const ORG_STATUSES = ["active", "suspended"] as const;
export type OrgStatus = (typeof ORG_STATUSES)[number];

export function isOrgStatus(value: unknown): value is OrgStatus {
  return typeof value === "string" && (ORG_STATUSES as readonly string[]).includes(value);
}

/** KV minimum expirationTtl, and the trust window for a cached entry (s). */
export const ORG_STATUS_CACHE_TTL = 60;

/**
 * An org id as a positive integer, or null. Route params / JSON bodies hand
 * ids over as strings ("1", "01", " 1"); every cache key and status read
 * goes through this so "01" and "1" can never be two different cache entries.
 */
export function normalizeOrgId(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function orgStatusCacheKey(orgId: number): string {
  return `org_status:${orgId}`;
}

/** Parse a cached entry; null for a miss, malformed value or one past the trust window. */
export function parseOrgStatusCache(raw: string | null, nowMs: number = Date.now()): { status: string } | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.status !== "string") return null;
    if (typeof obj.checked_at !== "number" || !Number.isFinite(obj.checked_at)) return null;
    const age = nowMs - obj.checked_at;
    if (age < 0 || age > ORG_STATUS_CACHE_TTL * 1000) return null;
    return { status: obj.status };
  } catch {
    return null;
  }
}

/**
 * Store a status read from (or just written to) D1. Best-effort.
 *
 * The suspend PATCH writes the NEW status here right after its UPDATE, so a
 * concurrent reader that refilled the key from a pre-UPDATE read is
 * overwritten at once. Residual race (documented, accepted): a reader whose
 * D1 read ran before the UPDATE but whose KV put lands AFTER the PATCH's put
 * re-installs the old status for up to ORG_STATUS_CACHE_TTL (60 s), plus KV's
 * own cross-colo propagation. Suspension's session revocation covers that
 * window for the org's members; delivery paths may emit for ≤60 s.
 */
export async function writeOrgStatusCache(env: Env, orgId: number, status: string): Promise<void> {
  try {
    await env.CACHE.put(orgStatusCacheKey(orgId), JSON.stringify({ status, checked_at: Date.now() }), {
      expirationTtl: ORG_STATUS_CACHE_TTL,
    });
  } catch {
    // best-effort
  }
}

/**
 * True when the org exists and is active — THE org-status check (tenant
 * route guard and every customer-facing delivery path). Reads KV first; on a
 * miss (or a KV read error) reads D1 and refills KV (best-effort). A missing
 * org row or an invalid id is "not active" (not cached). If the D1 read also
 * fails the error is thrown — the caller decides: requireOrgMember answers
 * 503; delivery paths use `isOrgActiveForDelivery` (fails closed).
 */
export async function isOrgActive(env: Env, rawOrgId: string | number): Promise<boolean> {
  const orgId = normalizeOrgId(rawOrgId);
  if (orgId === null) return false;
  const key = orgStatusCacheKey(orgId);
  let cached: { status: string } | null = null;
  try {
    cached = parseOrgStatusCache(await env.CACHE.get(key));
  } catch {
    cached = null; // KV error → fall through to D1
  }
  if (cached) return cached.status === "active";

  const row = await store(env, "core").prepare("SELECT status FROM organizations WHERE id = ?")
    .bind(orgId).first<{ status: string | null }>();
  if (!row) return false;
  const status = row.status ?? "";
  await writeOrgStatusCache(env, orgId, status);
  return status === "active";
}

/**
 * Fail-closed wrapper for customer-facing delivery (webhooks / SIEM, abuse
 * mailbox replies, notifications): any read failure is "not active" — the
 * delivery is best-effort and must never go to an org we can't prove active.
 */
export async function isOrgActiveForDelivery(env: Env, orgId: string | number): Promise<boolean> {
  try {
    return await isOrgActive(env, orgId);
  } catch (err) {
    logger.warn("org_status_read_failed", {
      org_id: String(orgId),
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * True when the user holds at least one active seat, all of them in orgs that
 * are not active. Login calls it only once it already knows the user has no
 * active-org seat, so "≥1 active seat in a non-active org" is enough.
 */
export async function hasOnlyInactiveOrgSeats(db: Pick<D1Database, "prepare">, userId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT
       SUM(CASE WHEN ${ACTIVE_ORG_SQL} THEN 1 ELSE 0 END) AS active_orgs,
       SUM(CASE WHEN ${ACTIVE_ORG_SQL} THEN 0 ELSE 1 END) AS inactive_orgs
       FROM org_members om
       JOIN organizations o ON o.id = om.org_id
      WHERE om.user_id = ? AND om.status = 'active'`,
  ).bind(userId).first<{ active_orgs: number | null; inactive_orgs: number | null }>();
  return (row?.active_orgs ?? 0) === 0 && (row?.inactive_orgs ?? 0) > 0;
}

/** Active seat of a member of a suspended org, with how many OTHER active orgs they sit in. */
export interface SuspendedOrgMember {
  user_id: string;
  role: string;
  other_active_orgs: number;
}

/** Every active seat in `orgId`, with the member's global role and their other active-org seat count. */
export async function listOrgMembersForSuspension(db: Pick<D1Database, "prepare">, orgId: string | number): Promise<SuspendedOrgMember[]> {
  const { results } = await db.prepare(
    `SELECT om.user_id, u.role,
            (SELECT COUNT(*) FROM org_members om2
               JOIN organizations o ON o.id = om2.org_id
              WHERE om2.user_id = om.user_id AND om2.status = 'active'
                AND om2.org_id <> om.org_id AND ${ACTIVE_ORG_SQL}) AS other_active_orgs
       FROM org_members om
       JOIN users u ON u.id = om.user_id
      WHERE om.org_id = ? AND om.status = 'active'`,
  ).bind(orgId).all<SuspendedOrgMember>();
  return results ?? [];
}

/** Is the org of an invitation active? (null org = staff invite → true). A missing org row is not active. */
export async function isInviteOrgActive(db: Pick<D1Database, "prepare">, orgId: number | null): Promise<boolean> {
  if (orgId === null || orgId === undefined) return true;
  const row = await db.prepare("SELECT status FROM organizations WHERE id = ?")
    .bind(orgId).first<{ status: string | null }>();
  return row?.status === "active";
}

/** API error text for a request against a suspended org — the same copy the
 *  login page shows for `?error=org_suspended`. */
export const ORG_SUSPENDED_ERROR: string = AUTH_ERROR_COPY.org_suspended;
