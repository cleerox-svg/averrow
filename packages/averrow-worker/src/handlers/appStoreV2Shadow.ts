/**
 * App-store classifier v2 — shadow backfill + shadow report (internal,
 * AVERROW_INTERNAL_SECRET). v2 only ever writes the *_v2 shadow columns
 * (migration 0342); nothing here changes v1 classification, alerts, triage
 * or takedowns.
 *
 *   POST /api/internal/app-store-classifier-v2/shadow-backfill
 *        ?limit=1..500 (default 200)&cursor=<listing id>&dry_run=0
 *        Computes v2 for one id-ordered page of classified_by IN
 *        ('system', 'v2_shadow') listings after `cursor` (v2_shadow = stored
 *        from a context-term search only; v1 never classified it). DRY RUN unless dry_run=0. Loop on
 *        data.next_cursor until data.done. One audit_log row per applied call.
 *   GET  /api/internal/app-store-classifier-v2/shadow-report
 *        v1 × v2 confusion counts, per-rule counts, and how many open
 *        app_store_impersonation alerts v2 would dismiss, by rule.
 *
 * Not under /api/internal/app-store/: that prefix is answered entirely by
 * the GitHub-OIDC search routes and refuses the internal secret.
 */

import {
  APP_V2_ALERT_CLASSIFICATIONS,
  classifyWithBatchContext,
  loadAppStoreV2BatchContext,
  shadowUpdateStatement,
  toAppStoreBrandV2,
  type AppClassificationV2,
  type AppClassificationV2Result,
  type AppStoreBrandV2,
} from "../lib/app-store-classifier-v2";
import { OPEN_ALERT_STATUSES_SQL } from "../lib/tenant-open-alerts";
import { store } from "../lib/db-registry";
import { audit } from "../lib/audit";
import type { Env } from "../types";

export const V2_BACKFILL_DEFAULT_LIMIT = 200;
export const V2_BACKFILL_MAX_LIMIT = 500;
/** Brand rows per IN-list read (D1: <= 100 binds per statement). */
const BRAND_CHUNK = 90;
/** Shadow UPDATEs per D1 batch. */
const WRITE_BATCH = 50;
const SAMPLE_SIZE = 20;

export interface V2BackfillParams {
  limit: number;
  cursor: string | null;
  dryRun: boolean;
}

/** Longest accepted cursor (a listing id). */
export const V2_BACKFILL_MAX_CURSOR = 128;

export function parseV2BackfillParams(
  sp: URLSearchParams,
): { ok: true; value: V2BackfillParams } | { ok: false; error: string } {
  const rawLimit = Number.parseInt(sp.get("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(V2_BACKFILL_MAX_LIMIT, rawLimit))
    : V2_BACKFILL_DEFAULT_LIMIT;
  const cursor = sp.get("cursor");
  if (cursor !== null && cursor.length > V2_BACKFILL_MAX_CURSOR) {
    return { ok: false, error: `cursor longer than ${V2_BACKFILL_MAX_CURSOR} characters` };
  }
  return { ok: true, value: { limit, cursor: cursor || null, dryRun: sp.get("dry_run") !== "0" } };
}

interface ListingRow {
  id: string;
  brand_id: string;
  store: string;
  app_id: string;
  bundle_id: string | null;
  app_name: string;
  developer_name: string | null;
  developer_id: string | null;
  seller_url: string | null;
  rating_count: number | null;
  release_date: string | null;
  description: string | null;
  classification: string | null;
  severity: string | null;
  classification_v2: string | null;
  rule_v2: string | null;
}

interface BrandRowV2 {
  id: string;
  name: string;
  canonical_domain: string | null;
  aliases: string | null;
  brand_keywords: string | null;
  official_apps: string | null;
  sector: string | null;
  source: string | null;
  tranco_rank: number | null;
}

export interface V2BackfillResult {
  dry_run: boolean;
  limit: number;
  cursor: string | null;
  scanned: number;
  /** Listings whose brand row is gone (not classified). */
  skipped_no_brand: number;
  written: number;
  /** v2 differs from the value stored before this call (classification or rule). */
  changed: number;
  next_cursor: string | null;
  done: boolean;
  by_classification_v2: Record<string, number>;
  by_rule_v2: Record<string, number>;
  /** v1 classification → v2 classification counts for this page. */
  v1_to_v2: Record<string, Record<string, number>>;
  sample: Array<{
    id: string; app_name: string; developer_name: string | null;
    v1: string | null; v2: AppClassificationV2; severity_v2: string; rule_v2: string;
  }>;
}

const bump = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };

export async function runAppStoreV2ShadowBackfill(
  env: Env,
  params: V2BackfillParams,
  nowMs: number = Date.now(),
): Promise<V2BackfillResult> {
  const db = store(env, "core");
  const rows = (await db.prepare(`
    SELECT id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id,
           seller_url, rating_count, release_date, description, classification, severity,
           classification_v2, rule_v2
    FROM app_store_listings
    WHERE classified_by IN ('system', 'v2_shadow') AND id > ?
    ORDER BY id
    LIMIT ?
  `).bind(params.cursor ?? "", params.limit).all<ListingRow>()).results ?? [];

  const brandIds = [...new Set(rows.map((r) => r.brand_id))];
  const brands = new Map<string, AppStoreBrandV2>();
  for (let i = 0; i < brandIds.length; i += BRAND_CHUNK) {
    const chunk = brandIds.slice(i, i + BRAND_CHUNK);
    const b = await db.prepare(`
      SELECT id, name, canonical_domain, aliases, brand_keywords, official_apps, sector, source, tranco_rank
      FROM brands WHERE id IN (${chunk.map(() => "?").join(", ")})
    `).bind(...chunk).all<BrandRowV2>();
    for (const r of b.results ?? []) brands.set(r.id, toAppStoreBrandV2(r));
  }
  const batch = await loadAppStoreV2BatchContext(db, brands, rows.map((r) => r.seller_url), nowMs);

  const result: V2BackfillResult = {
    dry_run: params.dryRun,
    limit: params.limit,
    cursor: params.cursor,
    scanned: rows.length,
    skipped_no_brand: 0,
    written: 0,
    changed: 0,
    next_cursor: rows.length === params.limit ? rows[rows.length - 1]!.id : null,
    done: rows.length < params.limit,
    by_classification_v2: {},
    by_rule_v2: {},
    v1_to_v2: {},
    sample: [],
  };

  const computed: Array<{ id: string; v2: AppClassificationV2Result }> = [];
  for (const row of rows) {
    const v2 = classifyWithBatchContext(batch, row.brand_id, row);
    if (!v2) {
      result.skipped_no_brand++;
      continue;
    }
    computed.push({ id: row.id, v2 });
    bump(result.by_classification_v2, v2.classification);
    bump(result.by_rule_v2, v2.rule);
    const v1 = row.classification ?? "unknown";
    result.v1_to_v2[v1] ??= {};
    bump(result.v1_to_v2[v1]!, v2.classification);
    if (row.classification_v2 !== v2.classification || row.rule_v2 !== v2.rule) result.changed++;
    if (result.sample.length < SAMPLE_SIZE) {
      result.sample.push({
        id: row.id, app_name: row.app_name, developer_name: row.developer_name,
        v1: row.classification, v2: v2.classification, severity_v2: v2.severity, rule_v2: v2.rule,
      });
    }
  }

  if (!params.dryRun) {
    const stmts = computed.map(({ id, v2 }) => shadowUpdateStatement(db, id, v2));
    for (let i = 0; i < stmts.length; i += WRITE_BATCH) {
      await db.batch(stmts.slice(i, i + WRITE_BATCH));
      result.written += Math.min(WRITE_BATCH, stmts.length - i);
    }
  }
  return result;
}

// ─── Shadow report ──────────────────────────────────────────────

/**
 * Open app_store_impersonation alerts → their listing. The alert's
 * source_id is tried first; alerts raised before the source_id fix point at
 * a listing id that never existed, so fall back to (brand_id, store,
 * app_id) from details.
 */
export const OPEN_ALERT_V2_SQL = `
  WITH open_alerts AS (
    SELECT a.id, a.brand_id, a.source_id,
           CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.store') END AS d_store,
           CASE WHEN json_valid(a.details) THEN CAST(json_extract(a.details, '$.app_id') AS TEXT) END AS d_app_id
    FROM alerts a
    WHERE a.alert_type = 'app_store_impersonation'
      AND a.status IN ${OPEN_ALERT_STATUSES_SQL}
  ),
  resolved AS (
    SELECT oa.id,
           (SELECT l.id FROM app_store_listings l WHERE l.id = oa.source_id) AS by_source,
           (SELECT l.id FROM app_store_listings l
             WHERE l.brand_id = oa.brand_id
               AND l.store = COALESCE(oa.d_store, 'ios')
               AND l.app_id = oa.d_app_id) AS by_details
    FROM open_alerts oa
  )
  SELECT CASE WHEN r.by_source IS NOT NULL THEN 'source_id'
              WHEN r.by_details IS NOT NULL THEN 'details'
              ELSE 'unmatched' END AS via,
         l.classification_v2, l.rule_v2, COUNT(*) AS n
  FROM resolved r
  LEFT JOIN app_store_listings l ON l.id = COALESCE(r.by_source, r.by_details)
  GROUP BY 1, 2, 3
`;

export interface V2ShadowReport {
  listings: {
    total: number;
    /** classified_by 'system' or 'v2_shadow' rows whose v2 is not computed yet (run the backfill). */
    system_without_v2: number;
    /** v1 classification → v2 classification ('(none)' = not computed), classified_by='system'. */
    confusion_system: Record<string, Record<string, number>>;
    /** The same over every row, keyed by classified_by. */
    confusion_by_classified_by: Record<string, Record<string, Record<string, number>>>;
    by_rule_v2: Record<string, Record<string, number>>;
  };
  open_alerts: {
    total: number;
    matched_via_source_id: number;
    matched_via_details: number;
    unmatched: number;
    v2_not_computed: number;
    v2_would_keep: number;
    v2_would_dismiss: number;
    would_dismiss_by_rule: Record<string, number>;
    would_keep_by_rule: Record<string, number>;
  };
}

export async function buildAppStoreV2ShadowReport(env: Env): Promise<V2ShadowReport> {
  const db = store(env, "core");
  const confusion = (await db.prepare(`
    SELECT COALESCE(classified_by, '(null)') AS classified_by,
           COALESCE(classification, 'unknown') AS v1,
           COALESCE(classification_v2, '(none)') AS v2,
           COUNT(*) AS n
    FROM app_store_listings
    GROUP BY 1, 2, 3
  `).all<{ classified_by: string; v1: string; v2: string; n: number }>()).results ?? [];
  const rules = (await db.prepare(`
    SELECT rule_v2, classification_v2, COUNT(*) AS n
    FROM app_store_listings
    WHERE rule_v2 IS NOT NULL
    GROUP BY 1, 2
  `).all<{ rule_v2: string; classification_v2: string; n: number }>()).results ?? [];
  const alerts = (await db.prepare(OPEN_ALERT_V2_SQL)
    .all<{ via: string; classification_v2: string | null; rule_v2: string | null; n: number }>()).results ?? [];

  const report: V2ShadowReport = {
    listings: {
      total: 0,
      system_without_v2: 0,
      confusion_system: {},
      confusion_by_classified_by: {},
      by_rule_v2: {},
    },
    open_alerts: {
      total: 0, matched_via_source_id: 0, matched_via_details: 0, unmatched: 0,
      v2_not_computed: 0, v2_would_keep: 0, v2_would_dismiss: 0,
      would_dismiss_by_rule: {}, would_keep_by_rule: {},
    },
  };

  for (const r of confusion) {
    const n = Number(r.n);
    report.listings.total += n;
    const byCb = (report.listings.confusion_by_classified_by[r.classified_by] ??= {});
    bump((byCb[r.v1] ??= {}), r.v2, n);
    if (r.classified_by === "system") bump((report.listings.confusion_system[r.v1] ??= {}), r.v2, n);
    if ((r.classified_by === "system" || r.classified_by === "v2_shadow") && r.v2 === "(none)") {
      report.listings.system_without_v2 += n;
    }
  }
  for (const r of rules) {
    bump((report.listings.by_rule_v2[r.rule_v2] ??= {}), r.classification_v2, Number(r.n));
  }

  const alertTier = new Set<string>(APP_V2_ALERT_CLASSIFICATIONS);
  const oa = report.open_alerts;
  for (const r of alerts) {
    const n = Number(r.n);
    oa.total += n;
    if (r.via === "source_id") oa.matched_via_source_id += n;
    else if (r.via === "details") oa.matched_via_details += n;
    else {
      oa.unmatched += n;
      continue;
    }
    if (!r.classification_v2) {
      oa.v2_not_computed += n;
    } else if (alertTier.has(r.classification_v2)) {
      oa.v2_would_keep += n;
      bump(oa.would_keep_by_rule, r.rule_v2 ?? "(none)", n);
    } else {
      oa.v2_would_dismiss += n;
      bump(oa.would_dismiss_by_rule, r.rule_v2 ?? "(none)", n);
    }
  }
  return report;
}

// ─── HTTP ───────────────────────────────────────────────────────

/** Caller (index.ts) has already checked AVERROW_INTERNAL_SECRET. */
export async function handleAppStoreV2Shadow(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/api/internal/app-store-classifier-v2/shadow-report" && request.method === "GET") {
    return Response.json({ success: true, data: await buildAppStoreV2ShadowReport(env) });
  }
  if (url.pathname === "/api/internal/app-store-classifier-v2/shadow-backfill" && request.method === "POST") {
    const parsed = parseV2BackfillParams(url.searchParams);
    if (!parsed.ok) return Response.json({ success: false, error: parsed.error }, { status: 400 });
    const result = await runAppStoreV2ShadowBackfill(env, parsed.value);
    if (!result.dry_run) {
      await audit(env, {
        action: "app_store_v2_shadow_backfill",
        userId: null,
        resourceType: "app_store_listings",
        details: {
          actor: "internal",
          cursor: result.cursor,
          next_cursor: result.next_cursor,
          limit: result.limit,
          scanned: result.scanned,
          written: result.written,
          changed: result.changed,
          done: result.done,
        },
        request,
      });
    }
    return Response.json({ success: true, data: result });
  }
  return Response.json({ success: false, error: "Not found" }, { status: 404 });
}
