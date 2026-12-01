/**
 * Brand scoring — Health (defensive posture) + Exposure (offensive pressure)
 *
 * Per the v3 architecture decision (.claude/plans/v3.md §9.6 + research
 * synthesis), brand scoring splits into TWO orthogonal dimensions:
 *
 *   brand_health_score   — 0-100, higher = better defensive posture
 *                          (email auth, official social/app presence,
 *                          monitoring engagement)
 *   brand_exposure_score — 0-100, higher = worse offensive pressure
 *                          (active threats, impersonations, dark web,
 *                          lookalikes, open takedowns)
 *
 * No major DRP vendor publishes this two-axis decomposition (per the
 * Phase 2 research). It's a Averrow differentiator. The legacy single
 * `exposure_score` column (mixing defense + offense) is kept in sync
 * for backward-compatible read paths until callers migrate over.
 *
 * Per-brand recompute: `computeBrandExposureScore(env, brandId)` —
 * unchanged signature; existing 5 callers (analyst, brands handler,
 * dark-web/social/app-store scanners) trigger this on signal changes.
 *
 * Daily batch: `computeBrandScoresBatch(env)` — the monitored +
 * customer tier brands, 4 at a time, with a batch-wide D1-overload pause.
 * Writes columns + a brand_score_snapshots row per brand per day.
 * Run tracking: handlers/brandScores.ts (agent_id 'brand_scores').
 */

import type { Env } from "../types";
import { countExposureLookalikes } from "./lookalike-exposure";
import { isD1OverloadError } from "./d1-retry";
import { MONITORED_BRAND_PREDICATE_SQL } from "./monitored-brands";

const WEIGHTS = {
  threat_activity: 0.24,       // active threats targeting this brand
  email_security: 0.16,        // SPF/DKIM/DMARC posture
  social_risk: 0.20,           // social impersonation risk
  domain_risk: 0.12,           // lookalike domains
  campaign_association: 0.08,  // linked to active campaigns
  app_store_risk: 0.10,        // mobile-app impersonation (iOS; Google Play later)
  dark_web_risk: 0.10,         // paste-archive mentions (Telegram / Flare later)
};

export interface BrandExposureResult {
  exposure_score: number;
  social_risk_score: number;
  domain_risk_score: number;
  threat_score: number;
  email_score: number;
  campaign_score: number;
  app_store_score: number;
  dark_web_score: number;
  brand_health_score?: number;     // v3: defense-only score
  brand_exposure_score?: number;   // v3: offense-only score
  brand_health_grade?: string;     // v3: A+..F derived from brand_health_score
}

export async function computeBrandExposureScore(
  env: Env,
  brandId: string,
): Promise<BrandExposureResult> {
  // 1. Threat activity score (0-100, higher = more threats = worse)
  const threatCount = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM threats WHERE target_brand_id = ? AND status = 'active'"
  ).bind(brandId).first<{ n: number }>();
  const threatScore = Math.min(100, (threatCount?.n || 0) * 5); // 20+ threats = max

  // 2. Email security score (invert grade: A=0, F=100)
  const emailGrade = await env.DB.prepare(`
    SELECT email_security_grade FROM brands WHERE id = ?
  `).bind(brandId).first<{ email_security_grade: string | null }>();

  const gradeScores: Record<string, number> = {
    'A+': 0, 'A': 10, 'A-': 15, 'B+': 20, 'B': 30, 'B-': 35,
    'C+': 40, 'C': 50, 'C-': 55, 'D+': 60, 'D': 75, 'D-': 80, 'F': 100,
  };
  const emailScore = gradeScores[emailGrade?.email_security_grade || ''] ?? 50;

  // 3. Social risk score (0-100)
  const socialProfiles = await env.DB.prepare(`
    SELECT
      SUM(CASE WHEN classification = 'impersonation' AND status = 'active' THEN 1 ELSE 0 END) AS impersonations,
      SUM(CASE WHEN classification = 'suspicious' AND status = 'active' THEN 1 ELSE 0 END) AS suspicious
    FROM social_profiles WHERE brand_id = ?
  `).bind(brandId).first<{ impersonations: number; suspicious: number }>();
  const socialScore = Math.min(100,
    (socialProfiles?.impersonations || 0) * 25 +
    (socialProfiles?.suspicious || 0) * 10
  );

  // 4. Domain risk — registered, live look-alikes (monitoring /
  //    confirmed_threat). See lib/lookalike-exposure.ts (G25).
  const lookalikeCount = await countExposureLookalikes(env.DB, brandId);
  const domainScore = Math.min(100, lookalikeCount * 5);

  // 5. Campaign association
  const campaigns = await env.DB.prepare(
    "SELECT COUNT(DISTINCT t.campaign_id) AS n FROM threats t WHERE t.target_brand_id = ? AND t.campaign_id IS NOT NULL AND t.status = 'active'"
  ).bind(brandId).first<{ n: number }>();
  const campaignScore = Math.min(100, (campaigns?.n || 0) * 20);

  // 6. App-store risk — mobile-app impersonations (iOS; Play later).
  //    Single query; table may have no rows for new brands.
  const appStoreCounts = await env.DB.prepare(`
    SELECT
      SUM(CASE WHEN classification = 'impersonation' AND status = 'active' THEN 1 ELSE 0 END) AS impersonations,
      SUM(CASE WHEN classification = 'suspicious'   AND status = 'active' THEN 1 ELSE 0 END) AS suspicious
    FROM app_store_listings WHERE brand_id = ?
  `).bind(brandId).first<{ impersonations: number; suspicious: number }>();
  const appStoreScore = Math.min(100,
    (appStoreCounts?.impersonations || 0) * 25 +
    (appStoreCounts?.suspicious || 0) * 10
  );

  // 7. Dark-web risk — paste-archive mentions (Telegram / Flare later).
  //    Confirmed weighs heavier than suspicious; severity already filters the
  //    feed before rows land here, so we don't double-weight by severity.
  const darkWebCounts = await env.DB.prepare(`
    SELECT
      SUM(CASE WHEN classification = 'confirmed'  AND status = 'active' THEN 1 ELSE 0 END) AS confirmed,
      SUM(CASE WHEN classification = 'suspicious' AND status = 'active' THEN 1 ELSE 0 END) AS suspicious
    FROM dark_web_mentions WHERE brand_id = ?
  `).bind(brandId).first<{ confirmed: number; suspicious: number }>();
  const darkWebScore = Math.min(100,
    (darkWebCounts?.confirmed || 0) * 20 +
    (darkWebCounts?.suspicious || 0) * 5
  );

  // Weighted composite (legacy — mixes defense + offense)
  const composite = Math.round(
    threatScore * WEIGHTS.threat_activity +
    emailScore * WEIGHTS.email_security +
    socialScore * WEIGHTS.social_risk +
    domainScore * WEIGHTS.domain_risk +
    campaignScore * WEIGHTS.campaign_association +
    appStoreScore * WEIGHTS.app_store_risk +
    darkWebScore * WEIGHTS.dark_web_risk
  );

  // ─── v3 split: Brand Health (defense) vs Brand Exposure (offense) ───
  //
  // Brand Health = inverted email score (defense is GOOD when email
  // posture is GOOD — emailScore in this function uses a 0=A+ to
  // 100=F scale, so we invert) plus a small monitoring-engagement
  // bonus when the brand is being actively scanned.
  const brandRow = await env.DB.prepare(`
    SELECT monitoring_status, official_handles, official_apps
    FROM brands WHERE id = ?
  `).bind(brandId).first<{
    monitoring_status: string | null;
    official_handles: string | null;
    official_apps: string | null;
  }>();

  const officialSocialCount = countJsonEntries(brandRow?.official_handles);
  const officialAppCount    = countJsonEntries(brandRow?.official_apps);

  const healthFromEmail = 100 - emailScore;                                    // higher = better
  const healthFromSocials = Math.min(20, officialSocialCount * 5);             // 0-20
  const healthFromApps    = Math.min(10, officialAppCount * 5);                // 0-10
  const healthFromActive  = brandRow?.monitoring_status === 'active' ? 10 : 0; // 0-10

  // Re-weight email contribution to 60 max so socials/apps/active can
  // top up to 100 (60 + 20 + 10 + 10 = 100). Linear remap from 0-100 → 0-60.
  const emailContribution = Math.round((healthFromEmail / 100) * 60);
  const brandHealthScore  = Math.min(100,
    emailContribution + healthFromSocials + healthFromApps + healthFromActive,
  );
  const brandHealthGrade  = scoreToGrade(brandHealthScore);

  // Brand Exposure = the offense-only weighted composite (re-normalized
  // to drop the email_security weight since that belongs to Health now).
  const offenseDenom =
    WEIGHTS.threat_activity +
    WEIGHTS.social_risk +
    WEIGHTS.domain_risk +
    WEIGHTS.campaign_association +
    WEIGHTS.app_store_risk +
    WEIGHTS.dark_web_risk;
  const brandExposureScore = Math.round((
    threatScore   * WEIGHTS.threat_activity +
    socialScore   * WEIGHTS.social_risk +
    domainScore   * WEIGHTS.domain_risk +
    campaignScore * WEIGHTS.campaign_association +
    appStoreScore * WEIGHTS.app_store_risk +
    darkWebScore  * WEIGHTS.dark_web_risk
  ) / offenseDenom);

  // Single UPDATE that writes both legacy + v3 columns. Existing callers
  // reading exposure_score keep working; new callers (BrandDetail v3 Risk
  // tab in PR8) read brand_health_score + brand_exposure_score.
  await env.DB.prepare(`
    UPDATE brands SET
      exposure_score = ?,
      social_risk_score = ?,
      domain_risk_score = ?,
      brand_health_score = ?,
      brand_exposure_score = ?,
      brand_health_grade = ?,
      brand_health_updated_at = datetime('now'),
      brand_exposure_updated_at = datetime('now')
    WHERE id = ?
  `).bind(
    composite, socialScore, domainScore,
    brandHealthScore, brandExposureScore, brandHealthGrade,
    brandId,
  ).run();

  return {
    exposure_score: composite,
    social_risk_score: socialScore,
    domain_risk_score: domainScore,
    threat_score: threatScore,
    email_score: emailScore,
    campaign_score: campaignScore,
    app_store_score: appStoreScore,
    dark_web_score: darkWebScore,
    brand_health_score: brandHealthScore,
    brand_exposure_score: brandExposureScore,
    brand_health_grade: brandHealthGrade,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────

function scoreToGrade(score: number): string {
  if (score >= 95) return 'A+';
  if (score >= 90) return 'A';
  if (score >= 85) return 'A-';
  if (score >= 80) return 'B+';
  if (score >= 75) return 'B';
  if (score >= 70) return 'B-';
  if (score >= 60) return 'C';
  if (score >= 50) return 'D';
  return 'F';
}

// official_handles is stored as JSON object {"twitter":"@x","linkedin":"y"};
// official_apps is stored as JSON array. Count matches either shape.
function countJsonEntries(json: string | null | undefined): number {
  if (!json) return 0;
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.length;
    if (typeof parsed === 'object' && parsed !== null) return Object.keys(parsed).length;
    return 0;
  } catch {
    return 0;
  }
}

// ─── Daily batch + snapshot ────────────────────────────────────────
//
// Recomputes scores for the MONITORED brand set (tier monitored +
// customer, ~1,867 brands) and writes a row per brand per day to
// brand_score_snapshots. The Risk tab + Intel tab + "improving brands"
// mover list all read this table. Tracked-tier (catalog) brands are
// scored on demand by the per-brand recompute callers above.
//
// History: PR-T scored the whole catalog (~140K brands) in concurrent
// waves of 20 for up to 12 minutes. Prod 2026-11-30/12-01: one run sent
// ~182K queries, drew 3,660 of the core DB's 4,380 overload rejections
// in 24h, kept D1 in its 10-second overload window for minutes (the
// 00:10 strategist run failed "D1 DB is overloaded" 6 of 8 midnights),
// and still scored only ~5K brands — 718 monitored and 1 customer brand
// never got a score. Owner decision 2026-12-01:
//   1. scope = MONITORED_BRAND_PREDICATE_SQL (lib/monitored-brands.ts),
//      customer brands first, then by last SNAPSHOT day (never
//      snapshotted first), then id. Not `brand_health_updated_at`: the
//      per-brand recompute callers (analyst hourly, the scanners, the
//      brand page) stamp it without writing a snapshot, so ordering by it
//      put the most active brands last on a budget-hit day;
//   2. concurrency 20 → 4;
//   3. a D1 overload rejection pauses the WHOLE batch once past D1's
//      10-second window (BRAND_SCORES_OVERLOAD_PAUSE_MS), then retries only
//      the overloaded brands of that wave, at most
//      BRAND_SCORES_OVERLOAD_RETRIES times each. No pause or retry starts
//      past the wall-clock budget;
//   4. run tracking lives in handlers/brandScores.ts (agent_id
//      'brand_scores').
//
// When the budget is hit the loop exits cleanly and reports
// `budget_hit: true`. The brands it did not reach keep an older (or no)
// snapshot day, so they sort ahead of every brand this run scored and the
// next run starts with them (customer brands always first).

export const BRAND_SCORES_CONCURRENCY = 4;

/**
 * Wall-clock budget for starting a wave, a pause or a retry, from batch
 * start. 10 min leaves the 15-min scheduled invocation room for the run
 * finalize + event (≤ ~45 s with overload backoff) and the BIMI logo
 * refresh (90 s budget) that follows in the same cron branch.
 */
export const BRAND_SCORES_BUDGET_MS = 10 * 60_000;

/**
 * Batch-wide pause after a wave saw a D1 overload rejection: past the
 * rolling 10-second window D1 rejects every statement in, plus margin
 * (same value as the diagnostics overload retrier).
 */
export const BRAND_SCORES_OVERLOAD_PAUSE_MS = 10_500;

/** Retries per overloaded brand (each after one shared pause). */
export const BRAND_SCORES_OVERLOAD_RETRIES = 2;

/**
 * Target list: monitored + customer tier, trash bin excluded, customer
 * brands first so the budget can never starve them, then by the brand's
 * last snapshot day (NULL = never snapshotted, first), then id.
 * `last_day` is one PK-prefix seek per brand on brand_score_snapshots
 * (brand_id, snapshot_day). Bind 1 = a YYYY-MM-DD day to skip brands that
 * already have a snapshot for it, or NULL to score every target.
 * Exported for tests.
 */
export const BRAND_SCORES_TARGETS_SQL = `
  SELECT id FROM (
    SELECT b.id AS id,
           b.tier AS tier,
           (SELECT MAX(s.snapshot_day) FROM brand_score_snapshots s WHERE s.brand_id = b.id) AS last_day
    FROM brands b
    WHERE ${MONITORED_BRAND_PREDICATE_SQL}
      AND COALESCE(b.monitoring_status, '') NOT IN ('deleted', 'merged')
  )
  WHERE ?1 IS NULL OR last_day IS NULL OR last_day < ?1
  ORDER BY CASE WHEN tier = 'customer' THEN 0 ELSE 1 END,
           last_day ASC,
           id ASC`;

export interface BatchScoreSummary {
  scanned: number;
  scored: number;
  skipped: number;
  /** Brands whose scoring ultimately failed (any error, overload included). */
  errors: number;
  /** D1 overload rejections seen, retried ones included. */
  overloads: number;
  duration_ms: number;
  budget_hit: boolean;
}

export interface BrandScoresBatchOptions {
  /** Override BRAND_SCORES_BUDGET_MS (tests). */
  budgetMs?: number;
  /** Override BRAND_SCORES_CONCURRENCY (tests). */
  concurrency?: number;
  /** Override BRAND_SCORES_OVERLOAD_PAUSE_MS (tests). */
  overloadPauseMs?: number;
  /**
   * Skip brands that already have today's snapshot (the cron, so a re-run
   * the same day is near-free). The manual recompute leaves it off so a
   * weight change can be re-applied to every brand.
   */
  skipScoredToday?: boolean;
  /** Clock (tests). */
  now?: () => number;
  /** Sleep used for the overload pause (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Progress callback after each wave (run heartbeat). */
  onProgress?: (scored: number) => Promise<void>;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Attempt = "ok" | "overload" | "error";

export async function computeBrandScoresBatch(
  env: Env,
  opts: BrandScoresBatchOptions = {},
): Promise<BatchScoreSummary> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const start = now();
  const deadline = start + (opts.budgetMs ?? BRAND_SCORES_BUDGET_MS);
  const concurrency = Math.max(1, opts.concurrency ?? BRAND_SCORES_CONCURRENCY);
  const pauseMs = opts.overloadPauseMs ?? BRAND_SCORES_OVERLOAD_PAUSE_MS;
  const db = env.DB;
  const today = new Date().toISOString().slice(0, 10);
  const summary: BatchScoreSummary = {
    scanned: 0, scored: 0, skipped: 0, errors: 0, overloads: 0,
    duration_ms: 0, budget_hit: false,
  };

  /** One batch-wide pause past the overload window; false = it would end past the budget. */
  const pause = async (): Promise<boolean> => {
    if (now() + pauseMs > deadline) return false;
    await sleep(pauseMs);
    return true;
  };

  // Target read: same shared pause on overload, same per-statement bound.
  let targets: { id: string }[] | null = null;
  for (let attempt = 0; targets === null; attempt++) {
    try {
      const r = await db.prepare(BRAND_SCORES_TARGETS_SQL)
        .bind(opts.skipScoredToday ? today : null)
        .all<{ id: string }>();
      targets = r.results;
    } catch (err) {
      if (!isD1OverloadError(errText(err))) throw err;
      summary.overloads++;
      if (attempt >= BRAND_SCORES_OVERLOAD_RETRIES || !(await pause())) throw err;
    }
  }
  summary.scanned = targets.length;

  const scoreOne = async (id: string): Promise<void> => {
    const result = await computeBrandExposureScore(env, id);

    // Snapshot — single UPSERT per brand per day. Inputs JSON
    // captures the breakdown so weight tuning is replayable.
    await db.prepare(`
      INSERT INTO brand_score_snapshots
        (brand_id, snapshot_day, brand_health_score, brand_exposure_score, brand_health_grade,
         health_inputs_json, exposure_inputs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(brand_id, snapshot_day) DO UPDATE SET
        brand_health_score = excluded.brand_health_score,
        brand_exposure_score = excluded.brand_exposure_score,
        brand_health_grade = excluded.brand_health_grade,
        health_inputs_json = excluded.health_inputs_json,
        exposure_inputs_json = excluded.exposure_inputs_json
      WHERE brand_score_snapshots.brand_health_score   IS NOT excluded.brand_health_score
         OR brand_score_snapshots.brand_exposure_score IS NOT excluded.brand_exposure_score
         OR brand_score_snapshots.brand_health_grade   IS NOT excluded.brand_health_grade
         OR brand_score_snapshots.health_inputs_json   IS NOT excluded.health_inputs_json
         OR brand_score_snapshots.exposure_inputs_json IS NOT excluded.exposure_inputs_json
    `).bind(
      id, today,
      result.brand_health_score ?? null,
      result.brand_exposure_score ?? null,
      result.brand_health_grade ?? null,
      JSON.stringify({
        email: result.email_score,
      }),
      JSON.stringify({
        threats:    result.threat_score,
        social:     result.social_risk_score,
        domain:     result.domain_risk_score,
        campaigns:  result.campaign_score,
        app_store:  result.app_store_score,
        dark_web:   result.dark_web_score,
      }),
    ).run();
  };

  // Every statement in scoreOne is safe to re-run (reads, an idempotent
  // UPDATE of the brand's score columns, an ON CONFLICT upsert), so an
  // overloaded brand is retried as a unit.
  const attemptOne = async (id: string): Promise<Attempt> => {
    try {
      await scoreOne(id);
      return "ok";
    } catch (err) {
      return isD1OverloadError(errText(err)) ? "overload" : "error";
    }
  };

  // Counters are race-free: JS is single-threaded between awaits.
  outer: for (let i = 0; i < targets.length; i += concurrency) {
    if (now() >= deadline) {
      summary.budget_hit = true;
      break;
    }
    let pending = targets.slice(i, i + concurrency).map((t) => t.id);
    for (let attempt = 0; pending.length > 0; attempt++) {
      const outcomes = await Promise.all(pending.map((id) => attemptOne(id)));
      const overloaded: string[] = [];
      outcomes.forEach((o, k) => {
        if (o === "ok") summary.scored++;
        else if (o === "error") summary.errors++;
        else overloaded.push(pending[k]!);
      });
      if (overloaded.length === 0) break;
      summary.overloads += overloaded.length;
      const outOfRetries = attempt >= BRAND_SCORES_OVERLOAD_RETRIES;
      if (outOfRetries) summary.errors += overloaded.length;
      // Last wave and nothing left to retry: no one to pause for.
      if (outOfRetries && i + concurrency >= targets.length) break;
      // One shared pause for the whole wave — before retrying its
      // overloaded brands, or before the next wave once they are out of
      // retries — so nothing re-fires into the same 10 s window.
      if (!(await pause())) {
        if (!outOfRetries) summary.errors += overloaded.length;
        summary.budget_hit = true;
        break outer;
      }
      if (outOfRetries) break;
      pending = overloaded;
    }
    if (opts.onProgress) await opts.onProgress(summary.scored);
  }

  summary.skipped = summary.scanned - summary.scored - summary.errors;
  summary.duration_ms = now() - start;
  return summary;
}
