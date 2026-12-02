/**
 * App Store Impersonation Monitoring
 *
 * Classifies candidate apps from the iTunes Search API against a brand's
 * allowlist + name, upserts into `app_store_listings` and raises alerts on
 * HIGH/CRITICAL findings, with a Haiku fallback for ambiguous rows.
 *
 * The SEARCH runs off-platform on GitHub Actions (Apple rate-limits the
 * Cloudflare egress IPs the Worker shares): the runner reads
 * `GET /api/internal/app-store/due`, queries iTunes, and posts the raw
 * results to `POST /api/internal/app-store/ingest`, which runs
 * `ingestAppStoreSearchResults` inside the app_store_monitor agent. The
 * Worker's own 6-hourly cron is a health check (`runAppStoreHealthCheck`).
 */

import { nameSimilarity } from "./impersonation-scorer";
import type { ITunesApp } from "../feeds/itunes";
import { createAlert } from "../lib/alerts";
import { logger } from "../lib/logger";
import { checkCostGuard } from "../lib/haiku";
import { callAnthropicText, AnthropicError, isAiTaskAllowed } from "../lib/anthropic";
import { HOT_PATH_HAIKU } from "../lib/ai-models";
import { computeBrandExposureScore } from "../lib/brand-scoring";
import { store } from "../lib/db-registry";
import {
  MAX_APPSTORE_SEARCH_TERMS,
  appStoreSearchTerms,
  groupAppStoreSchedules,
  primaryBrandOf,
  type AppStoreScheduleMember,
} from "../lib/app-store-search-terms";
import { TRUSTED_BRAND_CANONICAL_SQL } from "../lib/safeDomains";
import {
  classifyWithBatchContext,
  loadAppStoreV2BatchContext,
  parseJsonArray,
  shadowUpdateStatement,
  toAppStoreBrandV2,
  type AppListingV2,
} from "../lib/app-store-classifier-v2";
import type { Env } from "../types";

// ─── Types ──────────────────────────────────────────────────────

export type AppClassification =
  | "official"      // exact bundle-ID match to brands.official_apps
  | "legitimate"   // same developer as an official app (sibling product)
  | "impersonation" // strong signals the app is pretending to be the brand
  | "suspicious"   // ambiguous — send to AI fallback
  | "unknown";     // no match at all (caller should usually skip)

export type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface OfficialApp {
  platform: "ios" | "google_play" | string;
  app_id?: string;
  bundle_id?: string;
  developer_name?: string;
  developer_id?: string;
}

export interface BrandContext {
  name: string;
  domain: string | null;
  aliases: string[];
  brand_keywords: string[];
  official_apps: OfficialApp[];
}

export interface ClassificationResult {
  classification: AppClassification;
  confidence: number;           // 0.0 – 1.0
  impersonation_score: number;  // 0.0 – 1.0 (0 when official/legitimate)
  severity: Severity;
  signals: string[];
  reason: string;
  /** True when the result is ambiguous enough that Haiku should weigh in. */
  needs_ai_review: boolean;
}

// ─── Classifier ─────────────────────────────────────────────────

/**
 * Classify a candidate iTunes app against a brand's allowlist and name.
 *
 * Rule order (first match wins):
 *   1. Bundle-ID hit on official_apps         → official
 *   2. Developer-name hit on official_apps    → legitimate
 *   3. Strong brand-name signal + unknown dev → impersonation
 *   4. Moderate brand signal                  → suspicious  (AI review)
 *   5. Otherwise                              → unknown     (caller skips)
 */
export function classifyApp(
  brand: BrandContext,
  app: ITunesApp,
  store: string = "ios",
): ClassificationResult {
  const brandName = brand.name.trim();
  const appName = (app.app_name ?? "").trim();
  const devName = (app.developer_name ?? "").trim();

  const signals: string[] = [];

  // Normalize allowlist entries for the store we're classifying against.
  const storeOfficials = brand.official_apps.filter(
    (o) => !o.platform || o.platform === store,
  );

  // 1. Bundle-ID exact match → official.
  if (app.bundle_id) {
    const bundleHit = storeOfficials.find(
      (o) => o.bundle_id && o.bundle_id.toLowerCase() === app.bundle_id!.toLowerCase(),
    );
    if (bundleHit) {
      return {
        classification: "official",
        confidence: 1.0,
        impersonation_score: 0,
        severity: "LOW",
        signals: ["bundle_id_match"],
        reason: `Bundle ID ${app.bundle_id} matches official app allowlist.`,
        needs_ai_review: false,
      };
    }
  }

  // App-ID (trackId) match as a secondary allowlist path.
  if (app.app_id) {
    const idHit = storeOfficials.find((o) => o.app_id === app.app_id);
    if (idHit) {
      return {
        classification: "official",
        confidence: 1.0,
        impersonation_score: 0,
        severity: "LOW",
        signals: ["app_id_match"],
        reason: `App ID ${app.app_id} matches official app allowlist.`,
        needs_ai_review: false,
      };
    }
  }

  // 2. Same developer as any official app → legitimate sibling.
  if (devName) {
    const devLower = devName.toLowerCase();
    const devHit = storeOfficials.find(
      (o) =>
        (o.developer_name && o.developer_name.toLowerCase() === devLower) ||
        (o.developer_id && app.developer_id && o.developer_id === app.developer_id),
    );
    if (devHit) {
      return {
        classification: "legitimate",
        confidence: 0.9,
        impersonation_score: 0,
        severity: "LOW",
        signals: ["developer_match"],
        reason: `Published by the same developer ("${devName}") as an allowlisted app.`,
        needs_ai_review: false,
      };
    }
  }

  // 3 & 4: brand-name signals against unknown developer.
  const brandTokens = [
    brandName,
    ...brand.aliases,
    ...brand.brand_keywords,
    ...(brand.domain ? [brand.domain.split(".")[0] ?? ""] : []),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 3);

  const appNameLower = appName.toLowerCase();
  const devNameLower = devName.toLowerCase();

  const keywordInAppName = brandTokens.some((kw) => appNameLower.includes(kw));
  const keywordInDevName = brandTokens.some((kw) => devNameLower.includes(kw));
  const nameSim = nameSimilarity(brandName, appName);
  const devSim = devName ? nameSimilarity(brandName, devName) : 0;

  if (keywordInAppName) signals.push("brand_keyword_in_app_name");
  if (keywordInDevName) signals.push("brand_keyword_in_developer_name");
  if (nameSim >= 0.85) signals.push("high_name_similarity");
  else if (nameSim >= 0.6) signals.push("moderate_name_similarity");
  if (devSim >= 0.85) signals.push("developer_name_mimics_brand");

  // Free apps impersonating a paid brand product, or vice-versa, is a minor signal.
  if (app.price === 0 && storeOfficials.some((o) => o.platform === store)) {
    signals.push("free_vs_official");
  }

  // Low rating count + high name similarity is a classic fake-app signature.
  const ratingCount = app.rating_count ?? 0;
  if (ratingCount < 50 && nameSim >= 0.7) {
    signals.push("low_review_volume");
  }

  // 3. Strong impersonation signal.
  const strongImpersonation =
    (nameSim >= 0.85 && keywordInAppName) ||
    (keywordInAppName && keywordInDevName && devSim < 0.85);

  if (strongImpersonation) {
    // Escalate to CRITICAL when the dev name itself mimics the brand.
    const critical = devSim >= 0.85 || (nameSim >= 0.95 && ratingCount < 100);
    const score = Math.min(1, 0.75 + nameSim * 0.2);
    return {
      classification: "impersonation",
      confidence: 0.9,
      impersonation_score: score,
      severity: critical ? "CRITICAL" : "HIGH",
      signals,
      reason: `Unknown developer "${devName || "?"}" published "${appName}" with brand keywords and ${(nameSim * 100).toFixed(0)}% name similarity.`,
      needs_ai_review: false,
    };
  }

  // 4. Moderate signal → suspicious, defer to AI.
  const moderate = keywordInAppName || keywordInDevName || nameSim >= 0.6;
  if (moderate) {
    const score = Math.max(0.3, nameSim * 0.7 + (keywordInAppName ? 0.15 : 0));
    return {
      classification: "suspicious",
      confidence: 0.5,
      impersonation_score: Math.min(0.75, score),
      severity: "MEDIUM",
      signals,
      reason: `Brand signal present but developer "${devName || "?"}" is unknown — ambiguous.`,
      needs_ai_review: true,
    };
  }

  // 5. No meaningful match.
  return {
    classification: "unknown",
    confidence: 0.1,
    impersonation_score: 0,
    severity: "LOW",
    signals: [],
    reason: "No brand signal matched.",
    needs_ai_review: false,
  };
}

// ─── Single-Brand Scanner ───────────────────────────────────────

export interface BrandRow {
  id: string;
  name: string;
  domain: string | null;
  aliases: string | null;         // JSON array
  brand_keywords: string | null;  // JSON array
  official_apps: string | null;   // JSON array of OfficialApp
  /** brands.sector / source / tier / tranco_rank: v2 shadow context, search terms, duplicate-name grouping. */
  sector?: string | null;
  source?: string | null;
  tier?: string | null;
  tranco_rank?: number | null;
}

export interface AppStoreScanResult {
  listing_id: string;
  store: string;
  app_id: string;
  app_name: string;
  developer_name: string | null;
  classification: AppClassification;
  severity: Severity;
  impersonation_score: number;
  alert_id: string | null;
}

const STORE_IOS = "ios";
const MAX_DESCRIPTION_CHARS = 1500;

function buildBrandContext(brand: BrandRow): BrandContext {
  return {
    name: brand.name,
    domain: brand.domain,
    aliases: parseJsonArray<string>(brand.aliases),
    brand_keywords: parseJsonArray<string>(brand.brand_keywords),
    official_apps: parseJsonArray<OfficialApp>(brand.official_apps),
  };
}

/**
 * Outcome of the iTunes search step for one brand. `failed` means the
 * search itself failed (non-OK HTTP, network error, timeout, bad JSON) —
 * the brand was NOT scanned, which is different from `empty` (Apple
 * answered with zero apps).
 */
export interface AppStoreSearchOutcome {
  status: "ok" | "empty" | "failed";
  apps_returned: number;
  /** Error message incl. status line + body snippet; null unless failed. */
  error: string | null;
  /** HTTP status of a non-OK answer; null for ok/empty or a non-HTTP failure. */
  http_status: number | null;
}

export interface AppStoreBrandScan {
  results: AppStoreScanResult[];
  search: AppStoreSearchOutcome;
  /** HIGH/CRITICAL impersonation findings not alerted because the brand hit MAX_APPSTORE_ALERTS_PER_BRAND_SCAN. */
  alerts_capped?: number;
  /** Findings not alerted because their listing already has an open alert. */
  alerts_deduped?: number;
  /** Apps only a context term returned: stored for the v2 shadow only (not in `results`). */
  shadow_only?: number;
}

/**
 * At most this many HIGH/CRITICAL alerts per brand per scan (ingest). A
 * flood (one search returning dozens of brand-named apps) still upserts
 * every listing; the overflow is counted (`alerts_capped`) for review.
 */
export const MAX_APPSTORE_ALERTS_PER_BRAND_SCAN = 10;

/**
 * A search already run off-platform (GitHub Actions runner, see
 * `scripts/app-store-search.mjs`). The Worker never calls iTunes itself:
 * Apple rate-limits the shared Cloudflare egress IPs.
 */
export type PrefetchedAppStoreSearch =
  | {
    status: "ok";
    apps: ITunesApp[];
    /** Set when one of the brand's terms failed while another answered: the brand was only partly searched. */
    partial_failure?: { error: string; http_status: number | null };
    /** app_id → the terms that returned it (ingest). Absent = every app came from the bare-name search. */
    app_terms?: Record<string, string[]>;
    /** Every term that failed beside one that answered (ingest). */
    failed_terms?: Array<{ term: string; error: string; http_status: number | null }>;
  }
  | { status: "failed"; error: string; http_status: number | null };

/** Listing upsert (v1 + store metadata; manual classifications preserved). */
const UPSERT_LISTING_SQL = `
      INSERT INTO app_store_listings (
        id, brand_id, store, app_id, bundle_id, app_name, developer_name,
        developer_id, seller_url, app_url, icon_url,
        price, currency, rating, rating_count, release_date, store_updated_at,
        version, categories, description,
        classification, classified_by, classification_confidence, classification_reason,
        impersonation_score, impersonation_signals, severity, status, last_checked
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, 'system', ?, ?,
        ?, ?, ?, 'active', datetime('now')
      )
      ON CONFLICT (brand_id, store, app_id) DO UPDATE SET
        bundle_id         = excluded.bundle_id,
        app_name          = excluded.app_name,
        developer_name    = excluded.developer_name,
        developer_id      = excluded.developer_id,
        seller_url        = excluded.seller_url,
        app_url           = excluded.app_url,
        icon_url          = excluded.icon_url,
        price             = excluded.price,
        currency          = excluded.currency,
        rating            = excluded.rating,
        rating_count      = excluded.rating_count,
        release_date      = excluded.release_date,
        store_updated_at  = excluded.store_updated_at,
        version           = excluded.version,
        categories        = excluded.categories,
        description       = excluded.description,
        classification    = CASE
          WHEN app_store_listings.classified_by = 'manual' THEN app_store_listings.classification
          ELSE excluded.classification
        END,
        classified_by     = CASE
          WHEN app_store_listings.classified_by = 'manual' THEN app_store_listings.classified_by
          ELSE 'system'
        END,
        classification_confidence = CASE
          WHEN app_store_listings.classified_by = 'manual' THEN app_store_listings.classification_confidence
          ELSE excluded.classification_confidence
        END,
        classification_reason = CASE
          WHEN app_store_listings.classified_by = 'manual' THEN app_store_listings.classification_reason
          ELSE excluded.classification_reason
        END,
        impersonation_score   = excluded.impersonation_score,
        impersonation_signals = excluded.impersonation_signals,
        severity              = excluded.severity,
        last_checked          = datetime('now'),
        updated_at            = datetime('now')
      RETURNING id, classified_by, classification, status
    `;

/**
 * Upsert for an app only a context term returned (v2 shadow only): the same
 * INSERT (its v1 values are V2_ONLY_V1_VERDICT, classified_by
 * APP_STORE_V2_SHADOW_ONLY so human-facing readers skip it,
 * lib/app-store-visibility.ts), but a conflict refreshes the store metadata
 * only and never touches an existing row's v1 columns.
 */
const UPSERT_LISTING_V2_ONLY_SQL = `
      INSERT INTO app_store_listings (
        id, brand_id, store, app_id, bundle_id, app_name, developer_name,
        developer_id, seller_url, app_url, icon_url,
        price, currency, rating, rating_count, release_date, store_updated_at,
        version, categories, description,
        classification, classified_by, classification_confidence, classification_reason,
        impersonation_score, impersonation_signals, severity, status, last_checked
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, 'v2_shadow', ?, ?,
        ?, ?, ?, 'active', datetime('now')
      )
      ON CONFLICT (brand_id, store, app_id) DO UPDATE SET
        bundle_id         = excluded.bundle_id,
        app_name          = excluded.app_name,
        developer_name    = excluded.developer_name,
        developer_id      = excluded.developer_id,
        seller_url        = excluded.seller_url,
        app_url           = excluded.app_url,
        icon_url          = excluded.icon_url,
        price             = excluded.price,
        currency          = excluded.currency,
        rating            = excluded.rating,
        rating_count      = excluded.rating_count,
        release_date      = excluded.release_date,
        store_updated_at  = excluded.store_updated_at,
        version           = excluded.version,
        categories        = excluded.categories,
        description       = excluded.description,
        last_checked      = datetime('now'),
        updated_at        = datetime('now')
      RETURNING id, classified_by, classification, status
    `;

/** v1 columns of an app stored for the v2 shadow only: a non-finding. */
const V2_ONLY_V1_VERDICT: ClassificationResult = {
  classification: "unknown",
  confidence: 0,
  severity: "LOW",
  impersonation_score: 0,
  signals: [],
  reason: "Context-term search result: stored for the v2 shadow classifier only.",
  needs_ai_review: false,
};

/** Alert source ids per statement (D1 caps a statement at 100 binds). */
const OPEN_ALERT_SOURCE_CHUNK = 90; // + the re-alert statuses, still < 100 binds

/** Alert statuses that let a later live scan alert the same listing again. */
export const APP_STORE_ALERT_REALERT_STATUSES: readonly string[] = ["resolved"];

/**
 * Listing ids that already have an app_store_impersonation alert a human has
 * not RESOLVED: open (new / acknowledged / investigating) or closed as
 * handled (false_positive, dismissed). Only a `resolved` alert lets a later
 * live scan alert again (the impostor came back).
 *
 * Known, deliberate difference from the claim-time backfill's primeDedup
 * (lib/alert-backfill.ts): primeDedup dedupes on an alert of ANY status, so
 * the backfill never re-alerts a listing, while the live scan re-alerts after
 * `resolved`. And the live scan never alerts a listing staff classified
 * (classified_by 'manual') or one whose stored status is not 'active'; the
 * backfill gates on status 'active' but not on classified_by, so it may
 * alert a manual-classified active listing.
 * One read per 90 ids, served by idx_alerts_source (source_type, source_id).
 */
export async function handledAppStoreAlertSourceIds(env: Env, listingIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = [...new Set(listingIds)];
  for (let i = 0; i < ids.length; i += OPEN_ALERT_SOURCE_CHUNK) {
    const chunk = ids.slice(i, i + OPEN_ALERT_SOURCE_CHUNK);
    const rows = await env.DB.prepare(`
      SELECT DISTINCT source_id FROM alerts
      WHERE source_type = 'app_store_monitor'
        AND source_id IN (${chunk.map(() => "?").join(", ")})
        AND alert_type = 'app_store_impersonation'
        AND COALESCE(status, '') NOT IN (${APP_STORE_ALERT_REALERT_STATUSES.map(() => "?").join(", ")})
    `).bind(...chunk, ...APP_STORE_ALERT_REALERT_STATUSES).all<{ source_id: string }>();
    for (const r of rows.results ?? []) out.add(r.source_id);
  }
  return out;
}

/**
 * Process one brand's pre-fetched iOS App Store search: classify each hit,
 * upsert into `app_store_listings`, and create HIGH/CRITICAL alerts.
 * A failed search returns (no throw) with `results: []` and
 * `search.status='failed'`.
 *
 * Caller drives ownership checks; this function trusts the brand row.
 */
export async function scanAppStoreForBrand(
  env: Env,
  brand: BrandRow,
  prefetched: PrefetchedAppStoreSearch,
  opts: { userId?: string | null; triggeredBy?: string } = {},
): Promise<AppStoreBrandScan> {
  const ctx = buildBrandContext(brand);
  const results: AppStoreScanResult[] = [];

  if (prefetched.status === "failed") {
    logger.warn("app_store_monitor_search_error", {
      brand_id: brand.id,
      brand_name: brand.name,
      error: prefetched.error,
    });
    return {
      results,
      search: {
        status: "failed",
        apps_returned: 0,
        error: prefetched.error,
        http_status: prefetched.http_status,
      },
    };
  }
  const apps = prefetched.apps;
  const search: AppStoreSearchOutcome = {
    status: apps.length === 0 ? "empty" : "ok",
    apps_returned: apps.length,
    error: null,
    http_status: null,
  };

  // Resolve alert recipient once — same fallback as social-monitor.
  let alertUserId = opts.userId ?? null;
  if (!alertUserId) {
    const monitoredBy = await env.DB.prepare(
      "SELECT added_by FROM monitored_brands WHERE brand_id = ? LIMIT 1",
    ).bind(brand.id).first<{ added_by: string }>();
    alertUserId = monitoredBy?.added_by ?? null;
  }

  // While v2 is shadow, live v1 sees only what the BARE-NAME search
  // returned (the term it always searched). An app that only a context term
  // ("Compound crypto") returned is stored for the v2 shadow only: on insert
  // its v1 columns are a non-finding ('unknown', LOW, no signals), on a
  // conflict its v1 columns are left as they are, and it never alerts.
  const appTerms = prefetched.app_terms ?? null;
  const v2Only = (app: ITunesApp) => appTerms !== null && !(appTerms[app.app_id] ?? []).includes(brand.name);

  const written: Array<{ id: string; app: ITunesApp }> = [];
  const candidates: Array<{ index: number; listingId: string; app: ITunesApp; verdict: ClassificationResult }> = [];
  for (const app of apps) {
    const shadowOnly = v2Only(app);
    const verdict: ClassificationResult = shadowOnly ? V2_ONLY_V1_VERDICT : classifyApp(ctx, app, STORE_IOS);
    if (!shadowOnly && verdict.classification === "unknown") continue;

    const description = app.description
      ? app.description.slice(0, MAX_DESCRIPTION_CHARS)
      : null;

    // Upsert — preserve manual classifications and prior status transitions.
    // RETURNING id: on a conflict the row keeps its ORIGINAL id, so the
    // fresh UUID bound below is only the id of a brand-new row. Alerts and
    // results must reference the id actually stored (before this fix 229 of
    // 283 alerts pointed at a listing id that never existed).
    const upserted = await env.DB.prepare(shadowOnly ? UPSERT_LISTING_V2_ONLY_SQL : UPSERT_LISTING_SQL).bind(
      crypto.randomUUID(), brand.id, STORE_IOS, app.app_id, app.bundle_id, app.app_name, app.developer_name,
      app.developer_id, app.seller_url, app.app_url, app.icon_url,
      app.price, app.currency, app.rating, app.rating_count, app.release_date, app.store_updated_at,
      app.version, JSON.stringify(app.categories), description,
      verdict.classification, verdict.confidence, verdict.reason,
      verdict.impersonation_score, JSON.stringify(verdict.signals), verdict.severity,
    ).first<{ id: string; classified_by: string | null; classification: string | null; status: string | null }>();
    if (!upserted?.id) {
      // Without the stored id there is nothing to alert on or report; skip
      // this app only, the rest of the brand's results still go through.
      logger.error("app_store_monitor_upsert_no_id", { brand_id: brand.id, app_id: app.app_id });
      continue;
    }
    const listingId = upserted.id;
    written.push({ id: listingId, app });
    if (shadowOnly) continue;

    // A human's decision on the stored row wins: no alert for a listing staff
    // classified (classified_by 'manual') or whose status is not 'active'
    // (false_positive / resolved / … — the upserts never change status). The
    // status gate matches the claim-time backfill (lib/alert-backfill.ts).
    const humanClassified = upserted.classified_by === "manual";
    const listingActive = upserted.status === "active";
    if ((verdict.severity === "HIGH" || verdict.severity === "CRITICAL") && verdict.classification === "impersonation" &&
      alertUserId && !humanClassified && listingActive) {
      candidates.push({ index: results.length, listingId, app, verdict });
    }
    results.push({
      listing_id: listingId,
      store: STORE_IOS,
      app_id: app.app_id,
      app_name: app.app_name,
      developer_name: app.developer_name,
      classification: verdict.classification,
      severity: verdict.severity,
      impersonation_score: verdict.impersonation_score,
      alert_id: null,
    });
  }

  // Alert on HIGH/CRITICAL impersonation findings: never again for a listing
  // whose alert is open or was closed as handled (false_positive /
  // dismissed) and at most
  // MAX_APPSTORE_ALERTS_PER_BRAND_SCAN NEW alerts per scan — the rest are
  // counted and alert on a later scan once earlier ones close. The pre-read
  // below is the cheap batch filter; the authoritative check is createAlert's
  // dedupeBySource (one INSERT … WHERE NOT EXISTS), so two overlapping
  // ingests for the same listing cannot both create an alert.
  let alertsCreated = 0;
  let alertsCapped = 0;
  let alertsDeduped = 0;
  const open = await handledAppStoreAlertSourceIds(env, candidates.map((c) => c.listingId));
  for (const c of candidates) {
    if (open.has(c.listingId)) {
      alertsDeduped++;
      continue;
    }
    if (alertsCreated >= MAX_APPSTORE_ALERTS_PER_BRAND_SCAN) {
      alertsCapped++;
      continue;
    }
    const { app, verdict, listingId } = c;
    try {
      const alertId = await createAlert(env.DB, {
        brandId: brand.id,
        userId: alertUserId!,
        alertType: "app_store_impersonation",
        severity: verdict.severity,
        title: `${verdict.severity === "CRITICAL" ? "Likely" : "Possible"} impersonation app on iOS App Store: "${app.app_name}"`,
        summary: `App "${app.app_name}" by "${app.developer_name ?? "unknown developer"}" on the iOS App Store appears to impersonate ${brand.name}. Impersonation score: ${(verdict.impersonation_score * 100).toFixed(0)}%.`,
        details: {
          store: STORE_IOS,
          app_id: app.app_id,
          bundle_id: app.bundle_id,
          app_name: app.app_name,
          developer_name: app.developer_name,
          app_url: app.app_url,
          impersonation_score: verdict.impersonation_score,
          signals: verdict.signals,
          reason: verdict.reason,
        },
        sourceType: "app_store_monitor",
        sourceId: listingId,
        dedupeBySource: { excludeStatuses: APP_STORE_ALERT_REALERT_STATUSES },
        eventData: {
          store: STORE_IOS,
          app_id: app.app_id,
          app_url: app.app_url,
          impersonation_score: verdict.impersonation_score,
        },
      }, { env });
      // alert.created fans out from createAlert itself (G4).
      if (alertId) {
        alertsCreated++;
        results[c.index]!.alert_id = alertId;
      } else if (brand.tier !== "tracked") {
        // A concurrent ingest created it after our pre-read: nothing
        // inserted, no triage, no fan-out. (A tracked-tier brand's null is
        // createAlert's tier gate, not a dedupe, so it is not counted.)
        alertsDeduped++;
      }
    } catch (alertErr) {
      logger.error("app_store_monitor_alert_error", {
        brand_id: brand.id,
        app_id: app.app_id,
        error: alertErr instanceof Error ? alertErr.message : String(alertErr),
      });
    }
  }

  // v2 SHADOW classification: written to the *_v2 columns only, never to
  // v1's, never alerting. Best-effort — a v2 failure must not fail the scan.
  if (written.length > 0) {
    try {
      await writeAppStoreV2Shadow(env, brand, written);
    } catch (shadowErr) {
      logger.warn("app_store_monitor_v2_shadow_error", {
        brand_id: brand.id,
        error: shadowErr instanceof Error ? shadowErr.message : String(shadowErr),
      });
    }
  }

  // Recompute brand exposure score so the Apps tab's new data reflects
  // in the brand's headline risk score. Scoped to this brand only — pure
  // SQL, no Haiku, ~7 D1 reads. Wrapped so a scoring bug can't fail the
  // scan.
  try {
    await computeBrandExposureScore(env, brand.id);
  } catch (scoreErr) {
    logger.warn("app_store_monitor_score_error", {
      brand_id: brand.id,
      error: scoreErr instanceof Error ? scoreErr.message : String(scoreErr),
    });
  }

  logger.info("app_store_monitor_brand_complete", {
    brand_id: brand.id,
    brand_name: brand.name,
    apps_returned: apps.length,
    rows_written: results.length,
    triggered_by: opts.triggeredBy ?? "unknown",
  });

  if (alertsCapped > 0) {
    logger.warn("app_store_monitor_alerts_capped", {
      brand_id: brand.id, alerts_created: alertsCreated, alerts_capped: alertsCapped,
    });
  }
  return {
    results,
    search,
    ...(alertsCapped > 0 ? { alerts_capped: alertsCapped } : {}),
    ...(alertsDeduped > 0 ? { alerts_deduped: alertsDeduped } : {}),
    ...(written.length > results.length ? { shadow_only: written.length - results.length } : {}),
  };
}

/** Shadow-UPDATE statements per D1 batch. */
const V2_SHADOW_BATCH = 50;

/**
 * The v2 classifier input for a scanned iOS app. `categories` (iTunes
 * `genres`, primary first) feeds round 5's R3 category-mismatch cap; without
 * it R3 never fires.
 */
export function v2ListingFromITunesApp(app: ITunesApp): AppListingV2 {
  return {
    store: STORE_IOS,
    app_id: app.app_id,
    bundle_id: app.bundle_id,
    app_name: app.app_name,
    developer_name: app.developer_name,
    developer_id: app.developer_id,
    seller_url: app.seller_url,
    rating_count: app.rating_count,
    release_date: app.release_date,
    description: app.description,
    categories: app.categories,
  };
}

/**
 * Compute v2 for the listings one brand scan just wrote and store it in the
 * shadow columns. Batch context (publisher evidence, data-driven generic
 * tokens, trusted seller domains) is one set of grouped reads per scan;
 * publisher evidence counts only listings first seen > 7 days ago, so this
 * scan's own rows never verify their developer.
 */
async function writeAppStoreV2Shadow(
  env: Env,
  brand: BrandRow,
  written: Array<{ id: string; app: ITunesApp }>,
): Promise<void> {
  const db = store(env, "core");
  const batch = await loadAppStoreV2BatchContext(
    db,
    new Map([[brand.id, toAppStoreBrandV2({ ...brand, canonical_domain: brand.domain })]]),
    written.map(({ app }) => app.seller_url),
    Date.now(),
  );
  const stmts: D1PreparedStatement[] = [];
  for (const { id, app } of written) {
    const v2 = classifyWithBatchContext(batch, brand.id, v2ListingFromITunesApp(app));
    if (v2) stmts.push(shadowUpdateStatement(db, id, v2));
  }
  for (let i = 0; i < stmts.length; i += V2_SHADOW_BATCH) {
    await db.batch(stmts.slice(i, i + V2_SHADOW_BATCH));
  }
}

// ─── AI Fallback (Haiku) ────────────────────────────────────────

type AiVerdict = "legitimate" | "suspicious" | "impersonation";
type AiAction = "safe" | "review" | "escalate" | "takedown";

interface AiAssessmentOutput {
  verdict: AiVerdict;
  confidence: number;
  action: AiAction;
  reasoning: string;
}

interface ListingAssessmentRow {
  id: string;
  brand_id: string;
  app_id: string;
  app_name: string;
  developer_name: string | null;
  bundle_id: string | null;
  description: string | null;
  categories: string | null;
  price: number | null;
  rating: number | null;
  rating_count: number | null;
  impersonation_signals: string | null;
  impersonation_score: number | null;
}

const SEVERITY_FOR_AI_VERDICT: Record<AiVerdict, Severity> = {
  legitimate: "LOW",
  suspicious: "MEDIUM",
  impersonation: "HIGH",
};

function buildAssessmentPrompt(
  brand: BrandContext,
  listing: ListingAssessmentRow,
): string {
  const description = (listing.description ?? "").slice(0, 800);
  const categories = listing.categories ?? "[]";
  const signals = listing.impersonation_signals ?? "[]";
  const officials = brand.official_apps
    .map((o) => `${o.platform}: ${o.developer_name ?? "?"} (${o.bundle_id ?? o.app_id ?? "?"})`)
    .join("; ") || "none declared";

  return `You are an app-store fraud analyst for the Averrow threat intelligence platform.

Decide whether this iOS App Store listing is IMPERSONATING the brand below, is a LEGITIMATE unrelated app that happens to share a keyword, or is genuinely SUSPICIOUS and needs human review.

BRAND:
  name: ${brand.name}
  domain: ${brand.domain ?? "?"}
  aliases: ${JSON.stringify(brand.aliases)}
  keywords: ${JSON.stringify(brand.brand_keywords)}
  official apps (allowlist): ${officials}

CANDIDATE APP:
  app_name: ${listing.app_name}
  developer: ${listing.developer_name ?? "unknown"}
  bundle_id: ${listing.bundle_id ?? "unknown"}
  price: ${listing.price == null ? "?" : listing.price}
  rating: ${listing.rating == null ? "?" : listing.rating} (${listing.rating_count ?? 0} ratings)
  categories: ${categories}
  description (truncated): ${description || "[none]"}
  rule-based signals: ${signals}

Return ONLY a JSON object with this exact shape (no prose, no markdown):
{"verdict":"legitimate|suspicious|impersonation","confidence":0.0,"action":"safe|review|escalate|takedown","reasoning":"one short sentence"}`;
}

function parseAiResponse(raw: string): AiAssessmentOutput | null {
  // Haiku occasionally wraps JSON in a code fence or adds leading prose.
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Partial<AiAssessmentOutput>;
    const verdict = parsed.verdict;
    const action = parsed.action;
    if (!verdict || !["legitimate", "suspicious", "impersonation"].includes(verdict)) return null;
    if (!action || !["safe", "review", "escalate", "takedown"].includes(action)) return null;
    const confidence = typeof parsed.confidence === "number"
      ? Math.max(0, Math.min(1, parsed.confidence))
      : 0.5;
    return {
      verdict,
      action,
      confidence,
      reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning.slice(0, 500) : "",
    };
  } catch {
    return null;
  }
}

/**
 * Send one suspicious listing to Haiku for a verdict and persist the result.
 * Preserves manual classifications. Caller should have already verified the
 * row is in 'suspicious' state.
 */
export async function assessSuspiciousListingAI(
  env: Env,
  brand: BrandContext,
  listing: ListingAssessmentRow,
  runId: string | null = null,
): Promise<{ updated: boolean; verdict: AiVerdict | null; error?: string }> {
  const prompt = buildAssessmentPrompt(brand, listing);

  let rawText = "";
  try {
    const { text } = await callAnthropicText(env, {
      agentId: "app_store_monitor",
      runId,
      model: HOT_PATH_HAIKU,
      messages: [{ role: "user", content: prompt }],
      maxTokens: 300,
    });
    rawText = text;
  } catch (err) {
    const msg = err instanceof AnthropicError ? err.message
      : err instanceof Error ? err.message : String(err);
    logger.warn("app_store_ai_assess_call_failed", {
      brand_id: listing.brand_id,
      listing_id: listing.id,
      error: msg,
    });
    return { updated: false, verdict: null, error: msg };
  }

  const verdict = parseAiResponse(rawText);
  if (!verdict) {
    logger.warn("app_store_ai_assess_parse_failed", {
      brand_id: listing.brand_id,
      listing_id: listing.id,
      raw_snippet: rawText.slice(0, 200),
    });
    return { updated: false, verdict: null, error: "parse_failed" };
  }

  const newSeverity = SEVERITY_FOR_AI_VERDICT[verdict.verdict];

  await env.DB.prepare(`
    UPDATE app_store_listings SET
      ai_assessment           = ?,
      ai_confidence           = ?,
      ai_action               = ?,
      ai_assessed_at          = datetime('now'),
      classification          = CASE WHEN classified_by = 'manual' THEN classification ELSE ? END,
      classified_by           = CASE WHEN classified_by = 'manual' THEN classified_by ELSE 'ai' END,
      classification_confidence = CASE WHEN classified_by = 'manual' THEN classification_confidence ELSE ? END,
      classification_reason   = CASE WHEN classified_by = 'manual' THEN classification_reason ELSE ? END,
      severity                = CASE WHEN classified_by = 'manual' THEN severity ELSE ? END,
      updated_at              = datetime('now')
    WHERE id = ?
  `).bind(
    verdict.reasoning,
    verdict.confidence,
    verdict.action,
    verdict.verdict,
    verdict.confidence,
    verdict.reasoning,
    newSeverity,
    listing.id,
  ).run();

  return { updated: true, verdict: verdict.verdict };
}

/**
 * Process a batch of `suspicious` listings that have not yet been AI-assessed
 * (or were last assessed more than 7 days ago). Respects the global cost
 * guard. Caller may scope to a single brand.
 */
export async function runAppStoreAIAssessmentBatch(
  env: Env,
  opts: { brandId?: string; limit?: number; runId?: string | null } = {},
): Promise<{ processed: number; upgraded: number; errors: number; skipped_disabled: boolean }> {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));

  // app_store_monitor is not on prod's AI_CLAUDE_TASKS allowlist, so every
  // callAnthropic would throw AiDisabledError before any network — and the
  // same rows (ai_assessed_at never set) would be "reviewed" again every
  // run. Skip the whole batch quietly instead (no D1 read either).
  if (!isAiTaskAllowed(env, "app_store_monitor")) {
    return { processed: 0, upgraded: 0, errors: 0, skipped_disabled: true };
  }

  const blocked = await checkCostGuard(env, false);
  if (blocked) {
    logger.info("app_store_ai_assess_cost_guard", { reason: blocked });
    return { processed: 0, upgraded: 0, errors: 0, skipped_disabled: false };
  }

  const where = opts.brandId
    ? "WHERE asl.classification = 'suspicious' AND asl.status = 'active' AND asl.brand_id = ? AND (asl.ai_assessed_at IS NULL OR asl.ai_assessed_at < datetime('now','-7 days'))"
    : "WHERE asl.classification = 'suspicious' AND asl.status = 'active' AND (asl.ai_assessed_at IS NULL OR asl.ai_assessed_at < datetime('now','-7 days'))";
  const bindings: unknown[] = opts.brandId ? [opts.brandId, limit] : [limit];

  const rows = await env.DB.prepare(`
    SELECT asl.id, asl.brand_id, asl.app_id, asl.app_name, asl.developer_name,
           asl.bundle_id, asl.description, asl.categories, asl.price, asl.rating,
           asl.rating_count, asl.impersonation_signals, asl.impersonation_score,
           b.name AS brand_name, b.canonical_domain AS domain,
           b.aliases, b.brand_keywords, b.official_apps
    FROM app_store_listings asl
    JOIN brands b ON b.id = asl.brand_id
    ${where}
    ORDER BY asl.updated_at DESC
    LIMIT ?
  `).bind(...bindings).all<ListingAssessmentRow & {
    brand_name: string;
    domain: string | null;
    aliases: string | null;
    brand_keywords: string | null;
    official_apps: string | null;
  }>();

  let processed = 0;
  let upgraded = 0;
  let errors = 0;

  for (const row of rows.results) {
    const brandCtx: BrandContext = {
      name: row.brand_name,
      domain: row.domain,
      aliases: parseJsonArray<string>(row.aliases),
      brand_keywords: parseJsonArray<string>(row.brand_keywords),
      official_apps: parseJsonArray<OfficialApp>(row.official_apps),
    };

    const result = await assessSuspiciousListingAI(env, brandCtx, row, opts.runId ?? null);
    processed++;
    if (result.updated) {
      if (result.verdict && result.verdict !== "suspicious") upgraded++;
    } else {
      errors++;
    }
  }

  logger.info("app_store_ai_assess_batch_complete", {
    brand_id: opts.brandId ?? "all",
    processed,
    upgraded,
    errors,
  });

  return { processed, upgraded, errors, skipped_disabled: false };
}

// ─── Schedule + off-platform search ingest ──────────────────────

const DEFAULT_CHECK_INTERVAL_HOURS = 24;
/** Default / max brands the runner may ask for per `due` call. Prod 2026-11-30:
 *  820 watchlist brands on a 24h interval; 4 runs/day × 250 = 1,000/day. */
export const APPSTORE_DUE_DEFAULT_LIMIT = 250;
export const APPSTORE_DUE_MAX_LIMIT = 300;

/**
 * Ensure a brand_monitor_schedule row exists for (brand, 'appstore', 'ios').
 * Idempotent — relies on the unique index on (brand_id, monitor_type, platform).
 */
export async function ensureAppStoreSchedule(env: Env, brandId: string): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO brand_monitor_schedule
      (id, brand_id, monitor_type, platform, check_interval_hours, enabled, next_check)
    VALUES (?, ?, 'appstore', 'ios', ?, 1, datetime('now'))
    ON CONFLICT (brand_id, monitor_type, platform) DO NOTHING
  `).bind(
    crypto.randomUUID(),
    brandId,
    DEFAULT_CHECK_INTERVAL_HOURS,
  ).run();
}

/**
 * Update a brand's app-store schedule row. The one writer of
 * brand_monitor_schedule for monitor_type 'appstore' (ingest success,
 * ingest failure backoff; the manual "scan now" queue uses its own UPDATE).
 *
 *   checked     — stamp last_checked = now (only when the brand WAS scanned)
 *   delayHours  — next_check = now + delayHours; null = the row's own
 *                 check_interval_hours
 *
 * brand_monitor_schedule has no updated_at column (migration 0036).
 * Referencing it throws "no such column" and silently freezes next_check
 * (every schedule advance fails) — keep this UPDATE to existing columns only.
 */
export async function updateAppStoreSchedule(
  env: Env,
  brandId: string,
  now: string,
  opts: { checked: boolean; delayHours?: number | null },
): Promise<void> {
  await env.DB.prepare(`
    UPDATE brand_monitor_schedule
    SET last_checked = CASE WHEN ? = 1 THEN ? ELSE last_checked END,
        next_check = datetime(?, '+' || COALESCE(?, check_interval_hours) || ' hours')
    WHERE brand_id = ? AND monitor_type = 'appstore' AND platform = 'ios' AND enabled = 1
  `).bind(opts.checked ? 1 : 0, now, now, opts.delayHours ?? null, brandId).run();
}

/**
 * "Due again at the next search run." The GitHub Actions runner searches
 * every 6 hours (at minute 37), so any delay under 6h means the same
 * thing: the brand is due when the next run selects. 1h is used so the next
 * run is certain to see it even if a run starts late; it does NOT mean the
 * brand is retried an hour later (nothing searches hourly).
 */
const RETRY_AT_NEXT_RUN_HOURS = 1;
/** Second consecutive failure: wait a day. */
const RETRY_AFTER_SECOND_FAILURE_HOURS = 24;

/** KV counter of consecutive search failures per brand (no D1 column). */
export const APPSTORE_SEARCH_FAIL_KV_PREFIX = "appstore:search_fail:";
/** Refreshed on every failure; outlives any sane check interval. */
const SEARCH_FAIL_COUNTER_TTL_S = 7 * 24 * 3600;

/**
 * Delay after the Nth consecutive failed search: 1st → next run, 2nd → 24h,
 * 3rd+ → the brand's normal check interval (null). A brand that always fails
 * therefore costs one search per interval, not one per run.
 */
export function searchFailureRetryHours(consecutiveFailures: number): number | null {
  if (consecutiveFailures <= 1) return RETRY_AT_NEXT_RUN_HOURS;
  if (consecutiveFailures === 2) return RETRY_AFTER_SECOND_FAILURE_HOURS;
  return null;
}

/**
 * KV counter of consecutive PARTIAL searches per brand (the bare-name term
 * answered, a context term failed) — its own ladder, so a flaky context
 * term never lengthens a real search failure's backoff or the reverse.
 */
export const APPSTORE_PARTIAL_FAIL_KV_PREFIX = "appstore:partial_fail:";

/** Bump a consecutive-failure counter (full failures by default); KV errors count as a first failure. */
async function recordSearchFailure(env: Env, brandId: string, prefix: string = APPSTORE_SEARCH_FAIL_KV_PREFIX): Promise<number> {
  const key = prefix + brandId;
  let previous = 0;
  try {
    previous = Number.parseInt((await env.CACHE.get(key)) ?? "0", 10) || 0;
  } catch {
    // KV read failed — treat as a first failure (retry at next run).
  }
  const n = previous + 1;
  try {
    await env.CACHE.put(key, String(n), { expirationTtl: SEARCH_FAIL_COUNTER_TTL_S });
  } catch {
    // Best-effort: a lost write only shortens the backoff.
  }
  return n;
}

/** Reset a counter after a successful search (delete only when present). */
export async function clearAppStoreSearchFailures(env: Env, brandId: string, prefix: string = APPSTORE_SEARCH_FAIL_KV_PREFIX): Promise<void> {
  const key = prefix + brandId;
  try {
    if ((await env.CACHE.get(key)) !== null) await env.CACHE.delete(key);
  } catch {
    // Best-effort: a stale counter only lengthens the next backoff once.
  }
}

/**
 * The brand was not scanned: leave last_checked alone and set next_check by
 * the consecutive-failure backoff.
 */
async function applySearchFailureBackoff(
  env: Env,
  brandId: string,
  now: string,
): Promise<{ consecutive_failures: number; retry_hours: number | null }> {
  const consecutive = await recordSearchFailure(env, brandId);
  const retryHours = searchFailureRetryHours(consecutive);
  await updateAppStoreSchedule(env, brandId, now, { checked: false, delayHours: retryHours });
  return { consecutive_failures: consecutive, retry_hours: retryHours };
}
/** Keep the first error short enough for agent_outputs.details. */
const FIRST_ERROR_MAX_CHARS = 400;

export type AppStoreMonitorBatchStats = {
  /** Brands whose search succeeded and scan completed. */
  brands_processed: number;
  rows_upserted: number;
  alerts_created: number;
  ai_processed: number;
  ai_upgraded: number;
  /** True when app_store_monitor is not an allowed AI task — no AI review ran. */
  ai_skipped_disabled: boolean;
  searches_attempted: number;
  searches_failed: number;
  /** Search succeeded but processing the brand threw (schedule still advanced). */
  brands_errored: number;
  /** Search answered OK with zero apps. */
  searches_empty: number;
  /** Brands where one term answered and another failed: scanned, but retried at the next run. */
  searches_partial: number;
  /** HIGH/CRITICAL findings not alerted because their brand hit MAX_APPSTORE_ALERTS_PER_BRAND_SCAN. */
  alerts_capped: number;
  /** Findings not alerted because their listing already had an open alert. */
  alerts_deduped: number;
  /** Apps only a context term returned: stored for the v2 shadow only. */
  shadow_only_listings: number;
  search_first_error: string | null;
  /** Failed searches by HTTP status; a non-HTTP failure counts as "no_response". */
  search_failure_status_counts: Record<string, number>;
};

/**
 * One brand's validated search results as posted by the off-platform runner
 * (ids and terms only — never brand data). `search` is the merge of the
 * brand's 1-2 term searches: ok when any term answered (apps de-duplicated by
 * app id), failed only when every term failed.
 */
export interface AppStoreSearchResultInput {
  brand_id: string;
  /** The terms searched, each checked against allowedAppStoreSearchTerms(brand row). */
  terms: string[];
  search: PrefetchedAppStoreSearch;
}

/** A search result paired with its brand row, LOADED FROM D1 by id (never caller-supplied). */
export interface AppStoreIngestItem {
  brand: BrandRow;
  search: PrefetchedAppStoreSearch;
  /** Same-name monitored brands searched through this (primary) row: their schedules advance with it. */
  sibling_ids?: string[];
}

export interface AppStoreBrandOutcome {
  brand_id: string;
  /** scanned / empty = processed; search_failed = not scanned (backoff); error = processing threw;
   *  rejected = no longer monitored / due / name-matching when the agent re-checked it (nothing written). */
  outcome: "scanned" | "empty" | "search_failed" | "error" | "rejected";
  rows_upserted: number;
  alerts_created: number;
  /** search_failed only: consecutive failures so far and the backoff applied (null = normal interval). */
  consecutive_failures?: number;
  retry_hours?: number | null;
  /** rejected only: why. */
  reason?: string;
  /** scanned / empty: one term failed while another answered (retried at the next run). */
  partial_failure?: string;
  /** HIGH/CRITICAL findings over the per-brand alert cap. */
  alerts_capped?: number;
}

/**
 * Due predicate on `bms` (brand_monitor_schedule). Compares the RAW column so
 * idx_brand_monitor_schedule_next_check (monitor_type, next_check) range-
 * seeks. That is only correct because every appstore writer stores next_check
 * in SQLite datetime() format (`YYYY-MM-DD HH:MM:SS`) or NULL — the seed
 * (datetime('now')), updateAppStoreSchedule (datetime(?, '+N hours')) and the
 * manual "scan now" queue (NULL); prod 2026-11-30: all 820 rows in that
 * format. Bind the cut-off through `toSqliteUtc`, never an ISO string (' '
 * sorts before 'T', so an ISO bound would make all of today due).
 */
const APPSTORE_DUE_SQL = `bms.monitor_type = 'appstore'
      AND bms.platform = 'ios'
      AND bms.enabled = 1
      AND (bms.next_check IS NULL OR bms.next_check <= ?)`;

/** ISO timestamp → SQLite datetime() format (`YYYY-MM-DD HH:MM:SS`, UTC). */
export function toSqliteUtc(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid timestamp: ${iso}`);
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Seed schedule rows for monitored brands that lack one (≤200 per call). */
async function seedMissingAppStoreSchedules(env: Env): Promise<void> {
  const needsSeed = await store(env, "core").prepare(`
    SELECT DISTINCT mb.brand_id
    FROM monitored_brands mb
    LEFT JOIN brand_monitor_schedule bms
      ON bms.brand_id = mb.brand_id
     AND bms.monitor_type = 'appstore'
     AND bms.platform = 'ios'
    WHERE bms.id IS NULL
    LIMIT 200
  `).all<{ brand_id: string }>();
  for (const row of needsSeed.results) {
    await ensureAppStoreSchedule(env, row.brand_id);
  }
}

/**
 * Brands due for an app-store search, oldest next_check first (never-checked
 * NULLs first). Seeds missing schedule rows first. Feeds
 * `GET /api/internal/app-store/due`.
 */
export async function selectDueAppStoreBrands(env: Env, nowIso: string, limit: number): Promise<BrandRow[]> {
  await seedMissingAppStoreSchedules(env);
  const capped = Math.max(1, Math.min(APPSTORE_DUE_MAX_LIMIT, Math.floor(limit)));
  const rows = await store(env, "core").prepare(`
    SELECT b.id, b.name, b.canonical_domain AS domain,
           b.aliases, b.brand_keywords, b.official_apps,
           b.sector, b.source, b.tier, b.tranco_rank
    FROM brand_monitor_schedule bms
    INNER JOIN brands b ON b.id = bms.brand_id
    WHERE ${APPSTORE_DUE_SQL}
      AND EXISTS (SELECT 1 FROM monitored_brands mb WHERE mb.brand_id = b.id)
    ORDER BY bms.next_check ASC
    LIMIT ?
  `).bind(toSqliteUtc(nowIso), capped).all<BrandRow>();
  return rows.results;
}

/**
 * True when at least one brand is due right now (read-only: no seeding).
 * An empty heartbeat may only prove the runner healthy when this is false.
 */
export async function anyAppStoreBrandDue(env: Env, nowIso: string): Promise<boolean> {
  const row = await store(env, "core").prepare(`
    SELECT 1 AS due
    FROM brand_monitor_schedule bms
    WHERE ${APPSTORE_DUE_SQL}
      AND EXISTS (SELECT 1 FROM monitored_brands mb WHERE mb.brand_id = bms.brand_id)
    LIMIT 1
  `).bind(toSqliteUtc(nowIso)).first<{ due: number }>();
  return row !== null;
}

/** Max brands per ingest request (keeps the IN list far under D1's 100-bind cap). */
export const APPSTORE_INGEST_MAX_BRANDS = 50;

/** Ids per grouped brand statement (D1 caps a statement at 100 binds). */
const BRAND_ID_CHUNK = 90;

/**
 * Every monitored brand with an ENABLED app-store schedule (~800 rows), read
 * once per call with what same-name grouping needs. Grouping itself happens
 * in JS (groupAppStoreSchedules): SQLite's lower() / trim() are ASCII- and
 * space-only. `groupable` = trusted canonical brand (TRUSTED_BRAND_CANONICAL_SQL)
 * that no org has claimed and that is not watched ONLY because the anonymous
 * public monitor added it: ungroupable when every monitored_brands row for the
 * brand has added_by = 'self_service'; one staff-added (any other added_by)
 * watchlist row wins. The outer EXISTS guarantees at least one row.
 */
export async function loadAppStoreScheduleMembers(env: Env, nowIso: string): Promise<AppStoreScheduleMember[]> {
  const rows = await store(env, "core").prepare(`
    SELECT b.id, b.name, b.tier, b.tranco_rank,
           MAX(CASE WHEN bms.next_check IS NULL OR bms.next_check <= ? THEN 1 ELSE 0 END) AS due,
           MAX(${TRUSTED_BRAND_CANONICAL_SQL}) AS trusted,
           MAX(CASE WHEN EXISTS (SELECT 1 FROM org_brands ob WHERE ob.brand_id = b.id) THEN 1 ELSE 0 END) AS claimed,
           MAX(CASE WHEN NOT EXISTS (SELECT 1 FROM monitored_brands sm
                                     WHERE sm.brand_id = b.id AND COALESCE(sm.added_by, '') <> 'self_service')
                    THEN 1 ELSE 0 END) AS self_service
    FROM brand_monitor_schedule bms
    CROSS JOIN brands b
    WHERE b.id = bms.brand_id
      AND bms.monitor_type = 'appstore' AND bms.platform = 'ios' AND bms.enabled = 1
      AND EXISTS (SELECT 1 FROM monitored_brands mb WHERE mb.brand_id = b.id)
    GROUP BY b.id
  `).bind(toSqliteUtc(nowIso))
    .all<{ id: string; name: string; tier: string | null; tranco_rank: number | null; due: number; trusted: number; claimed: number; self_service: number }>();
  return (rows.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    tier: r.tier ?? null,
    tranco_rank: r.tranco_rank ?? null,
    due: Number(r.due) === 1,
    groupable: Number(r.trusted) === 1 && Number(r.claimed) === 0 && Number(r.self_service) === 0,
  }));
}

async function loadBrandRowsById(env: Env, ids: readonly string[]): Promise<BrandRow[]> {
  const out: BrandRow[] = [];
  for (let i = 0; i < ids.length; i += BRAND_ID_CHUNK) {
    const chunk = ids.slice(i, i + BRAND_ID_CHUNK);
    const rows = await store(env, "core").prepare(`
      SELECT b.id, b.name, b.canonical_domain AS domain,
             b.aliases, b.brand_keywords, b.official_apps,
             b.sector, b.source, b.tier, b.tranco_rank
      FROM brands b
      WHERE b.id IN (${chunk.map(() => "?").join(", ")})
    `).bind(...chunk).all<BrandRow>();
    out.push(...(rows.results ?? []));
  }
  return out;
}

/**
 * The search terms of each brand row (appStoreSearchTerms on its v2 profile:
 * genericness needs the batch's listing evidence). Shared by the due
 * endpoint and the ingest check, so both derive the same set.
 */
export async function loadAppStoreSearchTerms(env: Env, brands: readonly BrandRow[], nowIso: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (brands.length === 0) return out;
  const batch = await loadAppStoreV2BatchContext(
    store(env, "core"),
    new Map(brands.map((b) => [b.id, toAppStoreBrandV2({ ...b, canonical_domain: b.domain })])),
    [],
    Date.parse(nowIso),
  );
  for (const b of brands) {
    const prepared = batch.prepared.get(b.id);
    out.set(b.id, prepared ? appStoreSearchTerms(prepared) : [b.name]);
  }
  return out;
}

/** One due search for the runner: the group's primary row, its 1-2 terms, its same-name siblings. */
export interface DueAppStoreSearch {
  brand: BrandRow;
  terms: string[];
  sibling_ids: string[];
}

/**
 * The due searches for one runner call, oldest next_check first. `limit`
 * counts SEARCHES (a generic brand gets 2: its bare name and one context
 * term), so the daily budget (~1,000 searches) holds whatever the term mix.
 * Same-name trusted, unclaimed brands are one search on the group's primary
 * row (customer > monitored > best Tranco rank); every other row is searched
 * on its own.
 */
export async function selectDueAppStoreSearches(env: Env, nowIso: string, limit: number): Promise<DueAppStoreSearch[]> {
  const budget = Math.max(1, Math.min(APPSTORE_DUE_MAX_LIMIT, Math.floor(limit)));
  // Read more due rows than the search budget: a 2-term brand that no longer
  // fits, or a same-name sibling folded into its group, must not leave the
  // budget unspent.
  const due = await selectDueAppStoreBrands(env, nowIso, Math.min(APPSTORE_DUE_MAX_LIMIT, budget * MAX_APPSTORE_SEARCH_TERMS));
  if (due.length === 0) return [];
  const groups = groupAppStoreSchedules(await loadAppStoreScheduleMembers(env, nowIso));

  // One entry per group, in due order, on the group's primary row.
  const byId = new Map(due.map((b) => [b.id, b]));
  const picked: Array<{ primaryId: string; siblings: string[] }> = [];
  const seen = new Set<string>();
  for (const b of due) {
    const group = groups.get(b.id) ?? [{ id: b.id, name: b.name, tier: b.tier ?? null, tranco_rank: b.tranco_rank ?? null, due: true, groupable: false }];
    const primary = primaryBrandOf(group);
    if (seen.has(primary.id)) continue;
    seen.add(primary.id);
    picked.push({ primaryId: primary.id, siblings: group.filter((m) => m.id !== primary.id).map((m) => m.id) });
  }
  const missing = picked.map((p) => p.primaryId).filter((id) => !byId.has(id));
  for (const row of await loadBrandRowsById(env, missing)) byId.set(row.id, row);

  const primaries = picked.map((p) => byId.get(p.primaryId)).filter((b): b is BrandRow => b !== undefined);
  const termsById = await loadAppStoreSearchTerms(env, primaries, nowIso);

  const out: DueAppStoreSearch[] = [];
  let searches = 0;
  for (const p of picked) {
    const brand = byId.get(p.primaryId);
    const terms = termsById.get(p.primaryId);
    if (!brand || !terms) continue;
    if (searches + terms.length > budget) continue; // a 2-term brand that no longer fits; a 1-term one may
    searches += terms.length;
    out.push({ brand, terms, sibling_ids: p.siblings });
  }
  return out;
}

/** A brand an ingest may write for, its allowed terms, and the same-name siblings whose schedules move with it. */
export type IngestableAppStoreBrand = BrandRow & { sibling_ids: string[]; allowed_terms: string[] };

/**
 * Which of `brandIds` an ingest may write for, and why the rest may not.
 * Candidates come from the ENABLED app-store schedules only (as for /due):
 * a brand without one is never written for. Ingestable = monitored, a member
 * of its group, the group's primary, and the group due (the row or a
 * sibling; a row with no group falls back to its own schedule). Caller
 * enforces ≤ APPSTORE_INGEST_MAX_BRANDS.
 */
export async function resolveIngestableAppStoreBrands(
  env: Env,
  brandIds: string[],
  nowIso: string,
): Promise<{ brands: IngestableAppStoreBrand[]; rejected: Map<string, string> }> {
  const rejected = new Map<string, string>();
  if (brandIds.length === 0) return { brands: [], rejected };
  if (brandIds.length > APPSTORE_INGEST_MAX_BRANDS) {
    throw new Error(`at most ${APPSTORE_INGEST_MAX_BRANDS} brands per ingest`);
  }
  const members = await loadAppStoreScheduleMembers(env, nowIso);
  const memberById = new Map(members.map((m) => [m.id, m]));
  const groups = groupAppStoreSchedules(members);

  const candidates: Array<{ id: string; siblings: string[] }> = [];
  for (const id of [...new Set(brandIds)]) {
    const self = memberById.get(id);
    if (!self) {
      rejected.set(id, "unknown, not monitored, or not due");
      continue;
    }
    const group = groups.get(id) ?? [self];
    if (!group.some((m) => m.id === id) || !group.some((m) => m.due)) {
      rejected.set(id, "unknown, not monitored, or not due");
      continue;
    }
    if (primaryBrandOf(group).id !== id) {
      rejected.set(id, "not the primary brand of its name group");
      continue;
    }
    candidates.push({ id, siblings: group.filter((m) => m.id !== id).map((m) => m.id) });
  }
  const rows = await loadBrandRowsById(env, candidates.map((c) => c.id));
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const termsById = await loadAppStoreSearchTerms(env, rows, nowIso);
  const brands: IngestableAppStoreBrand[] = [];
  for (const c of candidates) {
    const row = rowById.get(c.id);
    if (!row) {
      rejected.set(c.id, "unknown, not monitored, or not due");
      continue;
    }
    brands.push({ ...row, sibling_ids: c.siblings, allowed_terms: termsById.get(c.id) ?? [row.name] });
  }
  return { brands, rejected };
}

/** The ingestable subset of `brandIds` (see resolveIngestableAppStoreBrands). */
export async function loadIngestableAppStoreBrands(
  env: Env,
  brandIds: string[],
  nowIso: string,
): Promise<IngestableAppStoreBrand[]> {
  return (await resolveIngestableAppStoreBrands(env, brandIds, nowIso)).brands;
}

/**
 * Why an ingest result may not be written for this brand, or null when every
 * posted term is one /due derives for it AND the bare name is among them:
 * live v1 classifies only the bare-name search's apps, so a post without it
 * would advance the schedule with v1 having seen nothing.
 */
export function appStoreIngestTermRejection(brand: IngestableAppStoreBrand, terms: readonly string[]): string | null {
  const allowed = new Set(brand.allowed_terms);
  if (terms.length === 0 || !terms.every((t) => allowed.has(t))) return "term is not one the server derived for this brand";
  if (!terms.includes(brand.name)) return "the bare brand-name search is missing";
  return null;
}

/**
 * Move the schedules of a primary's same-name siblings with it (they were
 * searched through the primary). Best-effort: a failed write only leaves a
 * sibling due, and the next due call folds it into its group again.
 */
async function syncSiblingSchedules(
  env: Env,
  siblingIds: readonly string[],
  now: string,
  opts: { checked: boolean; delayHours?: number | null },
): Promise<void> {
  for (const id of siblingIds) {
    try {
      await updateAppStoreSchedule(env, id, now, opts);
    } catch (err) {
      logger.warn("app_store_monitor_sibling_schedule_write_error", {
        brand_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Apply one runner batch: classify / upsert / alert per brand, advance or
 * back off each schedule, then drain the AI review queue. Runs inside the
 * app_store_monitor agent (`POST /api/internal/app-store/ingest`).
 */
export async function ingestAppStoreSearchResults(
  env: Env,
  items: AppStoreIngestItem[],
  opts: { runId?: string | null; nowIso?: string } = {},
): Promise<{ stats: AppStoreMonitorBatchStats; outcomes: AppStoreBrandOutcome[] }> {
  const now = opts.nowIso ?? new Date().toISOString();
  const stats: AppStoreMonitorBatchStats = {
    brands_processed: 0, rows_upserted: 0, alerts_created: 0,
    ai_processed: 0, ai_upgraded: 0, ai_skipped_disabled: false,
    searches_attempted: 0, searches_failed: 0, brands_errored: 0, searches_empty: 0,
    searches_partial: 0, alerts_capped: 0, alerts_deduped: 0, shadow_only_listings: 0,
    search_first_error: null, search_failure_status_counts: {},
  };
  const outcomes: AppStoreBrandOutcome[] = [];

  for (const { brand, search: posted, sibling_ids: siblings = [] } of items) {
    stats.searches_attempted++;
    // The bare-name term is the v1 search: if IT failed, the brand was not
    // searched for v1, whatever a context term returned — a search failure
    // (nothing written, checked:false, the full-failure ladder).
    const bareFailure = posted.status === "ok"
      ? (posted.failed_terms ?? []).find((f) => f.term === brand.name) ?? null
      : null;
    const prefetched: PrefetchedAppStoreSearch = bareFailure
      ? { status: "failed", error: bareFailure.error, http_status: bareFailure.http_status }
      : posted;

    let scan: AppStoreBrandScan;
    try {
      scan = await scanAppStoreForBrand(env, brand, prefetched, { triggeredBy: "ingest" });
    } catch (err) {
      // The search succeeded but processing threw (upsert / alert / score).
      logger.error("app_store_monitor_batch_brand_error", {
        brand_id: brand.id,
        brand_name: brand.name,
        error: err instanceof Error ? err.message : String(err),
      });
      // Still advance the schedule so one broken brand doesn't block the queue.
      await updateAppStoreSchedule(env, brand.id, now, { checked: true }).catch(() => {});
      await syncSiblingSchedules(env, siblings, now, { checked: true });
      stats.brands_errored++;
      outcomes.push({ brand_id: brand.id, outcome: "error", rows_upserted: 0, alerts_created: 0 });
      continue;
    }

    const { results, search } = scan;
    if (search.status === "failed") {
      stats.searches_failed++;
      if (stats.search_first_error === null) {
        stats.search_first_error = (search.error ?? "unknown error").slice(0, FIRST_ERROR_MAX_CHARS);
      }
      const key = search.http_status != null ? String(search.http_status) : "no_response";
      stats.search_failure_status_counts[key] = (stats.search_failure_status_counts[key] ?? 0) + 1;

      // Not scanned: back off by consecutive failures, never the full
      // advance with last_checked stamped. If this write fails the row
      // just stays due.
      const outcome: AppStoreBrandOutcome = {
        brand_id: brand.id, outcome: "search_failed", rows_upserted: 0, alerts_created: 0,
      };
      try {
        const backoff = await applySearchFailureBackoff(env, brand.id, now);
        outcome.consecutive_failures = backoff.consecutive_failures;
        outcome.retry_hours = backoff.retry_hours;
        await syncSiblingSchedules(env, siblings, now, { checked: false, delayHours: backoff.retry_hours });
      } catch (err) {
        logger.warn("app_store_monitor_backoff_write_error", {
          brand_id: brand.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      outcomes.push(outcome);
      continue;
    }

    const alerts = results.filter((r) => r.alert_id !== null).length;
    if (search.status === "empty") stats.searches_empty++;
    stats.rows_upserted += results.length;
    stats.alerts_created += alerts;
    stats.alerts_capped += scan.alerts_capped ?? 0;
    stats.alerts_deduped += scan.alerts_deduped ?? 0;
    stats.shadow_only_listings += scan.shadow_only ?? 0;
    stats.brands_processed++;
    // The bare name answered but a context term failed: the listings found
    // are written and the v1 search succeeded (its failure counter clears),
    // but the brand was only partly searched. A partial search has its own
    // ladder (next run → 24h → the normal interval) so a context term that
    // always fails cannot rescan the brand every run; a full success clears it.
    const partial = prefetched.status === "ok" ? prefetched.partial_failure ?? null : null;
    let retryHours: number | null = null;
    await clearAppStoreSearchFailures(env, brand.id);
    if (partial) {
      stats.searches_partial++;
      if (stats.search_first_error === null) stats.search_first_error = partial.error.slice(0, FIRST_ERROR_MAX_CHARS);
      retryHours = searchFailureRetryHours(await recordSearchFailure(env, brand.id, APPSTORE_PARTIAL_FAIL_KV_PREFIX));
    } else {
      await clearAppStoreSearchFailures(env, brand.id, APPSTORE_PARTIAL_FAIL_KV_PREFIX);
    }
    outcomes.push({
      brand_id: brand.id,
      outcome: search.status === "empty" ? "empty" : "scanned",
      rows_upserted: results.length,
      alerts_created: alerts,
      ...(partial ? { partial_failure: partial.error, retry_hours: retryHours } : {}),
      ...(scan.alerts_capped ? { alerts_capped: scan.alerts_capped } : {}),
    });
    const scheduleOpts = { checked: true, delayHours: retryHours };
    await syncSiblingSchedules(env, siblings, now, scheduleOpts);
    try {
      await updateAppStoreSchedule(env, brand.id, now, scheduleOpts);
    } catch (err) {
      logger.error("app_store_monitor_schedule_write_error", {
        brand_id: brand.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Drain AI queue after the deterministic scan — gated by the AI task
  // allowlist and the cost guard.
  const ai = await runAppStoreAIAssessmentBatch(env, { limit: 15, runId: opts.runId ?? null });
  stats.ai_processed = ai.processed;
  stats.ai_upgraded = ai.upgraded;
  stats.ai_skipped_disabled = ai.skipped_disabled;

  logger.info("app_store_monitor_ingest_complete", { ...stats });

  return { stats, outcomes };
}

// ─── Ingest health (Worker cron) ────────────────────────────────

/** ISO time of the last ingest that scanned ≥1 brand (or found none due). */
export const APPSTORE_LAST_INGEST_KV_KEY = "appstore:last_ingest_success_at";
/** The runner searches every 6h; two missed runs plus slack = stale. */
export const APPSTORE_INGEST_STALE_HOURS = 13;
const LAST_INGEST_TTL_S = 14 * 24 * 3600;

export async function recordAppStoreIngestSuccess(env: Env, atIso: string): Promise<void> {
  try {
    await env.CACHE.put(APPSTORE_LAST_INGEST_KV_KEY, atIso, { expirationTtl: LAST_INGEST_TTL_S });
  } catch (err) {
    logger.warn("app_store_ingest_marker_write_error", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export type AppStoreHealthStats = {
  last_ingest_at: string | null;
  hours_since_last_ingest: number | null;
  /** No successful ingest within APPSTORE_INGEST_STALE_HOURS (or the marker was unreadable). */
  stale: boolean;
  stale_reason: string | null;
  ai_processed: number;
  ai_upgraded: number;
  ai_skipped_disabled: boolean;
};

/**
 * The Worker cron's job now that search runs off-platform: no iTunes calls,
 * just check that the runner's ingests are landing, then drain the AI queue.
 */
export async function runAppStoreHealthCheck(
  env: Env,
  opts: { nowMs?: number; runId?: string | null } = {},
): Promise<AppStoreHealthStats> {
  const nowMs = opts.nowMs ?? Date.now();
  let lastIngestAt: string | null = null;
  let markerError: string | null = null;
  try {
    lastIngestAt = await env.CACHE.get(APPSTORE_LAST_INGEST_KV_KEY);
  } catch (err) {
    markerError = err instanceof Error ? err.message : String(err);
  }

  const parsed = lastIngestAt ? Date.parse(lastIngestAt) : Number.NaN;
  const hoursSince = Number.isFinite(parsed) ? Math.round(((nowMs - parsed) / 3_600_000) * 10) / 10 : null;

  let staleReason: string | null = null;
  if (markerError !== null) {
    staleReason = `ingest marker unreadable (${markerError.slice(0, 200)})`;
  } else if (hoursSince === null) {
    staleReason = `no successful off-platform app-store search ingest recorded (expected every 6h from the app-store-search GitHub workflow)`;
  } else if (hoursSince > APPSTORE_INGEST_STALE_HOURS) {
    staleReason = `no successful off-platform app-store search ingest in the last ${APPSTORE_INGEST_STALE_HOURS}h (last ${lastIngestAt}, ${hoursSince}h ago)`;
  }

  const ai = await runAppStoreAIAssessmentBatch(env, { limit: 15, runId: opts.runId ?? null });

  const stats: AppStoreHealthStats = {
    last_ingest_at: lastIngestAt,
    hours_since_last_ingest: hoursSince,
    stale: staleReason !== null,
    stale_reason: staleReason,
    ai_processed: ai.processed,
    ai_upgraded: ai.upgraded,
    ai_skipped_disabled: ai.skipped_disabled,
  };
  logger.info("app_store_monitor_health_check", { ...stats });
  return stats;
}
