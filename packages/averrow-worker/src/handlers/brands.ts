// TODO: Refactor to use handler-utils (Phase 6 continuation)
// Averrow — Brand API Endpoints

import { json } from "../lib/cors";
import { audit } from "../lib/audit";
import { runSyncAgent } from "../lib/agentRunner";
import { brandAnalysisAgent } from "../agents/brand-analysis";
import type { BrandAnalysisOutput } from "../agents/brand-analysis";
import { brandDeepScanAgent } from "../agents/brand-deep-scan";
import type { BrandDeepScanOutput } from "../agents/brand-deep-scan";
import { discoverSocialProfiles } from "../lib/social-discovery";
import { socialAiAssessorAgent, type SocialAiAssessorInput, type SocialAiAssessorOutput } from "../agents/social-ai-assessor";
import { logger } from "../lib/logger";
import { computeBrandExposureScore } from "../lib/brand-scoring";
import { generateBrandKeywords } from "../lib/brand-utils";
import { getBrandById, getBrandByDomain, getBrandThreatCount } from "../db/brands";
import { getDbContext, getReadSession, attachBookmark } from "../lib/db";
import { newTally, addToTally, recordD1Reads } from "../lib/analytics";
import { cachedCount } from "../lib/cached-count";
import { scopeCacheSegment } from "../lib/scope-cache-key";
import { isCacheRefresh, readRefreshableCache, writeRefreshableCache } from "../lib/cache-refresh";
import { cachedValue } from "../lib/cached-value";
import { countExposureLookalikes } from "../lib/lookalike-exposure";
import { persistSocialAssessment } from "../lib/social-assessment-persist";
import type { Env } from "../types";
import type { OrgScope } from "../middleware/auth";
import { withDnsblVerdicts } from "../lib/dnsbl-verdict";

// GET /api/brands/movers
//
// "Brand Movers" data for the unified Home — top 5 brands with the
// largest positive 7-day inflow delta ("rising") and top 5 with the
// largest negative ("falling").
//
// Source: threat_cube_brand. We compare two adjacent 7-day windows
// of *new threat inflow* (this_week vs last_week). Inflow is the
// right metric here because the platform's active-threat count is
// monotonically non-decreasing in practice (very few threats ever
// transition status='active' → 'remediated'), so a delta of
// active_threats over time was always ≥ 0 — the Cooling Down list
// was empty by construction. Inflow naturally falls when a brand
// stops attracting new attacks.
//
// Cube semantics: threat_cube_brand.threat_count is the number of
// new threats created in that hour bucket (cube-builder.ts:271 —
// `WHERE created_at >= ?2 AND created_at < ?3 AND status='active'`),
// so SUM(threat_count) over a window IS the inflow over that window.
//
// Cube + brands JOIN is one round-trip; the two windows are split
// from the same SUM with conditional aggregation.
//
// Cached via cachedValue staleWhileRevalidate: live requests take an entry
// up to 5 min old as-is (older → served, refreshed in the background by the
// refill-lock holder); entries are servable for 1h so Navigator's 30-min
// sequential Phase D warm keeps the Brands page's first load warm.
export const BRAND_MOVERS_FRESH_S = 300;
export const BRAND_MOVERS_TTL_S = 3600;
// v5: cachedValue entry under `cv:`. v3 invalidated v1/v2 payloads built
// against daily_snapshots.active_threats (which never decreases, so Cooling
// Down was always empty regardless of the anchor logic).
export const BRAND_MOVERS_CACHE_KEY = "brand_movers:v5";

export async function handleBrandMovers(
  request: Request,
  env: Env,
  execCtx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    // computeBrandMovers records its own D1 tally; cache hits record none.
    const value = await cachedValue(
      env,
      BRAND_MOVERS_CACHE_KEY,
      BRAND_MOVERS_TTL_S,
      () => computeBrandMovers(env, session),
      {
        refresh: isCacheRefresh(request),
        staleWhileRevalidate: {
          freshSeconds: BRAND_MOVERS_FRESH_S,
          waitUntil: execCtx ? (p) => execCtx.waitUntil(p) : undefined,
        },
      },
    );
    return attachBookmark(json(value, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

type BrandMoverRow = {
  id: string; name: string; canonical_domain: string;
  logo_url: string | null; email_security_grade: string | null;
  threat_count: number;
  today_count: number; week_ago_count: number; delta_7d: number;
};

async function computeBrandMovers(
  env: Env,
  session: ReturnType<typeof getReadSession>,
): Promise<{ success: true; data: { rising: BrandMoverRow[]; falling: BrandMoverRow[] } }> {
  const tally = newTally();

  // `GROUP BY +target_brand_id` (unary plus, a value no-op): with a bare
  // column the planner walks ALL of idx_cube_brand_id_hour (~123K rows,
  // the whole brand cube) to avoid a GROUP BY sort, instead of seeking the
  // window on idx_cube_brand_hour (prod 2026-11-23: 14d 124K -> 10K rows,
  // 1d 123K -> ~1K). Pinned by test/d1-read-spend-navigator-2026-11-23.test.ts.
  const rows = await session.prepare(`
    WITH inflow AS (
      SELECT
        target_brand_id AS brand_id,
        SUM(CASE WHEN hour_bucket >= datetime('now','-7 days')
                 THEN threat_count ELSE 0 END) AS this_week,
        SUM(CASE WHEN hour_bucket >= datetime('now','-14 days')
                  AND hour_bucket <  datetime('now','-7 days')
                 THEN threat_count ELSE 0 END) AS last_week
      FROM threat_cube_brand
      WHERE hour_bucket >= datetime('now','-14 days')
      GROUP BY +target_brand_id
    )
    SELECT
      b.id, b.name, b.canonical_domain, b.logo_url, b.email_security_grade,
      b.threat_count,
      i.this_week AS today_count,
      i.last_week AS week_ago_count,
      i.this_week - i.last_week AS delta_7d
    FROM inflow i
    JOIN brands b ON b.id = i.brand_id
    WHERE i.this_week + i.last_week > 0
  `).all<BrandMoverRow>();
  tally.queries += 1;

  const all = rows.results ?? [];
  const rising = all
    .filter(r => r.delta_7d > 0)
    .sort((a, b) => b.delta_7d - a.delta_7d)
    .slice(0, 5);
  const falling = all
    .filter(r => r.delta_7d < 0)
    .sort((a, b) => a.delta_7d - b.delta_7d)
    .slice(0, 5);

  recordD1Reads(env, "brand_movers", tally);
  return { success: true, data: { rising, falling } };
}

// GET /api/brands/stats
export const BRAND_STATS_TTL_S = 3600;
/** handleListBrands' unscoped `under_attack` tab count (distinct brands with an active threat). */
export const BRANDS_UNDER_ATTACK_COUNT_KEY = "count.brands.under_attack";
export const BRANDS_UNDER_ATTACK_TTL_S = 3600;
/** brand_stats' sector mix (a full `brands` scan) — own 6h cachedValue. */
export const BRAND_SECTOR_MIX_TTL_S = 21_600;
export const BRAND_SECTOR_MIX_CACHE_KEY = "brand_stats.sector_mix";

export async function handleBrandStats(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    // KV cache: brand stats rarely change. Refresh-ahead (Observatory
    // pattern, lib/cache-refresh.ts): the 1h TTL outlives Navigator's
    // 30-min sequential Phase D warm, which recomputes the key once it is
    // refreshAfterSeconds(3600) = 1740s old — i.e. on every warm — so
    // live reads see data ≤ ~30 min old and the key never lapses. (The
    // old plain 1800s TTL equalled the warm interval: a warm landing a
    // moment before expiry read a hit, refreshed nothing, and the key
    // then sat cold until the next warm.)
    const cacheKey = "brand_stats";
    const cached = await readRefreshableCache(request, env.CACHE, cacheKey, BRAND_STATS_TTL_S);
    if (cached) {
      recordD1Reads(env, "brand_stats", newTally());
      return attachBookmark(json(JSON.parse(cached), 200, origin), session);
    }

    const tally = newTally();
    // PR-V: route catalog-wide brand counts through the KV cache. These
    // are 78K-row table scans that previously fired on every brand_stats
    // call (~343 calls/24h per top-endpoint attribution = 27M unnecessary
    // reads/day). Brands rarely change — 1h TTL is fine.
    const total = { n: await cachedCount(env, 'count.brands.total', 3600, async () => {
      const r = await session.prepare("SELECT COUNT(*) AS n FROM brands").first<{ n: number }>();
      return r?.n ?? 0;
    }) };
    const newThisWeek = { n: await cachedCount(env, 'count.brands.new_this_week', 1800, async () => {
      const r = await session.prepare(
        "SELECT COUNT(*) AS n FROM brands WHERE first_seen >= datetime('now', '-7 days')"
      ).first<{ n: number }>();
      return r?.n ?? 0;
    }) };

    // Phase 2 D1 migration: aggregate from threat_cube_brand instead
    // of JOIN+GROUP BY scanning the full 24h threats slice. The cube
    // is hour-bucketed so summing the last 24h hits ~24 rows per
    // brand (vs O(threat_count) per brand pre-migration). Pre-fix
    // this single query consumed ~793k rows/hour at 5 calls/hour
    // (diagnostics 2026-05-12 query #6).
    // `GROUP BY +target_brand_id` (unary plus, a value no-op): with a bare
    // column the planner walks ALL of idx_cube_brand_id_hour (~123K rows,
    // the whole brand cube) to avoid a GROUP BY sort, instead of seeking the
    // window on idx_cube_brand_hour (prod 2026-11-23: 14d 124K -> 10K rows,
    // 1d 123K -> ~1K). Pinned by test/d1-read-spend-navigator-2026-11-23.test.ts.
    // `, target_brand_id` makes a count tie deterministic.
    const topBrandRow = await session.prepare(`
      SELECT target_brand_id, SUM(threat_count) AS cnt
      FROM threat_cube_brand
      WHERE hour_bucket >= datetime('now', '-1 day')
      GROUP BY +target_brand_id
      ORDER BY cnt DESC, target_brand_id
      LIMIT 1
    `).first<{ target_brand_id: string; cnt: number }>();

    const fastestRising = topBrandRow
      ? await session.prepare(`SELECT name FROM brands WHERE id = ?`)
          .bind(topBrandRow.target_brand_id)
          .first<{ name: string }>()
          .then((r) => r ? { name: r.name, cnt: topBrandRow.cnt } : null)
      : null;

    // Phase 2 D1 migration: read from threat_cube_status instead of
    // GROUP BY scanning the full threats table. Both the per-type
    // SUM and the all-types total come from the same cube — a single
    // index-driven query that's O(distinct(threat_type)) regardless
    // of platform threat count. Pre-migration this was 30.8M rows
    // read across 68 calls/24h.
    //
    // PR-U: returns the full top-8 breakdown for the donut chart on
    // /ops/brands. Previously only the #1 row was extracted, which
    // left the Attack-types card showing one bar with the real %
    // and 2nd/3rd entries reaching for `second_threat_type` /
    // `third_threat_type` fields that this handler never returned.
    const threatTypeBreakdown = await session.prepare(`
      WITH type_totals AS (
        SELECT threat_type, SUM(threat_count) AS cnt
        FROM threat_cube_status
        GROUP BY threat_type
      ),
      grand AS (
        SELECT MAX(1, SUM(cnt)) AS total FROM type_totals
      )
      SELECT tt.threat_type,
             tt.cnt AS count,
             ROUND(tt.cnt * 100.0 / grand.total, 1) AS pct
      FROM type_totals tt, grand
      WHERE tt.threat_type IS NOT NULL AND tt.threat_type != ''
      ORDER BY tt.cnt DESC
      LIMIT 8
    `).all<{ threat_type: string; count: number; pct: number }>();

    const topType = threatTypeBreakdown.results?.[0] ?? null;

    // Sector mix for the donut on /ops/brands. The UI was rendering
    // "Sector classification pending for X brands" for every visitor
    // because this handler never returned `sector_breakdown` — even
    // though ~6% of brands (4.7K of 78K) have a sector populated. Top
    // 8 buckets are enough for the donut + the "+N more" rollup the
    // chart already handles.
    //
    // A full brands scan (~139K rows) on every brand_stats refill (every
    // 30-min Phase D warm), for a mix that only moves when brand enrichment
    // classifies sectors — so it has its own BRAND_SECTOR_MIX_TTL_S (6h)
    // cachedValue; the sector donut can lag by up to 6h.
    let sectorMeta: D1Result["meta"] | undefined;
    const sectorResults = await cachedValue<Array<{ sector: string; count: number }>>(
      env, BRAND_SECTOR_MIX_CACHE_KEY, BRAND_SECTOR_MIX_TTL_S,
      async () => {
        const r = await session.prepare(`
          SELECT sector, COUNT(*) AS count
          FROM brands
          WHERE sector IS NOT NULL AND sector != ''
          GROUP BY sector
          ORDER BY count DESC
          LIMIT 8
        `).all<{ sector: string; count: number }>();
        sectorMeta = r.meta;
        return r.results ?? [];
      },
    );
    const sectorBreakdown = { results: sectorResults, meta: sectorMeta };

    const data = {
      success: true,
      data: {
        total_tracked: total?.n ?? 0,
        new_this_week: newThisWeek?.n ?? 0,
        fastest_rising: fastestRising?.name ?? null,
        fastest_rising_pct: fastestRising?.cnt ?? 0,
        top_threat_type: topType?.threat_type ?? null,
        top_threat_type_pct: topType?.pct ?? 0,
        threat_type_breakdown: threatTypeBreakdown.results ?? [],
        sector_breakdown: sectorBreakdown.results ?? [],
      },
    };
    // Stamped write (cachedAt metadata) so the refresh-marked warm can age it.
    await writeRefreshableCache(env.CACHE, cacheKey, data, BRAND_STATS_TTL_S);
    // 5 sequential queries — meta isn't exposed for .first(), tally
    // the breakdown queries' .all() rows from their meta.
    tally.queries += 5;
    addToTally(tally, sectorBreakdown.meta);
    addToTally(tally, threatTypeBreakdown.meta);
    recordD1Reads(env, "brand_stats", tally);
    return attachBookmark(json(data, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands?tab=under_attack|watchlist|all&q=search&sort=threats|name|recent&limit=50&offset=0
//
// `limit` is clamped to 500 max (was 100). The brands catalog is
// ~78K rows; bumping to 500 lets the BrandsGrid surface a
// meaningful slice of the catalog per request while keeping the
// payload under ~500 KB. The response already carries the catalog-
// wide `total` + `tabs.{under_attack,watchlist,all}` counts so the
// UI can render an honest "Showing X of N" header without a
// separate request. For true catalog-scale browsing, the right
// answer is server-side paginated infinite scroll — bigger refactor
// not in this PR's scope.
export async function handleListBrands(request: Request, env: Env, scope?: OrgScope | null): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const url = new URL(request.url);
    const limit = Math.min(500, parseInt(url.searchParams.get("limit") ?? "50", 10));
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const search = url.searchParams.get("q");
    const sector = url.searchParams.get("sector");
    const tab = url.searchParams.get("tab") ?? "all";
    const sort = url.searchParams.get("sort") ?? "threats";

    // KV cache: brand list is the heaviest query (JOINs + sparkline subquery).
    // Cache for 5 minutes. Default page loads (no search, no sector filter, page 1)
    // use a short cache key that Navigator pre-warms. Filtered/paginated views use a
    // full-dimension key — cache hit rate is lower but still avoids repeated cold queries.
    const scopeHash = await scopeCacheSegment(scope);
    const isDefaultView = !search && !sector && offset === 0;
    const cacheKey = isDefaultView
      ? `brand_list:${tab}:${sort}:${limit}:${scopeHash}`
      : `brand_list:${tab}:${sort}:${limit}:${offset}:${search ?? ""}:${sector ?? ""}:${scopeHash}`;
    const cached = await env.CACHE.get(cacheKey);
    if (cached) {
      recordD1Reads(env, "brand_list", newTally());
      return attachBookmark(json(JSON.parse(cached), 200, origin), session);
    }

    const tally = newTally();
    const conditions: string[] = [];
    const params: unknown[] = [];

    // Org scope filtering — only show brands assigned to the user's org
    if (scope) {
      if (scope.brand_ids.length === 0) {
        return attachBookmark(json({ success: true, data: [], total: 0, tabs: { under_attack: 0, watchlist: 0, all: 0 } }, 200, origin), session);
      }
      const placeholders = scope.brand_ids.map(() => "?").join(", ");
      conditions.push(`b.id IN (${placeholders})`);
      params.push(...scope.brand_ids);
    }

    // Tab filtering
    if (tab === "under_attack") {
      conditions.push("EXISTS (SELECT 1 FROM threats WHERE target_brand_id = b.id AND status = 'active' LIMIT 1)");
    } else if (tab === "watchlist") {
      conditions.push("mb.brand_id IS NOT NULL");
    }

    if (search) { conditions.push("(b.name LIKE ? OR b.canonical_domain LIKE ?)"); params.push(`%${search}%`, `%${search}%`); }
    if (sector) { conditions.push("b.sector = ?"); params.push(sector); }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const sortClause = sort === "name" ? "b.name ASC" :
      sort === "recent" ? "b.last_threat_seen DESC NULLS LAST" :
      "b.threat_count DESC";

    params.push(limit, offset);

    // Use pre-computed columns on brands table instead of JOINing 113K threats.
    // brands.threat_count and brands.last_threat_seen are bumped at link time
    // (analyst matches, enrichment brandDetect, admin backfills) and reconciled
    // 6-hourly by cube_healer via lib/brand-count-reconciler.ts — NOT by
    // cartographer, which only owns the hosting_providers counters.
    const rows = await session.prepare(`
      SELECT b.id, b.name, b.canonical_domain, b.sector, b.source, b.first_seen,
             b.official_handles, b.email_security_grade,
             b.exposure_score,
             b.social_risk_score,
             b.logo_url,
             b.threat_count,
             b.last_threat_seen,
             CASE WHEN mb.brand_id IS NOT NULL THEN 1 ELSE 0 END AS is_monitored,
             COALESCE(sp_imp.imp_count, 0) AS social_impersonation_count
      FROM brands b
      LEFT JOIN monitored_brands mb ON mb.brand_id = b.id
      LEFT JOIN (
        SELECT brand_id, COUNT(*) AS imp_count
        FROM social_profiles
        WHERE classification = 'impersonation' AND status = 'active'
        GROUP BY brand_id
      ) sp_imp ON sp_imp.brand_id = b.id
      ${where}
      ORDER BY ${sortClause}
      LIMIT ? OFFSET ?
    `).bind(...params).all();
    addToTally(tally, rows.meta);

    // Sparklines via brand cube — single bulk query instead of N correlated subqueries.
    // Fetches 14-day daily counts for all returned brand IDs from threat_cube_brand,
    // then merges into each result row as threat_history: number[].
    const brandIds = (rows.results as Array<{ id: string }>).map(r => r.id);
    const sparkMap = new Map<string, number[]>();
    if (brandIds.length > 0) {
      try {
        const placeholders = brandIds.map(() => '?').join(',');
        const sparkRows = await session.prepare(`
          SELECT target_brand_id, date(hour_bucket) as day, SUM(threat_count) as daily_count
          FROM threat_cube_brand
          WHERE hour_bucket >= datetime('now', '-14 days')
            AND target_brand_id IN (${placeholders})
          GROUP BY target_brand_id, date(hour_bucket)
          ORDER BY target_brand_id, day ASC
        `).bind(...brandIds).all<{ target_brand_id: string; day: string; daily_count: number }>();
        addToTally(tally, sparkRows.meta);
        for (const row of sparkRows.results) {
          if (!sparkMap.has(row.target_brand_id)) sparkMap.set(row.target_brand_id, []);
          sparkMap.get(row.target_brand_id)!.push(row.daily_count);
        }
      } catch {
        // Cube table may not exist yet (pre-migration) — degrade gracefully
      }
    }
    const resultsWithSparklines = (rows.results as Array<Record<string, unknown>>).map(r => ({
      ...r,
      threat_history: sparkMap.get(r.id as string) ?? [],
    }));

    // Total count + tab counts — run in parallel
    const scopeFilter = scope && scope.brand_ids.length > 0
      ? { clause: `AND target_brand_id IN (${scope.brand_ids.map(() => "?").join(", ")})`, params: scope.brand_ids }
      : { clause: "", params: [] as string[] };
    const brandScopeFilter = scope && scope.brand_ids.length > 0
      ? { clause: `WHERE id IN (${scope.brand_ids.map(() => "?").join(", ")})`, params: scope.brand_ids }
      : { clause: "", params: [] as string[] };
    const mbScopeFilter = scope && scope.brand_ids.length > 0
      ? { clause: `WHERE brand_id IN (${scope.brand_ids.map(() => "?").join(", ")})`, params: scope.brand_ids }
      : { clause: "", params: [] as string[] };

    const [underAttackCount, watchlistCount, allCount] = await Promise.all([
      // Unscoped: a walk of every brand-linked threat on
      // idx_threats_brand_status (~100K rows, the bulk of every brand_list
      // miss — and Navigator's Phase C warm always misses the 300s list key)
      // behind its own BRANDS_UNDER_ATTACK_TTL_S counter, so the tab count
      // can lag by up to 1h. Scoped: bounded by the org's brand ids, raw.
      scopeFilter.params.length === 0
        ? cachedCount(env, BRANDS_UNDER_ATTACK_COUNT_KEY, BRANDS_UNDER_ATTACK_TTL_S, async () => {
            const r = await session.prepare(
              "SELECT COUNT(DISTINCT target_brand_id) AS n FROM threats WHERE status = 'active' AND target_brand_id IS NOT NULL",
            ).first<{ n: number }>();
            return r?.n ?? 0;
          }).then((n) => ({ n }))
        : session.prepare(
            `SELECT COUNT(DISTINCT target_brand_id) AS n FROM threats WHERE status = 'active' AND target_brand_id IS NOT NULL ${scopeFilter.clause}`
          ).bind(...scopeFilter.params).first<{ n: number }>(),
      session.prepare(
        `SELECT COUNT(*) AS n FROM monitored_brands ${mbScopeFilter.clause}`
      ).bind(...mbScopeFilter.params).first<{ n: number }>(),
      // Unscoped: the shared `count.brands.total` counter (1h, same TTL as
      // brand_stats / admin stats / public stats) instead of a ~133K-row
      // scan on every list page. Scoped: bounded raw count.
      brandScopeFilter.params.length === 0
        ? cachedCount(env, 'count.brands.total', 3600, async () => {
            const r = await session.prepare("SELECT COUNT(*) AS n FROM brands").first<{ n: number }>();
            return r?.n ?? 0;
          }).then((n) => ({ n }))
        : session.prepare(
            `SELECT COUNT(*) AS n FROM brands ${brandScopeFilter.clause}`
          ).bind(...brandScopeFilter.params).first<{ n: number }>(),
    ]);
    // 3 .first() count queries — meta unavailable, but the
    // `under_attack` one scans active threats (200K+ rows) and is the
    // single most expensive read in this handler.
    tally.queries += 3;

    const total = allCount;

    const result = {
      success: true,
      data: resultsWithSparklines,
      total: total?.n ?? 0,
      tabs: {
        under_attack: underAttackCount?.n ?? 0,
        watchlist: watchlistCount?.n ?? 0,
        all: allCount?.n ?? 0,
      },
    };
    await env.CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 300 });
    recordD1Reads(env, "brand_list", tally);
    return attachBookmark(json(result, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/top-targeted
export async function handleTopTargetedBrands(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const url = new URL(request.url);
    const limit = Math.min(20, parseInt(url.searchParams.get("limit") ?? "10", 10));
    const period = url.searchParams.get("period") ?? "30d";

    let since = "datetime('now', '-30 days')";
    if (period === "7d") since = "datetime('now', '-7 days')";
    else if (period === "90d") since = "datetime('now', '-90 days')";
    else if (period === "1y") since = "datetime('now', '-1 year')";

    // Phase 2 D1 migration: top-brands now derives the period
    // threat_count from threat_cube_brand instead of GROUP BY-ing
    // the threats table. Pre-migration this query was the
    // `dashboard_top_brands` D1 read offender — 12.5M rows / 96
    // calls. The cube has (target_brand_id, hour_bucket) indexed so
    // both the inner aggregate and the JOIN to brands stay
    // index-driven. Hour-precision is sufficient for "last 7d/30d/
    // 90d/1y" windows.
    const rows = await session.prepare(`
      WITH brand_threats AS (
        SELECT target_brand_id, SUM(threat_count) AS cnt
        FROM threat_cube_brand
        WHERE hour_bucket >= ${since}
        -- +col: seek the window on idx_cube_brand_hour (see handleBrandMovers)
        GROUP BY +target_brand_id
      )
      SELECT b.id, b.name, b.sector, b.canonical_domain,
             b.official_handles, b.email_security_grade,
             b.exposure_score,
             b.social_risk_score,
             bt.cnt AS threat_count,
             COALESCE(sp_imp.imp_count, 0) AS social_impersonation_count
      FROM brand_threats bt
      JOIN brands b ON b.id = bt.target_brand_id
      LEFT JOIN (
        SELECT brand_id, COUNT(*) AS imp_count
        FROM social_profiles
        WHERE classification = 'impersonation' AND status = 'active'
        GROUP BY brand_id
      ) sp_imp ON sp_imp.brand_id = b.id
      ORDER BY bt.cnt DESC
      LIMIT ?
    `).bind(limit).all();

    return attachBookmark(json({ success: true, data: rows.results }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/monitored
export async function handleMonitoredBrands(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const rows = await session.prepare(`
      SELECT b.id, b.name, b.canonical_domain, b.sector, b.first_seen,
             b.official_handles, b.email_security_grade,
             b.exposure_score,
             b.social_risk_score,
             COUNT(t.id) AS threat_count,
             MAX(t.created_at) AS last_threat_seen,
             COALESCE(sp_imp.imp_count, 0) AS social_impersonation_count
      FROM monitored_brands mb
      JOIN brands b ON b.id = mb.brand_id
      LEFT JOIN threats t ON t.target_brand_id = b.id AND t.status = 'active'
      LEFT JOIN (
        SELECT brand_id, COUNT(*) AS imp_count
        FROM social_profiles
        WHERE classification = 'impersonation' AND status = 'active'
        GROUP BY brand_id
      ) sp_imp ON sp_imp.brand_id = b.id
      GROUP BY b.id
      ORDER BY threat_count DESC
    `).all();

    return attachBookmark(json({ success: true, data: rows.results }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// POST /api/brands/monitor
export async function handleAddMonitoredBrand(request: Request, env: Env, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const body = await request.json().catch(() => null) as {
      domain?: string; name?: string | null; sector?: string | null;
      reason?: string | null; notes?: string | null;
      official_handles?: Record<string, string>;
      aliases?: string[];
      brand_keywords?: string[];
      website_url?: string;
    } | null;

    if (!body?.domain) return json({ success: false, error: "domain required" }, 400, origin);

    const domain = body.domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    const brandName = body.name || domain.split(".")[0]!.charAt(0).toUpperCase() + domain.split(".")[0]!.slice(1);

    // Find existing brand by canonical_domain, or create one
    const existingBrand = await getBrandByDomain(env, domain);
    let currentBrandId: string;

    if (existingBrand) {
      currentBrandId = existingBrand.id;
    } else {
      currentBrandId = `brand_${domain.replace(/[^a-z0-9]+/g, "_")}`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO brands (id, name, canonical_domain, sector, first_seen, threat_count)
         VALUES (?, ?, ?, ?, datetime('now'), 0)`
      ).bind(currentBrandId, brandName, domain, body.sector ?? null).run();
    }

    // Insert into monitored_brands (PK is brand_id + tenant_id)
    await env.DB.prepare(
      `INSERT OR IGNORE INTO monitored_brands (brand_id, tenant_id, added_by, notes, status)
       VALUES (?, '__internal__', ?, ?, 'active')`
    ).bind(currentBrandId, userId, body.notes ?? null).run();

    // ─── Auto-add canonical domain to safe domains allowlist ───
    await env.DB.prepare(
      `INSERT OR IGNORE INTO brand_safe_domains (id, brand_id, domain, added_by, source)
       VALUES (?, ?, ?, ?, 'auto_detected')`
    ).bind(crypto.randomUUID(), currentBrandId, domain, userId).run();
    // Also add www variant
    await env.DB.prepare(
      `INSERT OR IGNORE INTO brand_safe_domains (id, brand_id, domain, added_by, source)
       VALUES (?, ?, ?, ?, 'auto_detected')`
    ).bind(crypto.randomUUID(), currentBrandId, "www." + domain, userId).run();
    // Also add wildcard for all subdomains
    await env.DB.prepare(
      `INSERT OR IGNORE INTO brand_safe_domains (id, brand_id, domain, added_by, source)
       VALUES (?, ?, ?, ?, 'auto_detected')`
    ).bind(crypto.randomUUID(), currentBrandId, "*." + domain, userId).run();

    // ─── Populate social monitoring fields if provided ───
    const socialDomain = domain;
    const socialBrandName = brandName;
    const keywords = body.brand_keywords ?? generateBrandKeywords(socialDomain, socialBrandName);
    const handles = body.official_handles ?? {};
    const aliases = body.aliases ?? [];

    const socialUpdates: string[] = [];
    const socialValues: unknown[] = [];

    if (Object.keys(handles).length > 0) {
      socialUpdates.push("official_handles = ?");
      socialValues.push(JSON.stringify(handles));
    }
    if (aliases.length > 0) {
      socialUpdates.push("aliases = ?");
      socialValues.push(JSON.stringify(aliases));
    }
    if (keywords.length > 0) {
      socialUpdates.push("brand_keywords = ?");
      socialValues.push(JSON.stringify(keywords));
    }
    if (body.website_url) {
      socialUpdates.push("website_url = ?");
      socialValues.push(body.website_url);
    }

    if (socialUpdates.length > 0) {
      socialValues.push(currentBrandId);
      await env.DB.prepare(
        `UPDATE brands SET ${socialUpdates.join(", ")} WHERE id = ?`
      ).bind(...socialValues).run();
    }

    // Create brand_monitor_schedule entries for each platform with a handle
    for (const platform of Object.keys(handles)) {
      const schedId = crypto.randomUUID();
      await env.DB.prepare(`
        INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled)
        VALUES (?, ?, 'social', ?, 24, 1)
        ON CONFLICT (brand_id, monitor_type, platform) DO UPDATE SET enabled = 1
      `).bind(schedId, currentBrandId, platform).run();
    }

    // ─── Auto-discover social profiles from brand website (non-fatal) ───
    try {
      const discovered = await discoverSocialProfiles(`https://${domain}`);
      if (discovered.length > 0) {
        const discoveredHandles: Record<string, string> = {};
        for (const profile of discovered) {
          const profileId = crypto.randomUUID();
          await env.DB.prepare(`
            INSERT OR IGNORE INTO social_profiles
              (id, brand_id, platform, handle, profile_url, classification,
               classified_by, classification_confidence, status)
            VALUES (?, ?, ?, ?, ?, 'official', 'auto_discovery', ?, 'active')
          `).bind(profileId, currentBrandId, profile.platform, profile.handle,
                  profile.profileUrl, profile.confidence).run();

          if (!discoveredHandles[profile.platform]) {
            discoveredHandles[profile.platform] = profile.handle;
          }
        }

        // Merge with any user-provided handles (user input takes priority)
        const existingHandles = handles;
        const merged = { ...discoveredHandles, ...existingHandles };
        await env.DB.prepare(
          "UPDATE brands SET official_handles = ?, website_url = COALESCE(website_url, ?) WHERE id = ?"
        ).bind(JSON.stringify(merged), `https://${domain}`, currentBrandId).run();

        // Create monitor schedules for discovered platforms
        for (const platform of Object.keys(discoveredHandles)) {
          if (!existingHandles[platform]) {
            const schedId = crypto.randomUUID();
            await env.DB.prepare(`
              INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled)
              VALUES (?, ?, 'social', ?, 24, 1)
              ON CONFLICT (brand_id, monitor_type, platform) DO UPDATE SET enabled = 1
            `).bind(schedId, currentBrandId, platform).run();
          }
        }

        logger.info("brand_social_discovery", {
          brand_id: currentBrandId, domain, discovered: discovered.length,
          platforms: [...new Set(discovered.map(d => d.platform))],
        });
      }
    } catch (err) {
      logger.error("brand_social_discovery_error", {
        brand_id: currentBrandId, domain,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // ─── Step A: Retroactive domain-based threat linking (free, no AI) ───
    const keyword = domain.split(".")[0]!; // e.g. "docusign.com" → "docusign"
    const hyphenated = keyword.includes("-") ? keyword : keyword.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
    // Build LIKE patterns: exact keyword and hyphenated variant
    const patterns: string[] = [`%${keyword}%`];
    if (hyphenated !== keyword) patterns.push(`%${hyphenated}%`);
    // Also try splitting on common word boundaries: "docusign" → "docu-sign" won't match
    // but "docu-sign" domain → keyword "docu-sign" will match via the first pattern

    // Match threats by URL containing keyword or canonical_domain
    const likeClause = patterns.map(() => "malicious_url LIKE ?").join(" OR ");
    const domainLikeClause = `malicious_domain LIKE ? OR malicious_url LIKE ?`;
    const linkQuery = `UPDATE threats SET target_brand_id = ? WHERE target_brand_id IS NULL AND (${likeClause} OR ${domainLikeClause}) `;
    const bindValues = [currentBrandId, ...patterns, `%${domain}%`, `%${domain}%`];

    const linkResult = await env.DB.prepare(linkQuery).bind(...bindValues).run();
    const threatsLinked = linkResult.meta?.changes ?? 0;

    // Update brand aggregate counts
    if (threatsLinked > 0) {
      await env.DB.prepare(
        `UPDATE brands SET
           threat_count = (SELECT COUNT(*) FROM threats WHERE target_brand_id = ?),
           last_threat_seen = (SELECT MAX(created_at) FROM threats WHERE target_brand_id = ?)
         WHERE id = ?`
      ).bind(currentBrandId, currentBrandId, currentBrandId).run();
    }

    await audit(env, { action: "brand_monitor_add", userId, resourceType: "brand", resourceId: currentBrandId, details: { domain, reason: body.reason, threats_linked: threatsLinked }, request });

    // ─── Auto-enrich new brand: Sessions A + B (best-effort) ────────
    // Session A: logo + HQ geo. Session B: sector (Haiku) + RDAP.
    // Runs inline (ExecutionContext not plumbed here) but every sub-call
    // has a short timeout and Promise.allSettled — worst case ~8s.
    try {
      const { enrichBrand, fetchRdap } = await import("../lib/brand-enricher");
      const { brandEnricherAgent } = await import("../agents/brand-enricher");
      type SectorResult = { sector: string; aiSucceeded: boolean };

      const apiKey = env.ANTHROPIC_API_KEY;
      const [enrichRes, rdapRes, sectorRes] = await Promise.allSettled([
        enrichBrand(domain, env.CACHE, env, currentBrandId),
        fetchRdap(domain),
        // Phase 3.7 of agent audit: sector classification is a sync
        // agent now. Wrapped in runSyncAgent for the agent_runs row +
        // standard input/output schema validation.
        apiKey
          ? runSyncAgent<SectorResult>(env, brandEnricherAgent, { domain, brandName })
          : Promise.resolve(null),
      ]);

      const enrichment = enrichRes.status === "fulfilled" ? enrichRes.value : null;
      const rdapData   = rdapRes.status === "fulfilled"   ? rdapRes.value   : null;
      const sectorVal  = sectorRes.status === "fulfilled" && sectorRes.value && "data" in sectorRes.value
        ? sectorRes.value.data?.sector ?? null
        : null;

      await env.DB.prepare(`
        UPDATE brands SET
          logo_url             = COALESCE(logo_url, ?),
          website_url          = COALESCE(website_url, ?),
          hq_lat               = COALESCE(hq_lat, ?),
          hq_lng               = COALESCE(hq_lng, ?),
          hq_country           = COALESCE(hq_country, ?),
          hq_ip                = COALESCE(hq_ip, ?),
          sector               = COALESCE(sector, ?),
          registrar            = COALESCE(registrar, ?),
          registered_at        = COALESCE(registered_at, ?),
          expires_at           = COALESCE(expires_at, ?),
          registrant_country   = COALESCE(registrant_country, ?),
          enriched_at          = datetime('now'),
          sector_classified_at = datetime('now')
        WHERE id = ?
      `).bind(
        enrichment?.logo_url    ?? null,
        enrichment?.website_url ?? null,
        enrichment?.hq_lat      ?? null,
        enrichment?.hq_lng      ?? null,
        enrichment?.hq_country  ?? null,
        enrichment?.hq_ip       ?? null,
        sectorVal,
        rdapData?.registrar          ?? null,
        rdapData?.registered_at      ?? null,
        rdapData?.expires_at         ?? null,
        rdapData?.registrant_country ?? null,
        currentBrandId,
      ).run();
    } catch { /* enrichment is best-effort — never block brand creation */ }

    return json({ success: true, data: { brand_id: currentBrandId, domain, name: brandName, threats_linked: threatsLinked, message: threatsLinked > 0 ? `Found ${threatsLinked} existing threats matching this brand` : "No existing threats matched" } }, 201, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// DELETE /api/brands/monitor/:id
export async function handleRemoveMonitoredBrand(request: Request, env: Env, brandId: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    await env.DB.prepare("DELETE FROM monitored_brands WHERE brand_id = ?").bind(brandId).run();
    await audit(env, { action: "brand_monitor_remove", userId, resourceType: "brand", resourceId: brandId, request });
    return json({ success: true }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// GET /api/brands/:id
export async function handleGetBrand(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return attachBookmark(json({ success: false, error: "Brand not found" }, 404, origin), session);

    const [stats, providers] = await Promise.all([
      session.prepare(`
        SELECT COUNT(*) AS total_threats,
               SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_threats,
               SUM(CASE WHEN threat_type = 'phishing' THEN 1 ELSE 0 END) AS phishing,
               SUM(CASE WHEN threat_type = 'typosquatting' THEN 1 ELSE 0 END) AS typosquatting,
               SUM(CASE WHEN threat_type = 'impersonation' THEN 1 ELSE 0 END) AS impersonation,
               SUM(CASE WHEN threat_type = 'credential_harvesting' THEN 1 ELSE 0 END) AS credential,
               COUNT(DISTINCT CASE WHEN country_code IS NOT NULL AND country_code NOT IN ('XX','PRIV') THEN country_code END) AS countries,
               COUNT(DISTINCT hosting_provider_id) AS provider_count
        FROM threats WHERE target_brand_id = ?
      `).bind(brandId).first(),
      // NOT cube-swappable (CLAUDE.md §8 T1 audit): this is a brand ×
      // provider cross — no cube carries both target_brand_id AND
      // hosting_provider_id. Bounded by target_brand_id (indexed), so
      // it scans one brand's threats, not the full table. Leave as-is.
      session.prepare(`
        SELECT hosting_provider_id AS provider_id, COUNT(*) AS count
        FROM threats WHERE target_brand_id = ? AND hosting_provider_id IS NOT NULL
        GROUP BY hosting_provider_id ORDER BY count DESC LIMIT 10
      `).bind(brandId).all(),
    ]);

    return attachBookmark(json({ success: true, data: { ...brand, stats, top_providers: providers.results } }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/domains — owned-domain footprint
// Renders the brand_domains table (PR1 migration 0155). Returns
// apex + subdomains + redirects + regional + acquired entries.
// Sorted: apex first, then by domain_type, then alphabetical.
export async function handleBrandDomains(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const rows = await session.prepare(`
      SELECT id, domain, domain_type, source, verified, first_seen, last_seen
      FROM brand_domains
      WHERE brand_id = ?
      ORDER BY
        CASE domain_type
          WHEN 'apex' THEN 0
          WHEN 'subdomain' THEN 1
          WHEN 'regional' THEN 2
          WHEN 'redirect' THEN 3
          WHEN 'acquired_property' THEN 4
          WHEN 'customer_added' THEN 5
          ELSE 6
        END,
        domain ASC
    `).bind(brandId).all();
    return attachBookmark(json({ success: true, data: rows.results, total: rows.results.length }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/firmographics — revenue/employees/industry/etc
// Renders the brand_firmographics sibling (PR1 migration 0158). Returns
// null fields where the free-source enricher couldn't find data —
// coverage acceptance: 30-50% of brands stay sparse on these fields.
export async function handleBrandFirmographics(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const row = await session.prepare(`
      SELECT brand_id, revenue_band, employee_band, industry_naics, industry_sic,
             founded_year, is_public, ticker, parent_company,
             source, source_url, confidence, enriched_at, updated_at
      FROM brand_firmographics
      WHERE brand_id = ?
    `).bind(brandId).first();
    return attachBookmark(json({ success: true, data: row ?? null }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// ── Catalog-level aggregates ────────────────────────────────
// 4 read-only endpoints powering the Brands Intel page sections
// (Defense / Pressure / Composition / Posture). All wrapped via
// cachedValue (pressure 3h, composition/posture 6h; refresh-ahead on Navigator sequential Phase D warms) inside lib/brand-aggregates.ts. Hot-path
// safe at 100K+ catalog size.

export async function handleBrandsAggregateEmailSecurity(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const { emailSecurityAggregate } = await import('../lib/brand-aggregates');
    const data = await emailSecurityAggregate(env, { refresh: isCacheRefresh(request) });
    return attachBookmark(json({ success: true, data }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

export async function handleBrandsAggregatePressure(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const { pressureAggregate } = await import('../lib/brand-aggregates');
    const data = await pressureAggregate(env, { refresh: isCacheRefresh(request) });
    return attachBookmark(json({ success: true, data }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

export async function handleBrandsAggregateComposition(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const { compositionAggregate } = await import('../lib/brand-aggregates');
    const data = await compositionAggregate(env, { refresh: isCacheRefresh(request) });
    return attachBookmark(json({ success: true, data }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

export async function handleBrandsAggregatePosture(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const { postureAggregate } = await import('../lib/brand-aggregates');
    const data = await postureAggregate(env, { refresh: isCacheRefresh(request) });
    return attachBookmark(json({ success: true, data }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/score-history — health/exposure trend
// Renders the brand_score_snapshots table (PR1 migration 0157,
// populated daily by PR3's batch). Returns last 30 days by default.
// Used by BrandDetail v3 Risk tab for the score sparkline.
export async function handleBrandScoreHistory(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const url = new URL(request.url);
    const days = Math.min(180, Math.max(1, parseInt(url.searchParams.get("days") ?? "30", 10)));
    const rows = await session.prepare(`
      SELECT snapshot_day, brand_health_score, brand_exposure_score, brand_health_grade
      FROM brand_score_snapshots
      WHERE brand_id = ?
        AND snapshot_day >= date('now', '-' || ? || ' days')
      ORDER BY snapshot_day ASC
    `).bind(brandId, days).all();
    return attachBookmark(json({ success: true, data: rows.results }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/threats
//
// Brand-scoped threats. Returns the same enriched column set + joins as
// `/api/threats` (saas_techniques, threat_actor_infrastructure, hosting
// providers) so callers see TTP + actor + multi-vendor evidence without
// a second round-trip. Response shape stays `{ data: rows, total }` —
// distinct from `/api/threats`'s `{ data: { threats, total } }` —
// because existing consumers (useBrandDetail, useBrands) depend on the
// flat-array layout. Also now honors ?type / ?status / ?severity, which
// the earlier slim version silently ignored.
export async function handleBrandThreats(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const url = new URL(request.url);
    const limit = Math.min(100, parseInt(url.searchParams.get("limit") ?? "50", 10));
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const threatType = url.searchParams.get("threat_type") ?? url.searchParams.get("type");
    const status = url.searchParams.get("status");
    const severity = url.searchParams.get("severity");

    const conditions: string[] = [
      "t.target_brand_id = ?",
      "t.malicious_domain NOT IN (SELECT domain FROM brand_safe_domains WHERE brand_id = ?)",
    ];
    const params: unknown[] = [brandId, brandId];
    if (threatType) { conditions.push("t.threat_type = ?"); params.push(threatType); }
    if (status)     { conditions.push("t.status = ?");      params.push(status); }
    if (severity)   { conditions.push("t.severity = ?");    params.push(severity); }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const queryParams = [...params, limit, offset];

    let rows: D1Result;
    try {
      rows = await session.prepare(
        `SELECT t.id, t.threat_type, t.severity, t.confidence_score, t.status, t.source_feed,
                t.ioc_value, t.malicious_domain, t.malicious_url, t.ip_address, t.asn,
                t.country_code, t.target_brand_id, t.hosting_provider_id, t.campaign_id,
                t.cluster_id, t.registrar, t.registration_date,
                t.vt_checked, t.vt_malicious, t.vt_reputation,
                (t.gsb_checked = 1) AS gsb_checked, t.gsb_flagged, t.gsb_threat_type,
                t.surbl_checked, t.surbl_listed,
                t.greynoise_checked, t.greynoise_classification,
                t.seclookup_checked, t.seclookup_risk_score,
                t.abuseipdb_checked, t.abuseipdb_score, t.abuseipdb_reports,
                t.first_seen, t.last_seen, t.created_at, t.lat, t.lng,
                t.saas_technique_id,
                st.name        AS saas_technique_name,
                st.phase       AS saas_technique_phase,
                st.phase_label AS saas_technique_phase_label,
                st.severity    AS saas_technique_severity,
                hp.name AS hosting_provider,
                b.name AS brand_name,
                tai.threat_actor_id AS actor_id,
                ta.name AS actor_name
         FROM threats t
         LEFT JOIN brands b ON b.id = t.target_brand_id
         LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
         LEFT JOIN saas_techniques st ON st.id = t.saas_technique_id
         LEFT JOIN (SELECT asn, threat_actor_id FROM threat_actor_infrastructure GROUP BY asn) tai ON tai.asn = t.asn
         LEFT JOIN threat_actors ta ON ta.id = tai.threat_actor_id
         ${where}
         ORDER BY t.created_at DESC LIMIT ? OFFSET ?`
      ).bind(...queryParams).all();
    } catch {
      // Fallback if threat_actor_infrastructure or saas_techniques aren't present.
      rows = await session.prepare(
        `SELECT t.id, t.threat_type, t.severity, t.confidence_score, t.status, t.source_feed,
                t.ioc_value, t.malicious_domain, t.malicious_url, t.ip_address, t.asn,
                t.country_code, t.target_brand_id, t.hosting_provider_id, t.campaign_id,
                t.cluster_id, t.registrar, t.registration_date,
                t.vt_checked, t.vt_malicious, t.vt_reputation,
                (t.gsb_checked = 1) AS gsb_checked, t.gsb_flagged, t.gsb_threat_type,
                t.surbl_checked, t.surbl_listed,
                t.greynoise_checked, t.greynoise_classification,
                t.seclookup_checked, t.seclookup_risk_score,
                t.abuseipdb_checked, t.abuseipdb_score, t.abuseipdb_reports,
                t.first_seen, t.last_seen, t.created_at, t.lat, t.lng,
                NULL AS saas_technique_id,
                NULL AS saas_technique_name,
                NULL AS saas_technique_phase,
                NULL AS saas_technique_phase_label,
                NULL AS saas_technique_severity,
                NULL AS hosting_provider,
                b.name AS brand_name,
                NULL AS actor_id,
                NULL AS actor_name
         FROM threats t
         LEFT JOIN brands b ON b.id = t.target_brand_id
         ${where}
         ORDER BY t.created_at DESC LIMIT ? OFFSET ?`
      ).bind(...queryParams).all();
    }

    const total = await session.prepare(
      `SELECT COUNT(*) AS n FROM threats t ${where}`
    ).bind(...params).first<{ n: number }>();

    // SURBL "not listed" is not evidence (lib/dnsbl-verdict.ts).
    return attachBookmark(json({ success: true, data: (rows.results ?? []).map(withDnsblVerdicts), total: total?.n ?? 0 }, 200, origin), session);
  } catch {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/threats/locations
export async function handleBrandThreatLocations(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const rows = await session.prepare(`
      SELECT country_code, COUNT(*) AS count,
             AVG(CAST(lat AS REAL)) AS lat, AVG(CAST(lng AS REAL)) AS lng
      FROM threats
      WHERE target_brand_id = ? AND country_code IS NOT NULL AND country_code NOT IN ('XX','PRIV')
      GROUP BY country_code
      ORDER BY count DESC
    `).bind(brandId).all();

    // Split into mappable (has lat/lng) and count-only
    const mappable = rows.results.filter((r: Record<string, unknown>) => r.lat != null && r.lng != null);
    const totalCountries = rows.results.length;

    return attachBookmark(json({ success: true, data: mappable, totalCountries }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/threats/timeline
export async function handleBrandThreatTimeline(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const url = new URL(request.url);
    const period = url.searchParams.get("period") ?? "7d";

    let bucket = "strftime('%Y-%m-%dT%H:00', created_at)";
    let since = "datetime('now', '-7 days')";
    if (period === "24h") { since = "datetime('now', '-1 day')"; }
    else if (period === "30d") { since = "datetime('now', '-30 days')"; bucket = "date(created_at)"; }
    else if (period === "90d") { since = "datetime('now', '-90 days')"; bucket = "date(created_at)"; }

    const rows = await session.prepare(`
      SELECT ${bucket} AS period, COUNT(*) AS count,
             SUM(CASE WHEN threat_type = 'phishing' THEN 1 ELSE 0 END) AS phishing,
             SUM(CASE WHEN threat_type = 'typosquatting' THEN 1 ELSE 0 END) AS typosquatting,
             SUM(CASE WHEN threat_type = 'impersonation' THEN 1 ELSE 0 END) AS impersonation
      FROM threats WHERE target_brand_id = ? AND created_at >= ${since}
      GROUP BY ${bucket} ORDER BY period ASC
    `).bind(brandId).all();

    // Reshape to {labels, values} for frontend chart compatibility
    const results = rows.results as Array<{ period: string; count: number; phishing: number; typosquatting: number; impersonation: number }>;
    const labels = results.map(r => r.period);
    const values = results.map(r => r.count);

    return attachBookmark(json({
      success: true,
      data: {
        labels,
        values,
        series: [
          { name: "Phishing", values: results.map(r => r.phishing) },
          { name: "Typosquatting", values: results.map(r => r.typosquatting) },
          { name: "Impersonation", values: results.map(r => r.impersonation) },
        ],
      },
    }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/providers
export async function handleBrandProviders(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    // NOT cube-swappable (CLAUDE.md §8 T1 audit): brand × provider
    // cross — no cube carries both target_brand_id and
    // hosting_provider_id, and this also needs the per-provider
    // active_count split. Bounded by target_brand_id (indexed), so it
    // scans one brand's threats, not the full table. Leave as-is.
    const rows = await session.prepare(`
      SELECT t.hosting_provider_id AS provider_id,
             COALESCE(hp.name, t.hosting_provider_id) AS name,
             COUNT(*) AS threat_count,
             SUM(CASE WHEN t.status = 'active' THEN 1 ELSE 0 END) AS active_count
      FROM threats t
      LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
      WHERE t.target_brand_id = ? AND t.hosting_provider_id IS NOT NULL
      GROUP BY t.hosting_provider_id ORDER BY threat_count DESC LIMIT 20
    `).bind(brandId).all();

    return attachBookmark(json({ success: true, data: rows.results }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/campaigns
export async function handleBrandCampaigns(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const rows = await session.prepare(`
      SELECT DISTINCT c.id, c.name, c.status, c.threat_count, c.first_seen, c.last_seen
      FROM campaigns c
      JOIN threats t ON t.campaign_id = c.id
      WHERE t.target_brand_id = ?
      ORDER BY c.last_seen DESC
    `).bind(brandId).all();

    return attachBookmark(json({ success: true, data: rows.results }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// GET /api/brands/:id/analysis
export async function handleGetBrandAnalysis(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return attachBookmark(json({ success: false, error: "Brand not found" }, 404, origin), session);

    // Return cached analysis if fresh (< 6 hours old)
    if (brand.threat_analysis && brand.analysis_updated_at) {
      const age = Date.now() - new Date(brand.analysis_updated_at).getTime();
      if (age < 6 * 60 * 60 * 1000) {
        const parsed = JSON.parse(brand.threat_analysis);
        return attachBookmark(json({ success: true, data: { ...parsed, cached: true, updated_at: brand.analysis_updated_at } }, 200, origin), session);
      }
    }

    return attachBookmark(json({
      success: true,
      data: brand.threat_analysis ? { ...JSON.parse(brand.threat_analysis), cached: true, stale: true, updated_at: brand.analysis_updated_at } : null,
    }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// POST /api/brands/:id/analysis — generate or refresh AI analysis
export async function handleGenerateBrandAnalysis(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return json({ success: false, error: "Brand not found" }, 404, origin);

    // Gather threat data for the brand
    const [stats, providerRows, campaignRows, domainRows] = await Promise.all([
      env.DB.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN threat_type = 'phishing' THEN 1 ELSE 0 END) AS phishing,
               SUM(CASE WHEN threat_type = 'typosquatting' THEN 1 ELSE 0 END) AS typosquatting,
               SUM(CASE WHEN threat_type = 'impersonation' THEN 1 ELSE 0 END) AS impersonation,
               SUM(CASE WHEN threat_type = 'credential_harvesting' THEN 1 ELSE 0 END) AS credential,
               SUM(CASE WHEN threat_type = 'malware_distribution' THEN 1 ELSE 0 END) AS malware
        FROM threats WHERE target_brand_id = ?
      `).bind(brandId).first<Record<string, number>>(),
      // NOT cube-swappable (CLAUDE.md §8 T1 audit): brand × provider
      // cross with no matching cube dimension. Bounded by
      // target_brand_id; also a POST/AI-generation path (not a hot
      // page load). Leave as-is.
      env.DB.prepare(`
        SELECT COALESCE(hp.name, t.hosting_provider_id) AS name
        FROM threats t LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
        WHERE t.target_brand_id = ? AND t.hosting_provider_id IS NOT NULL
        GROUP BY t.hosting_provider_id ORDER BY COUNT(*) DESC LIMIT 10
      `).bind(brandId).all<{ name: string }>(),
      env.DB.prepare(`
        SELECT DISTINCT c.name FROM campaigns c JOIN threats t ON t.campaign_id = c.id
        WHERE t.target_brand_id = ? ORDER BY c.threat_count DESC LIMIT 5
      `).bind(brandId).all<{ name: string }>(),
      env.DB.prepare(`
        SELECT DISTINCT malicious_domain FROM threats
        WHERE target_brand_id = ? AND malicious_domain IS NOT NULL LIMIT 10
      `).bind(brandId).all<{ malicious_domain: string }>(),
    ]);

    const threatTypes: Record<string, number> = {};
    if (stats) {
      for (const [k, v] of Object.entries(stats)) {
        if (k !== "total" && v > 0) threatTypes[k] = v;
      }
    }

    // Phase 3.3 of agent audit: brand-analysis is now a sync agent.
    // The agent owns input validation (sanitises brand name +
    // provider/domain/campaign lists), the AI call, output schema
    // validation, and a deterministic fallback. Handler stays
    // responsible for caching the result on the brands row.
    const agentRun = await runSyncAgent<BrandAnalysisOutput>(
      env,
      brandAnalysisAgent,
      {
        brandName: brand.name,
        threatCount: stats?.total ?? 0,
        providers: providerRows.results.map(r => r.name),
        domains: domainRows.results.map(r => r.malicious_domain),
        threatTypes,
        campaigns: campaignRows.results.map(r => r.name),
      },
    );

    if (agentRun.data) {
      // Persist in the same JSON shape the brand detail page already
      // expects (analysis / risk_level / key_findings — snake_case).
      const persisted = {
        analysis: agentRun.data.analysis,
        risk_level: agentRun.data.riskLevel,
        key_findings: agentRun.data.keyFindings,
      };
      await env.DB.prepare(
        "UPDATE brands SET threat_analysis = ?, analysis_updated_at = datetime('now') WHERE id = ?",
      ).bind(JSON.stringify(persisted), brandId).run();

      return json({
        success: true,
        data: { ...persisted, cached: false, updated_at: new Date().toISOString() },
      }, 200, origin);
    }

    return json({ success: false, error: agentRun.error ?? "Analysis generation failed" }, 500, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// POST /api/brands/:id/deep-scan — AI-powered threat linking (user-triggered, costs tokens)
export async function handleBrandDeepScan(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return json({ success: false, error: "Brand not found" }, 404, origin);

    // Fetch up to 200 unlinked threats that haven't been AI-scored yet
    const unlinked = await env.DB.prepare(
      `SELECT id, malicious_url, malicious_domain FROM threats
       WHERE target_brand_id IS NULL
       ORDER BY created_at DESC LIMIT 200`
    ).all<{ id: string; malicious_url: string | null; malicious_domain: string | null }>();

    const threats = unlinked.results;
    if (!threats.length) {
      return json({ success: true, data: { scanned: 0, newly_linked: 0, message: "No unlinked threats to scan" } }, 200, origin);
    }

    // Phase 3.5 of agent audit: brand_deep_scan runs the entire
    // batch as one agent run (N internal AI calls, ONE agent_runs
    // row). The agent owns input validation, per-threat YES/NO
    // classification, and per-batch budget guard. Handler stays
    // responsible for D1 SQL — fetching unlinked threats and the
    // batch UPDATE on matches.
    const agentRun = await runSyncAgent<BrandDeepScanOutput>(
      env,
      brandDeepScanAgent,
      {
        brandName: brand.name,
        brandDomain: brand.canonical_domain,
        threats: threats.map((t) => ({
          id: t.id,
          url: t.malicious_url || t.malicious_domain || "",
        })).filter((t) => t.url.length > 0),
      },
    );

    const matchedIds = agentRun.data
      ? agentRun.data.matches.filter((m) => m.match).map((m) => m.id)
      : [];

    let newlyLinked = 0;
    if (matchedIds.length > 0) {
      // Batch update matched threats — single statement instead of N+1.
      // Chunked to stay under D1's bound-param limit (100 by default).
      const CHUNK = 80;
      for (let i = 0; i < matchedIds.length; i += CHUNK) {
        const chunk = matchedIds.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => "?").join(",");
        await env.DB.prepare(
          `UPDATE threats SET target_brand_id = ? WHERE id IN (${placeholders})`
        ).bind(brandId, ...chunk).run();
      }
      newlyLinked = matchedIds.length;
    }

    // Update brand aggregate counts
    if (newlyLinked > 0) {
      await env.DB.prepare(
        `UPDATE brands SET
           threat_count = (SELECT COUNT(*) FROM threats WHERE target_brand_id = ?),
           last_threat_seen = (SELECT MAX(created_at) FROM threats WHERE target_brand_id = ?)
         WHERE id = ?`
      ).bind(brandId, brandId, brandId).run();
    }

    return json({ success: true, data: { scanned: threats.length, newly_linked: newlyLinked, message: newlyLinked > 0 ? `Found ${newlyLinked} additional threats` : "No new matches found" } }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// POST /api/brands/:id/clean-false-positives
export async function handleCleanFalsePositives(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const { loadSafeDomainSet, isSafeDomain } = await import("../lib/safeDomains");
    const safeSet = await loadSafeDomainSet(env.DB);

    const threats = await env.DB.prepare(
      `SELECT id, malicious_domain FROM threats
       WHERE target_brand_id = ? AND status = 'active' AND malicious_domain IS NOT NULL`,
    ).bind(brandId).all<{ id: string; malicious_domain: string }>();

    // Collect IDs of safe-domain threats, then batch update in one statement.
    const safeIds = threats.results
      .filter(t => isSafeDomain(t.malicious_domain, safeSet))
      .map(t => t.id);

    if (safeIds.length > 0) {
      const placeholders = safeIds.map(() => '?').join(',');
      await env.DB.prepare(
        `UPDATE threats SET status = 'remediated', confidence_score = 0 WHERE id IN (${placeholders})`
      ).bind(...safeIds).run();
    }

    return json({ success: true, data: { cleaned: safeIds.length, checked: threats.results.length } }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Helpers ─────────────────────────────────────────────────

const SUPPORTED_PLATFORMS = ["twitter", "linkedin", "instagram", "tiktok", "github", "youtube"] as const;


// ─── PATCH /api/brands/:id/social-config — Update social monitoring config ───

export async function handleUpdateBrandSocialConfig(
  request: Request, env: Env, brandId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    // Verify brand exists and user has access (via monitored_brands or admin)
    const brand = await getBrandById(env, brandId);
    if (!brand) return json({ success: false, error: "Brand not found" }, 404, origin);

    const ownership = await env.DB.prepare(
      "SELECT brand_id FROM monitored_brands WHERE brand_id = ?"
    ).bind(brandId).first();
    const userRow = await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(userId).first<{ role: string }>();
    const isAdmin = userRow?.role === "admin" || userRow?.role === "super_admin";

    if (!ownership && !isAdmin) {
      return json({ success: false, error: "Brand not in your monitored list" }, 403, origin);
    }

    const body = await request.json().catch(() => null) as {
      official_handles?: Record<string, string>;
      aliases?: string[];
      brand_keywords?: string[];
      executive_names?: string[];
      logo_url?: string;
      website_url?: string;
      monitoring_tier?: string;
    } | null;

    if (!body) return json({ success: false, error: "Request body is required" }, 400, origin);

    const VALID_TIERS = ["scan", "professional", "business", "enterprise"];

    const updates: string[] = [];
    const values: unknown[] = [];

    if (body.official_handles !== undefined) {
      // Validate platforms
      for (const platform of Object.keys(body.official_handles)) {
        if (!SUPPORTED_PLATFORMS.includes(platform as typeof SUPPORTED_PLATFORMS[number])) {
          return json({ success: false, error: `Unsupported platform: ${platform}` }, 400, origin);
        }
      }
      updates.push("official_handles = ?");
      values.push(JSON.stringify(body.official_handles));
    }
    if (body.aliases !== undefined) {
      updates.push("aliases = ?");
      values.push(JSON.stringify(body.aliases));
    }
    if (body.brand_keywords !== undefined) {
      updates.push("brand_keywords = ?");
      values.push(JSON.stringify(body.brand_keywords));
    }
    if (body.executive_names !== undefined) {
      updates.push("executive_names = ?");
      values.push(JSON.stringify(body.executive_names));
    }
    if (body.logo_url !== undefined) {
      updates.push("logo_url = ?");
      values.push(body.logo_url);
    }
    if (body.website_url !== undefined) {
      updates.push("website_url = ?");
      values.push(body.website_url);
    }
    if (body.monitoring_tier !== undefined) {
      if (!VALID_TIERS.includes(body.monitoring_tier)) {
        return json({ success: false, error: `Invalid monitoring_tier: ${body.monitoring_tier}` }, 400, origin);
      }
      updates.push("monitoring_tier = ?");
      values.push(body.monitoring_tier);
    }

    if (updates.length === 0) {
      return json({ success: false, error: "No fields to update" }, 400, origin);
    }

    values.push(brandId);
    await env.DB.prepare(
      `UPDATE brands SET ${updates.join(", ")} WHERE id = ?`
    ).bind(...values).run();

    // Upsert brand_monitor_schedule entries for each platform with a handle
    if (body.official_handles) {
      for (const platform of Object.keys(body.official_handles)) {
        const handle = body.official_handles[platform];
        if (handle) {
          const schedId = crypto.randomUUID();
          await env.DB.prepare(`
            INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled)
            VALUES (?, ?, 'social', ?, 24, 1)
            ON CONFLICT (brand_id, monitor_type, platform) DO UPDATE SET enabled = 1
          `).bind(schedId, brandId, platform).run();
        }
      }
    }

    await audit(env, {
      action: "brand_social_config_update",
      userId,
      resourceType: "brand",
      resourceId: brandId,
      details: { fields: Object.keys(body) },
      request,
    });

    const updated = await env.DB.prepare(
      `SELECT id, name, canonical_domain, official_handles, aliases, brand_keywords,
              executive_names, logo_url, website_url, monitoring_tier, monitoring_status,
              social_risk_score, domain_risk_score, email_grade, exposure_score,
              last_social_scan, next_social_scan
       FROM brands WHERE id = ?`
    ).bind(brandId).first();

    return json({ success: true, data: updated }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── GET /api/brands/:id/social-config — Get social monitoring config ───

export async function handleGetBrandSocialConfig(
  request: Request, env: Env, brandId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const brand = await session.prepare(
      `SELECT id, name, canonical_domain, official_handles, aliases, brand_keywords,
              executive_names, logo_url, website_url, monitoring_tier, monitoring_status,
              social_risk_score, domain_risk_score, email_grade, exposure_score,
              last_social_scan, next_social_scan
       FROM brands WHERE id = ?`
    ).bind(brandId).first();

    if (!brand) return attachBookmark(json({ success: false, error: "Brand not found" }, 404, origin), session);

    // Fetch social_profiles for this brand
    const profiles = await session.prepare(
      "SELECT * FROM social_profiles WHERE brand_id = ? ORDER BY platform, handle"
    ).bind(brandId).all();

    // Fetch brand_monitor_schedule entries
    const schedule = await session.prepare(
      "SELECT * FROM brand_monitor_schedule WHERE brand_id = ? ORDER BY monitor_type, platform"
    ).bind(brandId).all();

    return attachBookmark(json({
      success: true,
      data: {
        ...brand,
        social_profiles: profiles.results,
        schedule: schedule.results,
      },
    }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// ─── GET /api/brands/:id/social-profiles — Paginated social profiles ───

export async function handleGetBrandSocialProfiles(
  request: Request, env: Env, brandId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const ctx = getDbContext(request);
  const session = getReadSession(env, ctx);
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return attachBookmark(json({ success: false, error: "Brand not found" }, 404, origin), session);

    const url = new URL(request.url);
    const platform = url.searchParams.get("platform");
    const classification = url.searchParams.get("classification");
    const status = url.searchParams.get("status");
    const limit = Math.min(100, parseInt(url.searchParams.get("limit") ?? "50", 10));
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);

    let where = "WHERE brand_id = ?";
    const params: unknown[] = [brandId];

    if (platform) { where += " AND platform = ?"; params.push(platform); }
    if (classification) { where += " AND classification = ?"; params.push(classification); }
    if (status) { where += " AND status = ?"; params.push(status); }

    const [rows, countRow, classificationCounts, severityCounts] = await Promise.all([
      session.prepare(`
        SELECT * FROM social_profiles ${where}
        ORDER BY
          CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 WHEN 'LOW' THEN 4 END,
          created_at DESC
        LIMIT ? OFFSET ?
      `).bind(...params, limit, offset).all(),
      session.prepare(
        `SELECT COUNT(*) AS n FROM social_profiles ${where}`
      ).bind(...params).first<{ n: number }>(),
      session.prepare(
        "SELECT classification, COUNT(*) AS count FROM social_profiles WHERE brand_id = ? GROUP BY classification"
      ).bind(brandId).all(),
      session.prepare(
        "SELECT severity, COUNT(*) AS count FROM social_profiles WHERE brand_id = ? AND status = 'active' GROUP BY severity"
      ).bind(brandId).all(),
    ]);

    const classificationMap: Record<string, number> = {};
    for (const r of classificationCounts.results) {
      classificationMap[r.classification as string] = r.count as number;
    }
    const severityMap: Record<string, number> = {};
    for (const r of severityCounts.results) {
      severityMap[r.severity as string] = r.count as number;
    }

    return attachBookmark(json({
      success: true,
      data: rows.results,
      total: countRow?.n ?? 0,
      aggregates: {
        by_classification: classificationMap,
        by_severity: severityMap,
      },
    }, 200, origin), session);
  } catch (err) {
    return attachBookmark(json({ success: false, error: "An internal error occurred" }, 500, origin), session);
  }
}

// ─── PATCH /api/brands/:id/social-profiles/:profileId — Classify a social profile ───

export async function handleClassifySocialProfile(
  request: Request, env: Env, brandId: string, profileId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const profile = await env.DB.prepare(
      "SELECT id, brand_id, status FROM social_profiles WHERE id = ? AND brand_id = ?"
    ).bind(profileId, brandId).first();

    if (!profile) return json({ success: false, error: "Social profile not found" }, 404, origin);

    const body = await request.json().catch(() => null) as {
      classification?: string;
      status?: string;
    } | null;

    if (!body) return json({ success: false, error: "Request body is required" }, 400, origin);

    const VALID_CLASSIFICATIONS = ["official", "legitimate", "suspicious", "impersonation", "parked", "unknown"];
    const VALID_STATUSES = ["active", "resolved", "false_positive", "takedown_requested", "taken_down"];

    const updates: string[] = [];
    const values: unknown[] = [];

    if (body.classification !== undefined) {
      if (!VALID_CLASSIFICATIONS.includes(body.classification)) {
        return json({ success: false, error: `Invalid classification: ${body.classification}` }, 400, origin);
      }
      updates.push("classification = ?");
      values.push(body.classification);
      updates.push("classified_by = ?");
      values.push(userId);
    }

    if (body.status !== undefined) {
      if (!VALID_STATUSES.includes(body.status)) {
        return json({ success: false, error: `Invalid status: ${body.status}` }, 400, origin);
      }
      updates.push("status = ?");
      values.push(body.status);

      if (body.status === "false_positive" || body.status === "resolved") {
        updates.push("resolved_by = ?");
        values.push(userId);
        updates.push("resolved_at = datetime('now')");
      }
      if (body.status === "takedown_requested") {
        updates.push("takedown_requested_at = datetime('now')");
      }
      if (body.status === "taken_down") {
        updates.push("taken_down_at = datetime('now')");
      }
    }

    if (updates.length === 0) {
      return json({ success: false, error: "No fields to update" }, 400, origin);
    }

    updates.push("updated_at = datetime('now')");
    values.push(profileId, brandId);

    await env.DB.prepare(
      `UPDATE social_profiles SET ${updates.join(", ")} WHERE id = ? AND brand_id = ?`
    ).bind(...values).run();

    await audit(env, {
      action: "social_profile_classify",
      userId,
      resourceType: "social_profile",
      resourceId: profileId,
      details: { brand_id: brandId, classification: body.classification, status: body.status },
      request,
    });

    const updated = await env.DB.prepare(
      "SELECT * FROM social_profiles WHERE id = ?"
    ).bind(profileId).first();

    return json({ success: true, data: updated }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── POST /api/brands/:id/discover-social — Auto-discover social links from website ───

export async function handleDiscoverSocialLinks(
  request: Request, env: Env, brandId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const brand = await getBrandById(env, brandId);
    if (!brand) return json({ success: false, error: "Brand not found" }, 404, origin);

    // Verify user monitors this brand or is admin
    const monitored = await env.DB.prepare(
      "SELECT 1 FROM monitored_brands WHERE brand_id = ? AND added_by = ?"
    ).bind(brandId, userId).first();
    const isAdmin = await env.DB.prepare(
      "SELECT 1 FROM users WHERE id = ? AND role IN ('admin', 'super_admin')"
    ).bind(userId).first();

    if (!monitored && !isAdmin) {
      return json({ success: false, error: "Not authorized for this brand" }, 403, origin);
    }

    const domain = brand.canonical_domain;
    let discovered = await discoverSocialProfiles(`https://${domain}`);

    // If primary domain fails, try www variant
    if (discovered.length === 0) {
      discovered = await discoverSocialProfiles(`https://www.${domain}`);
    }

    // Store discovered profiles
    let newProfilesCreated = 0;
    const handlesUpdate: Record<string, string> = {};

    for (const profile of discovered) {
      const profileId = crypto.randomUUID();

      const result = await env.DB.prepare(`
        INSERT INTO social_profiles
          (id, brand_id, platform, handle, profile_url, classification,
           classified_by, classification_confidence, status, last_checked)
        VALUES (?, ?, ?, ?, ?, 'official', 'auto_discovery', ?, 'active', datetime('now'))
        ON CONFLICT (brand_id, platform, handle) DO UPDATE SET
          last_checked = datetime('now'),
          profile_url = excluded.profile_url
      `).bind(
        profileId, brand.id, profile.platform, profile.handle,
        profile.profileUrl, profile.confidence
      ).run();

      if (result.meta?.changes && result.meta.changes > 0) {
        newProfilesCreated++;
      }

      if (!handlesUpdate[profile.platform]) {
        handlesUpdate[profile.platform] = profile.handle;
      }
    }

    // Merge with existing handles (user input takes priority)
    const existingHandles = brand.official_handles
      ? JSON.parse(brand.official_handles) : {};
    const merged = { ...handlesUpdate, ...existingHandles };

    await env.DB.prepare(
      "UPDATE brands SET official_handles = ?, website_url = COALESCE(website_url, ?) WHERE id = ?"
    ).bind(JSON.stringify(merged), `https://${domain}`, brand.id).run();

    // Create monitor schedule entries for newly discovered platforms
    for (const platform of Object.keys(handlesUpdate)) {
      if (!existingHandles[platform]) {
        const schedId = crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled)
          VALUES (?, ?, 'social', ?, 24, 1)
          ON CONFLICT (brand_id, monitor_type, platform) DO UPDATE SET enabled = 1
        `).bind(schedId, brand.id, platform).run();
      }
    }

    await audit(env, {
      action: "brand_social_discovery",
      userId,
      resourceType: "brand",
      resourceId: brand.id,
      details: {
        domain,
        discovered: discovered.length,
        new_profiles: newProfilesCreated,
        platforms: [...new Set(discovered.map(d => d.platform))],
      },
      request,
    });

    logger.info("brand_social_discovery", {
      brand_id: brand.id, domain,
      discovered: discovered.length,
      new_profiles: newProfilesCreated,
      platforms: [...new Set(discovered.map(d => d.platform))],
    });

    return json({
      success: true,
      data: {
        discovered,
        new_profiles_created: newProfilesCreated,
        handles_updated: merged,
      },
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── POST /api/brands/:id/social-profiles/:profileId/assess — On-demand AI re-assessment ───

export async function handleReassessSocialProfile(
  request: Request, env: Env, brandId: string, profileId: string, userId: string
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const profile = await env.DB.prepare(
      "SELECT * FROM social_profiles WHERE id = ? AND brand_id = ?"
    ).bind(profileId, brandId).first<{
      id: string; brand_id: string; platform: string; handle: string;
      profile_url: string | null; display_name: string | null; bio: string | null;
      followers_count: number | null; verified: number;
    }>();

    if (!profile) return json({ success: false, error: "Social profile not found" }, 404, origin);

    const brand = await getBrandById(env, brandId);
    if (!brand) return json({ success: false, error: "Brand not found" }, 404, origin);

    // Verify authorization
    const monitored = await env.DB.prepare(
      "SELECT 1 FROM monitored_brands WHERE brand_id = ? AND added_by = ?"
    ).bind(brandId, userId).first();
    const isAdmin = await env.DB.prepare(
      "SELECT 1 FROM users WHERE id = ? AND role IN ('admin', 'super_admin')"
    ).bind(userId).first();

    if (!monitored && !isAdmin) {
      return json({ success: false, error: "Not authorized for this brand" }, 403, origin);
    }

    // Gather cross-reference data
    const threats = await env.DB.prepare(
      "SELECT malicious_url, threat_type FROM threats WHERE target_brand_id = ? AND status = 'active' LIMIT 5"
    ).bind(brand.id).all<{ malicious_url: string; threat_type: string }>();

    const emailGrade = await env.DB.prepare(
      "SELECT grade FROM email_security_posture WHERE domain = ? ORDER BY scanned_at DESC LIMIT 1"
    ).bind(brand.canonical_domain).first<{ grade: string }>();

    const campaigns = await env.DB.prepare(
      "SELECT c.name FROM campaigns c JOIN threats t ON t.campaign_id = c.id WHERE t.target_brand_id = ? AND c.status = 'active' LIMIT 3"
    ).bind(brand.id).all<{ name: string }>();

    const lookalikeCount = await countExposureLookalikes(env.DB, brand.id);

    const otherSuspicious = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM social_profiles WHERE brand_id = ? AND classification IN ('suspicious','impersonation') AND status = 'active' AND id != ?"
    ).bind(brand.id, profileId).first<{ n: number }>();

    let brandAliases: string[] = [];
    let brandKeywords: string[] = [];
    let officialHandles: Record<string, string> = {};
    try { if (brand.aliases) brandAliases = JSON.parse(brand.aliases); } catch { /* */ }
    try { if (brand.brand_keywords) brandKeywords = JSON.parse(brand.brand_keywords); } catch { /* */ }
    try { if (brand.official_handles) officialHandles = JSON.parse(brand.official_handles); } catch { /* */ }

    const agentInput: SocialAiAssessorInput = {
      brandName: brand.name,
      brandDomain: brand.canonical_domain,
      brandAliases,
      brandKeywords,
      officialHandles,
      platform: profile.platform,
      handle: profile.handle,
      profileUrl: profile.profile_url || '',
      displayName: profile.display_name || null,
      bio: profile.bio || null,
      followersCount: profile.followers_count ?? null,
      verified: !!profile.verified,
      accountCreated: null,
      existingThreats: threats.results.map(t => `${t.threat_type}: ${t.malicious_url}`).slice(0, 10),
      emailSecurityGrade: emailGrade?.grade || null,
      activeCampaigns: campaigns.results.map(c => c.name).slice(0, 10),
      lookalikeDomainsFound: lookalikeCount,
      otherImpersonationProfiles: otherSuspicious?.n || 0,
    };

    const { data: assessment } = await runSyncAgent<SocialAiAssessorOutput>(env, socialAiAssessorAgent, agentInput);
    if (!assessment) {
      return json({ success: false, error: "AI assessment unavailable" }, 503, origin);
    }

    // Only a real AI assessment replaces the rule-based result (G26). On a
    // fallback (AI_MODE=rules_only skip, failed call, invalid reply) the
    // row is left as the scorer wrote it and the caller gets a 409: no
    // assessment exists, so this is not a success.
    const applied = await persistSocialAssessment(
      env.DB,
      assessment,
      { kind: "id", brandId, profileId },
      new Date().toISOString(),
    );

    await audit(env, {
      action: "social_profile_ai_reassess",
      userId,
      resourceType: "social_profile",
      resourceId: profileId,
      details: applied
        ? {
            brand_id: brandId,
            ai_applied: true,
            classification: assessment.classification,
            confidence: assessment.confidence,
            action: assessment.action,
          }
        : {
            brand_id: brandId,
            ai_applied: false,
            reason: assessment.fallbackReason,
          },
      outcome: applied ? "success" : "failure",
      request,
    });

    if (!applied) {
      return json({
        success: false,
        error: "No assessment available",
        reason: assessment.fallbackReason,
      }, 409, origin);
    }

    const updated = await env.DB.prepare(
      "SELECT * FROM social_profiles WHERE id = ?"
    ).bind(profileId).first();

    return json({
      success: true,
      data: {
        profile: updated,
        ai_applied: true,
        assessment: {
          classification: assessment.classification,
          confidence: assessment.confidence,
          action: assessment.action,
          reasoning: assessment.reasoning,
          evidenceDraft: assessment.evidenceDraft,
          signals: assessment.signals,
          crossCorrelations: assessment.crossCorrelations,
        },
      },
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// POST /api/brands/:id/compute-score
export async function handleComputeBrandScore(request: Request, env: Env, brandId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    // Verify brand exists
    const brand = await getBrandById(env, brandId);
    if (!brand) {
      return json({ success: false, error: "Brand not found" }, 404, origin);
    }

    const result = await computeBrandExposureScore(env, brandId);

    return json({
      success: true,
      data: {
        brand_id: brandId,
        brand_name: brand.name,
        email_grade: brand.email_security_grade,
        ...result,
      },
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
