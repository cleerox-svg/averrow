// Averrow — Admin handlers: brands
// Split from handlers/admin.ts (S3.4a). Behavior-preserving move.

import { z } from "zod";
import { json, corsHeaders } from "../../lib/cors";
import { audit } from "../../lib/audit";
import type { Env, UserRole, UserStatus } from "../../types";
import { runSyncAgent } from "../../lib/agentRunner";
import { adminClassifyAgent, type AdminClassifyOutput } from "../../agents/admin-classify";
import { callAnthropicJSON } from "../../lib/anthropic";
import { estimateCost } from "../../lib/budgetManager";
import { HOT_PATH_HAIKU } from "../../lib/ai-models";
import { enrichThreatsGeo, PRIVATE_IP_SQL_FILTER } from "../../lib/geoip";
import { fuzzyMatchBrand } from "../../lib/brandDetect";
import { cachedCount } from "../../lib/cached-count";
import { cachedValue } from "../../lib/cached-value";
import { getReadSession, getDbContext } from "../../lib/db";
import { computeFeedSeverity } from "../../lib/feed-severity";
import type { AuthContext } from "../../middleware/auth";
import { classifySaasTechnique } from "../../lib/saas-classifier";
import { BudgetManager, type BudgetStatus } from "../../lib/budgetManager";
import {
  buildGeoCubeForHour,
  buildProviderCubeForHour,
  buildBrandCubeForHour,
  buildStatusCubeForHour,
  buildArcsCubeForHour,
  countGeoCubeForHour,
  countProviderCubeForHour,
  countBrandCubeForHour,
  countStatusCubeForHour,
  countArcsCubeForHour,
} from "../../lib/cube-builder";


// ─── POST /api/admin/brand-scores/recompute-all ─────────────────
// Triggers the daily Brand Health + Brand Exposure batch on demand.
// Useful (a) right after deploy to populate the new scores without
// waiting for the 00:00 UTC cron, (b) after schema/weight changes,
// (c) for spot-fixing if the daily job failed silently.
//
// Scores monitored+customer tier brands only; tracked tier is
// scored on-demand via per-brand recompute. Writes an agent_runs row
// (agent_id 'brand_scores') like the cron; trigger 'manual' is recorded
// only in the brand_scores_computed agent_events payload. Unlike the cron
// it re-scores brands that already have today's snapshot.

export async function handleRecomputeBrandScores(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const { runBrandScores } = await import('../brandScores');
    const { status, summary, error } = await runBrandScores(env, 'manual');
    if (status === 'failed') {
      return json({ success: false, error: error ?? "Recompute failed" }, 500, origin);
    }
    return json({
      success: true,
      data: {
        ...summary,
        status,
        message: `Scored ${summary.scored} of ${summary.scanned} brands in ${summary.duration_ms}ms (${summary.errors} errors, ${summary.overloads} D1 overload rejections)`,
      },
    }, 200, origin);
  } catch (err) {
    return json({
      success: false,
      error: err instanceof Error ? err.message : "Recompute failed",
    }, 500, origin);
  }
}

// ─── GET /api/admin/brands — Admin brand management ─────────────

/** cachedValue key for the admin brand list's source breakdown. */
export const ADMIN_BRAND_SOURCES_CACHE_KEY = "admin.brands.sources";

export async function handleAdminListBrands(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const url = new URL(request.url);
    const limit = Math.min(200, parseInt(url.searchParams.get("limit") ?? "100", 10));
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const search = url.searchParams.get("q");
    const source = url.searchParams.get("source");
    const sort = url.searchParams.get("sort") ?? "threat_count";

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (search) { conditions.push("(b.name LIKE ? OR b.canonical_domain LIKE ?)"); params.push(`%${search}%`, `%${search}%`); }
    if (source) { conditions.push("b.source = ?"); params.push(source); }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    // Sort on the stored column (not the COALESCE alias) so the default
    // order walks idx_brands_threat_count and stops at LIMIT + OFFSET.
    const sortColumn = sort === "name" ? "b.name ASC" :
      sort === "created" ? "b.first_seen DESC" : "b.threat_count DESC";

    params.push(limit, offset);

    // Counts come from the pre-computed columns (CLAUDE.md §8) instead of
    // joining the whole threats table to every brand on each page load. Same
    // meaning as the old LEFT JOIN threats … GROUP BY b.id:
    //   - threat_count = every linked threat. Bumped incrementally by the
    //     brand-link writers and reconciled every 6h by cube_healer
    //     (lib/brand-count-reconciler.ts).
    //   - active_threat_count = linked threats with status 'active'.
    //     Recomputed by syncBrandActiveThreatCounts
    //     (lib/brand-active-counts.ts, enrichment Stage 5).
    // The two refresh on different schedules, so between runs active can
    // briefly exceed the total. The displayed total is floored at the active
    // count so a row never shows more active than total threats. The sort
    // stays on the stored column so it can walk idx_brands_threat_count.
    const rows = await env.DB.prepare(`
      SELECT b.id, b.name, b.canonical_domain, b.sector, b.source, b.first_seen,
             MAX(COALESCE(b.threat_count, 0), COALESCE(b.active_threat_count, 0)) AS threat_count,
             COALESCE(b.active_threat_count, 0) AS active_threats,
             (SELECT COUNT(*) FROM monitored_brands mb WHERE mb.brand_id = b.id) AS is_monitored
      FROM brands b
      ${where}
      ORDER BY ${sortColumn}
      LIMIT ? OFFSET ?
    `).bind(...params).all();

    // Unfiltered: the shared `count.brands.total` counter (1h, same TTL as
    // every other caller) instead of a full brands scan per page load.
    const total = where === ""
      ? { n: await cachedCount(env, 'count.brands.total', 3600, async () => {
          const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM brands").first<{ n: number }>();
          return r?.n ?? 0;
        }) }
      : await env.DB.prepare(`SELECT COUNT(*) AS n FROM brands b ${where}`)
          .bind(...params.slice(0, -2)).first<{ n: number }>();

    // Source breakdown — a whole-table GROUP BY over brands (no index on
    // source), identical for every page/filter, so it is cached (5 min).
    const sources = await cachedValue<Array<{ source: string; count: number }>>(
      env, ADMIN_BRAND_SOURCES_CACHE_KEY, 300, async () => {
        const r = await env.DB.prepare(
          "SELECT COALESCE(source, 'manual') AS source, COUNT(*) AS count FROM brands GROUP BY source"
        ).all<{ source: string; count: number }>();
        return r.results;
      });

    return json({
      success: true,
      data: rows.results,
      total: total?.n ?? 0,
      sources,
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── POST /api/admin/brands/bulk-monitor — Bulk add to monitoring ─

export async function handleBulkMonitor(request: Request, env: Env, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const body = await request.json().catch(() => null) as { brand_ids?: string[] } | null;
    if (!body?.brand_ids?.length) return json({ success: false, error: "brand_ids required" }, 400, origin);

    const ids = body.brand_ids.slice(0, 100); // cap at 100
    let added = 0;

    const stmts = ids.map(id =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO monitored_brands (brand_id, tenant_id, added_by, status)
         VALUES (?, '__internal__', ?, 'active')`
      ).bind(id, userId)
    );

    // Batch in groups of 50
    for (let i = 0; i < stmts.length; i += 50) {
      const batch = stmts.slice(i, i + 50);
      const results = await env.DB.batch(batch);
      added += results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
    }

    return json({ success: true, data: { requested: ids.length, added } }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── DELETE /api/admin/brands/bulk — Bulk delete brands ──────────

export async function handleBulkDeleteBrands(request: Request, env: Env, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const body = await request.json().catch(() => null) as { brand_ids?: string[] } | null;
    if (!body?.brand_ids?.length) return json({ success: false, error: "brand_ids required" }, 400, origin);

    const ids = body.brand_ids.slice(0, 100);
    let deleted = 0;

    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const placeholders = batch.map(() => "?").join(",");
      const result = await env.DB.prepare(
        `DELETE FROM brands WHERE id IN (${placeholders})`
      ).bind(...batch).run();
      deleted += result.meta?.changes ?? 0;

      // Also clean up monitored_brands
      await env.DB.prepare(
        `DELETE FROM monitored_brands WHERE brand_id IN (${placeholders})`
      ).bind(...batch).run();
    }

    await audit(env, { action: "brands_bulk_delete", userId, resourceType: "brand", resourceId: ids.join(","), details: { count: deleted }, request });
    return json({ success: true, data: { deleted } }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
