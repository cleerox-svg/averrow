/**
 * Official-app auto-fill + staff review list (lib/app-store-official-autofill.ts,
 * table app_store_official_candidates, migration 0343).
 *
 *   POST /api/internal/app-store-official-autofill?limit=1..200&cursor=<brandId>&dry_run=0
 *        (AVERROW_INTERNAL_SECRET; caller in index.ts checks it). DRY RUN
 *        unless dry_run=0. One audit_log row per applied call. Deliberately
 *        NOT under /api/internal/app-store/ — that prefix is GitHub-OIDC only.
 *   GET  /api/admin/app-store/official-candidates?status=&brand_id=&limit=&offset=   (requireStaff)
 *   POST /api/admin/app-store/official-candidates/:id/approve                        (requireStaffMutation
 *   POST /api/admin/app-store/official-candidates/:id/reject                          + assertBrandAccess write)
 *
 * The approve / reject gate is the SAME guard as PATCH
 * /api/brands/:brandId/official-apps: requireStaffMutation at the route,
 * then assertBrandAccess(…, "write") on the candidate's brand.
 */

import { json } from "../lib/cors";
import { audit } from "../lib/audit";
import { store } from "../lib/db-registry";
import { bumpCacheVersion } from "../lib/cache-version";
import {
  entryForListing,
  mergeIntoBrandOfficialApps,
  parseAutofillParams,
  runOfficialAutofill,
  type CandidateStatus,
} from "../lib/app-store-official-autofill";
import { assertBrandAccess, reclassifyAllowlistedListings } from "./appStoreMonitor";
import type { Env } from "../types";

// ─── Internal: auto-fill run ────────────────────────────────────

/** Caller (index.ts) has already checked AVERROW_INTERNAL_SECRET. */
export async function handleOfficialAutofill(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ success: false, error: "Method not allowed" }, { status: 405 });
  }
  const parsed = parseAutofillParams(url.searchParams);
  if (!parsed.ok) return Response.json({ success: false, error: parsed.error }, { status: 400 });
  const result = await runOfficialAutofill(
    store(env, "core"),
    parsed.value,
    (brandId, entries) => reclassifyAllowlistedListings(env, brandId, entries),
  );
  if (!result.dry_run) {
    if (result.official_apps_added > 0) await bumpCacheVersion(env, "appstore");
    await audit(env, {
      action: "app_store_official_autofill",
      userId: null,
      resourceType: "brands",
      details: {
        actor: "internal",
        cursor: result.cursor,
        next_cursor: result.next_cursor,
        limit: result.limit,
        brands_scanned: result.brands_scanned,
        auto_fill: result.auto_fill,
        review: result.review,
        official_apps_added: result.official_apps_added,
        brands_updated: result.brands_updated,
        candidates_written: result.candidates_written,
        brand_errors: result.brand_errors.length,
        done: result.done,
      },
      request,
    });
  }
  return Response.json({ success: true, data: result });
}

// ─── Staff review list ──────────────────────────────────────────

const STATUSES: readonly CandidateStatus[] = ["pending", "approved", "rejected", "auto_filled"];
const LIST_MAX = 200;

interface CandidateRow {
  id: string;
  brand_id: string;
  brand_name: string | null;
  listing_id: string | null;
  platform: string;
  app_id: string;
  bundle_id: string | null;
  app_name: string | null;
  developer_name: string | null;
  developer_id: string | null;
  reason: string;
  evidence: string | null;
  status: CandidateStatus;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

function parseEvidence(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export async function handleListOfficialCandidates(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    if (status !== null && status !== "" && !STATUSES.includes(status as CandidateStatus)) {
      return json({ success: false, error: `Invalid status. Must be one of: ${STATUSES.join(", ")}` }, 400, origin);
    }
    const brandId = url.searchParams.get("brand_id");
    const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(LIST_MAX, limitRaw)) : 50;
    const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;

    const where: string[] = [];
    const binds: unknown[] = [];
    if (status) { where.push("c.status = ?"); binds.push(status); }
    if (brandId) { where.push("c.brand_id = ?"); binds.push(brandId); }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const db = store(env, "core");
    const [rows, total] = await Promise.all([
      db.prepare(`
        SELECT c.id, c.brand_id, b.name AS brand_name, c.listing_id, c.platform, c.app_id, c.bundle_id,
               c.app_name, c.developer_name, c.developer_id, c.reason, c.evidence, c.status,
               c.decided_by, c.decided_at, c.created_at
        FROM app_store_official_candidates c
        LEFT JOIN brands b ON b.id = c.brand_id
        ${whereSql}
        ORDER BY c.created_at DESC, c.id
        LIMIT ? OFFSET ?
      `).bind(...binds, limit, offset).all<CandidateRow>(),
      db.prepare(`SELECT COUNT(*) AS n FROM app_store_official_candidates c ${whereSql}`)
        .bind(...binds).first<{ n: number }>(),
    ]);
    const data = (rows.results ?? []).map((r) => ({ ...r, evidence: parseEvidence(r.evidence) }));
    return json({ success: true, data, total: Number(total?.n ?? 0) }, 200, origin);
  } catch {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Approve / reject ───────────────────────────────────────────

export async function handleDecideOfficialCandidate(
  request: Request,
  env: Env,
  candidateId: string,
  userId: string,
  decision: "approve" | "reject",
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const db = store(env, "core");
    const cand = await db.prepare(`
      SELECT id, brand_id, platform, app_id, bundle_id, developer_name, developer_id, status
      FROM app_store_official_candidates WHERE id = ?
    `).bind(candidateId).first<{
      id: string; brand_id: string; platform: string; app_id: string; bundle_id: string | null;
      developer_name: string | null; developer_id: string | null; status: CandidateStatus;
    }>();
    if (!cand) return json({ success: false, error: "Candidate not found" }, 404, origin);

    const access = await assertBrandAccess(env, cand.brand_id, userId, "write");
    if ("error" in access) return access.error;

    if (cand.status !== "pending") {
      return json({ success: false, error: `Candidate is already ${cand.status}` }, 409, origin);
    }

    const newStatus = decision === "approve" ? "approved" : "rejected";
    // Claim the decision first (guarded on 'pending'), so two concurrent
    // decisions cannot both apply.
    const claim = await db.prepare(`
      UPDATE app_store_official_candidates
      SET status = ?, decided_by = ?, decided_at = datetime('now')
      WHERE id = ? AND status = 'pending'
    `).bind(newStatus, userId, candidateId).run();
    if ((claim.meta?.changes ?? 0) === 0) {
      return json({ success: false, error: "Candidate was decided concurrently" }, 409, origin);
    }

    let added = 0;
    if (decision === "approve") {
      const entry = entryForListing({
        store: cand.platform, app_id: cand.app_id, bundle_id: cand.bundle_id,
        developer_name: cand.developer_name, developer_id: cand.developer_id,
      });
      const merge = await mergeIntoBrandOfficialApps(db, cand.brand_id, [entry]);
      if (!merge.ok) {
        // Release the claim so the decision can be retried.
        await db.prepare(`
          UPDATE app_store_official_candidates
          SET status = 'pending', decided_by = NULL, decided_at = NULL
          WHERE id = ? AND status = 'approved'
        `).bind(candidateId).run();
        const status = merge.error === "conflict" ? 409 : merge.error === "not_found" ? 404 : 422;
        return json({ success: false, error: `Could not update official_apps: ${merge.error}` }, status, origin);
      }
      added = merge.added.length;
      // Re-classify against the approved entry even when it was already
      // present (idempotent; manual classifications untouched).
      await reclassifyAllowlistedListings(env, cand.brand_id, [entry]);
      await bumpCacheVersion(env, "appstore");
    }

    await audit(env, {
      action: decision === "approve" ? "app_store_official_candidate_approve" : "app_store_official_candidate_reject",
      userId,
      resourceType: "app_store_official_candidate",
      resourceId: candidateId,
      details: { brand_id: cand.brand_id, platform: cand.platform, app_id: cand.app_id, official_apps_added: added },
      request,
    });

    return json({
      success: true,
      data: { id: candidateId, brand_id: cand.brand_id, status: newStatus, official_apps_added: added },
    }, 200, origin);
  } catch {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
