import { spfRdapChecker } from "../lib/spf-dangling";
import { logger } from '../lib/logger';
import { feedModules, enrichmentModules, socialModules } from '../feeds/index';
import { createAlert } from '../lib/alerts';
import { cubeHealerAgent } from '../agents/cube-healer';
import { emitPlatformNotification, renderPlatformFeedSilent } from '../lib/platform-templates';
import { dispatchWorkflow } from '../lib/workflow-dispatch';
import type { Env } from '../types';
import { withD1Meter } from '../lib/d1-meter';
import { telemetryFamilyDbs, telemetryStore } from "../lib/db-route";
import { historyParts, unionRowsWithPart } from "../lib/telemetry-read";

/** Dedicated daily Observer cron (see the branch in runScheduled). */
export const OBSERVER_CRON = '41 0 * * *';
/**
 * Strategist's dedicated 6-hourly cron (PR-Q), minute 12 since 2026-12-09, was
 * the :10 slot: there it shared the minute with page_capture's 10-minute run
 * and Navigator's :10 warm phases A + C, and on 2026-12-09 12:10 every one of
 * its 20 count-sweep clusters failed "D1 DB is overloaded". Minute 12 is off
 * the 5- and 10-minute grids and used by no other trigger (cube_healer left it
 * on 2026-11-29). Strategist has no minute gate (isFullCountRefreshHour is
 * hour-only; its deadlines run from run start) — cron-audit-safe.
 */
export const STRATEGIST_CRON = '12 */6 * * *';

/** Dedicated 6-hourly cube_healer cron (see the branch in runScheduled). */
export const CUBE_HEALER_CRON = '47 */6 * * *';

interface CronJobResult {
  job: string;
  status: 'success' | 'error' | 'skipped';
  durationMs: number;
  details?: string;
}

/**
 * Scheduled entry point. Meters the invocation's D1 reads/writes
 * (lib/d1-meter.ts) and records them to Analytics Engine as:
 *
 *   `cron:<cron expression>`     — non-agent work up to runScheduled
 *                                  returning: inline orchestrator steps,
 *                                  handler-dispatched writers (daily_briefing,
 *                                  daily_snapshots), cube builds, feeds;
 *   `cron:<cron expression>:bg`  — non-agent work issued after that through
 *                                  ctx.waitUntil, recorded once it settles.
 *
 * Layers are EXCLUSIVE: every agent dispatched inside (awaited or via
 * waitUntil) runs through executeAgent, which re-meters from the raw
 * bindings and records its own `agent:<agent_id>` row — those reads are NOT
 * in the cron rows. `cron:` / `cron:…:bg` / `agent:` / `workflow:` rows are
 * disjoint and sum to ≈ the total metered reads. The inline/`:bg` split is
 * by time. Metering is skipped when AE is unbound.
 */
export async function handleScheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
  await withD1Meter(
    env,
    `cron:${event.cron}`,
    (meteredEnv, trackedCtx) => runScheduled(event, meteredEnv, trackedCtx ?? ctx),
    ctx,
  );
}

async function runScheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
  // ─── Duplicate-delivery guard (every trigger) ───
  // Cloudflare occasionally delivers one cron twice for the same
  // scheduledTime (2026-11-27/28: the `7 * * * *` mesh ran twice, both
  // copies within ms, and overloaded D1). One atomic INSERT … ON CONFLICT DO
  // NOTHING per (event.cron, event.scheduledTime) lets exactly one delivery
  // through. Covers EVERY trigger, Navigator included; fails open on any
  // error. See lib/cron-tick-claim.ts.
  const { guardCronTick } = await import('../lib/cron-tick-claim');
  if (!(await guardCronTick(env, ctx, event.cron, event.scheduledTime))) return;

  // ─── Navigator: lightweight sub-hour agent (*/5 * * * *, 30s CPU ceiling) ───
  // Runs on its own cron — independent of Flight Control's dispatch. FC only
  // observes Navigator's health, it does not manage when or how it runs.
  // Must branch BEFORE any heavy work — Flight Control, CertStream, etc.
  if (event.cron === '*/5 * * * *') {
    // Phase 2.4 of agent audit: navigator is now a standard
    // AgentModule dispatched through executeAgent — agent_runs row,
    // FC supervision, circuit breaker all uniform with every other
    // agent. scheduledTime is threaded via input so per-tick
    // hour-bucket math is unaffected by cron jitter.
    try {
      const { navigatorAgent } = await import('./navigator');
      const { executeAgent } = await import('../lib/agentRunner');
      await executeAgent(
        env,
        navigatorAgent,
        { scheduledTime: new Date(event.scheduledTime).toISOString(), _executionCtx: ctx },
        'cron',
        'scheduled',
      );
    } catch (err) {
      logger.error('navigator_dispatch_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Daily briefing: dedicated trigger (43 13 * * *, once a day at 13:43 UTC) ───
  // Runs in its own scheduled invocation so it gets a fresh CPU/wall
  // budget instead of competing with the hourly mesh. Previously the
  // briefing was gated at hour===13 inside runThreatFeedScan, but
  // fetchComprehensiveBriefing's ~40 parallel queries exhausted the
  // budget before INSERT INTO threat_briefings could land — observed
  // as zero `cron:daily` entries despite the orchestrator firing
  // hourly. Manual `user:` triggers continued to work because they
  // came in via fetch with a fresh budget.
  if (event.cron === '43 13 * * *') {
    try {
      const today = new Date(event.scheduledTime).toISOString().slice(0, 10);
      let existing: { count: number } | null = null;
      try {
        existing = await env.DB.prepare(
          `SELECT COUNT(*) as count FROM threat_briefings
           WHERE report_date = ? AND trigger LIKE 'cron%' AND emailed = 1`
        ).bind(today).first<{ count: number }>();
      } catch (err) {
        logger.error('briefing_dedup_check_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (existing && existing.count > 0) {
        logger.info('briefing_email_skipped_duplicate', { date: today });
        return;
      }

      const { generateAndEmailBriefing } = await import('../handlers/briefing');
      const result = await generateAndEmailBriefing(env);
      if (!result.emailSent) {
        logger.warn('briefing_email_not_sent', { briefingId: result.briefingId, error: result.error });
      } else {
        logger.info('briefing_email_delivered', { briefingId: result.briefingId });
      }
    } catch (err) {
      logger.error('briefing_dedicated_cron_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Tenant weekly digest: dedicated trigger (24 14 * * 1, Mondays 14:24 UTC) ───
  // S4 (docs/IMPROVEMENT_PLAN_2026-06.md). One email per org per ISO week
  // for digest-enabled brands. Gated inside runWeeklyTenantDigest on
  // TENANT_DIGEST_MODE='live' (default off) + per-brand weekly_digest
  // opt-in + per-user intelligence_digest preference; KV week-stamp dedup
  // makes overlap with the manual internal endpoint safe.
  if (event.cron === '24 14 * * 1') {
    try {
      const { runWeeklyTenantDigest } = await import('../lib/tenant-digest');
      const result = await runWeeklyTenantDigest(env);
      logger.info('tenant_digest_cron_done', {
        mode: result.mode,
        orgs: result.orgs,
        sent: result.outcomes.filter((o) => o.status === 'sent').length,
        failed: result.outcomes.filter((o) => o.status === 'failed').length,
      });
    } catch (err) {
      logger.error('tenant_digest_cron_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Cube healer tick: hot/cold heal (47 */6 * * *, 6-hourly at :47) ───
  // Heals retroactive enrichment drift that Navigator's current+prev-hour
  // refresh can't catch. Demoted from */20 to 6-hourly in Wave 1A to reduce
  // D1 writer contention. Overlaps "prev hour" with Navigator — safe because
  // INSERT OR REPLACE is idempotent.
  // Moved from :12 to :47 on 2026-11-29: at :12 it stacked on the
  // hour%4==0 NEXUS dispatch and (00/12) strategist (then :10; :12 since
  // 2026-12-09, now alone there) + sparrow :11 and
  // tripped D1's overload window. CRON-AUDIT (CLAUDE.md §6): exact
  // event.cron match; cube_healer's only time gate is pickHealScope's UTC
  // HOUR 0 check (cold heal at 00:47), no minute gate anywhere.
  if (event.cron === CUBE_HEALER_CRON) {
    // Phase 2.3 of agent audit: cube_healer is now a standard
    // AgentModule dispatched through executeAgent — same lifecycle
    // (agent_runs row, FC supervision, circuit breaker) as every
    // other agent. Errors caught + recorded; never thrown upstream.
    try {
      const { executeAgent } = await import('../lib/agentRunner');
      // PR-BM: thread scheduledTime so cube_healer can pick hot (2d)
      // vs cold (14d) window based on cron tick. Cold heal lands at
      // the 00:47 UTC tick once per day; other ticks run hot.
      await executeAgent(
        env,
        cubeHealerAgent,
        { scheduledTime: new Date(event.scheduledTime).toISOString() },
        'cron',
        'scheduled',
      );
    } catch (err) {
      logger.error('cube_healer_dispatch_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Cartographer tick: dedicated invocation (9 * * * *, +2 min after orchestrator) ───
  //
  // Cartographer's hourly maintenance work (AI provider scoring, email
  // security scans, provider stats aggregation, plus one enrichment
  // batch) used to run only from FC's scaleAgents which shares the
  // orchestrator parent worker's CPU. 24% failure rate observed
  // 2026-05-13 over a 2-day window (14 failed / 58 total at :07-:12).
  //
  // Same fix as PR-E (enricher): own cron trigger = own Worker
  // invocation = fresh 5-min CPU / 15-min wall budget.
  //
  // Since 2026-11-09 this is cartographer's ONLY scheduled path: FC
  // scaleAgents no longer fires backlog instances via waitUntil inside the
  // `7 * * * *` invocation (they never finished and starved feed
  // ingestion), it logs a `scaling_deferred` row pointing here instead.
  // One run drains up to 3 × 500 = 1,500 unenriched rows (cartographer
  // MAX_BATCHES_PER_RUN).
  if (event.cron === '9 * * * *') {
    try {
      const { cartographerAgent } = await import('../agents/cartographer');
      const { executeAgent } = await import('../lib/agentRunner');
      await executeAgent(env, cartographerAgent, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('cartographer_dispatch_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Enricher tick: dedicated invocation (8 * * * *, +1 min after orchestrator) ───
  //
  // Enricher (domain_geo, brand_logo_hq, brand_sector_rdap, brand_firmographic)
  // averages ~231s wall with a 12-min walltime cap on domain_geo alone.
  // Previously dispatched inline from the orchestrator after runThreatFeedScan
  // — but the orchestrator's analyst inline await (~113s) was exhausting the
  // parent worker's CPU budget before enricher's line was reached, leaving
  // enricher dropped on 30-50% of ticks (13/24, 16/24, 15/24 over the prior
  // 3 days).
  //
  // Running enricher under its own cron trigger gives it a fresh Worker
  // invocation with the full 5-min CPU + 15-min wall budget, completely
  // decoupled from the orchestrator's contention. Same pattern Cube Healer
  // uses (47 */6 * * *). :08 placement chosen so it lands right after the
  // orchestrator's :07 tick — same hour cadence as before.
  if (event.cron === '8 * * * *') {
    try {
      const { enricherAgent } = await import('./enricher');
      const { executeAgent } = await import('../lib/agentRunner');
      await executeAgent(env, enricherAgent, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('enricher_dispatch_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Dedicated enrichment-feed crons (greynoise :19/4h, seclookup :21) ───
  //
  // Both were starving inside runAllEnrichmentFeeds' inline-sequential
  // chain (greynoise 8×30s + seclookup 100×1s sleeps blew the orchestrator
  // worker's wall-clock budget → worker killed → pull reaped silently →
  // breaker never advanced → feed sat overdue 11h+ while still enabled).
  // Each now runs in its own Worker invocation with a fresh budget; they
  // are SKIPPED in runAllEnrichmentFeeds (DEDICATED_ENRICHMENT_FEEDS) so
  // they don't double-dispatch. dispatchEnrichmentFeed honors enabled +
  // the circuit-breaker backoff but not the schedule interval (the cron is
  // the schedule). Same escape-hatch template as enricher/cartographer.
  if (event.cron === '19 */4 * * *') {
    try {
      const { dispatchEnrichmentFeed } = await import('../lib/feedRunner');
      await dispatchEnrichmentFeed(env, 'greynoise', enrichmentModules['greynoise']!);
    } catch (err) {
      logger.error('greynoise_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '21 * * * *') {
    try {
      const { dispatchEnrichmentFeed } = await import('../lib/feedRunner');
      await dispatchEnrichmentFeed(env, 'seclookup', enrichmentModules['seclookup']!);
    } catch (err) {
      logger.error('seclookup_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // Pulsedive risk-scoring enrichment — dedicated cron for the same reason
  // (free-tier rate limit → per-IOC sleeps would starve the shared chain).
  // Minute 27 is off the */5 Navigator grid and distinct from every other
  // dedicated cron. Self-gates to a no-op when PULSEDIVE_API_KEY is unset.
  if (event.cron === '27 */4 * * *') {
    try {
      const { dispatchEnrichmentFeed } = await import('../lib/feedRunner');
      await dispatchEnrichmentFeed(env, 'pulsedive', enrichmentModules['pulsedive']!);
    } catch (err) {
      logger.error('pulsedive_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── NRD Hagezi ingest feed: dedicated cron (29 */2 * * *) ───
  //
  // Owner decision 2026-11-10. nrd_hagezi's once-a-day diff (~51 MB list
  // merge-diffed against a ~17 MB R2 snapshot, ~23 large D1 batches) shared
  // the hourly `7 * * * *` invocation with the whole feed pool; on
  // 2026-11-09 five consecutive diff pulls were reaped mid-run. Own
  // invocation = fresh budget. runAllFeeds skips it (DEDICATED_INGEST_FEEDS,
  // lib/feedRunner.ts); dispatchDedicatedIngestFeed applies enabled + the
  // circuit breaker + the feed's per-pull timeout and runs it through
  // runFeed, so feed_pull_history / breaker / reaper semantics are
  // unchanged. Every 2h = the feed's feed_configs interval. Minute 29 is off
  // the */5 and */10 grids and distinct from every other cron. Exact
  // event.cron match, no minute/hour gates — cron-audit-safe. MUST stay
  // above the `event.cron !== '7 * * * *'` mesh guard below.
  if (event.cron === '29 */2 * * *') {
    try {
      const { dispatchDedicatedIngestFeed } = await import('../lib/feedRunner');
      await dispatchDedicatedIngestFeed(env, 'nrd_hagezi', feedModules['nrd_hagezi']!);
    } catch (err) {
      logger.error('nrd_hagezi_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Detection scanners on dedicated crons (S0.1 — CT / lookalike / trademark) ───
  //
  // Assessment 2026-07 §3.4 R1/R2. These three ran inline at the tail of the
  // hourly orchestrator tick, AFTER analyst's ~153s inline await had already
  // eaten the worker's budget — so they dropped ~67% of runs (lookalike +
  // trademark each 9/24 in 24h). ct_monitor additionally wrote no agent_runs
  // telemetry, so FC's stall watchdog structurally couldn't see it fail (R2).
  //
  // Same escape-hatch template as enricher (:08) / cartographer (:09) /
  // strategist (:12) / seclookup (:21): each gets its own cron trigger and a
  // fresh per-invocation CPU + wall budget, dispatched by exact event.cron
  // match. Minutes 18/22/23 are hourly, off the */5 Navigator grid, and
  // distinct from every other dedicated cron. Each branch returns early so a
  // tick stays focused on one scanner. Hour-only cadence, no minute gates in
  // the dispatched handlers → cron-audit-safe.
  if (event.cron === '18 * * * *') {
    try {
      await runCTMonitor(env);
    } catch (err) {
      logger.error('ct_monitor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '22 * * * *') {
    try {
      await runLookalikeDomainCheck(env);
    } catch (err) {
      logger.error('lookalike_check_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '23 * * * *') {
    try {
      await runTrademarkScan(env);
    } catch (err) {
      logger.error('trademark_scan_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Abuse mailbox classifier dispatch (PR-AY) ─────────────────────
  //
  // Hourly at :17. Previously gated inside runThreatFeedScan at line ~1142
  // (before this PR moved it out). Same starvation pattern that hit
  // cart/strategist/sparrow earlier — the classifier sat AFTER all the
  // heavy agent dispatches in runThreatFeedScan and routinely never
  // executed when the orchestrator hit its CPU/wall ceiling. Production
  // evidence: last Haiku call 2026-05-17 04:17 UTC; a pending row arrived
  // at 18:08 UTC and sat untouched for 5+ hours (classification_attempts
  // stayed at 0). Same fix template as PR-E (enricher) and PR-Q
  // (strategist/sparrow): own cron trigger, fresh CPU budget per tick.
  //
  // Cadence: hourly — matches the original "ack on arrival +
  // determination within ~hour" promise on the /report-abuse marketing
  // page. Bounded at 50 rows per tick (Haiku ~$0.001/row).
  if (event.cron === '17 * * * *') {
    try {
      // Work = non-throttled pending rows (rules pass) OR recent verdicts
      // whose determination email the per-message Workflow didn't deliver
      // (sweeper). Same predicates as runAbuseRulesPass /
      // sweepAbuseDeterminations — throttled and suppressed rows are never
      // work. Two EXISTS probes, each repeating its migration-0273 partial
      // index predicate verbatim (idx_abuse_inbox_triage_queue /
      // idx_abuse_inbox_undelivered) so neither scans the table.
      const { ABUSE_RESPONSE_LOOKBACK } = await import('../lib/abuse-mailbox-shared');
      const pendingCount = await env.DB.prepare(
        `SELECT
           EXISTS (SELECT 1 FROM abuse_inbox_messages
                    WHERE classification IN ('pending', 'ambiguous')
                      AND classification = 'pending'
                      AND COALESCE(throttled, 0) = 0)
         + EXISTS (SELECT 1 FROM abuse_inbox_messages
                    WHERE determination_sent_at IS NULL
                      AND responder_suppressed_reason IS NULL
                      AND responder_guard_version IS NOT NULL
                      AND COALESCE(throttled, 0) = 0
                      AND forwarded_by_email IS NOT NULL
                      AND classification NOT IN ('pending', 'follow_up')
                      AND classified_by IN ('rules', 'ai', 'workers_ai')
                      AND received_at >= datetime('now', ?)) AS n`,
      ).bind(ABUSE_RESPONSE_LOOKBACK).first<{ n: number }>();
      if ((pendingCount?.n ?? 0) > 0) {
        // First-class dispatch: route through executeAgent so the run lands
        // in agent_runs + agent_events and surfaces in Flight Control /
        // platform-diagnostics / the Agents UI. (Previously called
        // runAbuseClassifierBackfill directly, which left the classifier
        // invisible to the agent mesh — the gap this promotion closes.)
        const { executeAgent } = await import('../lib/agentRunner');
        const { abuseMailboxClassifierAgent } = await import('../agents/abuseMailboxClassifier');
        const exec = await executeAgent(
          env,
          abuseMailboxClassifierAgent,
          { limit: 50, offset: 0 },
          'cron:17',
          'scheduled',
        );
        logger.info('abuse_mailbox_classifier_tick', {
          pending_before: pendingCount?.n ?? 0,
          run_id: exec.runId,
          status: exec.status,
          result: exec.result?.output ?? null,
        });
      }
    } catch (err) {
      logger.error('abuse_mailbox_classifier_tick_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── 6-hourly agents on dedicated crons (PR-Q) ─────────────────────
  //
  // Five agents (strategist, sparrow, app_store_monitor, dark_web_monitor,
  // social_discovery+social_monitor) used to be dispatched from the
  // orchestrator's hourly tick gated on `hour % 6 === 0`. They sit AFTER
  // analyst's 113s inline-await in runThreatFeedScan, so on heavy ticks
  // the parent worker hit its CPU ceiling before reaching their dispatch
  // lines. FC's recoverStalledAgents was firing 5-7 recoveries per tick
  // to catch them up.
  //
  // Same pattern as PR-E (enricher) and PR-F (cartographer): give each
  // its own cron trigger so it runs in its own Worker invocation with a
  // fresh 5-min CPU + 15-min wall budget. Cadence preserved (every 6h
  // at hours 0/6/12/18, just at different minutes to spread load).
  //
  // Each branch returns early so a single cron tick stays focused on
  // one agent.

  if (event.cron === STRATEGIST_CRON) {
    try {
      const { agentModules } = await import('../agents');
      const { executeAgent } = await import('../lib/agentRunner');
      const mod = agentModules['strategist'];
      if (mod) await executeAgent(env, mod, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('strategist_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '11 */6 * * *') {
    try {
      const { agentModules } = await import('../agents');
      const { executeAgent } = await import('../lib/agentRunner');
      const mod = agentModules['sparrow'];
      if (mod) await executeAgent(env, mod, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('sparrow_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '13 */6 * * *') {
    try {
      await runAppStoreMonitor(env);
    } catch (err) {
      logger.error('app_store_monitor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '14 */6 * * *') {
    try {
      await runDarkWebMonitor(env);
    } catch (err) {
      logger.error('dark_web_monitor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (event.cron === '15 */6 * * *') {
    // Discovery first — newly found handles get monitored in the same cycle.
    try {
      await runSocialDiscovery(env);
    } catch (err) {
      logger.error('social_discovery_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    try {
      await runSocialMonitor(env);
    } catch (err) {
      logger.error('social_monitor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Daily brand-score batch (PR-T) ───
  //
  // Scores the monitored + customer tier brands (~1,867; whole-catalog
  // scope dropped 2026-12-01 after it flooded D1's overload window) and
  // writes a brand_score_snapshots row per scored brand. Handler-dispatched
  // writer (handlers/brandScores.ts, agent_id 'brand_scores'): agent_runs +
  // telemetry agent_events, concurrency 4, D1-overload back-off. Pre-PR-T this was
  // gated on `hour === 0` inside runThreatFeedScan — same starvation
  // pattern as nexus/strategist/sparrow before PR-D/Q. The orchestrator's
  // analyst inline-await routinely exhausted the worker before reaching
  // the hour===0 block; the snapshot table sat at 0 rows for the entire
  // post-deploy window, which left the Brands page's Improving /
  // Declining cards forever empty.
  //
  // Dedicated cron at 00:16 UTC gives it a fresh Worker invocation
  // with the full 5-min CPU + 15-min wall budget, decoupled from the
  // orchestrator. Snapshots accumulate from day 1; PR-T's part D
  // (lib/brand-aggregates.ts) loosens the diff window so the cards
  // light up as soon as ≥1 day of history exists.
  if (event.cron === '16 0 * * *') {
    try {
      const { runBrandScores } = await import('../handlers/brandScores');
      const result = await runBrandScores(env, 'cron');
      logger.info('brand_scores_daily_batch', { status: result.status, ...result.summary });
    } catch (err) {
      logger.error('brand_scores_daily_batch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    // BIMI brand-logo refresh (lib/brand-logo-bimi.ts): from a KV cursor,
    // up to 64 eligible brands whose 30-day checked marker has expired
    // (marked brands are skipped and don't count), 90 s budget — each brand
    // is re-checked about once a month. Network-bound; candidate pages read
    // ~3.7K rows each via idx_brands_tier. No time gate (exact-cron branch).
    try {
      const { runBrandLogoDailyRefresh } = await import('../lib/brand-logo-bimi');
      const r = await runBrandLogoDailyRefresh(env);
      logger.info('brand_logo_daily_refresh', {
        processed: r.processed, skipped_recent: r.skipped_recent, counts: r.counts,
        next_cursor: r.next_cursor, budget_exhausted: r.budget_exhausted,
      });
    } catch (err) {
      logger.error('brand_logo_daily_refresh_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Daily snapshots: dedicated cron (28 0,12 * * *) ──
  //
  // Generates daily_snapshots (brand + provider) in its own Worker
  // invocation. Previously an `hour === 0 || no row today` block at the
  // tail of runThreatFeedScan — starved by the mesh ahead of it, and its
  // any-row check could not detect a missing provider TYPE, so Flight
  // Control's provider-escalation baseline (yesterday's provider snapshot)
  // was absent on 11 of ~23 days. Per-type PK-prefix probes make the 12:28
  // fire a near-free repair pass that rebuilds only a missing type.
  // Handler-dispatched writer (agent_id 'daily_snapshots'): agent_runs +
  // telemetry agent_events, like the daily briefing.
  //
  // CRON-AUDIT (CLAUDE.md §6): EXACT event.cron match, no minute or hour
  // gate in this branch or in runDailySnapshotsCron (the date comes from
  // event.scheduledTime). Minute 28 is off the */5 Navigator and */10
  // page_capture grids and distinct from every other dedicated cron. MUST
  // stay above the `event.cron !== '7 * * * *'` mesh guard below.
  if (event.cron === '28 0,12 * * *') {
    try {
      const { runDailySnapshotsCron } = await import('../handlers/dailySnapshots');
      const result = await runDailySnapshotsCron(env, new Date(event.scheduledTime));
      logger.info('daily_snapshots_cron', {
        date: result.date,
        status: result.status,
        provider: result.provider.action,
        brand: result.brand.action,
        records: result.recordsProcessed,
      });
    } catch (err) {
      logger.error('daily_snapshots_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Executive-impersonation monitor: dedicated cron (26 */6 * * *) ──
  //
  // Stage 4 of EXEC_IMPERSONATION_2026-07. Scans the active org_executives
  // registry for fake social profiles impersonating a customer org's named
  // executives and raises executive_impersonation alerts.
  //
  // Given its OWN 6-hourly cron rather than pairing onto the 15 */6 social
  // branch: its network profile (≤10 execs × ≤12 HEAD probes) is the same
  // shape as the social scanner it would otherwise share a Worker
  // invocation — and CPU/wall budget — with. A dedicated trigger gives it a
  // fresh 5-min CPU / 15-min wall budget, the same starvation-avoidance
  // pattern as PR-E (enricher) / PR-F (cartographer) / PR-Q (strategist /
  // sparrow) / PR-T (brand-scores). Dispatched via executeAgent so every
  // run writes agent_runs (start + completion) + agent_events + a
  // diagnostic agent_output and surfaces in FC / platform-diagnostics.
  //
  // CRON-AUDIT (CLAUDE.md §6): dispatched by EXACT event.cron match with NO
  // minute gate anywhere in this branch OR in runExecutiveMonitorBatch —
  // the batch has no time gates at all — so it is cron-audit-safe. Minute
  // 26 is off the */5 Navigator grid and distinct from every other
  // dedicated cron. Early return keeps the tick focused on the one agent
  // (and MUST stay above the `event.cron !== '7 * * * *'` mesh guard below,
  // which would otherwise swallow this cron).
  if (event.cron === '26 */6 * * *') {
    try {
      const { agentModules } = await import('../agents');
      const { executeAgent } = await import('../lib/agentRunner');
      const mod = agentModules['executive_monitor'];
      if (mod) await executeAgent(env, mod, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('executive_monitor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Phishing page capture: dedicated cron (*/10 * * * *) ──
  //
  // docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md. Claims ≤ CAPTURE_BATCH queued
  // page_captures rows and renders them in Cloudflare Browser Rendering (one
  // session, sequential, 20s/page, ~4 min budget) — own Worker invocation so
  // browser wall time never competes with the hourly mesh. Dispatched via
  // executeAgent → agent_runs + a telemetry agent_events row.
  //
  // CRON-AUDIT (CLAUDE.md §6): Cloudflare fires one scheduled event PER
  // matching cron expression, each carrying its own `event.cron` string. At
  // :00/:10/:20/:30/:40/:50 both `*/5 * * * *` (navigator, matched by exact
  // string at the TOP of this function) and `*/10 * * * *` fire as two
  // separate events — navigator's branch never sees '*/10 * * * *' and this
  // branch never sees '*/5 * * * *', so neither double-runs. No minute gate
  // anywhere here or in lib/page-capture.ts; its once-a-day retention sweep
  // is an hour-only gate (UTC hour 0) deduped by a KV day stamp. MUST stay
  // above the `event.cron !== '7 * * * *'` mesh guard below.
  //
  // Site Script Watch (lib/site-script-scan.ts) runs AFTER page_capture in
  // the same invocation, only when SITE_SCAN_MIN_BUDGET_MS of the tick's
  // SITE_SCRIPT_TICK_WINDOW_MS (measured from scheduledTime) is left — so a
  // scan never runs into the next tick. Same cron-audit stance: no minute
  // gate; its retention sweep is the same hour-0 + KV-stamp pattern.
  if (event.cron === '*/10 * * * *') {
    const scheduledTime = new Date(event.scheduledTime).toISOString();
    try {
      const { agentModules } = await import('../agents');
      const { executeAgent } = await import('../lib/agentRunner');
      const mod = agentModules['page_capture'];
      if (mod) {
        await executeAgent(env, mod, { scheduledTime }, 'cron', 'scheduled');
      }
    } catch (err) {
      logger.error('page_capture_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const { SITE_SCAN_MIN_BUDGET_MS, siteScriptTickBudgetMs, siteScriptTickDeadlineMs } = await import('../lib/site-script-scan');
      const budgetMs = siteScriptTickBudgetMs(event.scheduledTime, Date.now());
      if (budgetMs < SITE_SCAN_MIN_BUDGET_MS) {
        logger.info('site_script_watch_skipped_budget', { budgetMs });
      } else {
        const { agentModules } = await import('../agents');
        const { executeAgent } = await import('../lib/agentRunner');
        const mod = agentModules['site_script_watch'];
        // Absolute deadline (scheduledTime + window), not a relative budget:
        // executeAgent's own bookkeeping before the agent starts must not
        // stretch the scan past the tick window.
        const deadlineMs = siteScriptTickDeadlineMs(event.scheduledTime);
        if (mod) await executeAgent(env, mod, { scheduledTime, deadlineMs }, 'cron', 'scheduled');
      }
    } catch (err) {
      logger.error('site_script_watch_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Observer daily briefing: dedicated cron (41 0 * * *) ──
  //
  // Was `if (hour === 0)` inline-awaited at the TAIL of runThreatFeedScan in
  // the :07 tick — the heaviest tick of the day (cube_healer cold heal at
  // :12 until 2026-11-29, now :47; brand_scores :16, daily_snapshots :28, nrd_hagezi :29 all around
  // it). On 2026-11-10 the 00:07 tick died before reaching it (analyst
  // orphaned) and no observer row was written at all. Own invocation = fresh
  // budget, same once-a-day run (owner decision 2026-11-10). 00:41: minute 41
  // is off the */5 and */10 grids and used by no other trigger, after the
  // 00:28 snapshots run's 8-min budget, and it keeps Observer's day boundary
  // (it still reads the last 24h; Sunday weekly report gate `hour < 7`
  // still holds). Pivot-triggered runs stay on processAgentEvents.
  //
  // CRON-AUDIT (CLAUDE.md §6): EXACT event.cron match, no minute/hour gate
  // here or in agents/observer.ts. MUST stay above the mesh guard below.
  if (event.cron === OBSERVER_CRON) {
    try {
      const { agentModules } = await import('../agents');
      const { executeAgent } = await import('../lib/agentRunner');
      const mod = agentModules['observer'];
      if (mod) await executeAgent(env, mod, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('observer_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ─── Hourly tick: full agent mesh (7 * * * *, 15min CPU ceiling) ───
  // Shifted from :00 to :07 in Wave 1A so the hourly mesh no longer collides
  // with the */5 Navigator that fires at :00. Parity-checker was removed as a
  // dedicated cron (demoted to daily in Wave 6); it no longer runs here.
  if (event.cron !== '7 * * * *') {
    console.log(`[cron] Unexpected cron in hourly fall-through: ${event.cron} — skipping mesh`);
    return;
  }

  // ─── Flight Control: autonomous supervisor runs first every tick ───
  // Pass ExecutionContext via input so FC can ctx.waitUntil() scaled agent
  // runs instead of blocking the cron mesh for minutes (Wave 1B).
  try {
    const { flightControlAgent } = await import('../agents/flightControl');
    const { executeAgent } = await import('../lib/agentRunner');
    // NOTE: FC treats a present _executionCtx as "running inside the :07
    // cron" and defers cartographer scaling to the 9 * * * * cron. Don't
    // pass an ExecutionContext to FC from any other caller (e.g. a manual
    // route) without revisiting scaleAgents, or that caller drains nothing.
    await executeAgent(env, flightControlAgent, { _executionCtx: ctx }, 'cron', 'scheduled');
  } catch (err) {
    logger.error('flight_control_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // ─── Incident auto-resolve sweep ───
  // Walks open auto-created incidents and promotes ones whose
  // underlying symptoms have cleared from `investigating`/`identified`
  // → `monitoring`. Operator confirms `resolved` manually so flapping
  // signals can't prematurely retire an incident. Best-effort —
  // failure must not break the cron mesh.
  try {
    const { runIncidentRecoverySweep } = await import('../lib/incident-recovery');
    const result = await runIncidentRecoverySweep(env);
    if (result.recovered > 0 || result.stillFailing > 0) {
      console.log(
        `[cron] incident recovery: recovered=${result.recovered}, stillFailing=${result.stillFailing}, skipped=${result.skipped}`,
      );
    }
  } catch (err) {
    logger.error('incident_recovery_error', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ─── CertStream: ensure the CT-log tailing alarm chain is running ───
  // /start only (re)schedules the DO's 30 s alarm; it never polls inline.
  // `healthy` / `stats.connected` mean "processed CT tiles in the last 5 min"
  // (durableObjects/CertStreamMonitor.ts) — not "a socket object exists".
  try {
    const csId = env.CERTSTREAM_MONITOR.idFromName('certstream-primary');
    const csStub = env.CERTSTREAM_MONITOR.get(csId);
    const csResponse = await csStub.fetch(new Request('https://internal/start'));
    const csStatus = await csResponse.json() as {
      status: string;
      healthy?: boolean;
      reason?: string | null;
      stats?: { connected: boolean; certsProcessed: number; certsMatched: number; errors: number; fetchErrors?: number; skippedEntries?: number; lastCertAt?: number };
    };
    console.log(`[cron] CertStream pinged — status=${csStatus.status}, healthy=${csStatus.healthy}, processed=${csStatus.stats?.certsProcessed}, matched=${csStatus.stats?.certsMatched}, errors=${csStatus.stats?.errors}`);

    // Log to agent_activity_log for Flight Control visibility
    await logFlightControlActivity(env, 'health_check', `CertStream DO: ${csStatus.status}${csStatus.healthy ? '' : ` — ${csStatus.reason ?? 'not processing'}`}`, {
      healthy: csStatus.healthy === true,
      reason: csStatus.reason ?? null,
      certsProcessed: csStatus.stats?.certsProcessed,
      certsMatched: csStatus.stats?.certsMatched,
      errors: csStatus.stats?.errors,
      fetchErrors: csStatus.stats?.fetchErrors,
      skippedEntries: csStatus.stats?.skippedEntries,
      lastCertAt: csStatus.stats?.lastCertAt,
    }, csStatus.healthy === true ? 'info' : 'warning');
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[cron] CertStream ping failed:', errMsg);
    logger.error('certstream_ping_failed', { error: errMsg });
    await logFlightControlActivity(env, 'health_check', `CertStream DO ping failed: ${errMsg}`, { error: errMsg }, 'warning');
  }

  // ─── Flight Control v1: consume pending agent_events before cron jobs ───
  await processAgentEvents(env, ctx);

  // Use scheduledTime (the intended cron fire time) — NOT new Date().
  // Pre-work (Flight Control, CertStream, event processing) can push
  // wall-clock past the scheduled minute and skipping every job.
  const now = new Date(event.scheduledTime);
  const hour = now.getUTCHours();

  // ─── NEXUS workflow dispatch — fire EARLY, before any heavy inline awaits ───
  //
  // The previous placement (inside runThreatFeedScan at line ~860, after
  // sentinel + analyst) was never reached: 2026-05-13 diagnostics showed
  // zero `workflow_dispatched` activity_log rows at the 12/16/20 ticks
  // even though analyst was completing successfully. Root cause: analyst's
  // 113s inline await leaves the orchestrator parent worker out of CPU
  // before line 860 executes (same root as the chronic enricher drop
  // rate). Meanwhile FC's recoverStalledAgents kept dispatching nexus
  // inline every hour, creating fresh stuck-partial rows that perpetuated
  // the recovery loop.
  //
  // Moving dispatchWorkflow here — right after the prework block, before
  // runThreatFeedScan — means it fires while the worker still has a fresh
  // budget. ~50-100ms (KV read + workflow.create + KV put + activity_log
  // INSERT) is well within reach. dispatchWorkflow's internal try/catch
  // keeps a failure from breaking the orchestrator tick.
  if (hour % 4 === 0) {
    try {
      const result = await dispatchWorkflow(env, {
        activityDb: await telemetryStore(env),
        workflow: env.NEXUS_RUN,
        workflowName: 'nexus-run',
        agentId: 'nexus',
      });
      logger.info('nexus_workflow_dispatch', { outcome: result.kind, ...(result.kind === 'dispatched' ? { instance_id: result.instance_id } : {}) });
    } catch (err) {
      logger.error('nexus_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  const results: CronJobResult[] = [];

  // Threat feed scan + full agent mesh — runs every hourly tick.
  {
    const result = await runJob('threat_feed_scan', () => runThreatFeedScan(env, ctx, now));
    results.push(result);
  }

  // Enricher dispatch was relocated to the dedicated `8 * * * *` cron
  // trigger so it runs in its own Worker invocation with a fresh CPU
  // budget. The previous inline-await placement here was dropped on
  // 30-50% of ticks because the orchestrator's analyst inline-await
  // exhausted the parent worker before this line was reached.

  // 6-hourly agents — social_discovery + social_monitor + app_store_monitor
  // + dark_web_monitor were relocated to their own cron triggers in PR-Q
  // (15/13/14 */6 * * * respectively). They used to fire here gated on
  // hour % 6 === 0 but the orchestrator's analyst inline-await was
  // routinely exhausting the parent worker's CPU before reaching them,
  // forcing FC's recoverStalledAgents to catch up the gap. Now each runs
  // in its own Worker invocation with a fresh budget.
  //
  // Sentinel AI assessment of social mentions stays inline here because
  // it's a background ctx.waitUntil that doesn't block the cron mesh
  // and it depends on the freshly-pulled feed_pulled events from the
  // 7 * * * * tick (Sentinel/social-monitor handoff). Keeping it
  // attached to the hourly tick preserves the timing.
  if (hour % 6 === 0) {
    const { runSentinelSocialAssessment } = await import('../agents/sentinel');
    ctx.waitUntil(
      runSentinelSocialAssessment(env).catch(err =>
        logger.error('cron_sentinel_social_failed', { error: String(err) })
      )
    );
  }

  // ─── Weekly: Recon (auto_seeder) — Sundays at 05:00 UTC ───
  // Dispatched from inside the hourly orchestrator instead of a
  // dedicated cron entry because Cloudflare's cron parser rejects
  // '23 5 * * 0' even though it's standard 5-field cron syntax (CF
  // error 10100 at deploy time). Day-of-week + hour gate is fine
  // per the cron-audit rule (CLAUDE.md §6) — it operates on the
  // broader scheduledTime context rather than a minute literal.
  // Hourly cron fires at :07 so the actual run time is 05:07 UTC.
  // Per-tick, hour-only gates are re-checked against scheduledTime
  // — never against `new Date()` — to survive cron jitter.
  if (now.getUTCDay() === 0 && hour === 5) {
    try {
      const { autoSeederAgent } = await import('../agents/auto-seeder');
      const { executeAgent } = await import('../lib/agentRunner');
      await executeAgent(env, autoSeederAgent, {}, 'cron', 'scheduled');
    } catch (err) {
      logger.error('auto_seeder_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── Weekly: GeoIP Refresh — Sundays at 02:00 UTC (02:07 actual) ───
  // Polls MaxMind for a new GeoLite2-City release and re-imports
  // when the .sha256 fingerprint differs from the last successful
  // load. Most weeks are no-ops (one HTTPS HEAD + 70-byte GET; the
  // workflow's skip-if-current step exits before any heavy work).
  // When a new release is available, the workflow streams the ~80MB
  // archive, decompresses, and atomically swaps in the new ranges.
  // Cron-audit rule: hour-only gate, never minute. Sunday picked
  // because MaxMind ships Tue-Thu typically — we catch the latest
  // release within ~3 days.
  if (now.getUTCDay() === 0 && hour === 2) {
    try {
      const { geoipRefreshAgent } = await import('../agents/geoip-refresh');
      const { executeAgent } = await import('../lib/agentRunner');
      // ctx.waitUntil so the agent dispatch (which itself spawns a
      // long-running Workflow) doesn't block the rest of the
      // orchestrator tick.
      ctx.waitUntil(
        executeAgent(env, geoipRefreshAgent, {}, 'cron', 'scheduled').catch((err) => {
          logger.error('geoip_refresh_error', { error: err instanceof Error ? err.message : String(err) });
        }),
      );
    } catch (err) {
      logger.error('geoip_refresh_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Daily at 06:00 UTC: Observer briefing + threat narratives
  if (hour === 6) {
    const result = await runJob('observer_briefing', () => runObserverBriefing(env));
    results.push(result);

    // After Observer briefing: generate threat narratives for active brands with recent signals
    const narrativeResult = await runJob('threat_narratives', () => runThreatNarratives(env));
    results.push(narrativeResult);
  }

  // Daily at hour 13: per-user notification digest envelopes.
  // The briefing email itself moved to a dedicated `43 13 * * *` cron
  // trigger (see handleScheduled above) — gating it inside the hourly
  // mesh exhausted the worker budget every day before the briefing
  // could run, leaving the threat_briefings table without a single
  // `cron:daily` row for days. The digest envelope is lighter and
  // can stay here.
  if (hour === 13) {
    const digestResult = await runJob('notification_narrator', async () => {
      const { executeAgent } = await import('../lib/agentRunner');
      const { notificationNarratorAgent } = await import('../agents/notification_narrator');
      // 'scheduled', not the 'manual' default: a cron run gets the long
      // finalize backoff (finalizeOverloadBaseMs).
      await executeAgent(env, notificationNarratorAgent, {}, 'cron', 'scheduled');
    });
    results.push(digestResult);
  }

  // ─── CT monitor / lookalike / trademark: RELOCATED to dedicated crons ───
  //
  // S0.1 (Assessment 2026-07 §3.4 R1). These three scanners previously ran
  // here at the tail of the hourly tick, AFTER analyst's ~153s inline await
  // had already exhausted the worker's CPU/wall budget — so they dropped
  // ~67% of runs (lookalike + trademark each ran 9/24 in 24h; ct_monitor was
  // additionally invisible with no agent_runs telemetry — R2).
  //
  // Each now has its own cron trigger with a fresh per-invocation budget,
  // dispatched by exact event.cron match at the top of handleScheduled
  // (same escape-hatch template as enricher :08 / cartographer :09 /
  // strategist :12 / seclookup :21):
  //   ct_monitor      → 18 * * * *
  //   lookalike_check → 22 * * * *
  //   trademark_scan  → 23 * * * *
  // They are intentionally NOT dispatched here anymore — doing so would
  // double-run them every hour.

  // Log summary
  logger.info('cron_complete', {
    jobs_run: results.length,
    results: results.map(r => ({ job: r.job, status: r.status, ms: r.durationMs })),
  });

  // Store last cron run status in KV so the health endpoint can report it
  await env.CACHE.put('cron_last_run', JSON.stringify({
    timestamp: now.toISOString(),
    results,
  }), { expirationTtl: 7200 }); // 2 hour TTL
}

// ─── Flight Control v1: Agent Event Consumer ────────────────────

/** Pending events consumed per hourly tick. A NEXUS pivot burst is 7-11
 *  events; coalescing turns any number of them into one run per target, so
 *  reading the whole burst in one tick is what keeps it to ONE run (was 10:
 *  an 11-event burst left a straggler that cost a second run next tick). */
export const AGENT_EVENTS_PER_TICK = 50;

/** Events claimed 'processing' by an earlier consumer tick that never
 *  finalized them (worker killed, or the final batch lost to D1 overload).
 *  A tick claims and finalizes inside one invocation, so any 'processing'
 *  row created over an hour ago belongs to a dead tick. Marked 'failed', not
 *  re-queued: its dispatch may already have run, and a replay would be a
 *  duplicate observer run. Seeks idx on (status, priority, created_at).
 *  D1 accepts UPDATE … LIMIT (prod EXPLAIN QUERY PLAN, 2026-11-10: rowid
 *  list subquery over idx_agent_events_pending). */
export const STALE_PROCESSING_AGENT_EVENTS_SQL = `
      UPDATE agent_events
      SET status = 'failed'
      WHERE status = 'processing'
        AND created_at <= datetime('now', '-1 hour')
      LIMIT ?`;

/** Exported for tests (test/telemetry-agent-runs-cutover.test.ts). */
export async function processAgentEvents(env: Env, ctx: ExecutionContext): Promise<void> {
  // Best-effort sweep of a previous tick's unfinalized claims (see above).
  // Every DB that can hold agent_events (core, and TELEMETRY_DB when bound —
  // Track B1c): a claim lives on the DB its event was written to.
  try {
    let n = 0;
    for (const { db } of telemetryFamilyDbs(env)) {
      const swept = await db.prepare(STALE_PROCESSING_AGENT_EVENTS_SQL).bind(AGENT_EVENTS_PER_TICK * 4).run();
      n += swept.meta?.changes ?? 0;
    }
    if (n > 0) logger.warn('agent_events_stale_processing_failed', { count: n });
  } catch (err) {
    // The next tick retries; log so a persistently failing sweep is visible.
    logger.warn('agent_events_stale_sweep_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    // Pending events from telemetry ∪ core (one core part while the route is
    // 'core' — the old single read). Each event remembers the DB it came
    // from: its claim and its done/failed mark are written back THERE, so
    // core events still pending at the flip are drained, never stranded.
    type PendingRow = {
      id: string;
      event_type: string;
      source_agent: string;
      target_agent: string;
      payload_json: string | null;
      priority: number;
      created_at?: string | null;
    };
    const eventParts = await historyParts(env, 'agent_events');
    const tagged = await unionRowsWithPart<PendingRow>(eventParts, (p) => ({
      sql: `
      SELECT id, event_type, source_agent, target_agent, payload_json, priority, created_at
      FROM agent_events
      WHERE status = 'pending'
      ORDER BY priority ASC, created_at ASC
      LIMIT ?
    `,
      binds: [p.limit],
    }), {
      key: (r) => r.id,
      sort: (a, b) => (a.priority - b.priority) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
      limit: AGENT_EVENTS_PER_TICK,
    });
    const events = { results: tagged.map((t) => t.row) };
    const eventDb = new Map<string, D1Database>(tagged.map((t) => [t.row.id, t.part.writeDb ?? env.DB]));

    if (events.results.length === 0) return;

    // Log Flight Control event processing decision to activity log
    await logFlightControlActivity(env, 'scaling', `Processing ${events.results.length} pending agent events`, {
      eventCount: events.results.length,
      eventTypes: events.results.map(e => e.event_type),
    }, 'info');

    const { agentModules } = await import('../agents/index');
    const { executeAgent } = await import('../lib/agentRunner');
    const {
      planAgentEventDispatch, eventDispatchKey, parseDispatchCount, coalescedEventInput,
    } = await import('../lib/agent-event-dispatch');

    // Claim the whole tick's events up front (one batch) so a concurrent
    // consumer can't pick them up while their dispatch is planned.
    // One batch per DB (a D1 batch is single-database).
    const markBatches = (marks: Array<{ sql: string; ids: string[] }>): Array<{ db: D1Database; stmts: D1PreparedStatement[] }> => {
      const byDb = new Map<D1Database, D1PreparedStatement[]>();
      for (const { sql, ids } of marks) {
        for (const id of ids) {
          const db = eventDb.get(id) ?? env.DB;
          const list = byDb.get(db) ?? [];
          list.push(db.prepare(sql).bind(id));
          byDb.set(db, list);
        }
      }
      return [...byDb].map(([db, stmts]) => ({ db, stmts }));
    };
    const allIds = events.results.map((e) => e.id);
    for (const { db, stmts } of markBatches([{ sql: `UPDATE agent_events SET status = 'processing' WHERE id = ?`, ids: allIds }])) {
      await db.batch(stmts);
    }

    // Coalesce per target + per-UTC-day cap (lib/agent-event-dispatch.ts).
    // Telemetry events (target_agent NULL/'') are recorded, never dispatched.
    const utcDate = new Date().toISOString().slice(0, 10);
    const targets = [...new Set(events.results.map((e) => e.target_agent).filter((t): t is string => !!t))];
    const dispatchedToday = new Map<string, number>();
    for (const t of targets) {
      try {
        dispatchedToday.set(t, parseDispatchCount(await env.CACHE.get(eventDispatchKey(t, utcDate))));
      } catch { dispatchedToday.set(t, 0); /* best-effort: unknown count = 0 */ }
    }
    const plan = planAgentEventDispatch(events.results, dispatchedToday);

    const doneIds: string[] = [...plan.telemetryIds];
    const failedIds: string[] = [];

    for (const c of plan.capped) {
      doneIds.push(...c.eventIds);
      await logFlightControlActivity(env, 'scaling',
        `Event dispatch to ${c.target} capped (${c.dispatchedToday}/${c.cap} today) — ${c.eventIds.length} event(s) recorded, not dispatched`,
        { target_agent: c.target, event_ids: c.eventIds, dispatched_today: c.dispatchedToday, cap: c.cap }, 'info');
    }

    for (const d of plan.dispatches) {
      const mod = agentModules[d.target];
      if (!mod) {
        // target_agent was set but we don't have a module for it —
        // genuine misconfiguration worth surfacing.
        logger.warn('agent_event_unknown_target', {
          event_ids: d.eventIds,
          target_agent: d.target,
          event_type: d.event.event_type,
        });
        doneIds.push(...d.eventIds);
        continue;
      }
      try {
        ctx.waitUntil(
          executeAgent(env, mod, coalescedEventInput(d), "cron", "event"),
        );
        try {
          await env.CACHE.put(
            eventDispatchKey(d.target, utcDate),
            String((dispatchedToday.get(d.target) ?? 0) + 1),
            { expirationTtl: 2 * 24 * 3600 },
          );
        } catch { /* best-effort — worst case one extra run today */ }
        doneIds.push(...d.eventIds);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error('agent_event_processing_failed', {
          event_ids: d.eventIds,
          target_agent: d.target,
          error: message,
        });
        failedIds.push(...d.eventIds);
        await logFlightControlActivity(env, 'recovery', `Agent event processing failed for ${d.target}: ${message}`, {
          event_ids: d.eventIds,
          target_agent: d.target,
          event_type: d.event.event_type,
        }, 'warning');
      }
    }

    const finalBatches = markBatches([
      { sql: `UPDATE agent_events SET status = 'done', processed_at = datetime('now') WHERE id = ?`, ids: doneIds },
      { sql: `UPDATE agent_events SET status = 'failed' WHERE id = ?`, ids: failedIds },
    ]);
    // Under overload retry: the statements are idempotent, and a lost batch
    // would leave up to AGENT_EVENTS_PER_TICK rows 'processing' until the
    // next tick's stale sweep fails them.
    if (finalBatches.length > 0) {
      const { withD1Retry, D1_OVERLOAD_RETRY_BASE_MS } = await import('../lib/d1-retry');
      for (const { db, stmts } of finalBatches) {
        await withD1Retry(() => db.batch(stmts), {
          label: 'agent_events finalize',
          overloadBaseMs: D1_OVERLOAD_RETRY_BASE_MS,
        });
      }
    }

    logger.info('agent_events_processed', {
      count: events.results.length,
      dispatched: plan.dispatches.length,
      capped: plan.capped.length,
    });
  } catch (err) {
    logger.error('agent_events_consumer_error', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runJob(name: string, fn: () => Promise<void>): Promise<CronJobResult> {
  const start = Date.now();
  try {
    await fn();
    return { job: name, status: 'success', durationMs: Date.now() - start };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('cron_job_failed', { job: name, error: message });
    return { job: name, status: 'error', durationMs: Date.now() - start, details: message };
  }
}

// ─── Job Implementations ──────────────────────────────────────

/**
 * Wall-clock cap on the inline best-effort geo pass in runThreatFeedScan.
 * The pass is one D1 SELECT (≤500 rows via idx_threats_stuck_geo) plus up to
 * 5 ipinfo fetches (5s AbortSignal each) and per-row UPDATEs; under D1
 * saturation the SELECT alone can stall far longer than the whole pass is
 * worth. Cartographer owns geo, so giving up here loses nothing.
 */
export const INLINE_GEO_ENRICH_TIMEOUT_MS = 10_000;

/**
 * Runs `enrichThreatsGeo` raced against INLINE_GEO_ENRICH_TIMEOUT_MS. Never
 * throws. On timeout it logs `threat_feed_scan_geo_timeout` and returns; the
 * underlying promise cannot be cancelled and keeps running in the background
 * (it is deliberately NOT handed to ctx.waitUntil — optional work must not
 * extend the invocation). A rejection that lands after the timeout is caught
 * and logged as `threat_feed_scan_geo_late_error`, so it can never surface
 * as an unhandled rejection.
 */
export async function runInlineGeoEnrichment(
  env: Env,
  timeoutMs: number = INLINE_GEO_ENRICH_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const { enrichThreatsGeo } = await import('../lib/geoip');
    const work = enrichThreatsGeo(env.DB, env.CACHE).then(
      () => 'done' as const,
      (err: unknown) => {
        if (!timedOut) throw err;
        logger.warn('threat_feed_scan_geo_late_error', {
          error: err instanceof Error ? err.message : String(err),
          elapsed_ms: Date.now() - startedAt,
        });
        return 'late_error' as const;
      },
    );
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true; // set before any continuation, so a late rejection is logged, not rethrown
        resolve('timeout');
      }, timeoutMs);
    });
    const outcome = await Promise.race([work, timeout]);
    if (outcome === 'timeout') {
      logger.warn('threat_feed_scan_geo_timeout', {
        timeout_ms: timeoutMs,
        elapsed_ms: Date.now() - startedAt,
      });
    }
  } catch (e) {
    logger.error('threat_feed_scan_geo_error', { error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Called from handleScheduled() on the hourly orchestrator cron (7 * * * *).
 *
 * IMPORTANT: All time gates inside this function use hour-only checks.
 * Do NOT add minute-based gates — the cron fires at a single minute per hour
 * and any minute check that doesn't match that exact value silently kills
 * the gated code. If sub-hourly scheduling is needed, use Navigator
 * (every 5 min cron) or add a dedicated cron trigger.
 *
 * Bug history: The orchestrator was created with cron `0 * * * *` (hourly at :00).
 * On 2026-04-12 Wave 1A moved it to `7 * * * *` to decollide with Navigator.
 * The outer `minute === 0 || minute === 30` gate was not updated, silently
 * killing this function for ~22 hours until caught by static analysis.
 * Fix: all minute gates removed, hour-only gates retained (2026-04-12).
 *
 * Side effects of the fix: two pre-existing bugs were corrected at the same
 * time. The `minute === 15` lookalike check gate had been dead since the
 * original `0 * * * *` cron (never fired in production). The `minute % 5 === 0`
 * CT monitor gate was aspirational (it was hourly in practice because
 * 0 % 5 === 0 on the original cron). Both now run cleanly on the hourly cadence.
 */
async function runThreatFeedScan(env: Env, ctx: ExecutionContext, scheduledTime: Date): Promise<void> {
  const hour = scheduledTime.getUTCHours();

  // Geo enrichment used to run HERE, as the first await of the tick and
  // with no timeout. On 2026-11-09 (20:07 UTC) D1 was saturated around
  // :05-:07 and that optional step held the invocation until it died —
  // zero feeds pulled, and no `platform_feed_silent` because runAllFeeds
  // never ran (so never threw). Geo is owned by cartographer (`9 * * * *`)
  // now, so the inline pass runs AFTER feed ingestion, bounded by
  // INLINE_GEO_ENRICH_TIMEOUT_MS — see runInlineGeoEnrichment().

  // NOTE: domain→IP resolution moved to the dedicated Enricher job
  // (cron/enricher.ts). Coupling it to feed ingest meant a feed
  // failure could starve the enrichment pipeline. The Enricher now
  // owns it, with full activity logging and stall detection.

  // Feed ingestion — wrapped in try/catch so enrichment/social still run on failure.
  //
  // History note: this catch swallowed a thrown error for ~3 days during the
  // 2026-04-30 → 05-02 blackout (column-name typo in autoRecoverStalePausedFeeds,
  // fixed in 50cb1e4). The orchestrator kept ticking, enrichment + social feeds
  // ran from their own try/catch blocks below, but every ingest feed was silently
  // skipped because runAllFeeds threw before reaching per-feed dispatch. Nothing
  // surfaced to operators except a `logger.error` line that no human reads.
  //
  // The fix has two layers:
  //  1. Right here — when this catch fires, emit a platform_feed_silent alert
  //     directly with the throw message. Catches the specific shape (throw from
  //     runAllFeeds before per-feed dispatch).
  //  2. In flightControlAgent — a hourly watchdog that flags any enabled feed
  //     whose last_successful_pull is older than 3× its schedule_cron interval.
  //     Catches the broader symptom regardless of cause.
  const { runAllFeeds, runAllEnrichmentFeeds, enrichmentDeadlineForTick } = await import('../lib/feedRunner');
  let feedResult = { feedsRun: 0, totalNew: 0, feedsFailed: 0, feedsSkipped: 0, feedsTimedOut: 0, feedsDeferred: 0 };
  try {
    feedResult = await runAllFeeds(env, feedModules);
    logger.info('threat_feed_scan_feeds', {
      feedsRun: feedResult.feedsRun,
      totalNew: feedResult.totalNew,
      feedsFailed: feedResult.feedsFailed,
      feedsSkipped: feedResult.feedsSkipped,
      feedsTimedOut: feedResult.feedsTimedOut,
      feedsDeferred: feedResult.feedsDeferred,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[cron] INGEST FEEDS FAILED:', msg);
    logger.error('ingest_feeds_error', { error: msg });

    // Layer 1: surface the throw immediately as a platform notification so
    // operators don't have to wait for the FC watchdog tick (or worse, for
    // someone to manually run diagnostics) to find out ingestion is dead.
    // Notification failures must never break the cron — wrap and swallow.
    try {
      await emitPlatformNotification(env, 'platform_feed_silent',
        renderPlatformFeedSilent({
          feed_ids: '(runAllFeeds threw before per-feed dispatch)',
          feed_count: 0,
          worst_ratio: 0,
          worst_feed: 'runAllFeeds',
          worst_hours_since_pull: 0,
          cause_hint: msg,
        })
      );
    } catch (notifyErr) {
      logger.error('ingest_feeds_alert_emit_failed', {
        error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
      });
    }
  }

  // Best-effort geo enrichment — after ingestion so it can never starve it,
  // and wall-clock bounded so it can't hold the rest of the tick either.
  // Nothing below depends on it (cartographer and the 4-hourly enrichment
  // pipeline own geo); sentinel's totalNew gate reads feedResult only.
  await runInlineGeoEnrichment(env);

  // ─── API Key Health Check: log presence of enrichment API keys ───
  {
    const keyStatus = {
      GREYNOISE_API_KEY: !!env.GREYNOISE_API_KEY,
      SECLOOKUP_API_KEY: !!env.SECLOOKUP_API_KEY,
      VIRUSTOTAL_API_KEY: !!env.VIRUSTOTAL_API_KEY,
      ABUSEIPDB_API_KEY: !!env.ABUSEIPDB_API_KEY,
      // Web Risk Lookup (google_safe_browsing feed) authenticates with the service account.
      GOOGLE_SERVICE_ACCOUNT_JSON: !!env.GOOGLE_SERVICE_ACCOUNT_JSON,
    };
    const missing = Object.entries(keyStatus).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length > 0) {
      console.warn(`[cron] Missing API keys: ${missing.join(', ')}`);
      logger.warn('enrichment_api_keys_missing', { missing, present: Object.entries(keyStatus).filter(([, v]) => v).map(([k]) => k) });
    } else {
      console.log('[cron] All enrichment API keys present');
    }
  }

  // Enrichment feeds (SURBL, VirusTotal, …) — run AFTER ingest feeds
  try {
    const enrichmentNames = Object.keys(enrichmentModules);
    console.log(`[cron] About to run enrichment feeds...`);
    console.log(`[cron] Enrichment modules registered: ${enrichmentNames.join(', ')}`);
    // Deadline anchored to the tick's scheduledTime, so enrichment can never
    // push the rest of this tick past the invocation's wall-clock limit
    // however long the feed pool above ran (ENRICHMENT_TICK_DEADLINE_MS).
    const enrichResult = await runAllEnrichmentFeeds(env, enrichmentModules, {
      deadline: enrichmentDeadlineForTick(scheduledTime.getTime()),
    });
    console.log(`[cron] Enrichment feeds complete: run=${enrichResult.feedsRun} enriched=${enrichResult.totalEnriched} failed=${enrichResult.feedsFailed} skipped=${enrichResult.feedsSkipped}`);
    logger.info('threat_feed_scan_enrichment_feeds', {
      feedsRun: enrichResult.feedsRun,
      totalEnriched: enrichResult.totalEnriched,
      feedsFailed: enrichResult.feedsFailed,
      feedsSkipped: enrichResult.feedsSkipped,
      feedsTimedOut: enrichResult.feedsTimedOut,
      feedsDeferred: enrichResult.feedsDeferred,
    });
  } catch (err) {
    console.error('[cron] ENRICHMENT FEEDS FAILED:', err instanceof Error ? err.message : String(err));
    logger.error('enrichment_feeds_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // Social intelligence feeds (Reddit, GitHub) — insert into social_mentions.
  // Same tick deadline as enrichment: after a slow ingest/enrichment the
  // social feeds are deferred, so the tail below (enrichment pipeline,
  // brand match, Sentinel, agent dispatch) always gets a chance to run.
  try {
    const { runAllSocialFeeds } = await import('../lib/feedRunner');
    const socialResult = await runAllSocialFeeds(env, socialModules, {
      deadline: enrichmentDeadlineForTick(scheduledTime.getTime()),
    });
    console.log(`[cron] Social feeds complete: run=${socialResult.feedsRun} new=${socialResult.totalNew} failed=${socialResult.feedsFailed} skipped=${socialResult.feedsSkipped}`);
    logger.info('threat_feed_scan_social_feeds', {
      feedsRun: socialResult.feedsRun,
      totalNew: socialResult.totalNew,
      feedsFailed: socialResult.feedsFailed,
      feedsSkipped: socialResult.feedsSkipped,
      feedsTimedOut: socialResult.feedsTimedOut,
      feedsDeferred: socialResult.feedsDeferred,
    });

    // Trigger Watchdog if there are unclassified social mentions
    if (socialResult.totalNew > 0) {
      try {
        const socialBacklog = await env.DB.prepare(
          "SELECT COUNT(*) as count FROM social_mentions WHERE status = 'new'"
        ).first<{ count: number }>();
        if ((socialBacklog?.count ?? 0) > 0) {
          const { agentModules: socialAgents } = await import('../agents/index');
          const watchdogMod = socialAgents["watchdog"];
          if (watchdogMod) {
            const { executeAgent: runAgent } = await import('../lib/agentRunner');
            await runAgent(env, watchdogMod, { trigger: 'social_feeds', backlog: socialBacklog?.count ?? 0 }, 'cron', 'event');
            logger.info('social_feeds_triggered_watchdog', { backlog: socialBacklog?.count ?? 0 });
          }
        }
      } catch (watchdogErr) {
        logger.error('social_feeds_watchdog_trigger_error', { error: watchdogErr instanceof Error ? watchdogErr.message : String(watchdogErr) });
      }
    }
  } catch (err) {
    console.error('[cron] SOCIAL FEEDS FAILED:', err instanceof Error ? err.message : String(err));
    logger.error('social_feeds_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // Enrichment pipeline
  //
  // Cadence gate (2026-05-16 cost sweep): runs at hour % 4 === 0
  // (00/04/08/12/16/20 UTC = 6×/day) instead of every hourly tick
  // (24×/day). Each invocation issues 5 COUNT(*) diagnostics +
  // touches every stage (DNS, geo, RDAP, brand, ranking, corroboration,
  // provider-counts sync). Most stages also run from dedicated
  // dispatch paths (Navigator dns-backfill every 5min, Cartographer
  // geo every hour, brand-match backfill below, Stage 4c gated to
  // 6h via KV stamp). 6×/day was empirically sufficient before the
  // hourly bump that came with the audit work.
  //
  // The manual /api/threats/enrich-all path remains hourly-or-on-demand
  // — operators can force a run when triaging.
  if (hour % 4 === 0) {
    try {
      const { runEnrichmentPipeline } = await import('../lib/enrichment');
      const enrichResult = await runEnrichmentPipeline(env);
      logger.info('threat_feed_scan_enrichment', {
        dnsResolved: enrichResult.dnsResolved,
        geoEnriched: enrichResult.geoEnriched,
        whoisEnriched: enrichResult.whoisEnriched,
        brandsMatched: enrichResult.brandsMatched,
        domainRanksChecked: enrichResult.domainRanksChecked,
      });
    } catch (err) {
      logger.error('threat_feed_scan_enrichment_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Brand match backfill (2 rounds)
  // No pre-count here: the bare COUNT(*) of unlinked threats (~1M rows,
  // ~30M reads/24h) only fed a `> 0` gate, and runBrandMatchBackfill
  // already opens with its own capped pending probe that returns before
  // any other read when there is no work.
  try {
    // runBrandMatchRounds also stops after a round that matched nothing.
    const { runBrandMatchRounds } = await import('../handlers/admin');
    const bf = await runBrandMatchRounds(env, 2);
    if (bf.checked > 0) {
      logger.info('threat_feed_scan_brand_match', {
        pending: bf.pending, pending_capped: bf.pending_capped, matched: bf.matched, rounds: bf.rounds_run,
      });
    }
  } catch (err) {
    logger.error('threat_feed_scan_brand_match_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // Email security scan (10 brands/cycle)
  try {
    const pendingEmail = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM brands WHERE email_security_scanned_at IS NULL AND canonical_domain IS NOT NULL"
    ).first<{ n: number }>();
    const emailPending = pendingEmail?.n ?? 0;
    if (emailPending > 0) {
      const { runEmailSecurityScan, saveEmailSecurityScan, previousSpfLoader } = await import('../email-security');
      const brandsToScan = await env.DB.prepare(`
        SELECT b.id, COALESCE(b.canonical_domain, LOWER(b.name)) AS domain
        FROM brands b
        LEFT JOIN threats t ON t.target_brand_id = b.id AND t.status = 'active'
        WHERE b.email_security_scanned_at IS NULL
          AND (b.canonical_domain IS NOT NULL OR b.name IS NOT NULL)
        GROUP BY b.id
        ORDER BY COUNT(t.id) DESC
        LIMIT 10
      `).all<{ id: number; domain: string }>();
      let scanned = 0;
      for (const brand of brandsToScan.results) {
        try {
          const scanResult = await runEmailSecurityScan(brand.domain, { previousSpf: previousSpfLoader(env.DB, brand.id), spfRdap: spfRdapChecker(env) });
          await saveEmailSecurityScan(env.DB, brand.id, scanResult);
          await env.DB.prepare(
            "UPDATE brands SET email_security_score = ?, email_security_grade = ?, email_security_dmarc_policy = ?, email_security_scanned_at = datetime('now') WHERE id = ?"
          ).bind(scanResult.score, scanResult.grade, scanResult.dmarc.policy, brand.id).run();
          scanned++;
        } catch (e) {
          logger.error('threat_feed_scan_email_security_brand_error', { domain: brand.domain, error: e instanceof Error ? e.message : String(e) });
        }
      }
      logger.info('threat_feed_scan_email_security', { pending: emailPending, scanned });
    }
  } catch (err) {
    logger.error('threat_feed_scan_email_security_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // Email grade change detection — compare latest scan with previous grade.
  // Only recently scanned brands can carry a NEW grade change, so a 23h window
  // bounds the join to that set (plan: SEARCH b USING idx_brands_email_scan_due
  // + idx_ess_brand_scanned) instead of joining all brands × email_security_scans
  // (~535K rows) with a correlated MAX subquery every hourly tick (~33M D1
  // reads/day, measured 2026-10-14). 23h is wide enough to survive a long
  // orchestrator outage, and stays under the 24h dedupe below so a change seen
  // on several ticks inside the window never alerts twice. Side effect,
  // intended: a change is no longer re-detected for up to 7 days (until the
  // next scan), so it stops re-alerting once the 24h dedupe lapses.
  try {
    // Only pairs graded under the current scoring rubric count — a rubric
    // change updates stored grades silently (lib/email-grade-change.ts).
    const { findEmailGradeChanges } = await import('../lib/email-grade-change');
    const gradeChanges = { results: await findEmailGradeChanges(env.DB) };

    for (const change of gradeChanges.results) {
      // Check if we already created an alert for this grade transition recently
      const existing = await env.DB.prepare(
        `SELECT id FROM alerts
         WHERE brand_id = ? AND alert_type = 'email_grade_change'
           AND created_at >= datetime('now', '-24 hours')
         LIMIT 1`
      ).bind(change.brand_id).first<{ id: string }>();

      if (existing) continue;

      // Determine severity based on direction and resulting grade
      const degraded = ['F', 'D'].includes(change.current_grade);
      const severity = degraded ? 'HIGH' : 'MEDIUM';

      // brand_profiles retired (R8, 2026-05-07). Email-grade-change
      // alerts are tenant-scoped at read time via brand_id → org_brands,
      // so creation attributes to a stable 'system' userId. The legacy
      // path looked up an owning user via brand_profiles; that table
      // is dead.
      const userId = 'system';

      await createAlert(env.DB, {
        brandId: change.brand_id,
        userId,
        alertType: 'email_grade_change',
        severity: severity as 'HIGH' | 'MEDIUM',
        title: `Email security grade changed: ${change.previous_grade} → ${change.current_grade}`,
        summary: `${change.name} email security grade changed from ${change.previous_grade} to ${change.current_grade}.${degraded ? ' The domain now has weak spoofing protection — phishing attacks are more likely to succeed.' : ''}`,
        details: {
          brand_name: change.name,
          previous_grade: change.previous_grade,
          current_grade: change.current_grade,
        },
        sourceType: 'email_security_scan',
      }, { env, waitUntil: (p) => ctx.waitUntil(p) });

      logger.info('email_grade_change_alert', {
        brand_id: change.brand_id,
        brand_name: change.name,
        previous_grade: change.previous_grade,
        current_grade: change.current_grade,
        severity,
      });
    }

    if (gradeChanges.results.length > 0) {
      logger.info('email_grade_change_detection', { changes_detected: gradeChanges.results.length });
    }
  } catch (err) {
    logger.error('email_grade_change_detection_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // (The hourly Haiku "AI attribution" batch that ran here was removed in
  // AI_STRATEGY_2026-10 Phase 1 #27 — it called a failing API every tick
  // and spent a full-table COUNT(*) over threats to decide whether to.
  // Rule-based brand attribution is the brand-match step above.)

  // Threat feed sync (PhishTank, URLhaus signals)
  try {
    const { runThreatFeedSync } = await import('../threat-feeds');
    const syncResult = await runThreatFeedSync(env);
    logger.info('threat_feed_scan_sync', {
      phishtank: `${syncResult.phishtank.matched}/${syncResult.phishtank.fetched}`,
      urlhaus: `${syncResult.urlhaus.matched}/${syncResult.urlhaus.fetched}`,
    });
  } catch (err) {
    logger.error('threat_feed_scan_sync_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // ─── AI Agents ─────────────────────────────────────────────────
  const { agentModules: allAgents } = await import('../agents/index');
  const { executeAgent } = await import('../lib/agentRunner');

  // Sentinel: event-triggered on new data
  if (feedResult.totalNew > 0) {
    try {
      const mod = allAgents["sentinel"];
      if (mod) {
        // Cap Sentinel's D1 retry deadlines at the tick's own cut-off so an
        // overload can't push the rest of this tick past its wall-clock limit.
        const { SENTINEL_TICK_GRACE_MS } = await import('../agents/sentinel');
        await executeAgent(env, mod, {
          newItems: feedResult.totalNew,
          tickDeadlineMs: enrichmentDeadlineForTick(scheduledTime.getTime()) + SENTINEL_TICK_GRACE_MS,
        }, "cron", "event");
      }
    } catch (err) {
      logger.error('threat_feed_scan_sentinel_error', { error: err instanceof Error ? err.message : String(err) });
    }

    // Write feed_pulled event for traceability ONLY (target_agent = NULL).
    //
    // Pre-PR-L this was target_agent='cartographer' so the agent_events
    // consumer would dispatch cart on every feed pull. Now redundant —
    // cart runs from its own `9 * * * *` cron (PR-F) AND from FC's
    // scaleAgents on backlog growth. The event-driven dispatch was
    // creating a 3rd cart instance per hour for no incremental
    // throughput. Keeping the event as a forensic record of "sentinel
    // just produced N new items" — operators read it via
    // agent_activity_log / diagnostics, no auto-dispatch needed.
    try {
      await (await telemetryStore(env)).prepare(`
        INSERT INTO agent_events (id, event_type, source_agent, target_agent, payload_json, priority, status)
        VALUES (?, 'feed_pulled', 'sentinel', NULL, ?, 2, 'pending')
      `).bind(crypto.randomUUID(), JSON.stringify({ newItems: feedResult.totalNew, trigger: 'immediate' })).run();
    } catch (err) {
      logger.error('sentinel_event_write_error', { error: err instanceof Error ? err.message : String(err) });
    }

    // Cartographer — dispatched from Flight Control via scaleAgents
    // (agent-module path). The Workflow dispatch that previously lived
    // here stopped firing around Apr 19 (symptom: zero entries in
    // agent_activity_log for cartographer/nexus from that date onward).
    // Until the Workflow platform issue is root-caused, Flight Control's
    // scaleAgents call keeps Cart backlog draining via the agent module;
    // no additional orchestrator dispatch needed here.
  }

  // Analyst agent — runs every hourly tick.
  // Inline await for the same reason as sparrow / strategist (PR #832):
  // ctx.waitUntil silently drops runs when the orchestrator invocation
  // is killed first. Analyst's avg duration is ~40-60s — fits comfortably
  // under the 15-min cron CPU ceiling alongside the other inline awaits.
  {
    try {
      const mod = allAgents["analyst"];
      if (mod) {
        await executeAgent(env, mod, {}, "cron", "scheduled");
      }
    } catch (err) {
      logger.error('threat_feed_scan_analyst_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Cartographer: see note above. Flight Control handles it via scaleAgents.

  // Strategist relocated to its dedicated cron in PR-Q (STRATEGIST_CRON,
  // `12 */6 * * *` since 2026-12-09, was `10 */6 * * *`).
  // Was here as `hour % 6 === 0` inline await but routinely failed to
  // run when the orchestrator's parent worker exhausted its CPU budget
  // on analyst's 113s inline await above. FC's recoverStalledAgents
  // was catching up the gap — now unnecessary.

  // NEXUS workflow dispatch was relocated to handleScheduled() — fires
  // BEFORE runThreatFeedScan is entered so it isn't blocked behind the
  // analyst inline-await that exhausts the parent worker's CPU budget
  // (see the comment block above the dispatch site in handleScheduled).

  // Attributor — Phase C of the Threat Actors rebuild. Classifies
  // NEXUS clusters by responsible threat actor via Haiku, then writes
  // threat_attributions rows so the Threat Actors page surfaces real
  // cluster→actor links instead of static seed data.
  //
  // Dispatched at hour % 4 === 1 so it runs the cron tick AFTER NEXUS
  // (which writes/refreshes clusters at hour % 4 === 0). This gives
  // any new clusters a one-hour settling window before the attributor
  // tries to classify them. Bounded by CLUSTER_BATCH per run.
  if (hour % 4 === 1) {
    try {
      const mod = allAgents["attributor"];
      if (mod) {
        await executeAgent(env, mod, {}, "cron", "scheduled");
      }
    } catch (err) {
      logger.error('attributor_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // News Watcher — Phase D of the Threat Actors rebuild. Polls a
  // configured set of threat-intel RSS / Atom feeds (CISA, Microsoft
  // Threat Intel, Mandiant), extracts actor + geopolitical context
  // via Haiku, and writes news_articles + threat_actors upserts +
  // geopolitical_campaigns rows.
  //
  // Dispatched at hour % 6 === 2 — jittered off NEXUS (% 4 === 0),
  // Attributor (% 4 === 1), and Sparrow / Strategist (% 6 === 0)
  // so we don't pile Haiku throughput on the same tick. Bounded by
  // ARTICLES_PER_RUN per run.
  if (hour % 6 === 2) {
    try {
      const mod = allAgents["news_watcher"];
      if (mod) {
        await executeAgent(env, mod, {}, "cron", "scheduled");
      }
    } catch (err) {
      logger.error('news_watcher_dispatch_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Sparrow relocated to dedicated `11 */6 * * *` cron in PR-Q.
  // Same rationale as strategist above — was getting starved by the
  // orchestrator's heavy inline awaits.

  // Daily assessments — daily at midnight UTC. The Observer run that used
  // to sit here moved to its dedicated `41 0 * * *` cron (OBSERVER_CRON,
  // handleScheduled) on 2026-11-10 so it can't be starved by this tick.
  if (hour === 0) {
    try {
      const { runDailyAssessments } = await import('../brand-threat-correlator');
      const assessResult = await runDailyAssessments(env);
      logger.info('threat_feed_scan_daily_assessments', {
        brandsAssessed: assessResult.brandsAssessed,
        highRiskBrands: assessResult.highRiskBrands,
        scoreSpikes: assessResult.scoreSpikes,
      });
    } catch (err) {
      logger.error('threat_feed_scan_daily_assessments_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Pathfinder — DEMOTED TO MANUAL TRIGGER 2026-04-29 (Phase 2.6 of
  // agent audit). The previous daily 03:00 UTC dispatch produced 1
  // run/24h and 0 records over 7d; the lead-creation Phase 1 was
  // throttled to once per 7 days via KV anyway. Operators now trigger
  // explicitly via POST /api/agents/pathfinder/trigger when sales
  // intelligence is desired. Resurrect by reverting this commit.

  // Daily snapshots — MOVED to the dedicated `28 0,12 * * *` cron
  // (handlers/dailySnapshots.ts, branch at the top of handleScheduled).
  // This tail block was routinely starved before reaching it, and its
  // "any row today" fallback could not see a missing entity TYPE — prod
  // lost provider snapshots on 11 of ~23 days. Same fix as PR-T.

  // ── Abuse mailbox classifier ──
  //
  // Moved to its own dedicated `17 * * * *` cron in PR-AY (handler at
  // the top of handleScheduled, alongside enricher/cartographer).
  // Reason: this block was positioned LATE in runThreatFeedScan (after
  // every heavy agent dispatch), and the orchestrator routinely hit
  // its CPU/wall ceiling before reaching here. Production evidence:
  // last Haiku call 2026-05-17 04:17 UTC, despite pending rows
  // arriving in the meantime.
  //
  // Same starvation pattern + same fix template as PR-E (enricher),
  // PR-F (cartographer), PR-Q (strategist/sparrow/etc). The new cron
  // dispatch runs with a fresh per-invocation budget.

  // NOTE: daily brand-score batch (computeBrandScoresBatch) was
  // gated on `hour === 0` here but routinely never executed —
  // analyst inline-await + scan workload exhausted the worker
  // before reaching this line, leaving `brand_score_snapshots`
  // at 0 rows since the feature shipped (and the Brands page
  // Improving/Declining cards permanently empty). PR-T moved
  // it to a dedicated `16 0 * * *` cron with its own CPU budget.

  // CT-driven brand candidate aggregator. Runs once daily at hour===0.
  // Surfaces apex domains seen ≥3x across ≥2 distinct issuers in the
  // last 30 days as proposed brand candidates for operator review.
  // Existing brands and existing candidates are skipped.
  if (hour === 0) {
    try {
      const { aggregateBrandCandidates } = await import('../lib/brand-candidates');
      const summary = await aggregateBrandCandidates(env);
      logger.info('brand_candidates_aggregator', summary);
    } catch (err) {
      logger.error('brand_candidates_aggregator_error', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

async function runSocialDiscovery(env: Env): Promise<void> {
  // Dispatch via executeAgent so every run lands in agent_runs / agent_outputs,
  // respects the circuit breaker, and surfaces in Flight Control + the Agents UI.
  const { executeAgent } = await import('../lib/agentRunner');
  const { socialDiscoveryAgent } = await import('../agents/socialDiscovery');
  await executeAgent(env, socialDiscoveryAgent, {}, 'orchestrator', 'scheduled');
}

async function runSocialMonitor(env: Env): Promise<void> {
  // Dispatch via executeAgent so every run lands in agent_runs / agent_outputs,
  // respects the circuit breaker, and surfaces in Flight Control + the Agents UI.
  const { executeAgent } = await import('../lib/agentRunner');
  const { socialMonitorAgent } = await import('../agents/socialMonitor');
  await executeAgent(env, socialMonitorAgent, {}, 'orchestrator', 'scheduled');
}

async function runAppStoreMonitor(env: Env): Promise<void> {
  // Dispatch via executeAgent so every run lands in agent_runs / agent_outputs,
  // respects the circuit breaker, and surfaces in Flight Control + the Agents UI.
  // With no input this is the HEALTH CHECK run (no iTunes calls — the search
  // runs on GitHub Actions and arrives via POST /api/internal/app-store/ingest).
  const { executeAgent } = await import('../lib/agentRunner');
  const { appStoreMonitorAgent } = await import('../agents/appStoreMonitor');
  await executeAgent(env, appStoreMonitorAgent, {}, 'orchestrator', 'scheduled');
}

async function runDarkWebMonitor(env: Env): Promise<void> {
  // Dispatch via executeAgent so every run lands in agent_runs / agent_outputs,
  // respects the circuit breaker, and surfaces in Flight Control + the Agents UI.
  const { executeAgent } = await import('../lib/agentRunner');
  const { darkWebMonitorAgent } = await import('../agents/darkWebMonitor');
  await executeAgent(env, darkWebMonitorAgent, {}, 'orchestrator', 'scheduled');
}

async function runObserverBriefing(env: Env): Promise<void> {
  // Daily Tranco import + brand matching (runs at 06:00 UTC).
  // Daily cron pulls top 100K. First run after deploy will INSERT the
  // delta (~90K rows) which takes ~90s of D1 batch time — well within
  // the orchestrator tick's compute budget when wrapped via the
  // existing await pattern. Subsequent daily runs are mostly dedupe-
  // skips + a small UPDATE pass for ranks that drifted week-over-week
  // (fast — single-digit seconds).
  try {
    const { handleImportTranco, runBrandMatchRounds } = await import('../handlers/admin');
    const fakeReq = new Request('https://localhost/api/admin/import-tranco', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 100000 }),
    });
    const trancoRes = await handleImportTranco(fakeReq, env);
    const trancoData = await trancoRes.json() as { success: boolean; data?: { imported: number; updated?: number; message: string } };
    logger.info('observer_briefing_tranco', { message: trancoData.data?.message ?? 'unknown' });
    if (trancoData.data?.imported && trancoData.data.imported > 0) {
      const postImport = await runBrandMatchRounds(env, 5);
      logger.info('observer_briefing_post_tranco_match', { matched: postImport.matched, rounds: postImport.rounds_run });
    }
  } catch (err) {
    logger.error('observer_briefing_tranco_error', { error: err instanceof Error ? err.message : String(err) });
  }

  // NOTE: brand logo/HQ + sector/RDAP enrichment moved to the dedicated
  // Enricher job (cron/enricher.ts). Running it once per day from inside
  // Observer was a single point of failure with no observability and no
  // retries. The Enricher now owns it on every cron tick.

  // Seed Strategist agent
  try {
    const { seedStrategistAgent } = await import('../agents/seed-strategist');
    const { executeAgent } = await import('../lib/agentRunner');
    await executeAgent(env, seedStrategistAgent, {}, "cron", "scheduled");
  } catch (err) {
    logger.error('observer_briefing_seed_strategist_error', { error: err instanceof Error ? err.message : String(err) });
  }
}

async function runCTMonitor(env: Env): Promise<void> {
  // Wrapped in executeAgent (agent_id 'ct_monitor') so the sweep writes
  // agent_runs on start + completion (plus an agent_outputs diagnostic)
  // — making CT monitoring visible to Flight Control's stall watchdog
  // and platform-diagnostics (R2). The heavy SQL stays in
  // scanners/ct-monitor.ts pollCertificates; the agent module is a thin
  // wrapper (agents/ct-monitor.ts). ONE agent_runs row per dedicated-cron tick.
  const { ctMonitorAgent } = await import('../agents/ct-monitor');
  const { executeAgent } = await import('../lib/agentRunner');
  await executeAgent(env, ctMonitorAgent, {}, 'cron', 'scheduled');
}

async function runLookalikeDomainCheck(env: Env): Promise<void> {
  // Phase 3.8 of agent audit: lookalike-scanner now goes through
  // the standard runner. ONE agent_runs row per hourly tick covers
  // all rows scanned by the underlying checkLookalikeBatch loop.
  // Per-row AI calls (Haiku) stay attributed to 'lookalike_scanner'
  // in budget_ledger via the existing analyzeWithHaiku path.
  const { lookalikeScannerAgent } = await import('../agents/lookalike-scanner');
  const { executeAgent } = await import('../lib/agentRunner');
  await executeAgent(env, lookalikeScannerAgent, {}, 'cron', 'scheduled');
}

async function runTrademarkScan(env: Env): Promise<void> {
  // Phase 1 trademark correlation — internal-only (no external calls / AI).
  // Runs on its own dedicated cron ('23 * * * *') like ct_monitor ('18')
  // + lookalike ('22'). ONE agent_runs row per tick. See scanners/trademark-monitor.ts.
  const { trademarkMonitorAgent } = await import('../agents/trademarkMonitor');
  const { executeAgent } = await import('../lib/agentRunner');
  await executeAgent(env, trademarkMonitorAgent, {}, 'cron', 'scheduled');
}

async function runThreatNarratives(env: Env): Promise<void> {
  const { narratorAgent } = await import('../agents/narrator');
  const { executeAgent } = await import('../lib/agentRunner');

  const result = await executeAgent(env, narratorAgent, {}, 'cron', 'scheduled');

  logger.info('threat_narratives_complete', {
    status: result.status,
    narratives_generated: result.result?.itemsCreated ?? 0,
    brands_checked: (result.result?.output as { brands_checked?: number } | undefined)?.brands_checked ?? 0,
  });
}

// ─── Flight Control Activity Logger ──────────────────────────
async function logFlightControlActivity(
  env: Env,
  eventType: string,
  message: string,
  metadata: Record<string, unknown>,
  severity: 'info' | 'warning' | 'critical'
): Promise<void> {
  try {
    await (await telemetryStore(env)).prepare(`
      INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity)
      VALUES (?, 'flight_control', ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      eventType,
      message,
      JSON.stringify(metadata),
      severity
    ).run();
  } catch {
    // Don't let activity logging failures break the cron
  }
}
