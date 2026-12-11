import type { FeedModule, FeedContext, FeedResult } from "./types";
import type { Env } from "../types";
import { logger } from "../lib/logger";
import { store } from "../lib/db-registry";
import { hasServiceAccount } from "../lib/google-service-account";
import {
  webRiskLookup, webRiskLookupsRemaining, webRiskLookupContactDailyCap,
  hoursLeftInUtcMonth, daysLeftInUtcMonth,
  type LookupPurpose, type LookupRunStats,
} from "../lib/web-risk-lookup";

/**
 * URL reputation via the Google Cloud Web Risk Lookup API (uris.search).
 *
 * The feed keeps its historical name, `google_safe_browsing`, and the
 * threats columns it writes (gsb_checked / gsb_flagged / gsb_threat_type),
 * so alert triage (lib/alert-triage.ts) and the pipeline handlers keep
 * working. It no longer calls the Safe Browsing v4 API
 * (non-commercial terms): every lookup goes through lib/web-risk-lookup.ts,
 * which holds the monthly free-tier cap, the volume estimate and the
 * NEVER-call-computeDiff/hashes.search rule.
 *
 * Two modes:
 * A) Bulk enrichment (runs on cron via ingest()): recent unchecked threats,
 *    PACED against the monthly allowance (gsbRunTarget: what is left this
 *    month, minus a contact-form reserve, spread over the hours left, ≤
 *    GSB_RUN_TARGET_MAX per run), de-duplicated by URL, one URL per call.
 *    This is coverage, not a queue: eligible threats arrive far faster than
 *    the free tier can check them, so the 7-day unchecked set never drains
 *    and rows simply age out of the window.
 * B) Inline enrichment (exported checkGoogleSafeBrowsing): the contact-form
 *    link scan calls this for immediate URL validation.
 *
 * Credential: GOOGLE_SERVICE_ACCOUNT_JSON (shared with the Web Risk takedown
 * submitter). Results cached in KV with 24h TTL: gsb:<url>. A cache hit costs
 * no Web Risk quota. A URL Google did not answer for (no credential, cap
 * reached, counter unreadable, HTTP error, deadline) is checked=false: never
 * cached, and the feed never marks its threat gsb_checked — a later run
 * retries it. A URI Google rejects (HTTP 400/404) is stamped gsb_checked = 2
 * ("attempted, unanswerable"): out of the work queue, never read as clean
 * (readers test gsb_checked = 1). No token, a 401/403, a run where every
 * call was rejected, or a run where every call failed (≥ 5 calls, or stopped
 * by a 429 — LookupRunStats.systemicError) makes ingest() throw, so the
 * breaker and "Feed degraded" fire; a quota stop (our cap, the contact
 * reserve, an unreadable counter) does not.
 */

export interface GSBResult {
  flagged: boolean;
  threatType: string | null;
  /** false when no answer came from Google (no credential, monthly cap,
   *  API error). Results cached before this field existed are real answers,
   *  so absent ≠ false. */
  checked?: boolean;
}

/** Wall-clock budget for one feed run's lookups (token mint, reservation and
 *  the uris.search calls). The clock starts AFTER the KV cache pass, so a
 *  slow cache cannot eat it. URLs not reached stay unchecked for the next
 *  run. */
export const GSB_FEED_LOOKUP_BUDGET_MS = 100_000;

/** Threat UPDATEs per db.batch() in the write tail (one batch = one D1
 *  round trip; each statement binds ≤ 4 values, far below D1's limits). */
export const GSB_UPDATE_BATCH_SIZE = 50;

/**
 * Most threats one run selects. The 150 s pull timeout
 * (FEED_RUN_TIMEOUT_OVERRIDES_MS) has to hold, in order:
 *   1. the KV cache pass — ≤ 250 parallel gets (unbounded in time, but the
 *      lookup clock below starts after it);
 *   2. the lookup phase — capped at GSB_FEED_LOOKUP_BUDGET_MS (100 s): 4
 *      workers × ~63 calls each fit only if a uris.search call averages
 *      ≤ ~1.6 s (typical latency is a few hundred ms);
 *   3. the write tail — ≤ 250 parallel KV puts, then ≤ 250 clean / rejected
 *      UPDATEs (+ one escalation UPDATE per flagged threat) in
 *      GSB_UPDATE_BATCH_SIZE batches: ≤ 10 D1 round trips.
 * That leaves ~50 s for (1) and (3) together. Real run durations have not
 * been measured yet (2026-12), so the ceiling stays at 250 until they are;
 * raise it only with that data. The whole run is reserved up front and a
 * deadline-skipped reservation is never refunded, so an oversized run would
 * waste allowance — the ceiling is sized to the time budget, not the
 * allowance. Normal pacing (~113–140/run) stays well below it; it binds only
 * when a month's allowance was under-spent.
 */
export const GSB_RUN_TARGET_MAX = 250;

export interface GsbRunPace {
  /** Threats this run selects (0 = skip the run). */
  target: number;
  /** remaining − contactReserve, ≥ 0. */
  spendable: number;
  /** Lookups held back for the contact form for the rest of the month. */
  contactReserve: number;
  /** Hourly runs left in the UTC month, this one included. */
  runsLeft: number;
}

/**
 * Pure per-run pacing. remaining = monthly lookups left; the contact form
 * keeps min(remaining, days left incl. today × its daily cap); the rest is
 * spread evenly over the hourly runs left this month, clamped to
 * [1, GSB_RUN_TARGET_MAX] (0 only when nothing is spendable).
 * reserveLookups() remains the hard gate: this can only under-ask.
 */
export function gsbRunTarget(remaining: number, now: Date, contactDailyCap: number): GsbRunPace {
  const rem = Math.max(0, Math.floor(remaining));
  const contactReserve = Math.min(rem, daysLeftInUtcMonth(now) * Math.max(0, contactDailyCap));
  const spendable = rem - contactReserve;
  const runsLeft = hoursLeftInUtcMonth(now);
  const target = spendable <= 0 ? 0 : Math.min(GSB_RUN_TARGET_MAX, Math.max(1, Math.ceil(spendable / runsLeft)));
  return { target, spendable, contactReserve, runsLeft };
}

const SEVERITY_RANK: Record<string, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export interface CheckOptions {
  /** false = neither read nor WRITE the gsb:<url> cache (contact path: a
   *  visitor-supplied URL must not plant a verdict the feed would reuse). */
  useCache?: boolean;
  /** Epoch ms; no lookup is started after it. */
  deadline?: number;
  /** Lookup budget in ms, started after the KV cache pass (wins over
   *  `deadline`). */
  lookupBudgetMs?: number;
  /** Which quota buckets to reserve from (lib/web-risk-lookup.ts). */
  purpose?: LookupPurpose;
}

/**
 * Check URLs against Web Risk (uris.search). URLs are de-duplicated and
 * cache hits answered from KV before any call is made. Returns one result
 * per input URL, in order.
 */
export async function checkGoogleSafeBrowsing(
  urls: string[],
  env: Env,
  opts: CheckOptions = {},
): Promise<GSBResult[]> {
  return (await checkUrlsWithStats(urls, env, opts)).results;
}

async function checkUrlsWithStats(
  urls: string[],
  env: Env,
  opts: CheckOptions,
): Promise<{ results: GSBResult[]; stats: LookupRunStats | null; rejected: Set<string> }> {
  const useCache = opts.useCache ?? true;
  const byUrl = new Map<string, GSBResult>();
  const unique = [...new Set(urls)];
  const toLookUp: string[] = [];

  // Cache pass: all gets in parallel (the runtime queues past its
  // connection limit), so it costs one round trip, not one per URL.
  const cachedValues = useCache
    ? await Promise.all(unique.map((url) => env.CACHE.get(`gsb:${url}`).catch(() => null)))
    : unique.map(() => null);
  for (let i = 0; i < unique.length; i++) {
    const url = unique[i]!;
    const cached = cachedValues[i];
    if (cached !== null && cached !== undefined) {
      try { byUrl.set(url, JSON.parse(cached) as GSBResult); continue; } catch { /* re-check */ }
    }
    toLookUp.push(url);
  }

  let stats: LookupRunStats | null = null;
  const rejected = new Set<string>();
  if (toLookUp.length > 0) {
    // The lookup clock starts here, after the cache pass.
    const deadline = opts.lookupBudgetMs !== undefined ? Date.now() + opts.lookupBudgetMs : opts.deadline;
    const run = await webRiskLookup(env, toLookUp, { deadline, purpose: opts.purpose });
    stats = run.stats;
    const puts: Promise<unknown>[] = [];
    for (let i = 0; i < toLookUp.length; i++) {
      const url = toLookUp[i]!;
      const v = run.verdicts[i]!;
      const result: GSBResult = { flagged: v.flagged, threatType: v.threatType, checked: v.checked };
      byUrl.set(url, result);
      if (v.rejected) rejected.add(url);
      if (v.checked && useCache) {
        // Best-effort, in parallel.
        puts.push(env.CACHE.put(`gsb:${url}`, JSON.stringify(result), { expirationTtl: 86400 }).catch(() => undefined));
      }
    }
    await Promise.all(puts);
  }

  return {
    results: urls.map((u) => byUrl.get(u) ?? { flagged: false, threatType: null, checked: false }),
    stats,
    rejected,
  };
}

/**
 * Cross-feed escalation: when 3+ enrichment sources agree, auto-escalate to
 * critical. One statement (no read-then-write) so it batches with the
 * threat's gsb UPDATE, which runs before it in the same batch; RETURNING id
 * reports the rows it escalated.
 */
export const CROSS_FEED_ESCALATION_SQL = `
  UPDATE threats SET severity = 'critical', confidence_score = 99
  WHERE id = ?
    AND (severity != 'critical' OR confidence_score < 99)
    AND (CASE WHEN surbl_listed = 1 THEN 1 ELSE 0 END) +
        (CASE WHEN vt_malicious >= 3 THEN 1 ELSE 0 END) +
        (CASE WHEN gsb_flagged = 1 THEN 1 ELSE 0 END) +
        (CASE WHEN dbl_listed = 1 THEN 1 ELSE 0 END) >= 3
  RETURNING id`;

export const google_safe_browsing: FeedModule = {
  async ingest(ctx: FeedContext): Promise<FeedResult> {
    const { env } = ctx;
    const db = store(env, "core");

    if (!hasServiceAccount(env)) {
      logger.info("gsb_disabled", {
        message: "Web Risk lookups disabled — GOOGLE_SERVICE_ACCOUNT_JSON not configured",
      });
      return { itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 };
    }

    // Skip the D1 work-queue read when this month's Web Risk quota is spent
    // (or the counter can't be read — fail closed). Rows stay gsb_checked = 0.
    const remaining = await webRiskLookupsRemaining(env);
    if (remaining === null || remaining === 0) {
      logger.warn("gsb_quota_stop", {
        reason: remaining === null ? "counter_unavailable" : "monthly_cap",
        message: "Web Risk lookups skipped this run — threats left unchecked for a later run",
      });
      return { itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 };
    }

    // Pace this run against what is left of the month's allowance.
    const pace = gsbRunTarget(remaining, new Date(), webRiskLookupContactDailyCap(env));
    logger.info("gsb_run_pace", {
      target: pace.target,
      remaining,
      spendable: pace.spendable,
      contact_reserve: pace.contactReserve,
      runs_left: pace.runsLeft,
      message: `Web Risk coverage: ${pace.target} threats this run (${remaining} lookups left this month, ` +
        `${pace.contactReserve} reserved for the contact form, ${pace.runsLeft} hourly runs left)`,
    });
    if (pace.target === 0) {
      logger.warn("gsb_quota_stop", {
        reason: "contact_reserve",
        message: "Web Risk lookups skipped this run — the rest of this month's allowance is reserved for the contact form",
      });
      return { itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 };
    }

    // Unchecked threats from the last 7 days, most severe and newest first.
    const unchecked = await db.prepare(`
      SELECT id, malicious_url, malicious_domain FROM threats
      WHERE gsb_checked = 0
        AND (malicious_url IS NOT NULL OR malicious_domain IS NOT NULL)
        AND first_seen >= datetime('now', '-7 days')
      ORDER BY
        CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        first_seen DESC
      LIMIT ?
    `).bind(pace.target).all<{ id: string; malicious_url: string | null; malicious_domain: string | null }>();

    const threats = unchecked.results;
    if (threats.length === 0) {
      return { itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 };
    }

    // Build URL list: prefer malicious_url, fallback to http://{domain}
    const urlMap = new Map<string, string[]>(); // url -> threat IDs
    for (const t of threats) {
      const url = t.malicious_url ?? `http://${t.malicious_domain}`;
      const ids = urlMap.get(url) ?? [];
      ids.push(t.id);
      urlMap.set(url, ids);
    }

    const urls = Array.from(urlMap.keys());
    const itemsFetched = threats.length;
    let itemsNew = 0;
    let itemsDuplicate = 0;
    let itemsError = 0;
    let outage: string | null = null;

    try {
      const { results, stats, rejected } = await checkUrlsWithStats(urls, env, {
        lookupBudgetMs: GSB_FEED_LOOKUP_BUDGET_MS,
        purpose: "feed",
      });
      if (stats) {
        itemsError = stats.errors;
        // Silent-outage guard: a credential / request failure, or a run in
        // which every call failed, must fail the pull (breaker + "Feed
        // degraded") — its reservation is spent, so the allowance pace alone
        // would read ON PACE. A cap or an unreadable counter is a deliberate
        // skip and does not.
        if (stats.noToken) outage = "no Google access token (service-account token exchange failed)";
        else if (stats.authFailed) outage = "Web Risk answered 401/403 — check the service account's Web Risk access";
        else if (stats.systemicReject) outage = `Web Risk rejected every call (${stats.calls}) with 400/404 — request bug`;
        else if (stats.systemicError) {
          outage = `every Web Risk call failed (${stats.calls} calls${stats.rateLimited ? ", rate-limited (429)" : ""}) — API unavailable`;
        }
      }

      // Write tail: one statement list, sent in GSB_UPDATE_BATCH_SIZE
      // batches (each batch is one D1 round trip, run in order).
      const stmts: D1PreparedStatement[] = [];
      const escalationAt = new Set<number>();
      for (let i = 0; i < urls.length; i++) {
        const url = urls[i]!;
        const result = results[i]!;
        const threatIds = urlMap.get(url) ?? [];

        // Google rejects this URI (400/404) and always will: stamp
        // gsb_checked = 2 (attempted, unanswerable) so it leaves the
        // gsb_checked = 0 work queue. Every reader treats 2 as NOT clean.
        if (rejected.has(url)) {
          for (const tid of threatIds) {
            stmts.push(db.prepare(`
              UPDATE threats SET gsb_checked = 2
              WHERE id = ? AND gsb_checked = 0
            `).bind(tid));
          }
          continue;
        }

        // Not answered by Google (cap, counter, credential, HTTP error,
        // deadline): leave gsb_checked = 0 so a later run retries. Never
        // record "clean" for a URL nobody checked.
        if (result.checked === false) continue;

        if (result.flagged && result.threatType) {
          // Determine severity escalation
          let targetSeverity: string;
          if (result.threatType === "MALWARE") {
            targetSeverity = "critical";
          } else if (result.threatType === "SOCIAL_ENGINEERING") {
            targetSeverity = "high";
          } else {
            targetSeverity = "high";
          }
          const targetRank = SEVERITY_RANK[targetSeverity] ?? 3;

          for (const tid of threatIds) {
            stmts.push(db.prepare(`
              UPDATE threats SET
                gsb_checked = 1,
                gsb_flagged = 1,
                gsb_threat_type = ?,
                confidence_score = MIN(100, COALESCE(confidence_score, 60) + 25),
                severity = CASE
                  WHEN ? > COALESCE(
                    CASE severity
                      WHEN 'info' THEN 0 WHEN 'low' THEN 1 WHEN 'medium' THEN 2
                      WHEN 'high' THEN 3 WHEN 'critical' THEN 4 ELSE 0
                    END, 0)
                  THEN ?
                  ELSE severity
                END
              WHERE id = ?
            `).bind(result.threatType, targetRank, targetSeverity, tid));
            escalationAt.add(stmts.length);
            stmts.push(db.prepare(CROSS_FEED_ESCALATION_SQL).bind(tid));
          }

          logger.info("gsb_threat_confirmed", {
            url,
            threatType: result.threatType,
            threat_ids: threatIds,
            message: `Threat(s) confirmed as ${result.threatType} by Google Web Risk`,
          });
          itemsNew++;
        } else {
          // Mark as checked but clean
          for (const tid of threatIds) {
            stmts.push(db.prepare(`
              UPDATE threats SET gsb_checked = 1
              WHERE id = ?
            `).bind(tid));
          }
          itemsDuplicate++;
        }
      }

      for (let start = 0; start < stmts.length; start += GSB_UPDATE_BATCH_SIZE) {
        const out = await db.batch(stmts.slice(start, start + GSB_UPDATE_BATCH_SIZE));
        out.forEach((r, j) => {
          if (!escalationAt.has(start + j)) return;
          for (const row of (r.results ?? []) as Array<{ id?: unknown }>) {
            logger.info("enrichment_cross_feed_escalation", {
              threat_id: row.id,
              message: `Threat ${String(row.id)} confirmed by 3+ independent sources — critical`,
            });
          }
        });
      }
    } catch (err) {
      logger.error("gsb_enrichment_error", {
        error: err instanceof Error ? err.message : String(err),
      });
      itemsError = threats.length;
    }

    if (outage) throw new Error(`google_safe_browsing: ${outage}`);
    return { itemsFetched, itemsNew, itemsDuplicate, itemsError };
  },
};
