/**
 * Official-app auto-fill + staff review list (lib/app-store-official-autofill.ts,
 * table app_store_official_candidates, migration 0344).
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
  AUTOFILL_AUDIT_ADDED_CAP,
  entryForListing,
  mergeIntoBrandOfficialApps,
  parseAutofillParams,
  retryD1,
  runOfficialAutofill,
  safeSellerUrl,
  type AutofillProgress,
  type AutofillResult,
  type CandidateStatus,
} from "../lib/app-store-official-autofill";
import { assertBrandAccess, reclassifyAllowlistedListings } from "./appStoreMonitor";
import { defaultAasaDeps, lookupAasa } from "../lib/apple-app-site-association";
import type { Env } from "../types";

// ─── Internal: auto-fill run ────────────────────────────────────

/** Caller (index.ts) has already checked AVERROW_INTERNAL_SECRET. */
export async function handleOfficialAutofill(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ success: false, error: "Method not allowed" }, { status: 405 });
  }
  const parsed = parseAutofillParams(url.searchParams);
  if (!parsed.ok) return Response.json({ success: false, error: parsed.error }, { status: 400 });
  const params = parsed.value;
  // Filled as entries are added, so the audit row lists them even when the
  // run throws part-way.
  const progress: AutofillProgress = { added: [], errors: [] };
  let result: AutofillResult | null = null;
  let failure: string | null = null;
  try {
    result = await runOfficialAutofill(
      store(env, "core"),
      params,
      (brandId, entries) => reclassifyAllowlistedListings(env, brandId, entries),
      Date.now(),
      progress,
      { aasa: (canonical) => lookupAasa(canonical, defaultAasaDeps(env.CACHE)) },
    );
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    if (!params.dryRun) {
      if (progress.added.length > 0) {
        try { await bumpCacheVersion(env, "appstore"); } catch { /* cache bump is best-effort */ }
      }
      try {
        await audit(env, {
          action: "app_store_official_autofill",
          userId: null,
          resourceType: "brands",
          details: {
            actor: "internal",
            outcome: failure === null ? "success" : "failed",
            error: failure,
            cursor: params.cursor,
            limit: params.limit,
            next_cursor: result?.next_cursor ?? null,
            brands_scanned: result?.brands_scanned ?? null,
            auto_fill: result?.auto_fill ?? null,
            review: result?.review ?? null,
            // `added` lists only entries this run actually added;
            // `already_present` counts claimed entries a concurrent edit had
            // already put on official_apps (re-classified, not added).
            official_apps_added: progress.added.length,
            already_present: progress.alreadyPresent ?? 0,
            brands_updated: result?.brands_updated ?? null,
            candidates_written: result?.candidates_written ?? null,
            claims_lost: result?.claims_lost ?? null,
            brand_errors: result?.brand_errors.length ?? null,
            done: result?.done ?? null,
            added: progress.added.slice(0, AUTOFILL_AUDIT_ADDED_CAP).map((a) => ({ brand_id: a.brand_id, app_id: a.app_id })),
            added_truncated: progress.added.length > AUTOFILL_AUDIT_ADDED_CAP,
            apply_errors: progress.errors.slice(0, 50),
          },
          request,
        });
      } catch { /* the audit write must not mask the run's own outcome */ }
    }
  }
  if (failure !== null || result === null) {
    return Response.json({ success: false, error: "Auto-fill failed part-way; see audit_log for what was added" }, { status: 500 });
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
  /** app_store_listings.app_url of the candidate's listing (raw; validated before it is returned). */
  app_url: string | null;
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
               c.decided_by, c.decided_at, c.created_at, l.app_url
        FROM app_store_official_candidates c
        LEFT JOIN brands b ON b.id = c.brand_id
        LEFT JOIN app_store_listings l ON l.id = c.listing_id
        ${whereSql}
        ORDER BY c.created_at DESC, c.id
        LIMIT ? OFFSET ?
      `).bind(...binds, limit, offset).all<CandidateRow>(),
      db.prepare(`SELECT COUNT(*) AS n FROM app_store_official_candidates c ${whereSql}`)
        .bind(...binds).first<{ n: number }>(),
    ]);
    // app_url: the listing's store page, absolute http(s) only, else null.
    const data = (rows.results ?? []).map((r) => ({ ...r, evidence: parseEvidence(r.evidence), app_url: safeSellerUrl(r.app_url) }));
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
      return json({ success: false, error: `Candidate is already ${cand.status}`, code: "already_decided" }, 409, origin);
    }

    const newStatus = decision === "approve" ? "approved" : "rejected";
    // Claim the decision first (guarded on 'pending'), so two concurrent
    // decisions cannot both apply.
    let attempts = 0;
    const claim = await retryD1(() => {
      attempts++;
      return db.prepare(`
        UPDATE app_store_official_candidates
        SET status = ?, decided_by = ?, decided_at = datetime('now')
        WHERE id = ? AND status = 'pending'
      `).bind(newStatus, userId, candidateId).run();
    }, "official_candidates.decide");
    let claimed = (claim.meta?.changes ?? 0) > 0;
    if (!claimed && attempts > 1) {
      // The first attempt may have committed and lost its response: read the
      // row back and treat our own decision as ours.
      const back = await retryD1(() => db.prepare(
        "SELECT status, decided_by FROM app_store_official_candidates WHERE id = ?",
      ).bind(candidateId).first<{ status: string; decided_by: string | null }>(), "official_candidates.decide_read");
      claimed = back?.status === newStatus && back.decided_by === userId;
    }
    if (!claimed) {
      return json({ success: false, error: "Candidate was decided concurrently", code: "already_decided" }, 409, origin);
    }

    const auditDecision = (added: number) => audit(env, {
      action: decision === "approve" ? "app_store_official_candidate_approve" : "app_store_official_candidate_reject",
      userId,
      resourceType: "app_store_official_candidate",
      resourceId: candidateId,
      details: { brand_id: cand.brand_id, platform: cand.platform, app_id: cand.app_id, official_apps_added: added },
      request,
    });

    let added = 0;
    if (decision === "approve") {
      // Store-issued ids only — never developer_name (lib/app-store-official-autofill.ts header).
      // A staff approve may add developer_id; auto-fill never does.
      const entry = entryForListing({
        store: cand.platform, app_id: cand.app_id, bundle_id: cand.bundle_id, developer_id: cand.developer_id,
      }, { includeDeveloperId: true });
      // Release the claim so the decision can be retried (merge failed or threw).
      const release = () => retryD1(() => db.prepare(`
        UPDATE app_store_official_candidates
        SET status = 'pending', decided_by = NULL, decided_at = NULL
        WHERE id = ? AND status = 'approved' AND decided_by = ?
      `).bind(candidateId, userId).run(), "official_candidates.release");
      let merge: Awaited<ReturnType<typeof mergeIntoBrandOfficialApps>>;
      try {
        merge = await mergeIntoBrandOfficialApps(db, cand.brand_id, [entry]);
      } catch {
        let released = true;
        try { await release(); } catch { released = false; }
        return json({
          success: false,
          error: released
            ? "Could not update official_apps; the candidate is pending again, retry"
            : "Could not update official_apps, and the candidate is still marked approved: retry later or reset it",
        }, 503, origin);
      }
      if (!merge.ok) {
        // Same guard as the thrown-merge path: a failed release must not
        // turn the merge error into a 500.
        let released = true;
        try { await release(); } catch { released = false; }
        const stuck = released ? "" : "; the candidate is still marked approved: retry later or reset it";
        // `code` lets the UI tell a lost official_apps compare-and-set
        // (merge_conflict: the candidate is pending again, retry) from a
        // candidate someone already decided (already_decided).
        if (merge.error === "conflict") {
          return json({
            success: false,
            error: released
              ? "official_apps changed while approving; the candidate is pending again, retry"
              : `official_apps changed while approving${stuck}`,
            code: "merge_conflict",
            released,
          }, 409, origin);
        }
        const status = merge.error === "not_found" ? 404 : 422;
        return json({ success: false, error: `Could not update official_apps: ${merge.error}${stuck}`, released }, status, origin);
      }
      added = merge.added.length;
      // Audit as soon as official_apps changed, before the follow-up work.
      await auditDecision(added);
      // Re-classify against the approved entry even when it was already
      // present (idempotent; manual classifications untouched).
      await reclassifyAllowlistedListings(env, cand.brand_id, [entry]);
      await bumpCacheVersion(env, "appstore");
    } else {
      await auditDecision(0);
    }

    return json({
      success: true,
      data: { id: candidateId, brand_id: cand.brand_id, status: newStatus, official_apps_added: added },
    }, 200, origin);
  } catch {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
