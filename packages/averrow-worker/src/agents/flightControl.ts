/**
 * Flight Control Agent — Autonomous Supervisor.
 *
 * Runs on every cron tick (before all other agents). Responsibilities:
 * - Measure backlogs (cartographer enrichment, analyst scoring)
 * - Check agent health and detect stalled agents
 * - Enforce daily AI token budget (throttle analyst at 80%, observer at 90%)
 * - Scale up agents with parallel instances when backlogs grow
 * - Auto-recover stalled agents
 * - Log all decisions to agent_activity_log
 */

import { familyStore, resolveTelemetry, telemetryDbFor, telemetryStore } from "../lib/db-route";
import { byDesc, historyParts, unionAggregateFirst, unionFirst, unionGrouped } from "../lib/telemetry-read";
import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from "../lib/agentRunner";
import type { Env } from "../types";
import { BudgetManager, fetchAnthropicUsageReport } from "../lib/budgetManager";
import type { BudgetStatus, AgentBudgetLimits, ThrottleLevel } from "../lib/budgetManager";
import { createNotification } from "../lib/notifications";
import { AI_OUTAGE_MIN_ATTEMPTS, parseNewestFailure } from "../lib/haiku";
import { dohTxtLookup, parseDmarcPolicy } from "../lib/doh";
import { transitionStatus as transitionIncidentStatus } from "../lib/incidents";
import {
  emitPlatformNotification,
  renderPlatformAgentStalled,
  renderPlatformFeedAutoPaused,
  renderPlatformFeedSilent,
  renderPlatformBriefingSilent,
  renderPlatformDmarcRampReminder,
  renderPlatformD1WritesPhase2Review,
  renderPlatformAiSpendBurst,
  renderPlatformCronMissed,
  renderPlatformEnrichmentStuck,
  renderPlatformDnsQueueDrift,
  renderPlatformDnsQueueStalled,
  renderPlatformDnsQueueReaperStalled,
  renderPlatformAbuseClassifierSilent,
  renderPlatformAiCallsFailing,
  renderPlatformSpamTrapSeedingStalled,
  renderPlatformSpamTrapCaptureStale,
  renderPlatformAbuseMailboxInboundStale,
  renderPlatformGeoipRefreshStalled,
  renderPlatformWorkflowDispatchSilent,
  // NX6: previously-unwired templates.
  renderPlatformD1BudgetWarn,
  renderPlatformD1BudgetBreach,
  renderPlatformFeedAtRisk,
  renderPlatformProviderEscalation,
} from "../lib/platform-templates";
import { getBudgetState, DAILY_BUDGET, WARN_THRESHOLD, fetchBillingCycleMetrics, fetchRecentWindowMetrics, WRITES_INCLUDED_QUOTA } from "../lib/d1-budget";
import { getLastDispatchAt, getCooldownUntil } from "../lib/workflow-dispatch";
import { getWorkflowAgentStats } from "../lib/workflow-agent-stats";
import { PRIVATE_IP_SQL_FILTER } from "../lib/geoip";
import { evaluateGeoipStall, type GeoipStallWatch } from "../lib/geoip-stall";
import { parseCronIntervalMs } from "../lib/feedRunner";
import { withIndexHintFallback } from "../lib/indexed-by-fallback";
import { cachedCount } from "../lib/cached-count";
import { readWebRiskAllowanceStatus, WEB_RISK_FEED_NAME, type WebRiskAllowancePace } from "../lib/web-risk-lookup";
import { readObserverScheduledSuccess } from "../lib/observer-schedule-marker";
import {
  noGeoProbeLabel,
  TOTAL_NO_GEO_PROBE_SQL,
  SURBL_BACKLOG_COUNT_SQL,
} from "../lib/threat-rescan-predicates";
import {
  classifyDnsQueueStall,
  readDnsDrainableForTick,
  shouldEmitDnsQueueDrift,
  type ReconcilerDiagnostic,
} from "../lib/dns-drainable";
// From `lib/lookalike-budget.ts`, NOT from `scanners/lookalike-domains`:
// importing two integers from the scanner statically dragged `lib/haiku`,
// `email-security` and `lib/page-fetch` into this module's import graph.
import {
  LOOKALIKE_BATCH_LIMIT,
  LOOKALIKE_DUE_PROBE_LIMIT,
  LOOKALIKE_DUE_GAUGE_CEILING,
  LOOKALIKE_PARKED_WARN_THRESHOLD,
} from "../lib/lookalike-budget";

// TTLs for backlog counters. "Monitoring" backlogs (the broad _checked
// queries that a partial index can't help with because the predicate
// matches 50-70% of the table) get a longer TTL — one fresh recompute
// per 4 ticks instead of every tick. "Live" backlogs used for scaling
// decisions stay on a shorter TTL so Flight Control reacts quickly, but
// must exceed the 3600s cron cadence so the cache is still fresh at the
// next :07 tick — a 3000s TTL expired ~10min before each tick, making
// every read a miss and silently defeating the cache for these metrics.
const BACKLOG_TTL_LIVE_S = 3900;       // 65 min — survives to next hourly tick
const BACKLOG_TTL_MONITORING_S = 14400; // 4h   — refresh every ~4th tick

/**
 * Per-agent AI spend over the last 24h for the spend-burst alert body. Runs
 * per part of the budget_ledger union (telemetry ∪ core; the core part's
 * backfill split goes at the marker) and is merged with unionGrouped. Seeks
 * idx_budget_ledger_created_agent (created_at, agent_id).
 */
export const FC_SPEND_BURST_TOP_AGENT_SQL = `SELECT agent_id, SUM(cost_usd) AS cost FROM budget_ledger
            WHERE created_at >= datetime('now', '-24 hours')
              AND cost_usd > 0/*split*/
            GROUP BY agent_id
            ORDER BY cost DESC`;

// Analyst scaling tiers on the total unlinked-active backlog (scaleAgents).
// `backlog.total_unlinked.probe` is a BOUNDED probe capped at
// UNLINKED_PROBE_CAP = HIGH + 1, so it answers every tier comparison
// (`> 0`, `> MED`, `> HIGH`) exactly while reading at most CAP index
// entries. The exact COUNT(*) read ~1.19M idx_threats_brand_status entries
// per call (prod d1_top_queries_24h, 2026-11-08) to feed a gate that tops
// out at 50K — a partial index can't help, a COUNT still reads every
// matching entry. A value of CAP means "more than HIGH", not an exact count.
export const UNLINKED_TIER_HIGH = 50_000;
export const UNLINKED_TIER_MED = 10_000;
export const UNLINKED_PROBE_CAP = UNLINKED_TIER_HIGH + 1;
export const TOTAL_UNLINKED_PROBE_SQL = `
      SELECT COUNT(*) as count FROM (
        SELECT 1 FROM threats
        WHERE target_brand_id IS NULL
          AND status = 'active'
        LIMIT ${UNLINKED_PROBE_CAP}
      )
    `;

// Latest agent_runs row per monitored agent (getAgentHealth). One bind: the
// agent ids as a JSON array. the cross join holds the id list as the outer loop,
// so each agent costs one MAX() seek plus an equality seek on
// idx_agent_runs_agent(agent_id, started_at DESC) — a few index entries per
// agent. The old form (`FROM agent_runs ar1 WHERE started_at = (SELECT
// MAX(...) correlated on ar1.agent_id) AND agent_id IN (...)`) evaluated the
// subquery once per run row, reading every run of every agent (~263K rows
// per FC tick, prod 2026-11-08). Same rows, ties at MAX included.
export const LATEST_RUN_PER_AGENT_SQL = `
      SELECT
        ar.agent_id,
        ar.status AS last_run_status,
        ar.started_at AS last_run_at,
        ar.completed_at AS last_completed_at,
        ar.duration_ms
      FROM json_each(?) AS ids
      CROSS JOIN agent_runs ar
        ON ar.agent_id = ids.value
       AND ar.started_at = (
         SELECT MAX(r.started_at) FROM agent_runs r WHERE r.agent_id = ids.value
       )
    `;

// ─── Types ───────────────────────────────────────────────────────

export interface AgentHealth {
  agent_id: string;
  last_run_at: string | null;
  last_run_status: string | null;
  // completed_at of the latest agent_runs row (null for workflow agents and
  // for in-flight/killed runs). Used to distinguish a legitimately-finished
  // 'partial' run from a killed orphan in the stall + recovery logic below.
  last_run_completed_at: string | null;
  avg_duration_ms: number;
  is_stalled: boolean;
  // When set, the timestamp the stall age is measured from instead of
  // last_run_at. Only Observer sets it today: its scheduled-briefing success
  // marker (lib/observer-schedule-marker.ts), so a pivot_detected event run
  // (newest agent_runs row) cannot mask a failed or missing daily briefing.
  // Absent/null → last_run_at (every other agent; Observer before its first
  // scheduled success after deploy).
  stall_reference_at?: string | null;
  // Which DB holds the latest agent_runs row (Track B1c) — the orphan
  // force-fail UPDATE is sent there. Absent = the caller's core DB.
  last_run_route?: 'telemetry' | 'core';
  circuit_state: 'closed' | 'tripped';
  // agent_configs.enabled !== 0 (no config row = enabled). Unlike
  // circuit_state, false for ANY pause — auto trip or manual. executeAgent
  // returns before writing agent_runs for a disabled agent, so stall
  // recovery must not dispatch it.
  enabled: boolean;
  consecutive_failures: number;
  paused_reason: string | null;
  paused_after_n_failures: number | null;
  paused_at: string | null;
}

//
// Navigator health report. Navigator is an independent agent on the every-
// 5-minute cron, NOT part of the Flight Control dispatch mesh — FC observes
// it, does not manage it. Produced once per FC tick and surfaced in the
// diagnostic payload so the Agent Monitor UI can render Navigator alongside
// managed agents.
//
// Status thresholds (doubled from Navigator's 5-minute cycle for latency):
//   - healthy  : ran within last 10 min, success rate > 80%
//   - degraded : ran within last 10 min, success rate <= 80%
//   - stale    : last run was 10-30 min ago
//   - dead     : no run in 30+ minutes
//
interface NavigatorHealth {
  last_run_at: string | null;
  runs_last_hour: number;
  success_rate_last_hour: number; // 0-100, percent
  avg_records_processed: number;  // per run, last hour
  avg_duration_ms: number;
  status: 'healthy' | 'degraded' | 'stale' | 'dead';
}

export interface Backlog {
  cartographer: number;
  analyst: number;
  /** Bounded: capped at UNLINKED_PROBE_CAP (= "more than UNLINKED_TIER_HIGH"). */
  totalUnlinked: number;
  /** Bounded: capped at NO_GEO_PROBE_CAP (= "more than the 5000 gate"). */
  totalNoGeo: number;
  surblUnchecked: number;
  vtUnchecked: number;
  /** Web Risk (google_safe_browsing feed) monthly allowance pace — one PK
   *  read of api_quota_counters. NOT a backlog: eligible threats arrive far
   *  faster than the free tier can check, so the 7-day unchecked set never
   *  drains (the old `backlog.gsb` count was retired 2026-12). null = feed
   *  manually retired, no service account, or the counter is unreadable. */
  webRiskAllowance: WebRiskAllowancePace | null;
  dblUnchecked: number;
  abuseipdbUnchecked: number;
  pdnsUnchecked: number;
  greynoiseUnchecked: number;
  seclookupUnchecked: number;
  watchdog: number;
  domainGeoBacklog:   number;  // threats with domain but no IP (all, includes cooldown)
  domainGeoDrainable: number;  // subset of domainGeoBacklog actually eligible right now
  brandEnrichBacklog: number;  // brands with no enriched_at
  // ── Lookalike DNS check scheduling (migration 0269) ──────────────
  // ONE gauge PAIR, deliberately not a drift/stall/reaper triad. That
  // triad exists for `dns_queue` because the working set is a COPY in a
  // second database and the failure mode is the copy diverging from its
  // source. There is no copy here — `check_due_at` lives on the rows it
  // schedules — so there is nothing to reconcile and nothing to reap.
  lookalikeDnsDue:  number;  // rows eligible for a DNS check right now
  lookalikeParked:  number;  // rows the backoff ladder gave up on (excludes auto-benign parks)
}

interface DegradedFeed {
  feed_name: string;
  last_failure: string | null;
  health_status: string;
}

/**
 * Auto-paused feed — disabled with paused_reason='auto:consecutive_failures'.
 * Operationally distinct from DegradedFeed: a degraded feed is still running
 * on its schedule (just returning errors) whereas an auto-paused feed has
 * been flipped to enabled=0 by the feedRunner and will NOT run again until
 * an admin unpauses it. The dashboard shows these as separate counts.
 */
interface AutoPausedFeed {
  feed_name: string;
  display_name: string;
  consecutive_failures: number;
  last_failure: string | null;
  last_error: string | null;
}

/**
 * Silent-feed candidate row — joined from feed_configs + feed_status
 * for the FC silent-ingest watchdog. enabled=1 + last_successful_pull
 * is non-null + paused_reason is null; the elapsed-vs-interval check
 * happens in TS because parseCronIntervalMs lives there.
 */
interface SilentFeedCandidate {
  feed_name: string;
  display_name: string | null;
  schedule_cron: string;
  last_successful_pull: string;
  last_failure: string | null;
}

/** Ratio of (elapsed since last successful pull) / interval that counts as silent. */
export const SILENT_RATIO_THRESHOLD = 3;

/** Orchestrator dispatch cadence — the floor for any feed's effective interval. */
export const DISPATCHER_CADENCE_MS = 60 * 60 * 1000;

/**
 * Pure decision helper for the silent-ingest watchdog: is this feed
 * SILENT (not being dispatched at all), as opposed to merely failing?
 *
 * Returns the overdue ratio when the feed is silent, or `null` when it
 * is not — so callers get the number they report without recomputing it.
 *
 * Two independent reasons a feed is NOT silent:
 *
 *  1. It pulled successfully recently enough (ratio below threshold).
 *  2. The dispatcher REACHED it recently — whether that contact succeeded
 *     or failed. A failure proves dispatch is happening, which is exactly
 *     what this watchdog exists to detect the absence of. Such a feed
 *     already owns three alert stages (feed_health degraded →
 *     platform_feed_at_risk → platform_feed_auto_paused), so reporting it
 *     as silent as well is a duplicate — and, worse, a contradictory one.
 *
 * Reason 2 is the 2026-09-11 production bug: `autoRecoverStalePausedFeeds`
 * (lib/feedRunner.ts) un-pauses any `auto:consecutive_failures` feed 4 h
 * after its last failure, so a permanently-broken upstream ping-pongs
 * enabled → 5 failures → auto-paused → enabled every ~4 h. During each
 * enabled window it satisfied enabled=1 + paused_reason IS NULL while its
 * last_successful_pull was ~22 days old, so this watchdog fired
 * "nrd_hagezi is 528.5× overdue" 9 times in a day against a feed whose
 * diagnostics row read `enabled: false, paused_reason:
 * auto:consecutive_failures`.
 *
 * Reason 2 is therefore measured on the feed's OWN interval — "no contact
 * of any kind in 3× the interval" — not against a fixed recent-failure
 * window. A fixed window was the first cut and it was structurally unable
 * to close the hole: it has to stay ahead of `autoRecoverStalePausedFeeds`'
 * unrelated 4 h constant in a different file, and a feed is un-paused
 * exactly when its last failure is ALREADY ≥4 h old. It happened to work
 * for hourly feeds (re-dispatched, and failing again, before FC's next
 * tick) and regressed silently for anything coarser: a six-hourly feed
 * auto-paused 02:00 and recovered 06:07 is not due again until 12:00, so
 * every FC tick from 07:07 to 11:07 saw a 5-9 h-old failure, called it
 * silent, and re-fired the same false alert five times per cycle.
 *
 * Deriving the exclusion from `max(last_successful_pull, last_failure)`
 * removes the cross-file constant entirely: contact within 3× the feed's
 * own cadence is loud, and a dispatcher that genuinely STOPS after a
 * failure still surfaces once that contact ages past the same 3× window.
 *
 * The returned ratio is still measured from `last_successful_pull` — that
 * is the number the operator alert quotes ("has not pulled in N× its
 * interval"). Only the silent/loud decision uses the contact clock. Since
 * the contact timestamp is never older than the last successful pull, a
 * feed that clears the contact gate always clears the ratio threshold too.
 */
export function computeSilentFeedRatio(input: {
  lastSuccessfulPull: string;
  lastFailure: string | null;
  effectiveIntervalMs: number;
  nowMs: number;
}): number | null {
  const lastMs = parseSqlUtc(input.lastSuccessfulPull);
  if (!Number.isFinite(lastMs)) return null;

  // Last time the dispatcher demonstrably reached this feed, success or
  // failure. An unparseable last_failure is treated as "no failure" so a
  // malformed timestamp can never SUPPRESS an alert.
  const failureMs = input.lastFailure != null ? parseSqlUtc(input.lastFailure) : NaN;
  const lastContactMs = Number.isFinite(failureMs) ? Math.max(lastMs, failureMs) : lastMs;

  const silentAfterMs = input.effectiveIntervalMs * SILENT_RATIO_THRESHOLD;
  if (input.nowMs - lastContactMs < silentAfterMs) {
    return null; // dispatched within its own cadence — loud (or fine), not silent
  }

  const ratio = (input.nowMs - lastMs) / input.effectiveIntervalMs;
  return ratio >= SILENT_RATIO_THRESHOLD ? ratio : null;
}

/**
 * Parse a timestamp written by D1 as either `datetime('now')`
 * ("YYYY-MM-DD HH:MM:SS", implicitly UTC) or an ISO string. SQLite's
 * form has no zone marker, so it must be stamped as UTC explicitly or
 * the runtime reads it as local time.
 */
function parseSqlUtc(ts: string): number {
  const s = ts.trim();
  if (s.includes('Z') || s.includes('+')) return Date.parse(s);
  return Date.parse(s.replace(' ', 'T') + 'Z');
}

/**
 * Auto-tripped agent — circuit breaker has flipped enabled=0 with
 * paused_reason='auto:consecutive_failures'. Operationally distinct
 * from degraded: a degraded agent is still running (just failing)
 * whereas a tripped agent is skipped by executeAgent() until an
 * admin resets its circuit breaker.
 */
interface TrippedAgent {
  agent_id: string;
  consecutive_failures: number;
  paused_at: string | null;
  paused_after_n_failures: number | null;
}

// Parallel instance thresholds per backlog level
const SCALING = {
  cartographer: { low: 500, medium: 2000, high: 5000, max_parallel: 3 },
  analyst:      { low: 50,  medium: 200,  high: 500,  max_parallel: 1 },
} as const;

// Stall-threshold map moved to per-agent `stallThresholdMinutes`
// declarations on each AgentModule (Phase 4.1 of agent audit, AGENT_STANDARD §3).
// FC reads them via getStallThresholdMap() below, so a new agent's
// threshold ships with the agent — no out-of-band table to keep in sync.
//
// Choose `stallThresholdMinutes` ≈ (intended interval × 1.2) so a single
// skipped tick doesn't trigger spurious recovery, but a hung agent still
// recovers within one extra interval.
//
// History: prior to PR #814 only six agents were listed in the
// table-form constant; the other 10+ defaulted to 60 minutes and were
// re-dispatched every hour regardless of their actual schedule,
// producing platform-wide cadence drift visible in agent_runs (e.g.
// sparrow running every 3h instead of every 6h). PR #814 added all
// agents to the table; Phase 4.1 moved the values onto the modules
// themselves so they're typecheck-enforced.

/**
 * Dynamically derived from the agent registry — all agents are monitored.
 * Must be resolved via dynamic import (not a top-level const) because
 * agents/index.ts imports flightControl.ts, creating a circular dependency.
 * A top-level static import of agentModules would resolve to undefined
 * at module load time.
 */
async function getAgentsToMonitor(): Promise<string[]> {
  const { agentModules: mods } = await import("./index");
  return Object.keys(mods);
}

// ─── Agent Module ────────────────────────────────────────────────

export const flightControlAgent: AgentModule = {
  name: "flight_control",
  displayName: "Flight Control",
  description: "Autonomous supervisor — parallel scaling, stall recovery, token budget enforcement",
  color: "#00d4ff",
  trigger: "scheduled",
  requiresApproval: false,
  stallThresholdMinutes: 75,
  parallelMax: 1,
  costGuard: "exempt",
  // FC supervises — does not call AI itself. Cap=0 surfaces regressions.
  budget: { monthlyTokenCap: 0 },
  reads: [
    { kind: "kv", namespace: "CACHE" },
    { kind: "binding", name: "CERTSTREAM_MONITOR" },
    { kind: "d1_table", name: "agent_configs" },
    { kind: "d1_table", name: "agent_outputs" },
    { kind: "d1_table", name: "agent_runs" },
    { kind: "d1_table", name: "backlog_history" },
    { kind: "d1_table", name: "brands" },
    { kind: "d1_table", name: "feed_configs" },
    { kind: "d1_table", name: "feed_pull_history" },
    { kind: "d1_table", name: "feed_status" },
    // PR-B (2026-05-16 audit): provider-escalation watcher joins
    // hosting_providers against yesterday's daily_snapshots active-
    // threat count each tick to surface providers whose active footprint
    // surged day-over-day (Cloudflare 0→51K with no signal was the
    // motivating gap). Baseline switched from provider_threat_stats(7d)
    // to daily_snapshots on 2026-05-27 — see the watcher below.
    { kind: "d1_table", name: "hosting_providers" },
    { kind: "d1_table", name: "daily_snapshots" },
    // N6c briefing-silent self-monitor reads any open
    // auto:platform_briefing_silent incident so it can auto-resolve
    // it on heal. Bundle F (2026-05-07).
    { kind: "d1_table", name: "incidents" },
    // Lookalike check-schedule gauges (migration 0269): FC counts the
    // due backlog per cohort and the parked set, so an operator can see
    // the one-time seed drain progressing and can tell a drain that is
    // merely slow from one that has stalled. Read-only — the drain
    // itself is the lookalike_scanner's own `22 * * * *` tick.
    { kind: "d1_table", name: "lookalike_domains" },
    { kind: "d1_table", name: "push_subscriptions" },
    { kind: "d1_table", name: "social_mentions" },
    { kind: "d1_table", name: "threat_briefings" },
    { kind: "d1_table", name: "threats" },
    // Layer C of the GeoIP self-heal scheme: FC supervisor reads
    // geo_ip_refresh_log to find stuck workflows that need force-
    // failing. Lives on GEOIP_DB; the binding is optional so the
    // SELECT is wrapped in try/catch.
    { kind: "d1_table", name: "geo_ip_refresh_log" },
    // PR-3 of DNS-queue split: FC reads dns_queue size for the
    // parity-drift and reconciler-stalled health checks. Lives on
    // DNS_QUEUE_DB; binding is optional so the SELECT is wrapped
    // in try/catch.
    { kind: "d1_table", name: "dns_queue" },
    // PR-AY: abuse mailbox classifier silence check reads pending
    // count + oldest received_at, then budget_ledger for last
    // classifier Haiku timestamp.
    //
    // budget_ledger is also read (MAX(created_at), account-wide) by the
    // silent-AI-failure check — see platform_ai_calls_failing below.
    // That check's second leg reads the strictly-API counters out of
    // agent_outputs.details, already declared above.
    { kind: "d1_table", name: "abuse_inbox_messages" },
    { kind: "d1_table", name: "budget_ledger" },
    // Spam-trap silent-failure monitor (2026-06): reads MAX(seeded_at)
    // from seed_addresses and MAX(captured_at) from spam_trap_captures
    // to detect a stalled honeypot planter / stale captures.
    { kind: "d1_table", name: "seed_addresses" },
    { kind: "d1_table", name: "spam_trap_captures" },
    // (Web Risk coverage, 2026-12: FC also reads api_quota_counters through
    // lib/web-risk-lookup.ts readWebRiskAllowancePace — a lib read, so not
    // declared here; the extractor only sees SQL in this file.)
  ],
  writes: [
    { kind: "d1_table", name: "agent_activity_log" },
    { kind: "d1_table", name: "agent_runs" },
    { kind: "d1_table", name: "backlog_history" },
    // N6c briefing-silent self-monitor writes a resolution row to
    // incident_updates when auto-resolving. The parent `incidents`
    // row is also updated, but via `lib/incidents.transitionStatus`
    // (a shared helper) so it's declared by that module's caller
    // chain rather than directly here. Bundle F (2026-05-07).
    { kind: "d1_table", name: "incident_updates" },
    { kind: "d1_table", name: "push_subscriptions" },
    // Layer C of the GeoIP self-heal scheme: FC supervisor force-
    // fails geo_ip_refresh_log rows that escaped both the workflow
    // failure handler (Layer A) and the agent self-heal (Layer B).
    { kind: "d1_table", name: "geo_ip_refresh_log" },
  ],
  outputs: [],
  status: "active",
  category: "orchestration",
  pipelinePosition: 0,

  async execute(ctx: AgentContext): Promise<AgentResult> {
    const { env } = ctx;
    const db = env.DB;
    // Agent-runs family DB, resolved once for this FC run (Track B1c):
    // activity-log writes and agent_configs reads go to the routed store.
    const { db: tdb } = await resolveTelemetry(env);
    // Feeds family DB (Track B1d): feed_configs / feed_status reads are on
    // the routed feeds store, resolved once for this run. Budget: the
    // budget family is resolved once by BudgetManager.forEnv (config on
    // the routed store, the month's spend summed across both DBs).
    const fdb = await familyStore(env, "feeds");
    const outputs: AgentOutputEntry[] = [];
    const budgetMgr = await BudgetManager.forEnv(env);

    // ── Phase timing instrumentation (P2 / FC duration debug) ─────
    // Wraps each major phase so we can see in agent_outputs.details
    // .timings which step dominates the ~4 min FC tick. The cost is
    // negligible (Date.now × ~12 phases). Surfaces in diagnostics.
    const timings: Record<string, number> = {};
    const t0 = Date.now();
    let lastMark = t0;
    const mark = (phase: string) => {
      const now = Date.now();
      timings[phase] = (timings[phase] ?? 0) + (now - lastMark);
      lastMark = now;
    };

    // Fetch Anthropic usage report (once per hour, guarded by KV)
    let anthropicReported = 0;
    const anthropicAdminKey = (env as unknown as Record<string, string | undefined>).ANTHROPIC_ADMIN_KEY;
    if (anthropicAdminKey) {
      const lastCheck = await env.CACHE.get('budget:anthropic_last_check');
      if (!lastCheck) {
        anthropicReported = await fetchAnthropicUsageReport(anthropicAdminKey, env);
        await env.CACHE.put('budget:anthropic_last_check', String(Date.now()), { expirationTtl: 3600 });
      }
    }
    mark('anthropic_check');

    // Run all reads in parallel — single round trip to D1
    const [backlogs, health, navigatorHealth, budgetStatus, agentLimits, lastCuratorRun, curatorHealth, unscannedEmails, degradedFeeds, autoPausedFeeds, silentFeedCandidates, trippedAgents] = await Promise.all([
      measureBacklogs(env, db, tdb, fdb),
      getAgentHealth(db, env.CACHE, env),
      getNavigatorHealth(db, env),
      budgetMgr.getStatus(anthropicReported),
      budgetMgr.getAgentLimits(),
      // agent_outputs spans telemetry ∪ core (Track B1 wave 2); a MAX needs no split.
      historyParts(env, 'agent_outputs', { core: db }).then((parts) => unionAggregateFirst<{ last_run: string | null }>(parts, () => ({ sql: `
        SELECT MAX(created_at) as last_run
        FROM agent_outputs
        WHERE agent_id = 'curator' AND type = 'hygiene_report'
      `, binds: [] }), { max: ['last_run'] })),
      // Curator dispatch-gate health: count recent reaper-stamped
      // failures and find the most recent agent_runs success. The
      // dispatch gate below uses these to back off when curator is
      // chronically broken (3+ failures in 3 h with no recent
      // success) — without this, FC re-dispatched a failing
      // curator every hour, producing zero work and filling
      // agent_runs with reaped rows. See the curator deep-dive
      // 2026-05-10 for the receipts.
      historyParts(env, 'agent_runs', { core: db }).then((parts) => unionAggregateFirst<{ recent_failures: number; last_success_at: string | null }>(parts, (p) => ({
        sql: `
        SELECT
          COUNT(CASE WHEN status = 'failed'
                       AND started_at > datetime('now', '-3 hours')
                     THEN 1 END) AS recent_failures,
          MAX(CASE WHEN status = 'success' THEN started_at END) AS last_success_at
        FROM agent_runs
        WHERE agent_id = 'curator'
          AND started_at > datetime('now', '-6 hours')/*split*/
      `, binds: [] }), { sum: ['recent_failures'], max: ['last_success_at'] })).catch(() => ({ recent_failures: 0, last_success_at: null })),
      db.prepare(`
        SELECT COUNT(*) as count FROM brands
        WHERE email_security_grade IS NULL
      `).first<{ count: number }>(),
      // Degraded feeds are still enabled & running — they're just returning
      // errors. Intentionally excludes auto-paused feeds via the enabled=1
      // join so the two counts don't double-report the same feed.
      fdb.prepare(`
        SELECT feed_name, last_failure, health_status FROM feed_status
        WHERE health_status IN ('degraded', 'down')
          AND feed_name IN (SELECT feed_name FROM feed_configs WHERE enabled = 1)
      `).all<DegradedFeed>(),
      // Auto-paused feeds are enabled=0 by the feedRunner's auto-pause
      // guard. Operationally distinct from degraded — they will NOT run
      // again until an admin unpauses them, so the dashboard surfaces
      // them as a separate category.
      fdb.prepare(`
        SELECT fc.feed_name,
               fc.display_name,
               COALESCE(fs.consecutive_failures, 0) AS consecutive_failures,
               fs.last_failure,
               fs.last_error
          FROM feed_configs fc
          LEFT JOIN feed_status fs ON fs.feed_name = fc.feed_name
          WHERE fc.enabled = 0
            AND fc.paused_reason = 'auto:consecutive_failures'
          ORDER BY fs.consecutive_failures DESC
      `).all<AutoPausedFeed>(),
      // Silent-feed candidates — enabled feeds that have ever pulled
      // successfully. The interval check (last_pull older than
      // 3× schedule_cron) happens in TS because parseCronIntervalMs
      // lives there. Excludes feeds that have never run (status row
      // missing or last_successful_pull NULL) to keep first-run noise
      // out, and excludes anything paused/disabled — those have their
      // own platform_feed_auto_paused alerts.
      //
      // `last_failure` comes back with the row so computeSilentFeedRatio
      // can exclude feeds that are being dispatched and failing (loud, not
      // silent) — see that helper for the 2026-09-11 nrd_hagezi receipts.
      fdb.prepare(`
        SELECT fc.feed_name,
               fc.display_name,
               fc.schedule_cron,
               fs.last_successful_pull,
               fs.last_failure
          FROM feed_configs fc
          INNER JOIN feed_status fs ON fs.feed_name = fc.feed_name
          WHERE fc.enabled = 1
            AND fc.paused_reason IS NULL
            AND fs.last_successful_pull IS NOT NULL
      `).all<SilentFeedCandidate>(),
      // Auto-tripped agents — circuit breaker has flipped them to
      // enabled=0 with paused_reason='auto:consecutive_failures'.
      // Distinct from degraded (still running but failing).
      tdb.prepare(`
        SELECT agent_id,
               consecutive_failures,
               paused_at,
               paused_after_n_failures
          FROM agent_configs
          WHERE enabled = 0
            AND paused_reason = 'auto:consecutive_failures'
          ORDER BY consecutive_failures DESC
      `).all<TrippedAgent>(),
    ]);
    mark('parallel_reads');

    // Log budget state every tick for the activity log (diagnostic trail).
    if (budgetStatus.throttle_level === 'emergency') {
      await logActivity(tdb, 'flight_control', 'critical', 'budget_emergency',
        `EMERGENCY: Budget exhausted — AI agents paused ($${budgetStatus.spent_this_month}/$${budgetStatus.config.monthly_limit_usd})`,
        { budget: budgetStatus }
      );
    } else if (budgetStatus.throttle_level === 'hard') {
      await logActivity(tdb, 'flight_control', 'warning', 'budget_hard',
        `Budget hard limit — minimal AI processing ($${budgetStatus.spent_this_month}/$${budgetStatus.config.monthly_limit_usd})`,
        { budget: budgetStatus }
      );
    } else if (budgetStatus.throttle_level === 'soft') {
      await logActivity(tdb, 'flight_control', 'info', 'budget_soft',
        `Budget soft limit — reduced batch sizes ($${budgetStatus.spent_this_month}/$${budgetStatus.config.monthly_limit_usd})`,
        { budget: budgetStatus }
      );
    }

    // Fire a user-facing notification only on state transitions so we
    // don't spam the dashboard every hourly tick while the budget stays
    // in a throttled state. The activity-log entries above run every
    // tick regardless — they're the diagnostic trail, not the alert.
    //
    // Previously there was no createNotification() call at all for
    // budget events: a budget-triggered throttle could silently starve
    // AI-agent scaling (limits.pause_all_ai gates Analyst in scaleAgents;
    // Cartographer is no longer gated — it makes no AI calls) with
    // nothing but an agent_activity_log row for anyone to notice. That
    // is the gap this block closes.
    try {
      const prevLevel = await budgetMgr.getLastThrottleLevel();
      const currLevel = budgetStatus.throttle_level;
      if (prevLevel !== currLevel) {
        await notifyBudgetTransition(env, prevLevel, currLevel, budgetStatus);
        await budgetMgr.setLastThrottleLevel(currLevel);
      }
    } catch (err) {
      // Never let a notification failure break Flight Control — the
      // activity log above already captured the state for diagnostics.
      await logActivity(tdb, 'flight_control', 'warning', 'budget_notification_error',
        `Failed to emit budget transition notification: ${err instanceof Error ? err.message : String(err)}`,
        { throttle_level: budgetStatus.throttle_level }
      );
    }

    mark('budget_logic');

    // ── Backlog B1: AI spend burst self-monitor ──────────────────
    // When projected_monthly is on track to overshoot the configured
    // limit by 50%+, fire a super_admin alert. Single fire per day
    // (group_key is day-keyed in the renderer).
    try {
      const overshootRatio = budgetStatus.config.monthly_limit_usd > 0
        ? budgetStatus.projected_monthly / budgetStatus.config.monthly_limit_usd
        : 0;
      if (overshootRatio >= 1.5) {
        // Find the top-cost agent in the last 24h for the message body.
        // Spend lives in budget_ledger (budget family, telemetry ∪ core);
        // agent_runs has no cost_usd column — until 2026-11-23 this read
        // agent_runs.cost_usd, threw "no such column", and the catch below
        // swallowed the whole spend-burst alert.
        const costParts = await historyParts(env, 'budget_ledger', { core: db });
        const topAgent = (await unionGrouped<{ agent_id: string; cost: number }>(
          costParts,
          () => ({
            sql: FC_SPEND_BURST_TOP_AGENT_SQL,
            binds: [],
          }),
          { groupBy: ['agent_id'], sum: ['cost'], sort: (a, b) => b.cost - a.cost, limit: 1 },
        ))[0] ?? null;
        await emitPlatformNotification(env, 'platform_ai_spend_burst',
          renderPlatformAiSpendBurst({
            spent_24h_usd: budgetStatus.daily_burn_rate,
            threshold_usd: budgetStatus.config.monthly_limit_usd / 30,
            top_agent: topAgent?.agent_id ?? 'unknown',
            top_agent_cost_usd: topAgent?.cost ?? 0,
          })
        );
      }
    } catch { /* notification failures never break FC */ }

    mark('ai_spend_emit');

    // ── NX6: D1 daily-budget heartbeat ─────────────────────────────
    // Polls the cached CF GraphQL value via lib/d1-budget.getBudgetState
    // (refreshes at most hourly). Two-step alert: warn at 85% of plan,
    // breach at 100%. Both daily-deduped via group_key in the templates
    // so the bell rings once per day per state, not every FC tick.
    try {
      const budget = await getBudgetState(env);
      if (budget && !budget.stale && budget.rowsRead24h > 0) {
        const pctUsed = Math.round((budget.rowsRead24h / DAILY_BUDGET) * 100);
        if (budget.rowsRead24h >= DAILY_BUDGET) {
          await emitPlatformNotification(env, 'platform_d1_budget_breach',
            renderPlatformD1BudgetBreach({
              pct_used: pctUsed,
              reads_today: budget.rowsRead24h,
              daily_limit: DAILY_BUDGET,
            })
          );
        } else if (budget.rowsRead24h >= WARN_THRESHOLD) {
          await emitPlatformNotification(env, 'platform_d1_budget_warn',
            renderPlatformD1BudgetWarn({
              pct_used: pctUsed,
              reads_today: budget.rowsRead24h,
              daily_limit: DAILY_BUDGET,
            })
          );
        }
      }
    } catch { /* notification failures never break FC */ }

    mark('d1_budget_emit');

    // ── NX6: feed-at-risk pre-warning ──────────────────────────────
    // Fires for feeds whose consecutive_failures has reached >=60% of
    // their auto-pause threshold but haven't yet auto-paused. Gives
    // operators a heads-up before the circuit breaker trips. Dedup is
    // (feed_name, today) via group_key in the template.
    try {
      const atRiskRows = await fdb.prepare(`
        SELECT
          fs.feed_name,
          fc.display_name,
          fs.consecutive_failures,
          COALESCE(fc.consecutive_failure_threshold, 5) AS threshold
        FROM feed_status fs
        JOIN feed_configs fc ON fc.feed_name = fs.feed_name
        WHERE fc.enabled = 1
          AND fs.consecutive_failures >= COALESCE(fc.consecutive_failure_threshold, 5) * 0.6
          AND fs.consecutive_failures < COALESCE(fc.consecutive_failure_threshold, 5)
      `).all<{
        feed_name: string; display_name: string;
        consecutive_failures: number; threshold: number;
      }>();
      for (const row of atRiskRows.results) {
        await emitPlatformNotification(env, 'platform_feed_at_risk',
          renderPlatformFeedAtRisk({
            feed_id: row.feed_name,
            feed_name: row.display_name ?? row.feed_name,
            consecutive_failures: row.consecutive_failures,
            threshold: row.threshold,
            pct_to_auto_pause: Math.round((row.consecutive_failures / row.threshold) * 100),
          })
        );
      }
    } catch { /* notification failures never break FC */ }

    mark('feed_at_risk_emit');

    // ── Provider-escalation watcher (PR-B; baseline fixed 2026-05-27) ──
    // Fires when a hosting provider's active footprint jumps day-over-day.
    // Motivating case: Cloudflare 0 → 51,235 active threats with no signal.
    //
    // BASELINE FIX (2026-05-27 audit): the original query compared
    // hosting_providers.active_threat_count (ALL-TIME active count) against
    // provider_threat_stats period='7d' (threats CREATED in the last 7
    // days). Those are different quantities — for any established provider
    // all-time-active hugely exceeds the 7-day-created count, so the "5×"
    // test was ~always true and every large provider fired daily (Cloudflare
    // active=54,591 vs 7d=1,342). We now compare against yesterday's
    // active-threat snapshot from daily_snapshots — a like-for-like
    // active-footprint count — so only a genuine day-over-day surge fires.
    //
    //   - current active_threat_count ≥ 50 (ignore near-empty providers)
    //   - a yesterday snapshot must EXIST (INNER JOIN). No baseline ⇒ skip,
    //     not fire — avoids the "missing row ⇒ baseline 0 ⇒ always fires"
    //     trap that produced the original storm.
    //   - AND current ≥ 2× yesterday  (a doubling; with baseline≈0 this
    //     reduces to the absolute-delta rule, catching the 0→big case)
    //   - AND current − yesterday ≥ 200 net-new active threats.
    //
    // group_key is `platform_provider_escalation:<provider_id>` with a 24h
    // dedup window (see platform-templates).
    try {
      // daily_snapshots stores entity_id = hosting_providers.id for
      // entity_type='provider' (lib/snapshots.ts), and active_threats =
      // COUNT(*) WHERE status='active' as of that night — the exact
      // like-for-like counterpart to hosting_providers.active_threat_count.
      const escRows = await db.prepare(`
        SELECT hp.id, hp.name, hp.active_threat_count AS current_count,
               ds.active_threats AS baseline_count
          FROM hosting_providers hp
          JOIN daily_snapshots ds
            ON ds.entity_type = 'provider'
           AND ds.entity_id = hp.id
           AND ds.date = date('now', '-1 day')
         WHERE hp.active_threat_count >= 50
           AND hp.active_threat_count >= 2 * ds.active_threats
           AND hp.active_threat_count - ds.active_threats >= 200
         ORDER BY (hp.active_threat_count - ds.active_threats) DESC
         LIMIT 10
      `).all<{
        id: string; name: string;
        current_count: number; baseline_count: number;
      }>();
      // Bulk-event guard (belt-and-suspenders): with the corrected baseline
      // a real >=5-provider day-over-day surge is rare, but if it happens
      // it's far more likely a bulk re-attribution/enrichment pass than 5
      // concurrent campaigns — roll those up into a single notification
      // rather than spamming one per provider.
      const BULK_ESCALATION_THRESHOLD = 5;
      const tripped = escRows.results;
      if (tripped.length >= BULK_ESCALATION_THRESHOLD) {
        const top = [...tripped]
          .sort((a, b) => (b.current_count - b.baseline_count) - (a.current_count - a.baseline_count))
          .slice(0, 3)
          .map((r) => `${r.name} (${r.current_count.toLocaleString()})`)
          .join(', ');
        await emitPlatformNotification(env, 'platform_provider_escalation', {
          title: `Provider surge across ${tripped.length} providers — likely bulk re-attribution`,
          message:
            `${tripped.length} hosting providers more than doubled their active-threat footprint vs ` +
            `yesterday in the same tick (top: ${top}). Simultaneous day-over-day jumps across many major ` +
            `providers almost always mean a bulk enrichment/attribution pass moved a large batch of ` +
            `threats at once, not ${tripped.length} concurrent campaigns.`,
          reason_text: `Platform alert — operational only.`,
          recommended_action:
            `Confirm a recent bulk attribution/enrichment run. If a single provider is genuinely surging ` +
            `it will re-alert on its own once the others settle.`,
          link: '/explore?tab=providers',
          // Day-scoped so the rolled-up event dedups to one alert per day.
          group_key: `platform_provider_escalation:bulk:${new Date().toISOString().slice(0, 10)}`,
          audience: 'super_admin',
          severity: 'high',
        });
      } else {
        for (const row of tripped) {
          const delta = row.current_count - row.baseline_count;
          const multiplier = row.baseline_count > 0
            ? row.current_count / row.baseline_count
            : row.current_count; // pure new-provider surge case
          await emitPlatformNotification(env, 'platform_provider_escalation',
            renderPlatformProviderEscalation({
              provider_id:    row.id,
              provider_name:  row.name,
              current_count:  row.current_count,
              baseline_count: row.baseline_count,
              delta,
              multiplier,
            }),
          );
        }
      }
    } catch { /* notification failures never break FC */ }

    mark('provider_escalation_emit');

    // ── Backlog B1: cron heartbeat self-monitors ─────────────────
    // FC itself runs in the orchestrator path, so if FC is running
    // it means the orchestrator just ran. We check the OTHER cron —
    // navigator (every 5 min) — and warn if it's silent for >15 min.
    // Also surface orchestrator gaps detected via agent_runs scan.
    try {
      const runParts = await historyParts(env, 'agent_runs', { core: db });
      const navLast = await unionAggregateFirst<{ last_at: string | null }>(runParts, (p) => ({
        sql: `SELECT MAX(started_at) AS last_at FROM agent_runs
          WHERE agent_id IN ('navigator','fast_tick')/*split*/`,
        binds: [],
      }), { max: ['last_at'] });
      const navMinutes = navLast?.last_at
        ? Math.round((Date.now() - Date.parse(navLast.last_at)) / 60_000)
        : 999;
      if (navMinutes >= 15) {
        await emitPlatformNotification(env, 'platform_cron_navigator_missed',
          renderPlatformCronMissed({
            cron: 'navigator',
            expected_interval_minutes: 5,
            minutes_since_last: navMinutes,
          })
        );
      }
      // The orchestrator dispatches FC every tick; we don't write a
      // dedicated 'orchestrator' row to agent_runs, only the
      // sub-agents do. Use FC's last run time as the orchestrator
      // proxy. Earlier code queried WHERE agent_id='orchestrator'
      // which always returned NULL → fired a false 999-min alert
      // every FC tick (operator screenshot 2026-04-30).
      const orchLast = await unionAggregateFirst<{ last_at: string | null }>(runParts, (p) => ({
        sql: `SELECT MAX(started_at) AS last_at FROM agent_runs
          WHERE agent_id = 'flight_control'/*split*/`,
        binds: [],
      }), { max: ['last_at'] });
      const orchMinutes = orchLast?.last_at
        ? Math.round((Date.now() - Date.parse(orchLast.last_at)) / 60_000)
        : 999;
      if (orchMinutes >= 90) {
        await emitPlatformNotification(env, 'platform_cron_orchestrator_missed',
          renderPlatformCronMissed({
            cron: 'orchestrator',
            expected_interval_minutes: 60,
            minutes_since_last: orchMinutes,
          })
        );
      }
    } catch { /* notification failures never break FC */ }

    mark('cron_heartbeats');

    // ── Enrichment backlog warnings ──────────────────────────────
    if (backlogs.surblUnchecked > 1000) {
      await logActivity(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `SURBL enrichment backlog: ${backlogs.surblUnchecked} threat rows unchecked`,
        { backlog: 'surbl', count: backlogs.surblUnchecked }
      );
    }

    // ── platform_enrichment_stuck_pile — real signal ───────────────
    // Audit doc §13 defines stuck_pile as "threats marked enriched
    // but missing geo data" — same query the diagnostics endpoint
    // exposes. The earlier wiring used the SURBL backlog, which is a
    // different (and routine) signal. SURBL backlog stays as an
    // activity-log line; the super_admin notification fires only on
    // the genuine stuck-pile metric.
    try {
      // FC ticks every hour via the orchestrator and was full-
      // scanning threats every tick. Wrap in cachedCount with a 5-
      // min TTL — short enough that the stuck-pile threshold check
      // stays meaningful, long enough that consecutive ticks
      // within 5 min hit cache. ~24 ticks/day × 230K rows/query =
      // ~5.5M rows/day eliminated.
      const stuckCount = await cachedCount(env, 'count.threats.enriched_no_geo', 300, async () => {
        const row = await withIndexHintFallback(
          // ip_address != '' added so the predicate matches the partial index
          // idx_threats_stuck_geo (0174): ... WHERE lat IS NULL AND ip_address
          // IS NOT NULL AND ip_address != ''. Without it SQLite can't prove the
          // query predicate implies the index predicate and full-scans threats.
          // Empty-string ip_address rows aren't real IPs, so excluding them is
          // semantically correct for "enriched but geo-pending".
          // INDEXED BY: implying the predicate wasn't enough — the planner
          // still picked an `ip_address > ?` range on
          // idx_threats_ip_source_feed (~1.35M rows) over this ~5.5K-row
          // partial index (EXPLAIN QUERY PLAN in prod, 2026-10-14; ~40M
          // reads/day). Keep the WHERE implying the index predicate, or the
          // hint fails and withIndexHintFallback re-runs it unhinted (full cost).
          `SELECT COUNT(*) AS n FROM threats INDEXED BY idx_threats_stuck_geo
            WHERE enriched_at IS NOT NULL AND lat IS NULL AND ip_address IS NOT NULL AND ip_address != ''`,
          // Unusable hint → same count unhinted, so the stuck-pile alert still fires.
          (q) => db.prepare(q).first<{ n: number }>(),
        );
        return row?.n ?? 0;
      });
      const STUCK_THRESHOLD = 100;
      if (stuckCount >= STUCK_THRESHOLD) {
        await emitPlatformNotification(env, 'platform_enrichment_stuck_pile',
          renderPlatformEnrichmentStuck({
            stuck_count: stuckCount,
            threshold: STUCK_THRESHOLD,
          })
        );
      }
    } catch { /* notification failures never break FC */ }

    // ── DNS queue health check (PR-3 of DNS-queue split) ──
    // Two distinct failure modes to surface:
    //   1. Drift: |dns_queue.size - threats.drainable| > 500 means the
    //      reconciler isn't keeping up. Either reconciler is failing
    //      (see PR-2b debug counters) or a writer regressed. dns-
    //      backfill reads from queue, so drift = lost work.
    //   2. Stalled: no enqueue or dequeue activity in the last 30 min
    //      across all reconciler runs visible in agent_outputs. Means
    //      reconciler is alive but doing nothing — likely a binding
    //      issue or D1 transient that's eating writes.
    // Both gated on env.DNS_QUEUE_DB to skip cleanly when the binding
    // isn't yet rolled out to a given environment.
    if (env.DNS_QUEUE_DB) {
      try {
        const queueDb = env.DNS_QUEUE_DB;

        // Queue size — cheap (DNS_QUEUE_DB, ~35K rows) and shared.
        // TTL 1800s so this key coheres with the dns-queue reconciler,
        // which reads it every 5-min Navigator tick — at a 300s tick a
        // 600s TTL only cleared alternate ticks (~50% hit ceiling), so
        // 1800s lifts the Navigator path to ~83% hits. Queue size feeds
        // the drift gauge below (threshold 500); 30-min staleness moves
        // it only tens of rows, far under that threshold, so the alert
        // stays correct. MUST match the reconciler's TTL.
        const queueSize = await cachedCount(env, 'count.dns_queue.size', 1800, async () => {
          const r = await queueDb.prepare('SELECT COUNT(*) AS n FROM dns_queue').first<{ n: number }>();
          return r?.n ?? 0;
        });
        const DRIFT_THRESHOLD = 500;

        // Threats-side candidate count (lib/dns-drainable.ts) — a KV PEEK
        // only. The count itself is a full threats scan (1.5–2.7M rows)
        // that used to run here and got FC-led orchestrator ticks killed
        // before feed ingestion (2026-11-07); Navigator now computes it
        // once a day in its own invocation. Drift alerts act only on a
        // count computed within the last 90 min, so staleness can't
        // false-alert.
        const dnsTick = await readDnsDrainableForTick({ env, queueSize });
        const drainable = dnsTick.drainable;

        if (shouldEmitDnsQueueDrift(dnsTick, DRIFT_THRESHOLD)) {
          await emitPlatformNotification(env, 'platform_dns_queue_drift',
            renderPlatformDnsQueueDrift({
              drift: dnsTick.drift ?? 0,
              threshold: DRIFT_THRESHOLD,
              queue_size: queueSize,
              drainable_in_threats: drainable ?? 0,
            })
          );
        }

        // Stall detection (PR-BI cursor architecture) — read the
        // latest reconciler diagnostic. `cursor_stuck` is a reconciler
        // fault on its own. Otherwise a lagging cursor is a stall only
        // with evidence of new work behind it (the reconciler's last page
        // was FULL and enqueued something, or the fresh daily count
        // exceeds the queue) — a quiet platform legitimately grows lag.
        // Decision lives in classifyDnsQueueStall (lib/dns-drainable.ts).
        // Newest reconciler diagnostic on EITHER DB (agent_outputs, Track B1 wave 2).
        const lastReconciler = await unionFirst<{ details: string | null; created_at: string }>(
          await historyParts(env, 'agent_outputs', { core: db }), () => ({ sql: `
          SELECT details, created_at
          FROM agent_outputs
          WHERE agent_id = 'navigator'
            AND type = 'diagnostic'
            AND summary LIKE 'dns-queue-reconcile%'
          ORDER BY created_at DESC
          LIMIT 1
        `, binds: [] }), { sort: byDesc<{ details: string | null; created_at: string }>('created_at') });

        if (lastReconciler?.details) {
          try {
            const parsed = JSON.parse(lastReconciler.details) as ReconcilerDiagnostic;
            const STALL_THRESHOLD_MIN = 30;
            const stallKind = classifyDnsQueueStall({
              reconciler: parsed,
              tick: dnsTick,
              queueSize,
              driftThreshold: DRIFT_THRESHOLD,
              stallThresholdMin: STALL_THRESHOLD_MIN,
            });
            if (stallKind) {
              await emitPlatformNotification(env, 'platform_dns_queue_stalled',
                renderPlatformDnsQueueStalled({
                  kind: stallKind,
                  minutes_idle: parsed.cursor_lag_minutes ?? 0,
                  threshold_minutes: STALL_THRESHOLD_MIN,
                  queue_size: queueSize,
                  drainable_in_threats: drainable,
                })
              );
            }
          } catch {
            // Defensive — malformed JSON shouldn't crash FC.
          }
        }

        // Reaper stall detection (PR-BI). The daily reaper writes
        // KV stamps at end of each run. Past 36 h without a stamp
        // means the hour===0 Navigator tick is failing or the
        // reaper itself is broken. Ghost rows accumulate but drain
        // is unaffected — medium severity.
        try {
          const lastReaperRun = await env.CACHE.get('reconciler:dns_queue:reaper_last_run');
          const REAPER_STALL_THRESHOLD_H = 36;
          if (lastReaperRun) {
            const reaperMs = Date.parse(lastReaperRun);
            if (!Number.isNaN(reaperMs)) {
              const hoursSince = Math.floor((Date.now() - reaperMs) / 3_600_000);
              if (hoursSince > REAPER_STALL_THRESHOLD_H) {
                const lastDeltaStr = await env.CACHE.get('reconciler:dns_queue:reaper_last_delta');
                const lastDelta = lastDeltaStr != null ? parseInt(lastDeltaStr, 10) : null;
                await emitPlatformNotification(env, 'platform_dns_queue_reaper_stalled',
                  renderPlatformDnsQueueReaperStalled({
                    hours_since_last_run: hoursSince,
                    threshold_hours: REAPER_STALL_THRESHOLD_H,
                    last_stale_removed: Number.isNaN(lastDelta as number) ? null : lastDelta,
                    queue_size: queueSize,
                  })
                );
              }
            }
          }
          // If no KV stamp exists yet, this is bootstrap — the first
          // hour===0 tick after deploy will populate it. No alert
          // until we have at least one prior run as a baseline.
        } catch (err) {
          console.warn('[flight-control] reaper stall check failed:', err);
        }
      } catch (err) {
        console.warn('[flight-control] dns_queue health check failed:', err);
      }
    }

    // ── Abuse mailbox classifier silence check (PR-AY) ──
    // Pending row count is computed via a single COUNT — cheap. Last
    // successful classifier completion is read from budget_ledger,
    // which is the ground truth: a row appears there iff the
    // classifier made a Haiku call (the per-row attempt counter is
    // incremented BEFORE the AI call, so attempts > 0 alone isn't a
    // signal that classification SUCCEEDED).
    //
    // Threshold 2h: classifier promise is "determination within ~1
    // hour"; 2h gives one missed cron tick of grace before alerting.
    // Only fires when pending > 0 AND oldest pending > threshold —
    // a quiet inbox with no pending rows is fine to be silent.
    try {
      const SILENCE_THRESHOLD_HOURS = 2;
      const pendingRow = await db.prepare(`
        SELECT COUNT(*) AS n,
               MIN(received_at) AS oldest
        FROM abuse_inbox_messages
        WHERE classification = 'pending'
          AND COALESCE(throttled, 0) = 0
          AND COALESCE(classification_attempts, 0) < 3
      `).first<{ n: number; oldest: string | null }>();

      const pendingCount = pendingRow?.n ?? 0;
      if (pendingCount > 0 && pendingRow?.oldest) {
        const oldestMs = Date.parse(pendingRow.oldest + 'Z');
        const oldestHours = (Date.now() - oldestMs) / 3_600_000;

        // Only alert when the oldest pending row is old enough that
        // we KNOW a cron tick should have processed it.
        if (oldestHours > SILENCE_THRESHOLD_HOURS) {
          // budget_ledger spans telemetry ∪ core during the budget cut-over.
          const lastRow = await unionAggregateFirst<{ last_at: string | null }>(
            await historyParts(env, 'budget_ledger'), () => ({ sql: `
            SELECT MAX(created_at) AS last_at
            FROM budget_ledger
            WHERE agent_id = 'abuse_mailbox_classifier'
          `, binds: [] }), { max: ['last_at'] });
          const lastAt = lastRow?.last_at;
          const hoursSilent = lastAt
            ? (Date.now() - Date.parse(lastAt + 'Z')) / 3_600_000
            : oldestHours;

          if (hoursSilent > SILENCE_THRESHOLD_HOURS) {
            await emitPlatformNotification(env, 'platform_abuse_classifier_silent',
              renderPlatformAbuseClassifierSilent({
                hours_silent: hoursSilent,
                threshold_hours: SILENCE_THRESHOLD_HOURS,
                pending_count: pendingCount,
                oldest_pending_hours: oldestHours,
              })
            );
          }
        }
      }
    } catch (err) {
      console.warn('[flight-control] abuse classifier silence check failed:', err);
    }

    // ── Silent-AI-failure check (platform_ai_calls_failing) ──────────
    // The incident this guards: the Anthropic bill went unpaid, every
    // call returned `HTTP 400 — "Your credit balance is too low"`, and
    // the platform ran ~3 MONTHS on rule-based fallbacks with nothing
    // alerting. Last budget_ledger row: 2026-07-10 11:10:20 UTC.
    //
    // Shaped on the platform_abuse_classifier_silent precedent ("work
    // pending but no successful run in >2h"), with the same 2h
    // threshold. budget_ledger is ground truth for "a call SUCCEEDED":
    // lib/anthropic.ts writes exactly one row per successful call and
    // nothing on failure.
    //
    // FALSE-POSITIVE PROOFING — both conditions must hold:
    //   1. the ledger has been silent past the threshold, AND
    //   2. some agent's runs inside the window recorded at least
    //      AI_OUTAGE_MIN_ATTEMPTS real attempts with zero successes.
    // Condition 2 alone is what makes this safe. A genuinely quiet
    // platform (no unclassified threats, no unmatched brands) makes no
    // AI calls, so its ledger is silent too — but its attempted count
    // is zero and it must not alert. Equally, a deliberate budget
    // throttle counts as skipped, not attempted, in the agents'
    // counters, so cost-guard quiet periods don't alert either. The
    // attempts floor is the third guard: without it one transient 529 in
    // a quiet tick pages super_admins.
    //
    // DETECTION LATENCY IS THE LEDGER THRESHOLD — 2h, and the attempt
    // window is deliberately EQUAL to it, not wider. Any successful call
    // inside the window necessarily writes a ledger row inside the
    // window, which fails leg 1; so `SUM(succeeded) = 0` is a consistency
    // check against leg 1 rather than an independent source of delay. An
    // earlier version used threshold + 1h of grace, which meant one
    // pre-outage success could suppress an agent for up to 3h while the
    // comment still claimed 2h. Every instrumented agent runs hourly
    // (analyst :07, cartographer :09, sentinel with the orchestrator), so
    // a 2h window holds ~2 runs each and FC's tick drift of tens of
    // seconds cannot age all of them out.
    //
    // Per CLAUDE.md §8: FC runs hourly, so the bare MAX(created_at) read
    // is correct here — cachedCount would never hit within its TTL and
    // would add a KV read on top of the same D1 read. Both reads are
    // index-served (budget_ledger(created_at) from migration 0050,
    // agent_outputs(created_at DESC) from migration 0123).
    try {
      const AI_SILENCE_THRESHOLD_HOURS = 2;
      // Equal to the threshold by design — see the latency note above.
      const AI_ATTEMPT_WINDOW_HOURS = AI_SILENCE_THRESHOLD_HOURS;

      // The newest successful call on EITHER DB during the budget cut-over
      // (a flip must not read as an AI outage). No split: a backfilled
      // duplicate cannot change a MAX.
      const ledgerRow = await unionAggregateFirst<{ last_at: string | null }>(
        await historyParts(env, 'budget_ledger'), () => ({ sql: `
        SELECT MAX(created_at) AS last_at FROM budget_ledger
      `, binds: [] }), { max: ['last_at'] });

      const lastAt = ledgerRow?.last_at ?? null;
      // null = the ledger has never recorded a call. Treated as silent
      // (condition 1 satisfied); condition 2 still has to fire.
      const hoursSinceLastCall = lastAt
        ? (Date.now() - Date.parse(lastAt.replace(' ', 'T') + 'Z')) / 3_600_000
        : null;

      if (hoursSinceLastCall === null || hoursSinceLastCall > AI_SILENCE_THRESHOLD_HOURS) {
        // Strictly-API counters, written into agent_outputs.details by
        // the instrumented agents. Agent-agnostic on purpose: any agent
        // that starts emitting aiCallsAttempted / aiCallsSucceeded is picked
        // up here with no change. The query, its json_valid() guard, the
        // newest_failure encoding and the telemetry ∪ core merge are
        // documented on readAiFailingAgents.
        const failing = await readAiFailingAgents(env, db, AI_ATTEMPT_WINDOW_HOURS, AI_OUTAGE_MIN_ATTEMPTS);
        if (failing.length > 0) {
          await emitPlatformNotification(env, 'platform_ai_calls_failing',
            renderPlatformAiCallsFailing({
              hours_since_last_call: hoursSinceLastCall,
              threshold_hours: AI_SILENCE_THRESHOLD_HOURS,
              min_attempts: AI_OUTAGE_MIN_ATTEMPTS,
              failing_agents: failing.map((r) => {
                const f = parseNewestFailure(r.newest_failure);
                return {
                  agent_id: r.agent_id,
                  attempted: r.attempted,
                  first_failure_kind: f.kind,
                  first_error: f.error,
                };
              }),
            })
          );
        }
      }
    } catch (err) {
      // Notification failures never break FC.
      console.warn('[flight-control] AI call-failure check failed:', err);
    }

    // ─── Spam-trap silent-failure guard ──────────────────────────────
    // Watch the OUTCOME, not the agent's self-reported "success": the
    // auto-seeder once planted 0 for ~5 weeks while reporting success, and
    // captures dried up unnoticed. Fire on seed-roster + capture staleness.
    try {
      const SEED_STALE_DAYS = 10;     // seeder runs weekly, plants ~96; >10d = a missed cycle
      const CAPTURE_STALE_DAYS = 14;  // captures are sparse; 14d of zero is clearly abnormal
      const isoAgeDays = (ts: string) =>
        (Date.now() - Date.parse(ts.replace(' ', 'T') + 'Z')) / 86_400_000;

      const seedRow = await db.prepare(
        `SELECT MAX(seeded_at) AS last_seed FROM seed_addresses`,
      ).first<{ last_seed: string | null }>();
      if (seedRow?.last_seed) {
        const days = isoAgeDays(seedRow.last_seed);
        if (Number.isFinite(days) && days > SEED_STALE_DAYS) {
          await emitPlatformNotification(env, 'platform_spam_trap_seeding_stalled',
            renderPlatformSpamTrapSeedingStalled({ days_since_seed: days, threshold_days: SEED_STALE_DAYS }));
        }
      }

      const capRow = await db.prepare(
        `SELECT MAX(captured_at) AS last_cap FROM spam_trap_captures`,
      ).first<{ last_cap: string | null }>();
      if (capRow?.last_cap) {
        const days = isoAgeDays(capRow.last_cap);
        if (Number.isFinite(days) && days > CAPTURE_STALE_DAYS) {
          await emitPlatformNotification(env, 'platform_spam_trap_capture_stale',
            renderPlatformSpamTrapCaptureStale({ days_since_capture: days, threshold_days: CAPTURE_STALE_DAYS }));
        }
      }
    } catch (err) {
      console.warn('[flight-control] spam-trap freshness check failed:', err);
    }

    // ─── Abuse-mailbox inbound freshness guard ───────────────────────
    // The public abuse@/phishing@/report@/security@averrow.ca mailboxes
    // went dark on 2026-07-17 for ~11 weeks: the Worker rename unbound the
    // Email Routing rules, Cloudflare answered every sender with "550 5.1.1
    // Address does not exist", and nothing alerted. The classifier-silent
    // guard above can't see this — it only fires when rows are PENDING, and
    // an outage upstream of the Worker produces no rows at all. Watch the
    // newest arrival instead. MAX(received_at) is served by
    // idx_abuse_inbox_received_at (0273).
    try {
      const INBOUND_STALE_DAYS = 7;   // public mailboxes + attacker probes; a silent week is abnormal
      const inRow = await db.prepare(
        `SELECT MAX(received_at) AS last_in FROM abuse_inbox_messages`,
      ).first<{ last_in: string | null }>();
      if (inRow?.last_in) {
        const days = (Date.now() - Date.parse(inRow.last_in.replace(' ', 'T') + 'Z')) / 86_400_000;
        if (Number.isFinite(days) && days > INBOUND_STALE_DAYS) {
          await emitPlatformNotification(env, 'platform_abuse_mailbox_inbound_stale',
            renderPlatformAbuseMailboxInboundStale({ days_since_message: days, threshold_days: INBOUND_STALE_DAYS }));
        }
      }
    } catch (err) {
      console.warn('[flight-control] abuse-mailbox inbound freshness check failed:', err);
    }

    // Collect enrichment backlog warnings into a single D1 batch
    // instead of awaiting 7 sequential INSERTs. Pre-fix this phase
    // was 4s on the 14s FC tick; with one batch round-trip it
    // drops to ~50-200ms.
    const enrichmentLogStmts: D1PreparedStatement[] = [];
    if (backlogs.vtUnchecked > 500) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `VT enrichment backlog: ${backlogs.vtUnchecked} high-severity threats unchecked`,
        { backlog: 'virustotal', count: backlogs.vtUnchecked }));
    }
    // Web Risk coverage: warn only when the feed is clearly NOT spending its
    // monthly allowance (past the first 48 h, < 50% of an even spend) —
    // i.e. broken or stalled. The unchecked count is not a queue.
    const wr = backlogs.webRiskAllowance;
    if (wr?.behind) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'web_risk_allowance_underspent',
        `Web Risk coverage behind pace: ${wr.used} of ${wr.cap} monthly lookups used, ~${wr.expected_by_now} expected by now (${wr.pct_of_expected ?? 0}%) — the google_safe_browsing feed may be stalled`,
        { feed: 'google_safe_browsing', ...wr }));
    }
    if (backlogs.dblUnchecked > 1000) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `DBL enrichment backlog: ${backlogs.dblUnchecked} domains unchecked`,
        { backlog: 'spamhaus_dbl', count: backlogs.dblUnchecked }));
    }
    if (backlogs.abuseipdbUnchecked > 500) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `AbuseIPDB enrichment backlog: ${backlogs.abuseipdbUnchecked} IPs unchecked`,
        { backlog: 'abuseipdb', count: backlogs.abuseipdbUnchecked }));
    }
    if (backlogs.pdnsUnchecked > 200) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `PDNS enrichment backlog: ${backlogs.pdnsUnchecked} domains unchecked`,
        { backlog: 'circl_pdns', count: backlogs.pdnsUnchecked }));
    }
    if (backlogs.greynoiseUnchecked > 100) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `GreyNoise enrichment backlog: ${backlogs.greynoiseUnchecked} high-severity IPs unchecked`,
        { backlog: 'greynoise', count: backlogs.greynoiseUnchecked }));
    }
    if (backlogs.seclookupUnchecked > 1000) {
      enrichmentLogStmts.push(logActivityStmt(tdb, 'flight_control', 'warning', 'enrichment_backlog',
        `SecLookup enrichment backlog: ${backlogs.seclookupUnchecked} threats unchecked`,
        { backlog: 'seclookup', count: backlogs.seclookupUnchecked }));
    }
    if (enrichmentLogStmts.length > 0) {
      try { await tdb.batch(enrichmentLogStmts); } catch { /* never break FC */ }
    }

    mark('enrichment_warnings');

    // ── Watchdog social mention backlog ─────────────────────────────
    if (backlogs.watchdog > 100) {
      await logActivity(tdb, 'flight_control', 'warning', 'social_backlog',
        `Watchdog backlog: ${backlogs.watchdog} unclassified social mentions`,
        { backlog: 'watchdog', count: backlogs.watchdog }
      );
    }

    // High backlog: trigger additional watchdog run
    if (backlogs.watchdog > 200) {
      const { agentModules: allAgents } = await import('./index');
      const { executeAgent } = await import('../lib/agentRunner');
      const watchdogMod = allAgents['watchdog'];
      if (watchdogMod) {
        try {
          await executeAgent(env, watchdogMod, { trigger: 'flight_control_backlog', backlog: backlogs.watchdog }, 'flight_control', 'event');
        } catch { /* logged by agentRunner */ }
        await logActivity(tdb, 'flight_control', 'info', 'scaling',
          `Triggered extra Watchdog run — backlog: ${backlogs.watchdog} unclassified social mentions`,
          { agent: 'watchdog', backlog: backlogs.watchdog }
        );
      }
    }

    // ── Degraded feed health monitoring ───────────────────────────
    if (degradedFeeds.results.length > 0) {
      for (const feed of degradedFeeds.results) {
        await logActivity(tdb, 'flight_control', 'warning', 'feed_degraded',
          `Feed ${feed.feed_name} is ${feed.health_status}${feed.last_failure ? ` (last failure: ${feed.last_failure})` : ''}`,
          { feed_name: feed.feed_name, health_status: feed.health_status, last_failure: feed.last_failure }
        );
      }
    }

    // ── Push subscription cleanup ──────────────────────────────────
    // Browser push endpoints rotate frequently (SW updates, storage
    // clears, VAPID rotations). The dispatcher already deletes rows
    // that return 410/404 on a push attempt, but rows that were
    // never used (no push ever sent to them) accumulate forever.
    // Auto-prune any subscription that's never been used and is
    // >7 days old — those endpoints are almost certainly dead.
    try {
      await db.prepare(
        `DELETE FROM push_subscriptions
          WHERE last_used_at IS NULL
            AND created_at < datetime('now','-7 days')`
      ).run();
    } catch { /* non-fatal */ }

    mark('feed_health_pre');

    // ── Auto-paused feed surfacing ────────────────────────────────
    // feedRunner already wrote a critical agent_activity_log row at the
    // moment of the pause transition, so we don't need another
    // per-feed critical entry here. Just log a single roll-up so the
    // FC dashboard timeline shows the current count without spamming.
    if (autoPausedFeeds.results.length > 0) {
      await logActivity(tdb, 'flight_control', 'warning', 'feeds_auto_paused',
        `${autoPausedFeeds.results.length} feed${autoPausedFeeds.results.length === 1 ? '' : 's'} currently auto-paused: ${autoPausedFeeds.results.map(f => f.feed_name).join(', ')}`,
        { count: autoPausedFeeds.results.length, feeds: autoPausedFeeds.results.map(f => ({ feed_name: f.feed_name, consecutive_failures: f.consecutive_failures })) }
      );

      // N6b — emit a platform_feed_auto_paused notification per feed.
      // group_key=feed_id means a refresh for the same paused feed
      // dedups within the registry window; only a NEW feed pausing
      // (or a re-pause after recovery) breaks dedup.
      for (const feed of autoPausedFeeds.results) {
        try {
          // Fetch last failure error message — best-effort, the
          // notification is useful even without it.
          const lastErr = await unionFirst<{ error_message: string | null; started_at: string }>(
            await historyParts(env, 'feed_pull_history'), () => ({ sql:
            `SELECT error_message, started_at FROM feed_pull_history
              WHERE feed_name = ? AND status = 'failed'/*split*/
              ORDER BY started_at DESC LIMIT 1`, binds: [feed.feed_name] }),
            { sort: byDesc('started_at') });
          await emitPlatformNotification(env, 'platform_feed_auto_paused',
            renderPlatformFeedAutoPaused({
              feed_id: feed.feed_name,
              feed_name: feed.feed_name,
              consecutive_failures: feed.consecutive_failures,
              last_error: lastErr?.error_message ?? null,
            })
          );
        } catch { /* notification failures never break FC */ }
      }
    }

    // ── Silent-ingest watchdog ────────────────────────────────────
    // Defensive companion to the auto-pause path. Catches the class
    // of bug where runAllFeeds throws BEFORE any per-feed dispatch
    // (so consecutive_failures never increments and feeds never get
    // auto-paused), or where a deploy silently drops feeds from the
    // dispatch loop. Triggered by elapsed-vs-interval ratio rather
    // than failure count, so it fires regardless of cause.
    //
    // Threshold of 3× schedule_cron interval is generous enough that
    // a feed legitimately running on its schedule never fires (max
    // jitter we've seen is ~1.4× from the orchestrator's :07 cron
    // alignment). 3× also tolerates one missed tick + one retry.
    //
    // IMPORTANT: feed schedule_cron values like `*/5 * * * *` mean
    // "minimum 5 min between pulls" — they do NOT mean the feed
    // actually pulls every 5 min. The orchestrator only invokes
    // runAllFeeds() once per hour at :07, so the maximum achievable
    // dispatch cadence is 60 min regardless of what the cron says.
    // Without this floor every sub-hourly feed (urlhaus, ct_logs,
    // abuseipdb, seclookup, surbl, gsb, dbl) would false-positive at
    // ~12× within an hour of a successful pull. The floor matches
    // the dispatcher cadence (60 min); coarser-than-hourly crons
    // (`0 */6 * * *`, `0 */12 * * *`, `0 0 * * *`) are unaffected.
    //
    // group_key in the renderer is day-keyed so the operator gets at
    // most one alert per day even if 20 feeds go silent at once.
    {
      const nowMs = Date.now();
      const overdue: Array<{ feed_name: string; ratio: number; hours_since: number }> = [];

      for (const cand of silentFeedCandidates.results) {
        const cronInterval = parseCronIntervalMs(cand.schedule_cron);
        const effectiveIntervalMs = Math.max(cronInterval, DISPATCHER_CADENCE_MS);
        const ratio = computeSilentFeedRatio({
          lastSuccessfulPull: cand.last_successful_pull,
          lastFailure: cand.last_failure,
          effectiveIntervalMs,
          nowMs,
        });
        if (ratio === null) continue;
        overdue.push({
          feed_name: cand.feed_name,
          ratio,
          hours_since: Math.round((ratio * effectiveIntervalMs) / 3_600_000),
        });
      }

      if (overdue.length > 0) {
        // Sort worst-first so the title surfaces the most overdue feed.
        overdue.sort((a, b) => b.ratio - a.ratio);
        const worst = overdue[0]!;

        await logActivity(tdb, 'flight_control', 'critical', 'feeds_silent',
          `${overdue.length} enabled feed${overdue.length === 1 ? ' has' : 's have'} not pulled in 3×+ their schedule_cron interval: ${overdue.map(o => `${o.feed_name} (${o.ratio.toFixed(1)}×)`).join(', ')}`,
          { count: overdue.length, feeds: overdue }
        );

        try {
          await emitPlatformNotification(env, 'platform_feed_silent',
            renderPlatformFeedSilent({
              feed_ids: overdue.map(o => o.feed_name).join(', '),
              feed_count: overdue.length,
              worst_ratio: worst.ratio,
              worst_feed: worst.feed_name,
              worst_hours_since_pull: worst.hours_since,
              cause_hint: null,
            })
          );
        } catch { /* notification failures never break FC */ }
      }
    }

    mark('feed_paused_emit');

    // ── N6c: briefing-silent self-monitor ────────────────────────
    // The daily threat briefing is dispatched at 13:43 UTC by
    // its dedicated `43 13 * * *` cron. If no successful row exists in
    // threat_briefings for the last 36h, fire a critical
    // platform_briefing_silent notification. group_key dedup keeps
    // this firing at most once per 12 hours.
    try {
      const lastBriefing = await db.prepare(
        `SELECT MAX(generated_at) AS last_at
           FROM threat_briefings
          WHERE emailed = 1
            AND generated_at >= datetime('now', '-72 hours')`
      ).first<{ last_at: string | null }>();
      const hoursSince = lastBriefing?.last_at
        ? Math.round((Date.now() - Date.parse(lastBriefing.last_at)) / 3_600_000)
        : 73;
      if (hoursSince >= 36) {
        await emitPlatformNotification(env, 'platform_briefing_silent',
          renderPlatformBriefingSilent({
            hours_since_last_briefing: hoursSince,
            expected_within_hours: 24,
          })
        );
      } else {
        // Briefing pipeline is healthy — auto-resolve any still-open
        // platform_briefing_silent incident. Without this the incident
        // sits in `monitoring` state forever and operators have to
        // remember to close it manually. The notification system
        // already debounces re-fires via group_key dedup, so the
        // inverse (auto-resolve on heal) is the symmetric move.
        // Bundle F (2026-05-07) audit C12 follow-up.
        try {
          const openIncident = await db.prepare(
            `SELECT id FROM incidents
               WHERE source = 'auto:platform_briefing_silent'
                 AND status != 'resolved'
               ORDER BY created_at DESC
               LIMIT 1`
          ).first<{ id: string }>();
          if (openIncident?.id) {
            await db.prepare(
              `INSERT INTO incident_updates (incident_id, message, status, created_at)
               VALUES (?, ?, 'resolved', datetime('now'))`
            ).bind(
              openIncident.id,
              `Auto-resolved by Flight Control: briefing pipeline healthy (last successful briefing ${hoursSince}h ago, threshold 36h).`
            ).run();
            await transitionIncidentStatus(env, openIncident.id, 'resolved');
          }
        } catch { /* incident resolution failures never break FC */ }
      }
    } catch { /* notification failures never break FC */ }

    // ── PR-BB: 2026-05-30 DMARC ramp reminder ─────────────────────
    // Fires daily on or after 2026-05-30 reminding the operator to
    // flip _dmarc.averrow.com + .ca from p=none → p=quarantine,
    // which activates the BIMI logo in Yahoo / Apple Mail / Fastmail
    // inboxes. See docs/BIMI_SETUP_RUNBOOK.md.
    //
    // Self-disables: each tick performs a DoH TXT lookup (cached
    // 1h in KV) on both DMARC records. If BOTH already read
    // p=quarantine or p=reject, we skip the emit — the ramp is
    // done, no need to keep nudging.
    //
    // Date comparison uses UTC YYYY-MM-DD strings, so it doesn't
    // depend on the FC tick's local clock.
    const DMARC_RAMP_DATE_UTC = '2026-05-30';
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (todayUtc >= DMARC_RAMP_DATE_UTC) {
      try {
        const [comRecords, caRecords] = await Promise.all([
          dohTxtLookup(env, '_dmarc.averrow.com'),
          dohTxtLookup(env, '_dmarc.averrow.ca'),
        ]);
        const comDmarc = comRecords.map(parseDmarcPolicy).find((p) => p !== null) ?? null;
        const caDmarc  = caRecords.map(parseDmarcPolicy).find((p) => p !== null)  ?? null;

        const isRamped = (p: 'none' | 'quarantine' | 'reject' | null): boolean =>
          p === 'quarantine' || p === 'reject';

        if (!(isRamped(comDmarc) && isRamped(caDmarc))) {
          await emitPlatformNotification(env, 'platform_dmarc_ramp_reminder',
            renderPlatformDmarcRampReminder({
              averrow_com_policy: comDmarc,
              averrow_ca_policy:  caDmarc,
            })
          );
        }
      } catch (err) {
        console.warn('[flight-control] dmarc ramp reminder failed:', err);
      }
    }

    // ── PR-BK: 2026-05-27 Phase 2 D1-write-budget review reminder ─
    // Fires daily on/after 2026-05-27 (7 days after the Phase 1 write
    // cuts deployed via PR-BJ on 2026-05-20) IF the cycle write
    // projection still exceeds the 50M/mo Workers Paid included quota.
    //
    // Self-disable mirrors the DMARC pattern: each tick fetches
    // current billing-cycle metrics. If cycle_projection_rows_written
    // ≤ WRITES_INCLUDED_QUOTA, Phase 1 alone was enough and we skip
    // the emit — no Phase 2 work needed, the reminder turns itself
    // off without a follow-up PR.
    //
    // emitPlatformNotification dedupes to once per day via the
    // 'platform_d1_writes_phase2_review' event's dedupWindow=-1d, so
    // multiple FC ticks within a day collapse to one notification.
    //
    // The billing-cycle fetch (CF GraphQL) is the one network call
    // this adds. Gated on the date check first so pre-2026-05-27
    // ticks pay nothing.
    const PHASE2_REVIEW_DATE_UTC = '2026-05-27';
    if (todayUtc >= PHASE2_REVIEW_DATE_UTC) {
      try {
        // Blended gate: fire ONLY when BOTH the cycle-to-date projection AND
        // a trailing-7-day projection exceed the 50M quota. The cycle-to-date
        // number divides cumulative cycle writes by % elapsed, so a mid-cycle
        // write-rate drop (e.g. the PR-1460 hosting_providers/brand-summary
        // change-guards that took the real rate to ~10M/mo) stays inflated for
        // the rest of the cycle and would keep this nag firing falsely. Gating
        // on the recent-window rate too lets the alert self-resolve within ~7
        // days of the rate drop without suppressing the genuine signal. This
        // is a pure operator nag — it does NOT drive any write throttle (the
        // only real budget protection is the daily-READ skip in navigator).
        const [cycle, recent] = await Promise.all([
          fetchBillingCycleMetrics(env),
          fetchRecentWindowMetrics(env, 168), // trailing 7 days
        ]);

        const recentProjectionWrites =
          !recent.setup_required && !recent.error && recent.window_hours > 0
            ? Math.round((recent.rows_written / recent.window_hours) * 24 * cycle.cycle.days_total)
            : null;

        const cycleOver = !cycle.setup_required && !cycle.error
          && cycle.cycle_projection_rows_written > WRITES_INCLUDED_QUOTA;
        const recentOver = recentProjectionWrites != null
          && recentProjectionWrites > WRITES_INCLUDED_QUOTA;

        if (cycleOver && recentOver) {
          await emitPlatformNotification(env, 'platform_d1_writes_phase2_review',
            renderPlatformD1WritesPhase2Review({
              cycle_projection_rows_written: cycle.cycle_projection_rows_written,
              pct_of_50m_write_quota:        cycle.pct_of_50m_write_quota,
              rows_written_cycle:            cycle.rows_written_cycle,
              cycle_pct_elapsed:             cycle.cycle.pct_elapsed,
            })
          );
        }
      } catch (err) {
        console.warn('[flight-control] phase2 d1 write review failed:', err);
      }
    }

    // ── Auto-tripped agent surfacing ──────────────────────────────
    // Same pattern as auto-paused feeds: a single roll-up log line
    // per FC tick so the dashboard timeline shows the current count.
    // The critical notification was already fired by executeAgent()
    // at the moment of the transition.
    if (trippedAgents.results.length > 0) {
      await logActivity(tdb, 'flight_control', 'warning', 'agents_tripped',
        `${trippedAgents.results.length} agent${trippedAgents.results.length === 1 ? '' : 's'} circuit-tripped: ${trippedAgents.results.map(a => a.agent_id).join(', ')}`,
        { count: trippedAgents.results.length, agents: trippedAgents.results.map(a => ({ agent_id: a.agent_id, consecutive_failures: a.consecutive_failures })) }
      );
    }

    mark('briefing_silent_emit');

    // ── Layer C: GeoIP refresh stall supervisor ────────────────────
    // Catches geo_ip_refresh_log rows stuck in 'running' that the
    // workflow's failure handler (Layer A) missed AND the agent's
    // self-heal (Layer B) didn't reach because no new dispatch
    // happened. FC runs hourly so worst-case detection latency is
    // ~1 hour after the workflow died. Aligned with the existing
    // platform_agent_stalled pattern (§14.3 dedup via group_key).
    //
    // History: this used to force-fail purely on started_at AGE (>180
    // min). That repeatedly killed legitimately-long-but-progressing
    // imports mid-flight — the 2026-05-24 run (progressing at 60 min)
    // and, once resume-on-retry regressed, four consecutive 3h00m
    // recoveries on 2026-07-24. The age threshold could never be "high
    // enough": under D1 contention a real rebuild can run for hours while
    // still writing rows. The fix below decouples "stuck" from "old" —
    // see the progress-aware logic. The age floor is retained only as a
    // gate so we don't even scrutinise a young run.
    //
    // Skipped when GEOIP_DB binding is unset — the table won't
    // exist, throwing on the SELECT. Wrapping in try/catch keeps
    // FC's tick robust against optional bindings.
    // Age alone is NOT sufficient to declare a run stuck — the decision
    // is delegated to the pure `evaluateGeoipStall` state machine
    // (lib/geoip-stall.ts), which recovers a run only when its checkpoint
    // (`last_committed_row`) has stopped advancing for the grace window,
    // or when it blows a hard runaway ceiling. Progress is tracked via a
    // per-run KV high-water stamp between (hourly) FC ticks. See that
    // module's header for the full rationale and the prod 2026-07-24
    // regression it fixes.
    if (env.GEOIP_DB) {
      try {
        const running = await env.GEOIP_DB.prepare(`
          SELECT id, source_version, started_at, last_committed_row,
                 CAST((julianday('now') - julianday(started_at)) * 24 * 60 AS INTEGER) AS age_min
          FROM geo_ip_refresh_log
          WHERE status = 'running'
        `).all<{
          id: string;
          source_version: string | null;
          started_at: string;
          last_committed_row: number | null;
          age_min: number;
        }>();
        for (const row of running.results ?? []) {
          try {
            const watchKey = `geoip:stuck_watch:${row.id}`;
            let prev: GeoipStallWatch | null = null;
            try {
              prev = env.CACHE ? await env.CACHE.get<GeoipStallWatch>(watchKey, 'json') : null;
            } catch { prev = null; }

            const decision = evaluateGeoipStall({
              lastCommittedRow: row.last_committed_row ?? 0,
              ageMin: row.age_min,
              prev,
              nowMs: Date.now(),
            });

            if (!decision.kill) {
              // Healthy (or too young / still progressing). Persist the
              // watermark so the next tick can judge progress.
              try {
                if (env.CACHE) {
                  await env.CACHE.put(watchKey, JSON.stringify(decision.nextWatch), { expirationTtl: 6 * 3600 });
                }
              } catch { /* best-effort */ }
              continue;
            }

            await env.GEOIP_DB.prepare(`
              UPDATE geo_ip_refresh_log
              SET status = 'failed',
                  completed_at = datetime('now'),
                  error_message = ?
              WHERE id = ? AND status = 'running'
            `).bind(
              `Auto-recovered by Flight Control: ${decision.reason}`,
              row.id,
            ).run();
            try { if (env.CACHE) await env.CACHE.delete(watchKey); } catch { /* best-effort */ }
            await emitPlatformNotification(env, 'platform_geoip_refresh_stalled',
              renderPlatformGeoipRefreshStalled({
                refresh_log_id: row.id,
                minutes_running: row.age_min,
                source_version: row.source_version,
              }),
            );
          } catch { /* per-row failure shouldn't break FC tick */ }
        }
      } catch { /* table may not exist (binding present but migrations not yet applied) */ }
    }

    // ── Step C.2: GeoIP freshness check ────────────────────────────
    // Sister check to the stuck-running supervisor above: detects when
    // the LAST SUCCESSFUL refresh is older than the staleness threshold
    // and fires `platform_geoip_refresh_stalled`. The stuck-running path
    // only catches workflows that started + hung; this catches workflows
    // that never started (all attempts failed → no 'running' row at
    // all). Production 2026-05-16 caught a 11-day stale DB this way:
    // last success 2026-05-05, every subsequent attempt failed, FC
    // had no signal until an operator manually inspected.
    const GEOIP_STALE_DAYS = 7;
    if (env.GEOIP_DB) {
      try {
        const lastSuccess = await env.GEOIP_DB.prepare(`
          SELECT id, source_version, completed_at,
                 CAST((julianday('now') - julianday(completed_at)) AS INTEGER) AS age_days
          FROM geo_ip_refresh_log
          WHERE status = 'success'
          ORDER BY completed_at DESC
          LIMIT 1
        `).first<{ id: string; source_version: string | null; completed_at: string; age_days: number }>();
        if (lastSuccess && lastSuccess.age_days >= GEOIP_STALE_DAYS) {
          await emitPlatformNotification(env, 'platform_geoip_refresh_stalled',
            renderPlatformGeoipRefreshStalled({
              refresh_log_id: lastSuccess.id,
              minutes_running: lastSuccess.age_days * 24 * 60,
              source_version: lastSuccess.source_version,
              kind: 'stale',
              stale_days: lastSuccess.age_days,
            }),
          );

          // Self-heal: the refresh has only ONE scheduled attempt per week
          // (Sunday 02:00 cron). A single missed tick — exactly what happened
          // 2026-05-31 (no attempt row was even logged) — leaves the DB stale
          // for a full week with no retry. Re-dispatch here so staleness
          // recovers within the hour instead. A non-force refresh no-ops if
          // MaxMind is unchanged (and still stamps a fresh success row,
          // clearing the alert); the agent has its own running-workflow guard
          // + MaxMind 429 cooldown, so this is safe to call. A 6h KV cooldown
          // stops FC from re-dispatching every hourly tick while a refresh is
          // in flight or MaxMind is rate-limiting.
          try {
            const SELFHEAL_COOLDOWN_KEY = 'fc:geoip_selfheal_cooldown';
            const onCooldown = env.CACHE ? await env.CACHE.get(SELFHEAL_COOLDOWN_KEY) : null;
            if (!onCooldown) {
              if (env.CACHE) {
                await env.CACHE.put(SELFHEAL_COOLDOWN_KEY, new Date().toISOString(), { expirationTtl: 6 * 3600 });
              }
              const { geoipRefreshAgent } = await import('./geoip-refresh');
              const { executeAgent } = await import('../lib/agentRunner');
              await executeAgent(env, geoipRefreshAgent, { trigger: 'fc_staleness_selfheal' }, 'cron', 'event')
                .catch((e) => console.warn('[flight-control] geoip self-heal dispatch failed:', e));
              console.log(`[flight-control] geoip stale ${lastSuccess.age_days}d — dispatched self-heal refresh`);
            }
          } catch (e) {
            console.warn('[flight-control] geoip self-heal failed:', e);
          }
        }
      } catch { /* binding/table missing — same defensive pattern as above */ }
    }

    mark('geoip_refresh_supervisor');

    // ── Workflow dispatch supervisor ───────────────────────────────
    // Watches the `wf_last_dispatch:<workflow>` KV stamp written by
    // dispatchWorkflow() in lib/workflow-dispatch.ts. If a workflow
    // hasn't dispatched in expected_interval × 3, emit the
    // platform_workflow_dispatch_silent alert. This is the signal
    // that was missing on 2026-04-19 (commit 06881d0d) when nexus-run
    // and cartographer-backfill silently stopped firing.
    //
    // Skipped while nothing calls dispatchWorkflow() yet (the KV stamp
    // returns null). After PR-B switches cron over, the stamp gets
    // refreshed on every successful dispatch.
    const WORKFLOW_SUPERVISORS: Array<{
      name: 'cartographer-backfill' | 'nexus-run';
      expected_interval_hours: number;
    }> = [
      // Cartographer-backfill is dispatched after Sentinel feed pulls
      // (hourly when totalNew > 0). 3× = 3h before alerting.
      { name: 'cartographer-backfill', expected_interval_hours: 1 },
      // Nexus-run fires at hour % 4 === 0 — 6 dispatches per 24h.
      // 3× the interval = 12h.
      { name: 'nexus-run', expected_interval_hours: 4 },
    ];
    if (env.CACHE) {
      for (const wf of WORKFLOW_SUPERVISORS) {
        try {
          const lastDispatch = await getLastDispatchAt(env.CACHE, wf.name);
          const cooldownUntil = await getCooldownUntil(env.CACHE, wf.name);
          const cooldownActive = cooldownUntil !== null && cooldownUntil.getTime() > Date.now();

          // Skip when there's no stamp yet (workflow has never been
          // dispatched via the helper). This is the expected state
          // until PR-B is merged. Once dispatch begins, a missing
          // stamp would mean the dispatch path was never called —
          // not detectable here, but FC's other heartbeat surfaces
          // (cron_health, agent_runs) will flag it.
          if (lastDispatch === null) continue;

          const hoursSince = Math.floor((Date.now() - lastDispatch.getTime()) / (1000 * 60 * 60));
          const thresholdHours = wf.expected_interval_hours * 3;
          if (hoursSince >= thresholdHours) {
            await emitPlatformNotification(env, 'platform_workflow_dispatch_silent',
              renderPlatformWorkflowDispatchSilent({
                workflow: wf.name,
                hours_since_last_dispatch: hoursSince,
                expected_interval_hours: wf.expected_interval_hours,
                cooldown_active: cooldownActive,
              }),
            );
          }
        } catch {
          // Per-workflow failure shouldn't break the FC tick. The
          // KV read or emit could fail (KV momentary unavailability,
          // notification table issue) but we'd rather skip than throw.
        }
      }
    }

    mark('workflow_dispatch_supervisor');

    // (The daily `c2_overlap` check — c2_tracker IPs that also appear in
    // other feeds — was removed 2026-10-30 with the c2_tracker feed: its
    // corpus is frozen, so the warning would repeat a stale count every
    // day for a wide threats scan. Migration 0311.)

    // ── CertStream health check ──────────────────────────────────
    // The DO tails CT logs from its own 30 s alarm; `healthy` means it
    // processed CT tiles in the last 5 min (a live socket to a frozen
    // upstream once read "connected" for 13 months while processing 0).
    try {
      const csId = env.CERTSTREAM_MONITOR.idFromName('certstream-primary');
      const csStub = env.CERTSTREAM_MONITOR.get(csId);
      const statsResp = await csStub.fetch(new Request('https://internal/stats'));
      const csStats = await statsResp.json() as {
        status: string;
        healthy?: boolean;
        reason?: string | null;
        stats?: { certsProcessed?: number; certsMatched?: number; certsWritten?: number; lastCertAt?: number };
      };

      if (csStats.healthy !== true) {
        console.log(`[flight-control] CertStream not processing (${csStats.reason ?? csStats.status}) — attempting restart`);
        await csStub.fetch(new Request('https://internal/start'));
        await logActivity(tdb, 'flight_control', 'warning', 'certstream_reconnect',
          `CertStream not processing CT logs — triggered restart: ${csStats.reason ?? csStats.status}`, {
            status: csStats.status,
            reason: csStats.reason ?? null,
            lastCertAt: csStats.stats?.lastCertAt ?? null,
            certsProcessed: csStats.stats?.certsProcessed ?? null,
          });
      }

      console.log(`[flight-control] CertStream: ${csStats.stats?.certsProcessed || 0} processed, ${csStats.stats?.certsMatched || 0} matched, ${csStats.stats?.certsWritten || 0} written`);
    } catch (err) {
      console.error('[flight-control] CertStream health check failed:', err);
    }

    // Fire-and-forget scaling (no await — don't block on spawning agents)
    const scalingActions = await scaleAgents(db, env, ctx, backlogs, budgetStatus, agentLimits, tdb);
    mark('scale_agents');
    const recoveryActions = await recoverStalledAgents(db, env, ctx, health, tdb);
    mark('recover_stalled');

    mark('certstream_check');

    // ── Curator weekly trigger ─────────────────────────────────
    const lastRun = lastCuratorRun?.last_run
      ? new Date(lastCuratorRun.last_run + 'Z')
      : null;
    const daysSinceCuratorRun = lastRun
      ? (Date.now() - lastRun.getTime()) / (1000 * 60 * 60 * 24)
      : 999;

    // Run if: > 6 days since last run (weekly) OR email scan backlog very large
    // Skip curator if budget is at hard or emergency level
    if ((daysSinceCuratorRun > 6 || (unscannedEmails?.count ?? 0) > 5000) && !agentLimits.skip_curator) {
      // Backoff guard. Skip the dispatch when curator has hit 3+
      // reaper-stamped failures in the last 3 h with no successful
      // completion in that window — otherwise FC re-dispatches a
      // failing curator every hour, producing zero work. Emits a
      // critical notification so operators see the regression
      // surface (notifications are deduped by group_key inside
      // emitPlatformNotification, so this fires once per
      // failure-burst, not every tick).
      const recentFailures = curatorHealth?.recent_failures ?? 0;
      const lastSuccessAt = curatorHealth?.last_success_at
        ? new Date(curatorHealth.last_success_at + 'Z').getTime()
        : 0;
      const lastSuccessRecent = lastSuccessAt > Date.now() - 3 * 3600_000;
      const curatorRecentlyBroken = recentFailures >= 3 && !lastSuccessRecent;

      if (curatorRecentlyBroken) {
        await logActivity(tdb, 'flight_control', 'critical', 'curator_backoff',
          `Skipping Curator dispatch — ${recentFailures} failures in last 3h with no successful completion. Investigate before next attempt.`,
          {
            recent_failures: recentFailures,
            last_success_at: curatorHealth?.last_success_at,
            unscanned_emails: unscannedEmails?.count ?? 0,
          });
      } else {
        const { curatorAgent } = await import('./curator');
        const { executeAgent } = await import('../lib/agentRunner');
        // Fire-and-forget via ctx.waitUntil — curator's full hygiene run
        // can take 5–7 min. Awaiting it inline blocks the entire FC tick,
        // which delays navigator supervision and feed-pause emit. Same
        // pattern as scaleAgents() / recoverStalledAgents() below.
        const curatorExecCtx = ctx.input._executionCtx as ExecutionContext | undefined;
        const curatorPromise = executeAgent(env, curatorAgent, { trigger: 'flight_control' }, 'flight_control', 'event');
        if (curatorExecCtx) {
          curatorExecCtx.waitUntil(curatorPromise.catch(() => { /* logged by agentRunner */ }));
        } else {
          try { await curatorPromise; } catch { /* logged by agentRunner */ }
        }

        await logActivity(tdb, 'flight_control', 'info', 'scheduling',
          'Triggered Curator weekly hygiene run', {
            days_since_last: Math.round(daysSinceCuratorRun),
            unscanned_emails: unscannedEmails?.count ?? 0,
          });
      }
    }

    const stalled = health.filter(h => h.is_stalled).map(h => h.agent_id);
    const tripped = health.filter(h => h.circuit_state === 'tripped').map(h => h.agent_id);
    const healthyAgents = health.filter(h => !h.is_stalled && h.circuit_state === 'closed');

    // N6b — emit platform_agent_stalled per stalled agent. Dedup via
    // group_key=platform_agent_stalled:<agent_id>:<last_run_at> means
    // the same stuck run only notifies once; if the run finally moves
    // (success/fail) and a new one stalls, that's a new notification.
    //
    // Skip api/manual-trigger agents: they only run on demand
    // (trigger='api' for sync agents like evidence_assembler,
    // 'manual' for pathfinder etc.). Long silence between
    // invocations is intentional, not a stall — emitting here
    // generates false alarms (operator screenshot 2026-04-30).
    //
    // Also gate on last_run_status === 'running'. The is_stalled
    // flag fires when lastRunAge > thresholdMs regardless of
    // status, so cadence-driven agents (sentinel runs only when
    // totalNew>0; observer runs once a day) trip the alarm with
    // last_run_status='success'. That's not a stall — that's a
    // cadence gap. Only the 'running' (orphaned-row) case
    // matches the alert template's "stuck in running state"
    // language. Cadence drift is a different signal that should
    // get a different alert template, not noise on this one.
    const { agentModules: agentModulesForStallCheck } = await import('./index');
    for (const stalledHealth of health.filter(h => h.is_stalled)) {
      const mod = agentModulesForStallCheck[stalledHealth.agent_id];
      if (!mod) continue;
      if (mod.trigger === 'api' || mod.trigger === 'manual') continue;
      if (stalledHealth.last_run_status !== 'running') continue;
      try {
        const minutesRunning = stalledHealth.last_run_at
          ? Math.round((Date.now() - Date.parse(stalledHealth.last_run_at)) / 60_000)
          : 0;
        await emitPlatformNotification(env, 'platform_agent_stalled',
          renderPlatformAgentStalled({
            agent_id: stalledHealth.agent_id,
            run_id: stalledHealth.last_run_at ?? 'unknown',
            minutes_running: minutesRunning,
          })
        );
      } catch { /* notification failures never break FC */ }
    }

    // Navigator is independent — its stale/dead state contributes to overall
    // platform status the same way a stalled managed agent does.
    const navigatorDegraded = navigatorHealth.status === 'stale' || navigatorHealth.status === 'dead';
    if (navigatorDegraded) {
      await logActivity(
        tdb,
        'flight_control',
        navigatorHealth.status === 'dead' ? 'critical' : 'warning',
        'navigator_health',
        `Navigator ${navigatorHealth.status} — last run: ${navigatorHealth.last_run_at ?? 'never'} (expected every 5 min)`,
        navigatorHealth as unknown as Record<string, unknown>,
      );
    } else if (navigatorHealth.status === 'degraded') {
      await logActivity(
        tdb,
        'flight_control',
        'warning',
        'navigator_health',
        `Navigator degraded — success rate ${navigatorHealth.success_rate_last_hour}% over last hour`,
        navigatorHealth as unknown as Record<string, unknown>,
      );
    }

    const overallStatus = tripped.length > 0 || stalled.length > 0 || navigatorDegraded ? 'degraded'
      : Object.values(backlogs).some(b => b > 5000) ? 'busy'
      : 'healthy';

    mark('finalize');
    const totalMs = Date.now() - t0;

    const snapshot = {
      timestamp: new Date().toISOString(),
      backlogs,
      agents: health,
      navigator_health: navigatorHealth,
      budget: budgetStatus,
      overall_status: overallStatus,
      degraded_feeds: degradedFeeds.results,
      auto_paused_feeds: autoPausedFeeds.results,
      tripped_agents: trippedAgents.results,
      // P2 — phase timings for duration debugging. Surfaces in
      // agent_outputs.details so diagnostics can pull and rank
      // which step dominates the FC tick.
      timings,
      total_ms: totalMs,
    };

    const feedHealthSummary = `${autoPausedFeeds.results.length} feeds auto-paused, ${degradedFeeds.results.length} degraded`;
    const agentHealthSummary = `${tripped.length} tripped, ${stalled.length} degraded, ${healthyAgents.length} healthy`;

    outputs.push({
      type: 'diagnostic',
      summary: `Platform ${overallStatus} — backlog: cart=${backlogs.cartographer} analyst=${backlogs.analyst} watchdog=${backlogs.watchdog} surbl=${backlogs.surblUnchecked} vt=${backlogs.vtUnchecked} webRisk=${backlogs.webRiskAllowance ? `${backlogs.webRiskAllowance.used}/${backlogs.webRiskAllowance.cap}(expected=${backlogs.webRiskAllowance.expected_by_now})` : 'n/a'} dbl=${backlogs.dblUnchecked} abuseipdb=${backlogs.abuseipdbUnchecked} pdns=${backlogs.pdnsUnchecked} greynoise=${backlogs.greynoiseUnchecked} seclookup=${backlogs.seclookupUnchecked} domainGeo=${backlogs.domainGeoBacklog}(drainable=${backlogs.domainGeoDrainable}) brandEnrich=${backlogs.brandEnrichBacklog} lookalikeDue=${backlogs.lookalikeDnsDue}(parked=${backlogs.lookalikeParked}) agents=[${agentHealthSummary}] navigator=${navigatorHealth.status} feeds=[${feedHealthSummary}] budget=$${budgetStatus.spent_this_month}/${budgetStatus.config.monthly_limit_usd} (${budgetStatus.throttle_level})`,
      severity: tripped.length > 0 || stalled.length > 0 || navigatorDegraded || budgetStatus.throttle_level === 'emergency' ? 'high' : 'info',
      details: snapshot,
    });

    // Single write at the end — log only, no snapshot to agent_outputs
    await logActivity(
      tdb,
      'flight_control',
      'info',
      'batch_complete',
      `Flight Control: ${overallStatus} — cart backlog: ${backlogs.cartographer}, analyst backlog: ${backlogs.analyst}, domain geo backlog: ${backlogs.domainGeoBacklog} (drainable now: ${backlogs.domainGeoDrainable}), brand enrich backlog: ${backlogs.brandEnrichBacklog}, budget: $${budgetStatus.spent_this_month}/$${budgetStatus.config.monthly_limit_usd} (${budgetStatus.throttle_level})`,
      { backlogs, stalled, budget: budgetStatus, scaling: scalingActions, recovery: recoveryActions }
    );

    return {
      itemsProcessed: Object.values(backlogs).reduce((a, b) => a + b, 0),
      itemsCreated: 0,
      itemsUpdated: scalingActions + recoveryActions,
      output: {
        overall_status: overallStatus,
        backlogs,
        stalled,
        budget: budgetStatus,
        scaling_actions: scalingActions,
        recovery_actions: recoveryActions,
      },
      agentOutputs: outputs,
    };
  },
};

// ─── Backlog Measurement ─────────────────────────────────────────

/**
 * Feeds disabled on purpose (`manual:` paused_reason). One small read of
 * feed_configs (~100 rows) per FC tick. Fails soft to an empty set so a
 * read error never hides a real backlog.
 *
 * The exemption is deliberately limited to MIGRATION-retired feeds: their
 * reason is `manual:<cause> — …` WITH a colon (e.g. migration 0326's
 * `manual:licence_noncommercial`, `manual:blind_resolver`). An admin-UI
 * pause (handlers/feeds.ts) writes a bare `manual` with no colon, does
 * not match `LIKE 'manual:%'`, and is still counted: a temporarily paused
 * feed's growing backlog is something an operator should keep seeing.
 */
/** One agent's strictly-API AI counters in the outage window (see readAiFailingAgents). */
export interface AiFailingAgentRow {
  agent_id: string;
  attempted: number;
  succeeded: number;
  newest_failure: string | null;
}

/**
 * Agents whose counter-instrumented runs in the last `windowHours` made at
 * least `minAttempts` AI calls with zero successes (FC's
 * platform_ai_calls_failing condition 2), attempted DESC.
 *
 * agent_outputs spans telemetry ∪ core (Track B1 wave 2), so the query
 * returns per-part SUMs / MAX without HAVING; the parts are merged per agent
 * (backfilled rows excluded from core by the split) and the thresholds are
 * applied to the merged totals here. A per-DB HAVING would miss an agent
 * whose attempts straddle the flip (2 on core + 2 on telemetry), and a
 * per-DB `succeeded = 0` would flag an agent that succeeded on the other DB.
 *
 * The json_valid() CASE wrapper is load-bearing, not decorative:
 * json_extract() RAISES on a malformed JSON payload, which would abort the
 * whole query and leave this check permanently dead. SQLite does not
 * guarantee left-to-right short-circuiting of AND terms (CASE branches, by
 * contrast, are documented not to evaluate unselected arms). Rows surviving
 * the WHERE all have valid JSON, so the SELECT-list extracts need no
 * wrapper.
 *
 * Written flat rather than as a CTE on purpose: the resource-drift extractor
 * (architect/collectors/repo-fs.ts extractReadTables) matches the uppercase
 * SQL verbs followed by an identifier, with no CTE awareness — a named CTE
 * would register as a phantom d1 table and fail `npm run
 * check:resource-drift`. It scans comments too, so this note avoids spelling
 * the verb out next to a word.
 *
 * `newest_failure` pairs the failure KIND with the failure MESSAGE from THE
 * SAME ROW (two independent MAX() aggregates once paired a kind from one row
 * with a message from another): created_at-prefixed so the lexicographic MAX
 * is temporal (also across the two parts), bundled in one json_object
 * (parseNewestFailure decodes it). The CASE restricts it to rows that
 * recorded a failure, so a healthy row cannot win and blank the diagnosis. char(31) is the unit separator — it cannot occur in a
 * JSON-encoded payload.
 */
/*
 * `+agent_id` (SELECT and GROUP BY) keeps the planner on the created_at range
 * of idx_agent_outputs_created_at: a bare `GROUP BY agent_id` walks the whole
 * (agent_id, created_at) covering index to satisfy the grouping order — 64,670
 * rows per FC tick on prod telemetry (2026-12-06) vs 155 with the hint.
 */
export async function readAiFailingAgents(
  env: Env | undefined,
  core: D1Database,
  windowHours: number,
  minAttempts: number,
): Promise<AiFailingAgentRow[]> {
  const merged = await unionGrouped<AiFailingAgentRow>(
    await historyParts(env, 'agent_outputs', { core }),
    () => ({
      sql: `
        SELECT +agent_id AS agent_id,
               SUM(COALESCE(CAST(json_extract(details, '$.aiCallsAttempted') AS INTEGER), 0)) AS attempted,
               SUM(COALESCE(CAST(json_extract(details, '$.aiCallsSucceeded') AS INTEGER), 0)) AS succeeded,
               MAX(CASE WHEN json_extract(details, '$.aiFirstError') IS NOT NULL
                        THEN created_at || char(31) || json_object(
                               'kind',  json_extract(details, '$.aiFirstFailureKind'),
                               'error', json_extract(details, '$.aiFirstError'))
                        END) AS newest_failure
          FROM agent_outputs
         WHERE created_at >= datetime('now', ?)
           AND (CASE WHEN json_valid(details)
                     THEN json_extract(details, '$.aiCallsAttempted')
                     ELSE NULL END) IS NOT NULL/*split*/
         GROUP BY +agent_id
      `,
      binds: [`-${windowHours} hours`],
    }),
    { groupBy: ['agent_id'], sum: ['attempted', 'succeeded'], max: ['newest_failure'] },
  );
  return merged
    .filter((r) => Number(r.attempted ?? 0) >= minAttempts && Number(r.succeeded ?? 0) === 0)
    .sort((a, b) => Number(b.attempted) - Number(a.attempted));
}

export async function loadManuallyDisabledFeeds(db: D1Database): Promise<Set<string>> {
  try {
    const r = await db.prepare(
      `SELECT feed_name FROM feed_configs WHERE enabled = 0 AND paused_reason LIKE 'manual:%'`,
    ).all<{ feed_name: string }>();
    return new Set((r.results ?? []).map((row) => row.feed_name));
  } catch {
    return new Set();
  }
}

async function measureBacklogs(env: Env, db: D1Database, tdb: D1Database = db, fdb: D1Database = db): Promise<Backlog> {
  // Each backlog is cached through KV via `cachedCount`. The TTL picks
  // whether this is a "live" counter (short TTL, ~every tick) or a
  // "monitoring" counter (long TTL, ~every 4th tick). The stall-
  // detection logic below writes to backlog_history only when
  // wasCached === false, so detection still runs on fresh samples
  // regardless of cadence.
  //
  // Migrated from `getOrComputeMetric` (D1-backed system_metrics
  // table) to `cachedCount` (KV-backed) per CLAUDE.md §8 — the
  // legacy helper spent a D1 read on every freshness check, which
  // showed up in the diagnostic top-queries report as 11 distinct
  // COUNT(*) hashes against the threats table burning ~150M rows /
  // 24h even when the cache was warm. KV reads don't count against
  // the D1 budget.

  const cacheCount = async (
    key: string,
    ttl: number,
    sql: string,
    suppressErrors = false,
    /** PR-4: route the SELECT to a non-main D1 binding. Currently
     *  used only for the dns_queue backlogs (DNS_QUEUE_DB). When
     *  undefined the SELECT runs on the main `db` (trust-radar-v2)
     *  — the default for every other backlog counter. */
    altDb?: D1Database,
  ): Promise<{ value: number; wasCached: boolean }> => {
    let wasCached = true;
    const value = await cachedCount(env, key, ttl, async () => {
      wasCached = false;
      try {
        const targetDb = altDb ?? db;
        // INDEXED BY hints fail soft: an unusable hint re-runs unhinted
        // instead of throwing out of measureBacklogs' Promise.all.
        const r = await withIndexHintFallback(sql, (q) => targetDb.prepare(q).first<{ count: number }>());
        return r?.count ?? 0;
      } catch (err) {
        if (suppressErrors) return 0;
        throw err;
      }
    });
    return { value, wasCached };
  };

  // Enrichment feeds an operator retired on purpose (`enabled = 0` with a
  // `manual:` paused_reason, e.g. spamhaus_dbl / migration 0326) never
  // drain their backlog again. Counting it would log an
  // `enrichment_backlog` warning every tick and a `backlog_stalled`
  // critical every few samples, forever. For those feeds the count is
  // skipped and reported as 0 with wasCached = true, so no
  // backlog_history sample, no stall check and no warning. Auto-paused
  // feeds (`auto:consecutive_failures`) are still counted: their backlog
  // growing is the symptom an operator needs to see.
  const retiredFeeds = await loadManuallyDisabledFeeds(fdb);
  const gated = (
    feedName: string,
    count: () => Promise<{ value: number; wasCached: boolean }>,
  ): Promise<{ value: number; wasCached: boolean }> =>
    retiredFeeds.has(feedName) ? Promise.resolve({ value: 0, wasCached: true }) : count();

  const [
    cartResult,
    analystResult,
    totalUnlinkedResult,
    totalNoGeoResult,
    surblResult,
    vtResult,
    dblResult,
    abuseipdbResult,
    pdnsResult,
    greynoiseResult,
    seclookupResult,
    watchdogResult,
    domainGeoResult,
    domainGeoDrainableResult,
    brandEnrichResult,
    lookalikeDueResult,
    lookalikeParkedResult,
  ] = await Promise.all([
    // Live counters — used for scaling decisions, kept fresh every tick.
    //
    // `enrichment_attempts < 5` is REQUIRED here, for two independent
    // reasons (PR-BV):
    //
    //  1. Correctness. This number drives scaleAgents' instance count,
    //     so it must measure the DRAINABLE backlog. Cartographer's
    //     Phase 0 selector only picks up rows with attempts < 5, so
    //     attempt-exhausted rows (4.9K of them as of 2026-09-11, vs a
    //     423-row live queue) are work no instance can ever do.
    //     Counting them inflated the backlog past SCALING.cartographer
    //     thresholds and made FC fire 2-3 backlog instances an hour to
    //     drain nothing — which is also what created the Phase 2
    //     recompute herd this PR fixes on the cartographer side.
    //     handlers/diagnostics.ts already defines the canonical
    //     `cartographer_queue` with this predicate (the unfiltered
    //     variant is explicitly labelled `_raw`, "for comparison");
    //     FC was the one call site that disagreed.
    //
    //  2. Cost. `idx_threats_carto_phase0` is a PARTIAL index whose
    //     WHERE includes `enrichment_attempts < 5`. SQLite can only use
    //     a partial index when the query's WHERE implies the index's,
    //     so omitting this predicate made the index dead and forced a
    //     full scan: 800,974 rows read per call × 37 calls/24h = 29.6M
    //     rows/day to return a number in the hundreds.
    //
    // Key renamed alongside the predicate change so the cutover doesn't
    // serve up to 65 min of the old, differently-scoped value.
    //
    // INDEXED BY: even with the predicate implied, the planner picked an
    // `ip_address > ?` range on idx_threats_ip_source_feed (~1.35M rows)
    // over this ~1K-row partial index (EXPLAIN QUERY PLAN in prod,
    // 2026-10-14). The WHERE must keep implying idx_threats_carto_phase0's
    // predicate (migration 0110), or cacheCount's withIndexHintFallback
    // re-runs it unhinted (correct, full cost).
    cacheCount('backlog.cartographer.drainable', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(*) as count FROM threats INDEXED BY idx_threats_carto_phase0
      WHERE enriched_at IS NULL
        AND ip_address IS NOT NULL AND ip_address != ''
        AND enrichment_attempts < 5
        ${PRIVATE_IP_SQL_FILTER}
    `),
    cacheCount('backlog.analyst', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(DISTINCT target_brand_id) as count
      FROM threats
      WHERE first_seen >= datetime('now', '-24 hours')
        AND target_brand_id IS NOT NULL
        AND status = 'active'
    `),
    // Bounded probe (see UNLINKED_PROBE_CAP): exact for every scaling tier,
    // ≤ CAP rows read. Live TTL kept — it gates Analyst instance counts.
    // Key renamed with the semantics so the cutover never serves the old
    // uncapped value under the new meaning.
    cacheCount('backlog.total_unlinked.probe', BACKLOG_TTL_LIVE_S, TOTAL_UNLINKED_PROBE_SQL),
    // NOT a scaling input for any instance count — it only gates the
    // low-priority single cartographer `geo_backlog` dispatch at a coarse
    // `> 5000` threshold (see scaleAgents), and cartographer does not read
    // that mode. Monitoring TTL (≤3 ticks of lag at the boundary).
    // Bounded probe (NO_GEO_PROBE_CAP = gate + 1) over the partial index
    // idx_threats_active_no_geo (migration 0322): exact up to the gate,
    // reads ≤ CAP entries. The exact COUNT walked every active threat
    // (~1.5M rows/call, prod 2026-11-08). Key renamed with the semantics
    // (a value of CAP means "more than the gate").
    cacheCount('backlog.total_no_geo.probe', BACKLOG_TTL_MONITORING_S, TOTAL_NO_GEO_PROBE_SQL),

    // Monitoring counters — broad _checked queries with no selective
    // index. Refreshed every ~4 ticks; stall detection still works on
    // fresh-recompute samples.
    // SURBL: the feed's own work-set WHERE (feeds/surbl.ts), seeking the
    // partial index idx_threats_surbl_pending (migration 0322) instead of
    // ~426K rows. It used to filter on first_seen and allow '' domains, so
    // it counted a different set than the feed drains; key renamed with
    // the predicate.
    gated('surbl', () => cacheCount('backlog.surbl.pending', BACKLOG_TTL_MONITORING_S, SURBL_BACKLOG_COUNT_SQL)),
    gated('virustotal', () => cacheCount('backlog.vt', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE vt_checked = 0
        AND severity IN ('critical', 'high')
        AND malicious_domain IS NOT NULL
        AND first_seen >= datetime('now', '-7 days')
    `)),
    // google_safe_browsing: no backlog count (retired 2026-12). See
    // Backlog.webRiskAllowance — the feed is paced against its monthly
    // allowance and its 7-day unchecked set is coverage, not a queue.
    gated('spamhaus_dbl', () => cacheCount('backlog.dbl', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE dbl_checked = 0
        AND malicious_domain IS NOT NULL
        AND first_seen >= datetime('now', '-7 days')
    `)),
    gated('abuseipdb', () => cacheCount('backlog.abuseipdb', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE abuseipdb_checked = 0
        AND ip_address IS NOT NULL
        AND first_seen >= datetime('now', '-7 days')
    `)),
    gated('circl_pdns', () => cacheCount('backlog.pdns', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE pdns_checked = 0
        AND severity IN ('critical', 'high')
        AND malicious_domain IS NOT NULL
        AND first_seen >= datetime('now', '-7 days')
    `)),
    gated('greynoise', () => cacheCount('backlog.greynoise', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE greynoise_checked = 0
        AND ip_address IS NOT NULL
        AND severity IN ('critical', 'high')
        AND first_seen >= datetime('now', '-7 days')
    `, true)),
    gated('seclookup', () => cacheCount('backlog.seclookup', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM threats
      WHERE seclookup_checked = 0
        AND (malicious_domain IS NOT NULL OR ip_address IS NOT NULL)
        AND first_seen >= datetime('now', '-7 days')
    `, true)),
    cacheCount('backlog.watchdog', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(*) as count FROM social_mentions WHERE status = 'new'
    `, true),
    // D1 spend reduction (2026-05-17): both backlog queries below
    // were using `idx_threats_ip_source_feed` via MULTI-INDEX OR
    // (117K rows/call) instead of `idx_threats_dns_pending_strict`
    // (~60K). Adding `status='active'` and dropping `ip_address = ''`
    // (zero matching rows in prod) lets the planner pick the strict
    // partial index. Verified via production EXPLAIN QUERY PLAN.
    // Note: `domain_geo` previously omitted `status='active'`. Adding
    // it is semantically equivalent for this counter — only active
    // threats can ever be drained by Navigator (the dns-backfill SELECT
    // already gates on status='active' implicitly via the same index).
    // PR-4: now read both DNS backlog counts from dns_queue. The
    // schema mirrors the dns-backfill SELECT semantics (PK on
    // malicious_domain → no DISTINCT needed; partial index on
    // attempts<8 → no domain-format filters needed since reconciler
    // already gates those out on insert).
    // suppressErrors=true: dev environments without DNS_QUEUE_DB
    // bound see 0 here instead of failing the whole FC tick.
    cacheCount('backlog.domain_geo', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(*) as count
      FROM dns_queue
      WHERE enrichment_attempts < 8
    `, true, env.DNS_QUEUE_DB),
    // domain_geo_drainable — the count of domains we can actually
    // try right now (cooldown expired and under the attempts cap).
    cacheCount('backlog.domain_geo_drainable', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(*) as count
      FROM dns_queue INDEXED BY idx_dns_queue_drainable
      WHERE enrichment_attempts < 8
        AND (attempted_resolve_at IS NULL
             OR attempted_resolve_at < datetime('now', '-6 hours'))
    `, true, env.DNS_QUEUE_DB),
    cacheCount('backlog.brand_enrich', BACKLOG_TTL_LIVE_S, `
      SELECT COUNT(*) as count FROM brands
      WHERE enriched_at IS NULL AND canonical_domain IS NOT NULL
    `),

    // ── Lookalike DNS check scheduling (migration 0269) ────────────
    //
    // Written as the SUM OF THE TWO COHORTS rather than as one
    // `WHERE check_due_at <= datetime('now')`, and that is not
    // stylistic. The only indexes on `check_due_at` are PARTIAL, split
    // by cohort (`baseline_established_at IS [NOT] NULL`), because that
    // is what gives each cohort SELECT an index range scan in index
    // order. A single-predicate count states neither cohort term, so
    // SQLite cannot prove either partial index is implied and
    // full-scans a table headed for ~56,010 rows, every tick. Each
    // subquery below states all three terms and is an index range
    // count. Verified by EXPLAIN in test/lookalike-sql-statements.test.ts.
    //
    // ── A BOUNDED PROBE, NOT AN EXACT COUNT ───────────────────────
    //
    // Each cohort half is wrapped in `COUNT(*) FROM (SELECT 1 ... LIMIT
    // 51)`. An index RANGE count reads one index entry per matching
    // row, so the exact form read one entry per DUE row — tens of
    // thousands during the seeder drain, at ~12 fresh computations a
    // day: 300K-600K index reads daily to produce what the only two
    // consumers need, which is a log string and the boolean
    // `current > drainPerTick`.
    //
    // `LIMIT 51` (`LOOKALIKE_DUE_PROBE_LIMIT`) answers that boolean
    // EXACTLY for at most 102 reads: 51 is already greater than the
    // 50-row drain however the two cohorts split it. What it gives up
    // is RESOLUTION above the ceiling, which is why
    // `lookalikeDrainFallingBehind` now asks for a NON-DECREASING run
    // of saturated samples instead of a strictly rising one — a
    // bounded probe plateaus at its ceiling and can no longer express
    // "rising". The log line states the ceiling so the number is not
    // read as exact.
    cacheCount('backlog.lookalike_dns_due', BACKLOG_TTL_LIVE_S, `
      SELECT
        (SELECT COUNT(*) FROM (
          SELECT 1 FROM lookalike_domains
           WHERE check_due_at IS NOT NULL
             AND baseline_established_at IS NULL
             AND check_due_at <= datetime('now')
           LIMIT ${LOOKALIKE_DUE_PROBE_LIMIT}))
      + (SELECT COUNT(*) FROM (
          SELECT 1 FROM lookalike_domains
           WHERE check_due_at IS NOT NULL
             AND baseline_established_at IS NOT NULL
             AND check_due_at <= datetime('now')
           LIMIT ${LOOKALIKE_DUE_PROBE_LIMIT})) AS count
    `, true),
    // Rows the backoff ladder PARKED (`check_due_at = NULL`) — the
    // ladder's terminal step after ~10 days of unanswerable DNS. Served
    // by `idx_lookalike_parked`, a partial index that is tiny by
    // construction.
    //
    // `last_check_failed_at IS NOT NULL` restricts the count to LADDER
    // parks: the ladder always stamps a failure (`stampCheckFailure`),
    // while rows the official-domain rule parks as benign (another
    // brand's trusted official domain, lib/alert-triage.ts
    // `markLookalikeRowBenign` + the seeder) carry no failure stamp and
    // stay parked by design — counting them would grow this gauge
    // forever and trip the warning below falsely. The extra term is the
    // index's own key, so it stays an index read. Monitoring TTL: a parked row is by definition on a
    // long cadence, so this does not need to be fresh every tick.
    //
    // Left EXACT rather than bounded like the due gauge above: the
    // parked set is small by construction, and this number is compared
    // against a threshold far above 1 (`LOOKALIKE_PARKED_WARN_THRESHOLD`)
    // where a ceiling would have to sit above the threshold anyway.
    cacheCount('backlog.lookalike_parked', BACKLOG_TTL_MONITORING_S, `
      SELECT COUNT(*) as count FROM lookalike_domains
      WHERE check_due_at IS NULL
        AND last_check_failed_at IS NOT NULL
    `, true),
  ]);

  const backlog: Backlog = {
    cartographer: cartResult.value,
    analyst: analystResult.value,
    totalUnlinked: totalUnlinkedResult.value,
    totalNoGeo: totalNoGeoResult.value,
    surblUnchecked: surblResult.value,
    vtUnchecked: vtResult.value,
    // One PK read; skipped (null) when the feed is manually disabled or has
    // no service account — the same gate diagnostics and the pipeline card
    // use (lib/web-risk-lookup.ts readWebRiskAllowanceStatus).
    webRiskAllowance: (await readWebRiskAllowanceStatus(env, {
      feedManuallyDisabled: retiredFeeds.has(WEB_RISK_FEED_NAME),
    })).pace,
    dblUnchecked: dblResult.value,
    abuseipdbUnchecked: abuseipdbResult.value,
    pdnsUnchecked: pdnsResult.value,
    greynoiseUnchecked: greynoiseResult.value,
    seclookupUnchecked: seclookupResult.value,
    watchdog: watchdogResult.value,
    domainGeoBacklog:   domainGeoResult.value,
    domainGeoDrainable: domainGeoDrainableResult.value,
    brandEnrichBacklog: brandEnrichResult.value,
    lookalikeDnsDue:    lookalikeDueResult.value,
    lookalikeParked:    lookalikeParkedResult.value,
  };

  // ── Persist backlog snapshots + run stall detection ────────────
  // Flight Control used to log the backlog count every tick but had no
  // memory of what it logged the previous tick. The Enricher could be
  // dead and FC would still happily report "domain geo backlog: 90852"
  // hour after hour with no alarm. Now we keep a rolling history and
  // emit a critical event whenever a backlog fails to strictly decrease
  // across samples.
  //
  // Samples are written ONLY for freshly computed metrics (wasCached ===
  // false). If we wrote every tick, cached metrics would produce long
  // runs of identical values and stall detection would fire falsely.
  // Monitoring counters with the 4h TTL therefore write one sample per
  // ~4 ticks and stall detection compares fresh samples, not cached
  // reads.
  const TRACKED: Array<{ name: string; count: number; cached: boolean }> = [
    { name: 'domain_geo',    count: backlog.domainGeoBacklog,     cached: domainGeoResult.wasCached },
    { name: 'brand_enrich',  count: backlog.brandEnrichBacklog,   cached: brandEnrichResult.wasCached },
    { name: 'cartographer',  count: backlog.cartographer,         cached: cartResult.wasCached },
    { name: 'analyst',       count: backlog.analyst,              cached: analystResult.wasCached },
    // 'surbl_pending' (was 'surbl'): the count now uses the feed's own work-set
    // WHERE (0322), a different set, so a new series keeps the stall detector
    // from comparing old samples with new ones.
    { name: 'surbl_pending', count: backlog.surblUnchecked,       cached: surblResult.wasCached },
    { name: 'virustotal',    count: backlog.vtUnchecked,          cached: vtResult.wasCached },
    { name: 'dbl',           count: backlog.dblUnchecked,         cached: dblResult.wasCached },
    { name: 'abuseipdb',     count: backlog.abuseipdbUnchecked,   cached: abuseipdbResult.wasCached },
    { name: 'pdns',          count: backlog.pdnsUnchecked,        cached: pdnsResult.wasCached },
    { name: 'greynoise',     count: backlog.greynoiseUnchecked,   cached: greynoiseResult.wasCached },
    { name: 'seclookup',     count: backlog.seclookupUnchecked,   cached: seclookupResult.wasCached },
  ];

  for (const t of TRACKED) {
    if (t.cached) continue;
    try {
      await db.prepare(
        `INSERT INTO backlog_history (backlog_name, count) VALUES (?, ?)`
      ).bind(t.name, t.count).run();
    } catch { /* never block FC on logging */ }
  }

  // Stall detection: compare the current count (just inserted) to the
  // value from 4 samples ago. Only runs on freshly computed metrics —
  // cached reads skip detection to avoid false positives from identical
  // consecutive values. For 4h-TTL metrics this means the comparison
  // window is ~16 hours of real time, which is strictly more conservative
  // than the previous 4-hour window.
  for (const t of TRACKED) {
    if (t.count === 0) continue;
    if (t.cached) continue;
    try {
      const history = await db.prepare(`
        SELECT count FROM backlog_history
        WHERE backlog_name = ?
        ORDER BY recorded_at DESC
        LIMIT 5
      `).bind(t.name).all<{ count: number }>();

      const samples = history.results ?? [];
      if (samples.length < 5) continue; // need 5 (current + 4 history) to judge

      const current = samples[0]?.count ?? 0;
      const fourAgo = samples[4]?.count ?? 0;
      const trend   = current - fourAgo; // negative = draining, positive/0 = stalled

      if (trend >= 0) {
        await tdb.prepare(`
          INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity, created_at)
          VALUES (?, 'flight_control', 'backlog_stalled', ?, ?, 'critical', datetime('now'))
        `).bind(
          crypto.randomUUID(),
          `Backlog ${t.name} stalled at ${current} (4 ticks ago: ${fourAgo}, trend: ${trend >= 0 ? '+' : ''}${trend})`,
          JSON.stringify({ backlog: t.name, current, four_ticks_ago: fourAgo, trend }),
        ).run();
      }
    } catch { /* never block FC */ }
  }

  // ── The lookalike DNS-check drain ──────────────────────────────
  //
  // Deliberately NOT a member of TRACKED above. That loop's rule is
  // `trend >= 0 → critical`, which for this backlog would be a false
  // alarm for about eight weeks by design: while the monitored-brand
  // seeder drains its 1,864-brand stage it adds ~300 candidate rows per
  // tick against a 50-row drain, so the due backlog RISES on purpose.
  // A critical event every hour for eight weeks is not a signal.
  //
  // What is worth an operator's attention is narrower, and it is
  // computed by `lookalikeDrainFallingBehind` below: the backlog NOT
  // SHRINKING across SEVERAL consecutive fresh samples WHILE the drain
  // is saturated. That reads as "the checker is taking every row it is
  // allowed to and still losing ground", which during the seed drain is
  // a true and useful statement of how long the drain will take, and
  // after it is a capacity problem.
  //
  // One activity-log WARNING, which is the channel the nine enrichment
  // backlogs above already use. Not a `notifications.type`: that CHECK
  // constraint cannot be altered in SQLite, so a new platform
  // notification type requires the table-rebuild dance (migrations 0215
  // / 0265) — and D1 enforces foreign keys, so rebuilding `notifications`
  // cascades into deliveries. Out of scope for an additive change, and
  // the activity log is where a backlog warning belongs anyway.
  if (!lookalikeDueResult.wasCached) {
    try {
      await db.prepare(
        `INSERT INTO backlog_history (backlog_name, count) VALUES (?, ?)`
      ).bind('lookalike_dns_due', backlog.lookalikeDnsDue).run();

      const history = await db.prepare(`
        SELECT count FROM backlog_history
        WHERE backlog_name = 'lookalike_dns_due'
        ORDER BY recorded_at DESC
        LIMIT 4
      `).all<{ count: number }>();

      const samples = (history.results ?? []).map((r) => r.count);
      if (lookalikeDrainFallingBehind({ samples, drainPerTick: LOOKALIKE_BATCH_LIMIT })) {
        const atCeiling = backlog.lookalikeDnsDue >= LOOKALIKE_DUE_GAUGE_CEILING;
        await logActivity(tdb, 'flight_control', 'warning', 'lookalike_backlog',
          `Lookalike DNS-check backlog not draining while the drain is saturated: ` +
          `${backlog.lookalikeDnsDue}${atCeiling ? '+' : ''} due ` +
          `(bounded probe, ceiling ${LOOKALIKE_DUE_GAUGE_CEILING}), ` +
          `${LOOKALIKE_BATCH_LIMIT}/tick drain, ` +
          `${backlog.lookalikeParked} parked`,
          {
            backlog: 'lookalike_dns_due',
            count: backlog.lookalikeDnsDue,
            count_is_lower_bound: atCeiling,
            gauge_ceiling: LOOKALIKE_DUE_GAUGE_CEILING,
            parked: backlog.lookalikeParked,
            drain_per_tick: LOOKALIKE_BATCH_LIMIT,
            samples,
          }
        );
      }
    } catch { /* never block FC on a gauge */ }
  }

  // ── The PARKED set's own threshold ─────────────────────────────
  //
  // `backlog.lookalike_parked` had a gauge and no threshold, so a
  // growing parked set was visible only to an operator who thought to
  // read the number. That is the worst case for a silent gauge, because
  // the one warning that DID exist is keyed on the DUE backlog — which
  // PARKING REDUCES. A DNS outage severe enough to park a cohort
  // therefore pushed the only alarm in the silencing direction.
  //
  // Same channel and same "never block FC" discipline as the drain
  // warning above, and for the same reason it is not a
  // `notifications.type`: that CHECK constraint cannot be altered in
  // SQLite without rebuilding `notifications`, which cascades.
  if (!lookalikeParkedResult.wasCached
      && lookalikeParkedSetTooLarge({
        parked: backlog.lookalikeParked,
        threshold: LOOKALIKE_PARKED_WARN_THRESHOLD,
      })) {
    try {
      await logActivity(tdb, 'flight_control', 'warning', 'lookalike_parked',
        `Lookalike parked set above threshold: ${backlog.lookalikeParked} rows ` +
        `parked by the backoff ladder (threshold ${LOOKALIKE_PARKED_WARN_THRESHOLD}). ` +
        `The un-park sweep re-admits the oldest rows on each checker tick; a set ` +
        `this size is growing faster than it recovers.`,
        {
          backlog: 'lookalike_parked',
          count: backlog.lookalikeParked,
          threshold: LOOKALIKE_PARKED_WARN_THRESHOLD,
        }
      );
    } catch { /* never block FC on a gauge */ }
  }

  // Trim history to last 7 days (best effort, keeps the table small).
  try {
    await db.prepare(
      `DELETE FROM backlog_history WHERE recorded_at < datetime('now', '-7 days')`
    ).run();
  } catch { /* ignore */ }

  return backlog;
}

/**
 * Has the lookalike PARKED set grown past what the un-park sweep can
 * recover?
 *
 * PURE for the same reason `lookalikeDrainFallingBehind` is: the
 * predicate IS the content of the alert, and a mocked D1 would only
 * re-assert the mock. Trivial today and deliberately so — what matters
 * is that the comparison has ONE definition and a name, rather than
 * being an inline `>` nobody can find or test.
 *
 * Strictly greater than, so a threshold of 0 still means "warn on any
 * parked row" only if the caller asks for -1. The production value is
 * `LOOKALIKE_PARKED_WARN_THRESHOLD`; see it for the arithmetic.
 */
export function lookalikeParkedSetTooLarge(opts: {
  parked: number;
  threshold: number;
}): boolean {
  return opts.parked > opts.threshold;
}

/**
 * Is the lookalike DNS-check drain failing to make progress while
 * already saturated?
 *
 * PURE so it can be unit-tested without a D1 mock, which is the point:
 * the predicate is the whole content of the alert and a mocked D1 would
 * only re-assert the mock.
 *
 * `samples` is NEWEST FIRST, exactly as the `ORDER BY recorded_at DESC`
 * query returns it, and holds only FRESHLY COMPUTED values — a cached
 * read is the same number again and a run of those would read as a
 * plateau, not as a rise.
 *
 * SATURATION IS DERIVED, not measured. When more rows are due than one
 * tick may take, every tick necessarily fills its budget: the checker's
 * re-check cohort claims its floor, first contact absorbs the
 * remainder, and the spill returns whatever first contact could not use,
 * so `due > drainPerTick` implies `selected === drainPerTick` for every
 * distribution of the two cohorts. That means this needs no read of the
 * agent's own run diagnostics to know the drain was saturated.
 *
 * THREE consecutive comparisons, not one. One sample's movement is an
 * hour of ordinary inflow jitter (the seeder adds ~300 rows on the tick
 * it runs and 0 on a tick where every brand it picked was already
 * seeded).
 *
 * ── NON-DECREASING, NOT STRICTLY RISING ─────────────────────────────
 *
 * This asked for three STRICT rises, which was correct while the gauge
 * was an exact count. It is now a BOUNDED PROBE (`LIMIT 51` per cohort
 * — see `LOOKALIKE_DUE_PROBE_LIMIT` for the read-cost arithmetic that
 * bought), so under real saturation the samples PLATEAU at the ceiling
 * instead of rising. Requiring a strict rise against a capped gauge
 * would have made this predicate dead code in exactly the regime it
 * exists for: pegged at the ceiling, hour after hour, reporting
 * nothing.
 *
 * So the condition is "saturated AND not shrinking", which is what
 * "falling behind" meant all along — the strict rise was a proxy for
 * it, available only because the gauge was unbounded. The three
 * comparisons still rule out one hour of jitter, and a genuinely
 * draining backlog (any sample lower than the one before it) still
 * clears the warning.
 */
export function lookalikeDrainFallingBehind(opts: {
  samples: number[];
  drainPerTick: number;
  minSamples?: number;
}): boolean {
  const { samples, drainPerTick, minSamples = 3 } = opts;
  if (samples.length < minSamples + 1) return false;
  const current = samples[0] ?? 0;
  // Not saturated → the drain is keeping up with what is offered, and a
  // rising backlog is then a SELECTION problem, not a capacity one.
  // That failure class is what the cohort split and its plan assertions
  // address, and it would be misreported by this message.
  if (current <= drainPerTick) return false;
  for (let i = 0; i < minSamples; i += 1) {
    const newer = samples[i] ?? 0;
    const older = samples[i + 1] ?? 0;
    if (newer < older) return false;
  }
  return true;
}

// ─── Agent Health ────────────────────────────────────────────────

/** Pure stall decision for a single agent's health snapshot. Mirrors the
 *  is_stalled computation inline in getAgentHealth below — extracted so it
 *  can be unit-tested without a D1 mock (getAgentHealth itself pulls in
 *  dynamic agent-module imports + several joined queries that aren't worth
 *  mocking just to exercise this predicate). Behavior-preserving extraction,
 *  not a logic change — see test/flight-control-stall-recovery.test.ts. */
export function computeIsStalled(opts: {
  lastRunAgeMs: number;
  thresholdMs: number;
  isWorkflowAgent: boolean;
  lastRunStatus: string | null;
  lastRunCompletedAt: string | null;
}): boolean {
  const { lastRunAgeMs, thresholdMs, isWorkflowAgent, lastRunStatus, lastRunCompletedAt } = opts;
  // A 'partial' run only counts as stalled when it's genuinely INCOMPLETE.
  // agentRunner writes completed_at on every finished run (including the
  // approvals-driven 'partial' finalize path), so a 'partial' with
  // completed_at SET is a finished run and must NOT be recovered. Only a
  // 'partial' whose completed_at is still NULL (a run killed mid-execution)
  // is a real orphan. Workflow agents have no agent_runs completed_at, so
  // they keep the original age-only stall behavior.
  const partialOrphanStalled = !isWorkflowAgent &&
    lastRunStatus === 'partial' &&
    lastRunCompletedAt == null &&
    lastRunAgeMs > 45 * 60 * 1000;
  return lastRunAgeMs > thresholdMs || partialOrphanStalled;
}

/** Pure orphan predicate for the recovery force-fail clear. Mirrors the
 *  isRunningOrphan || isPartialOrphan check inline in recoverStalledAgents
 *  below. A 'running' row is always an orphan (worker died mid-run); a
 *  'partial' row is only an orphan when completed_at is still NULL (killed
 *  before agentRunner's finalize write landed). */
export function isOrphanedRun(opts: { status: string | null; completedAt: string | null }): boolean {
  return opts.status === 'running' || (opts.status === 'partial' && opts.completedAt == null);
}

/** Read each agent's `stallThresholdMinutes` declaration from its
 *  AgentModule. Replaces the hardcoded STALL_THRESHOLDS map that lived
 *  here pre-Phase 4.1 — supervision data is now owned by the module
 *  itself (AGENT_STANDARD §3) so any change ships with the agent. */
async function getStallThresholdMap(): Promise<Map<string, number>> {
  const { agentModules: mods } = await import("./index");
  return new Map(Object.entries(mods).map(([id, mod]) => [id, mod.stallThresholdMinutes]));
}

/** Agents whose stall age is measured from a scheduled-run marker rather
 *  than the newest agent_runs row (see AgentHealth.stall_reference_at). */
async function readScheduledStallReferences(
  agentIds: string[],
  cache: KVNamespace | undefined,
): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  if (!cache || !agentIds.includes('observer')) return refs;
  const observerRef = await readObserverScheduledSuccess(cache);
  if (observerRef) refs.set('observer', observerRef);
  return refs;
}

/**
 * `db` is the core DB. With `env` (production), agent_runs / agent_activity_log
 * are read across telemetry ∪ core and agent_configs from the routed store
 * (Track B1c), so a run is seen in whichever DB it lives in. Without `env`
 * (unit tests) everything reads `db`.
 */
export async function getAgentHealth(db: D1Database, cache?: KVNamespace, env?: Env): Promise<AgentHealth[]> {
  const agentIds = await getAgentsToMonitor();
  // Build a placeholder list for the IN clause
  const placeholders = agentIds.map(() => '?').join(',');
  const stallThresholds = await getStallThresholdMap();

  type LatestRow = { agent_id: string; last_run_status: string; last_run_at: string; last_completed_at: string | null; duration_ms: number | null };
  const runParts = await historyParts(env, 'agent_runs', { core: db });
  const configDb = env ? await telemetryStore(env) : db;
  const [latestPerPart, avgRows, configResults, workflowAgentStats, scheduledRefs] = await Promise.all([
    // Latest row per agent on EACH part (a duplicate backfilled copy is the
    // same row); merged below to the newest per agent, tagged with its DB.
    Promise.all(runParts.map(async (part) => {
      const db = part.db;
      const r = await db.prepare(LATEST_RUN_PER_AGENT_SQL)
        .bind(JSON.stringify(agentIds))
        .all<LatestRow>();
      return (r.results ?? []).map((row) => ({ row, source: part.source }));
    })),

    unionGrouped<{ agent_id: string; avg_ms: number | null; n?: number }>(runParts, (p) => ({
      sql: `
      SELECT agent_id, AVG(duration_ms) as avg_ms, COUNT(duration_ms) AS n
      FROM agent_runs
      WHERE started_at >= datetime('now', '-24 hours')
        AND duration_ms IS NOT NULL
        AND agent_id IN (${placeholders})/*split*/
      GROUP BY agent_id
    `,
      binds: [...agentIds],
    }), { groupBy: ['agent_id'], sum: ['n'], avg: [{ col: 'avg_ms', weight: 'n' }], drop: ['n'] }),

    // LEFT JOIN agent_configs for circuit breaker state
    configDb.prepare(`
      SELECT agent_id, enabled, paused_reason, consecutive_failures,
             paused_at, paused_after_n_failures
      FROM agent_configs
      WHERE agent_id IN (${placeholders})
    `).bind(...agentIds).all<{
      agent_id: string; enabled: number; paused_reason: string | null;
      consecutive_failures: number; paused_at: string | null;
      paused_after_n_failures: number | null;
    }>(),

    // PR-R reconciliation: workflow-dispatched agents (nexus + future)
    // write to agent_activity_log not agent_runs. Without this,
    // is_stalled comes back true for healthy workflow agents → false
    // platform_agent_stalled notifications fire every FC tick.
    getWorkflowAgentStats(db, 24, env),

    // Observer's scheduled-briefing marker (one KV read, no D1).
    readScheduledStallReferences(agentIds, cache),
  ]);

  const avgMap = new Map(avgRows.map(r => [r.agent_id, r.avg_ms]));
  const configMap = new Map(configResults.results.map(r => [r.agent_id, r]));
  // Newest run per agent across parts; on a started_at tie keep the first
  // (telemetry part first, then the SQL's own order — as before on one DB).
  const results = { results: [] as Array<LatestRow & { route: 'telemetry' | 'core' }> };
  {
    const best = new Map<string, LatestRow & { route: 'telemetry' | 'core' }>();
    for (const list of latestPerPart) {
      for (const { row, source } of list) {
        const cur = best.get(row.agent_id);
        if (!cur || row.last_run_at > cur.last_run_at
          || (row.last_run_at === cur.last_run_at && cur.last_completed_at === null && row.last_completed_at !== null)) {
          best.set(row.agent_id, { ...row, route: source });
        }
      }
    }
    results.results = [...best.values()];
  }

  return agentIds.map(agentId => {
    const latest = results.results.find(r => r.agent_id === agentId);
    const config = configMap.get(agentId);
    const wf = workflowAgentStats.get(agentId);
    const thresholdMs = (stallThresholds.get(agentId) ?? 60) * 60 * 1000;

    // For workflow-dispatched agents, last-run age is computed from
    // agent_activity_log's batch_complete event, not agent_runs.
    // last_run_status follows the same rollup as PR-J/handleListAgents.
    const wfLastFailureMs = wf?.last_failure_at ? new Date(wf.last_failure_at).getTime() : 0;
    const wfLastSuccessMs = wf?.last_completed_at ? new Date(wf.last_completed_at).getTime() : 0;
    const wfLastEventMs = wf?.last_event_at ? new Date(wf.last_event_at).getTime() : 0;
    // NEXUS_DARK_2026-09: `run_failed` (body started, then threw) is a
    // failure here exactly like `dispatch_failed` (never started). This
    // feeds stall detection and the platform_agent_stalled gate, so
    // gating on dispatch_failed alone meant an agent dying on every run
    // reported 'partial' and never tripped the alert.
    const wfLastRunStatus = wf
      ? (wfLastFailureMs > wfLastSuccessMs && (wf.dispatch_failed > 0 || wf.run_failed > 0) ? 'failed' :
         wf.completed > 0 ? 'success' :
         wf.dispatched > 0 ? 'partial' : null)
      : null;

    // A scheduled-run marker (Observer) replaces the newest-row age: an
    // event-triggered run must not reset the scheduled run's stall clock.
    const stallReferenceAt = wf ? null : (scheduledRefs.get(agentId) ?? null);
    const lastRunAge = wf && wfLastEventMs > 0
      ? Date.now() - wfLastEventMs
      : stallReferenceAt
        ? Date.now() - parseRunTimestampMs(stallReferenceAt)
        : latest?.last_run_at
          ? Date.now() - new Date(latest.last_run_at + 'Z').getTime()
          : Infinity;
    const effectiveLastStatus = wf ? wfLastRunStatus : latest?.last_run_status;
    // See computeIsStalled's doc comment above for the partial-orphan
    // rationale (false-recovery loop for strategist/cartographer). The hard
    // ceiling (lastRunAge > thresholdMs) is unchanged and covers both the
    // workflow and agent_runs paths.
    const isStalled = computeIsStalled({
      lastRunAgeMs: lastRunAge,
      thresholdMs,
      isWorkflowAgent: !!wf,
      lastRunStatus: effectiveLastStatus ?? null,
      lastRunCompletedAt: latest?.last_completed_at ?? null,
    });

    // Derive circuit state from agent_configs
    const isTripped = config?.enabled === 0 && config.paused_reason === 'auto:consecutive_failures';

    return {
      agent_id: agentId,
      last_run_at: (wf?.last_event_at) ?? latest?.last_run_at ?? null,
      last_run_status: wfLastRunStatus ?? latest?.last_run_status ?? null,
      // wf branch has no agent_runs completed_at → null (nexus is excluded
      // from recovery anyway, so this never gates a workflow agent).
      last_run_completed_at: wf ? null : (latest?.last_completed_at ?? null),
      last_run_route: wf ? undefined : latest?.route,
      avg_duration_ms: Math.round(avgMap.get(agentId) ?? 0),
      is_stalled: isStalled,
      stall_reference_at: stallReferenceAt,
      circuit_state: isTripped ? 'tripped' as const : 'closed' as const,
      enabled: config?.enabled !== 0,
      consecutive_failures: config?.consecutive_failures ?? 0,
      paused_reason: config?.paused_reason ?? null,
      paused_after_n_failures: config?.paused_after_n_failures ?? null,
      paused_at: config?.paused_at ?? null,
    };
  });
}

// ─── Navigator Health ────────────────────────────────────────────
//
// Navigator runs on its own */5 cron and is NOT part of agentModules, so
// getAgentHealth never sees it. This function computes Navigator health
// directly from agent_runs. Navigator was previously named 'fast_tick' —
// historical rows still carry that ID, so queries span both IDs to get
// the full recent history.

async function getNavigatorHealth(db: D1Database, env?: Env): Promise<NavigatorHealth> {
  const DEFAULT_EMPTY: NavigatorHealth = {
    last_run_at: null,
    runs_last_hour: 0,
    success_rate_last_hour: 0,
    avg_records_processed: 0,
    avg_duration_ms: 0,
    status: 'dead',
  };

  try {
    // Two reads in parallel: last run (for status freshness) + last hour aggregates.
    const parts = await historyParts(env, 'agent_runs', { core: db });
    const [latestRow, hourAgg] = await Promise.all([
      unionFirst<{ started_at: string; status: string }>(parts, (p) => ({
        sql: `
        SELECT started_at, status
        FROM agent_runs
        WHERE agent_id IN ('navigator', 'fast_tick')/*split*/
        ORDER BY started_at DESC
        LIMIT 1
      `,
        binds: [],
      }), { sort: byDesc<{ started_at: string; status: string }>('started_at') }),

      unionAggregateFirst<{ runs: number; successes: number; avg_records: number | null; avg_ms: number | null; n_rec?: number; n_ms?: number }>(parts, (p) => ({
        sql: `
        SELECT
          COUNT(*) AS runs,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
          AVG(records_processed) AS avg_records,
          AVG(duration_ms) AS avg_ms,
          COUNT(records_processed) AS n_rec,
          COUNT(duration_ms) AS n_ms
        FROM agent_runs
        WHERE agent_id IN ('navigator', 'fast_tick')
          AND started_at >= datetime('now', '-1 hour')/*split*/
      `,
        binds: [],
      }), {
        sum: ['runs', 'successes', 'n_rec', 'n_ms'],
        avg: [{ col: 'avg_records', weight: 'n_rec' }, { col: 'avg_ms', weight: 'n_ms' }],
        drop: ['n_rec', 'n_ms'],
      }),
    ]);

    if (!latestRow) return DEFAULT_EMPTY;

    // SQLite datetime strings are UTC but lack the 'Z' suffix — add it so
    // `new Date(...)` parses them as UTC rather than local time.
    const lastRunMs = new Date(latestRow.started_at + 'Z').getTime();
    const ageMs = Date.now() - lastRunMs;
    const ageMin = ageMs / 60_000;

    const runs = hourAgg?.runs ?? 0;
    const successes = hourAgg?.successes ?? 0;
    const successRate = runs > 0 ? Math.round((successes / runs) * 100) : 0;

    // Status thresholds — doubled from the 5-min cycle for latency tolerance.
    let status: NavigatorHealth['status'];
    if (ageMin > 30) {
      status = 'dead';
    } else if (ageMin > 10) {
      status = 'stale';
    } else if (runs > 0 && successRate <= 80) {
      status = 'degraded';
    } else {
      status = 'healthy';
    }

    return {
      last_run_at: latestRow.started_at,
      runs_last_hour: runs,
      success_rate_last_hour: successRate,
      avg_records_processed: Math.round(hourAgg?.avg_records ?? 0),
      avg_duration_ms: Math.round(hourAgg?.avg_ms ?? 0),
      status,
    };
  } catch {
    // Never let a Navigator health read failure break Flight Control.
    return DEFAULT_EMPTY;
  }
}

// ─── Scaling ─────────────────────────────────────────────────────

/** Exported for tests (test/flight-control-scale-agents.test.ts). */
export async function scaleAgents(
  db: D1Database,
  env: AgentContext['env'],
  ctx: AgentContext,
  backlogs: Backlog,
  budget: BudgetStatus,
  limits: AgentBudgetLimits,
  tdb: D1Database = db,
): Promise<number> {
  // We need the agent runner + modules to trigger agents
  const { agentModules } = await import('./index');
  const { executeAgent } = await import('../lib/agentRunner');
  let actions = 0;

  // ── Wave 1B: fire-and-forget scaling via ctx.waitUntil ──────────
  // Previously, scaleAgents awaited each cartographer/analyst run
  // sequentially, blocking the hourly cron for ~50-150s and holding the
  // D1 writer the entire time. Now we fire them via ExecutionContext
  // .waitUntil() — the agent runs continue in the background while FC
  // returns and the cron proceeds with its remaining jobs.
  //
  // The ExecutionContext is passed from the cron handler via
  // ctx.input._executionCtx. If absent (manual trigger), fall back to
  // the old await behavior for backward compatibility.
  //
  // Since 2026-11-09 only Analyst is fired this way; Cartographer is
  // deferred to its dedicated `9 * * * *` cron when execCtx is present
  // (see below).
  const execCtx = ctx.input._executionCtx as ExecutionContext | undefined;

  // Scale Cartographer. NOT gated on limits.pause_all_ai: cartographer
  // makes no AI calls since AI_STRATEGY_2026-10 Phase 1 (rule-based
  // provider scoring, costGuard 'exempt'), so an AI-budget emergency is
  // no reason to let the enrichment backlog grow. Analyst below keeps
  // its gate.
  //
  // INCIDENT 2026-11-09: inside the hourly `7 * * * *` cron (execCtx
  // present) cartographer is NOT dispatched. waitUntil work runs inside
  // the orchestrator invocation's own budget, so 1-3 background cart
  // instances (+ a geo_backlog run) competed with feed ingestion; none of
  // them ever finished (agent_runs: trigger=flight_control, partial, NULL
  // completed_at on every tick) and the tick was killed mid-ingestion,
  // leaving feed pulls partial and sentinel unrun. Cartographer's budget
  // is the dedicated `9 * * * *` cron (own invocation). FC only logs the
  // deferral there. The manual-trigger path (no execCtx) still awaits
  // instances in its own request, unchanged.
  const cartBacklog = backlogs.cartographer;
  // totalNoGeo only feeds this >5000 gate and log labels — never an
  // instance count (test/d1-read-spend-ttls.test.ts fix 12).
  const geoBacklogWanted = backlogs.totalNoGeo > 5000 && cartBacklog === 0;
  const noGeoLabel = noGeoProbeLabel(backlogs.totalNoGeo);
  if (execCtx) {
    if (cartBacklog > 0 || geoBacklogWanted) {
      const detail = cartBacklog > 0
        ? `backlog ${cartBacklog}`
        : `geo backlog ${noGeoLabel} threats missing geo`;
      await logActivity(tdb, 'flight_control', 'info', 'scaling_deferred',
        `Cartographer ${detail} — deferred to the dedicated :09 cron (not dispatched inside the :07 orchestrator invocation)`,
        {
          agent: 'cartographer',
          backlog: cartBacklog,
          ...(geoBacklogWanted ? { mode: 'geo_backlog', no_geo_count: noGeoLabel } : {}),
          deferred_to: '9 * * * *',
        }
      );
    }
  } else {
    if (cartBacklog > 0) {
      const cfg = SCALING.cartographer;
      const instances = cartBacklog >= cfg.high ? cfg.max_parallel
        : cartBacklog >= cfg.medium ? 2
        : 1;

      const cartMod = agentModules['cartographer'];
      if (cartMod) {
        // Offset stride between parallel instances. NOTE: cartographer
        // currently processes MAX_BATCHES_PER_RUN (3) × 500 = 1,500 rows per
        // run, so a 2,500 stride leaves a 1,000-row gap between instances.
        const CART_ROWS_PER_INSTANCE = 2500;
        for (let i = 0; i < instances; i++) {
          // Manual trigger: await in this request (no execCtx to defer to).
          try {
            await executeAgent(env, cartMod, { trigger: 'flight_control', offset: i * CART_ROWS_PER_INSTANCE }, 'flight_control', 'event');
          } catch { /* logged by agentRunner */ }
          actions++;
        }
      }

      if (instances > 1) {
        await logActivity(tdb, 'flight_control', 'info', 'scaling',
          `Scaling Cartographer to ${instances} instances (backlog: ${cartBacklog})`,
          { agent: 'cartographer', instances, backlog: cartBacklog }
        );
      }
    }

    // Cartographer geo backlog — trigger geo enrichment if geo backlog is large
    // and cartographer isn't already busy with unenriched threats
    if (geoBacklogWanted) {
      const cartMod2 = agentModules['cartographer'];
      if (cartMod2) {
        try {
          await executeAgent(env, cartMod2, { trigger: 'flight_control', mode: 'geo_backlog', priority: 'low' }, 'flight_control', 'event');
        } catch { /* logged by agentRunner */ }
        actions++;

        await logActivity(tdb, 'flight_control', 'info', 'scaling',
          `Ran Cartographer geo backlog pass (${noGeoLabel} threats missing geo)`,
          { agent: 'cartographer', mode: 'geo_backlog', no_geo_count: noGeoLabel }
        );
      }
    }
  }

  // Scale Analyst — factor in TOTAL unlinked backlog, not just recent
  // Emergency: pause all AI. Hard/Soft: reduced batches handled by agent limits.
  const analystBacklog = backlogs.analyst;
  const totalUnlinked = backlogs.totalUnlinked;
  if ((analystBacklog > 0 || totalUnlinked > 0) && !limits.pause_all_ai) {
    const rawInstances = totalUnlinked > UNLINKED_TIER_HIGH ? 3
      : totalUnlinked > UNLINKED_TIER_MED ? 2
      : analystBacklog >= SCALING.analyst.high ? SCALING.analyst.max_parallel
      : analystBacklog >= SCALING.analyst.medium ? 2
      : analystBacklog > 0 ? 1
      : 0;
    const instances = Math.min(rawInstances, SCALING.analyst.max_parallel);

    const analystMod = agentModules['analyst'];
    if (analystMod) {
      for (let i = 0; i < instances; i++) {
        const promise = executeAgent(env, analystMod, {
          trigger: 'flight_control',
          budget_batch_limit: limits.analyst_batch,
        }, 'flight_control', 'event');
        if (execCtx) {
          execCtx.waitUntil(promise.catch(() => { /* logged by agentRunner */ }));
        } else {
          try { await promise; } catch { /* logged by agentRunner */ }
        }
        actions++;
      }
    }

    if (instances > 1) {
      await logActivity(tdb, 'flight_control', 'info', 'scaling',
        `Scaling Analyst to ${instances} background instances (backlog: ${analystBacklog}, unlinked: ${totalUnlinked >= UNLINKED_PROBE_CAP ? `>${UNLINKED_TIER_HIGH}` : totalUnlinked}, batch limit: ${limits.analyst_batch})`,
        { agent: 'analyst', instances, backlog: analystBacklog, total_unlinked_probe: totalUnlinked, total_unlinked_capped: totalUnlinked >= UNLINKED_PROBE_CAP, batch_limit: limits.analyst_batch }
      );
    }
  } else if (limits.pause_all_ai && analystBacklog > 0) {
    await logActivity(tdb, 'flight_control', 'critical', 'throttle',
      `Analyst paused — budget ${budget.throttle_level} ($${budget.spent_this_month}/$${budget.config.monthly_limit_usd})`,
      { throttle_level: budget.throttle_level, spent: budget.spent_this_month }
    );
  }

  return actions;
}

// ─── Stall Recovery ──────────────────────────────────────────────
//
// INCIDENT 2026-11-04 → 2026-11-09 (recovery storm). recoverStalledAgents
// used to re-dispatch EVERY stalled agent via ctx.waitUntil inside the
// hourly orchestrator invocation — 7-8 executeAgent calls (sentinel,
// analyst, enricher, observer, attributor, news_watcher, cartographer,
// seed_strategist) fired at :07:4x, all sharing the tick's cpu_ms budget
// with feed ingestion. None completed; the worker died on CPU / "D1 DB is
// overloaded" before runAllFeeds wrote a feed_pull_history row; every
// recovery became a partial/completed_at-NULL orphan; on the next tick
// those orphans were > 45 min old, the partial-orphan clause re-marked
// them stalled, and FC recovered them all again. Self-sustaining: only 1
// of ~14 ticks ingested feeds after 2026-11-08 22:00 UTC.
//
// Recovery is now four gates on top of the (unchanged, cheap) orphan
// force-fail clear + per-agent activity row:
//   1. SCHEDULE_OWNED_AGENTS (hourly-mesh and dedicated-cron agents, plus
//      FC's own dispatch paths) are never re-dispatched — their schedule
//      re-runs them within hours anyway, and an inline :07 recovery only
//      duplicates the work inside the tick it is starving.
//   2. An orphan-only stall (killed run, but last-run age still within the
//      agent's own stallThresholdMinutes) is not re-dispatched: the force-
//      fail clear is the whole fix. Without this, daily agents (threshold
//      1500) were re-run every hour after any killed run.
//   3. At most MAX_STALL_RECOVERIES_PER_TICK dispatches per tick.
//   4. A per-agent KV cooldown with exponential backoff so a recovery that
//      itself died is not retried every tick; reset once the agent's latest
//      run finished.
//
// The ONLY agents FC can re-dispatch today are the six daily/weekly
// hour-gated mesh agents, which have no other catch-up path when their
// one gated tick dies: observer (once-daily `41 0 * * *` cron since 2026-11-10), seed_strategist + narrator (h6),
// notification_narrator (h13), auto_seeder (Sun h5), geoip_refresh
// (Sun h2). Gates 2-4 apply to them: re-run only once overdue past their
// own threshold, one per tick, 2h→24h backoff. test/flight-control-stall-
// recovery.test.ts pins this classification for every registered agent.
//
// computeIsStalled is deliberately untouched — platform_agent_stalled and
// the health report still see every stall.

/** Max agents FC re-dispatches per tick. 1, not 2: every recovery runs via
 *  ctx.waitUntil inside the hourly orchestrator invocation, sharing its
 *  single cpu_ms = 300_000 budget with feed ingestion, the analyst inline
 *  await and scaleAgents' background Analyst instances. Recoverable agents take
 *  100-200 s each, so even two can consume most of that budget on their
 *  own. One keeps the worst case bounded while still guaranteeing forward
 *  progress (the cooldown below rotates the slot across stalled agents). */
export const MAX_STALL_RECOVERIES_PER_TICK = 1;

/** Agents whose normal schedule re-runs them within hours without FC's
 *  help. FC's stall recovery never re-dispatches these (they still raise
 *  is_stalled / platform_agent_stalled). Verified against
 *  src/cron/orchestrator.ts and wrangler.toml `crons` on 2026-11-09 — keep
 *  in sync when moving an agent onto (or off) a schedule.
 *
 *  Deliberately NOT here: the daily/weekly hour-gated mesh agents
 *  (observer, seed_strategist, narrator, notification_narrator,
 *  auto_seeder, geoip_refresh). They run only if the hourly tick reaches
 *  their one hour gate, so FC is their catch-up path. */
export const SCHEDULE_OWNED_AGENTS: ReadonlySet<string> = new Set([
  // Hourly orchestrator mesh (`7 * * * *`, runThreatFeedScan):
  'sentinel',              // every tick with new feed items (no new items = no work)
  'analyst',               // every tick
  'attributor',            // hour % 4 === 1 (next chance ≤ 4h away)
  'news_watcher',          // hour % 6 === 2 (next chance ≤ 6h away)
  // Dedicated crons (own invocation, exact event.cron match):
  'navigator',             // */5 * * * *
  'enricher',              // 8 * * * *
  'cartographer',          // 9 * * * *  (FC scaleAgents defers to it inside the :07 cron)
  'strategist',            // 12 */6 * * *  (was :10 until 2026-12-09)
  'sparrow',               // 11 */6 * * *
  'cube_healer',           // 47 */6 * * *
  'app_store_monitor',     // 13 */6 * * *
  'dark_web_monitor',      // 14 */6 * * *
  'social_discovery',      // 15 */6 * * *
  'social_monitor',        // 15 */6 * * *
  'abuse_mailbox_classifier', // 17 * * * * (when rows are pending)
  'ct_monitor',            // 18 * * * *
  'lookalike_scanner',     // 22 * * * *
  'trademark_monitor',     // 23 * * * *
  'executive_monitor',     // 26 */6 * * *
  'page_capture',          // */10 * * * *
  'site_script_watch',     // */10 * * * * (after page_capture, budget permitting)
  // FC's own scheduling paths (dispatched elsewhere in this file):
  'flight_control',        // 7 * * * * (FC itself — recovering it from inside FC is meaningless)
  'curator',               // weekly hygiene dispatch with its own failure backoff
  'watchdog',              // backlog-driven dispatch
]);

/** First cooldown after a recovery dispatch; doubles per consecutive
 *  recovery of the same agent, capped at STALL_RECOVERY_COOLDOWN_MAX_MS. */
export const STALL_RECOVERY_COOLDOWN_BASE_MS = 2 * 60 * 60 * 1000;
export const STALL_RECOVERY_COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;
export const STALL_RECOVERY_KV_PREFIX = 'fc:stall_recovery:';
export const ORPHAN_FORCE_FAIL_MESSAGE =
  'auto-failed by flight_control: orphaned run (worker terminated before finalize)';

/** Cooldown after the Nth consecutive recovery (attempt >= 1): 2h, 4h, 8h,
 *  16h, then 24h cap. */
export function stallRecoveryCooldownMs(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(STALL_RECOVERY_COOLDOWN_BASE_MS * 2 ** (n - 1), STALL_RECOVERY_COOLDOWN_MAX_MS);
}

export type StallRecoveryDecision =
  | 'dispatch'
  | 'skip_schedule_owned'
  | 'skip_disabled'
  | 'skip_orphan_only'
  | 'skip_cooldown'
  | 'defer_budget';

/** Pure re-dispatch decision for ONE stalled agent (the caller has already
 *  applied the manual/api and nexus skips and the orphan force-fail clear).
 *  Gate order: schedule-owned → disabled → orphan-only → per-tick budget →
 *  cooldown. `disabled` = agent_configs.enabled = 0 (any paused_reason):
 *  executeAgent would return before writing agent_runs, so a dispatch would
 *  do nothing except take the slot and leave the agent stalled.
 *  The budget gate precedes the cooldown gate so the caller only pays the
 *  KV read for an agent that could actually be dispatched: call once with
 *  inCooldown=false and, on 'dispatch', read the cooldown and call again. */
export function decideStallRecovery(opts: {
  agentId: string;
  lastRunAgeMs: number;
  thresholdMs: number;
  inCooldown: boolean;
  dispatchedThisTick: number;
  disabled?: boolean;
  maxPerTick?: number;
  scheduleOwned?: ReadonlySet<string>;
}): StallRecoveryDecision {
  const {
    agentId, lastRunAgeMs, thresholdMs, inCooldown, dispatchedThisTick,
    disabled = false,
    maxPerTick = MAX_STALL_RECOVERIES_PER_TICK,
    scheduleOwned = SCHEDULE_OWNED_AGENTS,
  } = opts;
  if (scheduleOwned.has(agentId)) return 'skip_schedule_owned';
  if (disabled) return 'skip_disabled';
  // Stalled only via computeIsStalled's 45-min partial-orphan clause: the
  // agent is not overdue on its own schedule, so clearing the orphan is
  // enough. `!(a > b)` so a NaN age is treated as not overdue.
  if (!(lastRunAgeMs > thresholdMs)) return 'skip_orphan_only';
  if (dispatchedThisTick >= maxPerTick) return 'defer_budget';
  if (inCooldown) return 'skip_cooldown';
  return 'dispatch';
}

export interface StallRecoveryRecord { attempts: number; last_at: number }

/** Pure parse of the KV cooldown record. Malformed → null (no cooldown). */
export function parseStallRecoveryRecord(raw: string | null): StallRecoveryRecord | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return null;
    const rec = v as Record<string, unknown>;
    if (typeof rec.attempts !== 'number' || typeof rec.last_at !== 'number') return null;
    if (!Number.isFinite(rec.attempts) || !Number.isFinite(rec.last_at)) return null;
    return { attempts: rec.attempts, last_at: rec.last_at };
  } catch {
    return null;
  }
}

/** Pure backoff reset. A recovery record only means "the last recovery did
 *  not work" while no run has finished SINCE that recovery. The record is
 *  treated as reset (no cooldown; the next recovery is attempt 1) only when
 *  the latest run (a) finished — completed_at set, status success, or partial,
 *  which with completed_at set is a finished degraded / awaiting-approval
 *  run — AND (b) started after the recovery was dispatched (record.last_at).
 *  (b) matters: executeAgent can return without writing an agent_runs row
 *  (circuit open / enabled=0, the approval gate, or the worker killed before
 *  the INSERT). Then the latest row is still the PRE-recovery success, and
 *  without (b) it would clear the cooldown every tick. Uses only the health
 *  snapshot FC already read — no extra D1 or KV traffic. A failed / orphaned
 *  / older latest run keeps the record, so the backoff escalates. */
export function effectiveStallRecoveryRecord(
  record: StallRecoveryRecord | null,
  latest: { status: string | null; completedAt: string | null; startedAt: string | null },
): StallRecoveryRecord | null {
  if (!record) return null;
  const finished = latest.completedAt != null &&
    (latest.status === 'success' || latest.status === 'partial');
  if (!finished || !latest.startedAt) return record;
  // `>` is false for NaN, so an unparseable started_at keeps the record.
  const startedAfterRecovery = parseRunTimestampMs(latest.startedAt) > record.last_at;
  return startedAfterRecovery ? null : record;
}

/** Pure: is the agent still inside the cooldown its last recovery set? */
export function isStallRecoveryCoolingDown(record: StallRecoveryRecord | null, nowMs: number): boolean {
  if (!record) return false;
  return nowMs - record.last_at < stallRecoveryCooldownMs(record.attempts);
}

/** agent_runs.started_at is 'YYYY-MM-DD HH:MM:SS' (UTC, no zone); workflow
 *  activity timestamps may already be ISO. Unparseable → NaN. */
function parseRunTimestampMs(ts: string): number {
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(ts);
  return new Date(hasZone ? ts : ts.replace(' ', 'T') + 'Z').getTime();
}

export interface StallRecoveryPlan {
  /** Orphan force-fail UPDATEs + one activity row per considered agent. */
  statements: D1PreparedStatement[];
  /** The DB each statement targets (parallel to `statements`): orphans go to
   *  the DB holding the run, activity rows to the routed store. */
  statementDbs: D1Database[];
  /** Agents to dispatch (≤ maxPerTick). */
  toRecover: Array<{ agentId: string; mod: AgentModule }>;
  decisions: Array<{ agentId: string; decision: StallRecoveryDecision; attempt?: number }>;
}

/** The decision loop of recoverStalledAgents, minus the batch flush and the
 *  executeAgent dispatch — exported so it can be driven in tests with a
 *  mocked D1 (prepare/bind only, nothing is executed here) and KV. Writes the
 *  KV cooldown record for each agent it plans to dispatch. KV failures are
 *  swallowed (best-effort). */
export async function planStallRecoveries(
  health: AgentHealth[],
  deps: {
    db: D1Database;
    cache: KVNamespace;
    modules: Record<string, AgentModule>;
    thresholdsMinutes: Map<string, number>;
    nowMs: number;
    maxPerTick?: number;
    scheduleOwned?: ReadonlySet<string>;
    /** Where activity rows go (Track B1c routed store); default `db`. */
    activityDb?: D1Database;
    /** Where an orphan's agent_runs row lives (AgentHealth.last_run_route); default `db`. */
    runDb?: (route: AgentHealth['last_run_route']) => D1Database;
  },
): Promise<StallRecoveryPlan> {
  const { db, cache, modules, thresholdsMinutes, nowMs, maxPerTick, scheduleOwned } = deps;
  const activityDb = deps.activityDb ?? db;
  const statements: D1PreparedStatement[] = [];
  const statementDbs: D1Database[] = [];
  const push = (target: D1Database, stmt: D1PreparedStatement): void => {
    statements.push(stmt);
    statementDbs.push(target);
  };
  const toRecover: StallRecoveryPlan['toRecover'] = [];
  const decisions: StallRecoveryPlan['decisions'] = [];

  for (const agent of health) {
    if (!agent.is_stalled) continue;

    const mod = modules[agent.agent_id];
    if (!mod) continue;
    // Skip manual + api agents — see #948 / #941.
    if (mod.trigger === 'manual' || mod.trigger === 'api') continue;

    // Skip nexus — its primary path is the NEXUS_RUN workflow
    // (dispatched from handleScheduled at hour % 4 === 0). The PR-A
    // workflow_dispatch_supervisor block above watches the
    // `wf_last_dispatch:nexus-run` KV stamp and emits
    // `platform_workflow_dispatch_silent` when stale > 12h — that IS
    // the recovery signal for nexus.
    //
    // FC dispatching nexus inline via executeAgent re-creates the loop
    // observed 2026-05-13: each "recovery" inserted a new agent_runs
    // partial row that the parent worker couldn't drive to completion
    // before its CPU budget exhausted, leaving another stuck-partial
    // row that the next FC tick saw as stalled. Six consecutive hours
    // of recoveries (12:08 → 16:08) and 7 cumulative stuck partials
    // in `agent_runs` before this guard landed.
    if (agent.agent_id === 'nexus') continue;

    // Force-fail orphaned rows. Two orphan shapes:
    //   1. status='running'      — Worker timeout / unhandled exception left
    //      the row in 'running' forever (catch never ran).
    //   2. status='partial' + completed_at IS NULL — the run was killed
    //      mid-execution after agentRunner's INSERT (which seeds 'partial',
    //      completed_at NULL) but before its finalize UPDATE. A finished
    //      'partial' always has completed_at SET, so completed_at IS NULL is
    //      the killed-orphan signature.
    // Without this clear, the orphan stays the latest started_at and re-trips
    // is_stalled every FC tick. Runs for EVERY stalled agent, whether or not
    // it is re-dispatched below. The completed_at IS NULL guard in the WHERE
    // keeps the force-fail write from ever touching a completed row.
    if (isOrphanedRun({ status: agent.last_run_status, completedAt: agent.last_run_completed_at }) && agent.last_run_at) {
      const orphanDb = deps.runDb ? deps.runDb(agent.last_run_route) : db;
      push(orphanDb, orphanDb.prepare(`
        UPDATE agent_runs
           SET status = 'failed',
               completed_at = datetime('now'),
               error_message = ?
         WHERE agent_id = ?
           AND started_at = ?
           AND completed_at IS NULL
      `).bind(ORPHAN_FORCE_FAIL_MESSAGE, agent.agent_id, agent.last_run_at));
    }

    // Stall age from the scheduled-run marker when the agent has one
    // (Observer), else from the newest run — the same reference
    // getAgentHealth used for is_stalled, so the orphan-only gate agrees.
    const stallRef = agent.stall_reference_at ?? agent.last_run_at;
    const lastRunAgeMs = stallRef ? nowMs - parseRunTimestampMs(stallRef) : Infinity;
    const thresholdMs = (thresholdsMinutes.get(agent.agent_id) ?? 60) * 60 * 1000;
    const decisionInput = {
      agentId: agent.agent_id,
      lastRunAgeMs,
      thresholdMs,
      // Only dispatches count against the slot — a cooldown skip or any
      // other skip never uses it up.
      dispatchedThisTick: toRecover.length,
      disabled: !agent.enabled,
      maxPerTick,
      scheduleOwned,
    };
    let decision = decideStallRecovery({ ...decisionInput, inCooldown: false });
    let record: StallRecoveryRecord | null = null;
    if (decision === 'dispatch') {
      // Best-effort: a KV error means "no cooldown known" — never throws.
      try {
        record = parseStallRecoveryRecord(await cache.get(STALL_RECOVERY_KV_PREFIX + agent.agent_id));
      } catch { record = null; }
      // With a scheduled-run marker, only a scheduled success after the
      // recovery clears the cooldown — a newer event-triggered run must not
      // (it would reset the backoff every tick while the briefing keeps
      // failing). The marker is only ever written on success.
      record = effectiveStallRecoveryRecord(record, agent.stall_reference_at
        ? { status: 'success', completedAt: agent.stall_reference_at, startedAt: agent.stall_reference_at }
        : {
            status: agent.last_run_status,
            completedAt: agent.last_run_completed_at,
            startedAt: agent.last_run_at,
          });
      if (isStallRecoveryCoolingDown(record, nowMs)) {
        decision = decideStallRecovery({ ...decisionInput, inCooldown: true });
      }
    }

    const meta = {
      agent: agent.agent_id,
      last_run: agent.last_run_at,
      status: agent.last_run_status,
      decision,
      last_run_age_min: Number.isFinite(lastRunAgeMs) ? Math.round(lastRunAgeMs / 60_000) : null,
      stall_threshold_min: Math.round(thresholdMs / 60_000),
    };
    const lastRunLabel = agent.last_run_at ?? 'never';

    if (decision === 'dispatch') {
      const attempts = (record?.attempts ?? 0) + 1;
      const cooldownMs = stallRecoveryCooldownMs(attempts);
      // Record survives 2× the cooldown so a repeat stall inside that window
      // escalates the backoff; after it, the next recovery starts at 2h again.
      try {
        await cache.put(
          STALL_RECOVERY_KV_PREFIX + agent.agent_id,
          JSON.stringify({ attempts, last_at: nowMs } satisfies StallRecoveryRecord),
          { expirationTtl: Math.ceil((cooldownMs * 2) / 1000) },
        );
      } catch { /* best-effort — worst case the next tick may recover again (still capped) */ }
      push(activityDb, logActivityStmt(activityDb, 'flight_control', 'warning', 'recovery',
        `Recovering stalled agent: ${agent.agent_id} (last run: ${lastRunLabel}; attempt ${attempts}, next eligible in ${Math.round(cooldownMs / 3_600_000)}h)`,
        { ...meta, attempt: attempts, cooldown_hours: cooldownMs / 3_600_000 }
      ));
      toRecover.push({ agentId: agent.agent_id, mod });
      decisions.push({ agentId: agent.agent_id, decision, attempt: attempts });
    } else {
      const reason =
        decision === 'skip_schedule_owned' ? 'its own schedule re-runs it' :
        decision === 'skip_disabled' ? `agent disabled in agent_configs (${agent.paused_reason ?? 'no reason'}); executeAgent would not run it` :
        decision === 'skip_orphan_only' ? 'orphaned run cleared; not overdue on its own stall threshold' :
        decision === 'skip_cooldown' ? 'recovered recently; in backoff' :
        `per-tick recovery budget (${maxPerTick ?? MAX_STALL_RECOVERIES_PER_TICK}) used`;
      push(activityDb, logActivityStmt(activityDb, 'flight_control', 'info',
        decision === 'defer_budget' ? 'recovery_deferred' : 'recovery_skipped',
        `Stalled agent ${agent.agent_id} not re-dispatched — ${reason} (last run: ${lastRunLabel})`,
        meta
      ));
      decisions.push({ agentId: agent.agent_id, decision });
    }
  }

  return { statements, statementDbs, toRecover, decisions };
}

async function recoverStalledAgents(
  db: D1Database,
  env: AgentContext['env'],
  ctx: AgentContext,
  health: AgentHealth[],
  tdb: D1Database = db,
): Promise<number> {
  const { agentModules } = await import('./index');
  const { executeAgent } = await import('../lib/agentRunner');
  const thresholdsMinutes = await getStallThresholdMap();

  // Fire-and-forget recovery via ctx.waitUntil — same pattern as
  // scaleAgents. NOTE: waitUntil work still runs inside THIS invocation's
  // CPU budget, which is why dispatches are capped per tick (see above).
  const execCtx = ctx.input?._executionCtx as ExecutionContext | undefined;

  const { statements, statementDbs, toRecover } = await planStallRecoveries(health, {
    db,
    cache: env.CACHE,
    modules: agentModules,
    thresholdsMinutes,
    nowMs: Date.now(),
    activityDb: tdb,
    runDb: (route) => (route ? telemetryDbFor(env, route) : db),
  });

  // One batched flush per target DB for the orphan-clear + log writes (a
  // D1 batch is single-database; never mix telemetry and core statements).
  const byDb = new Map<D1Database, D1PreparedStatement[]>();
  statements.forEach((stmt, k) => {
    const target = statementDbs[k] ?? db;
    const list = byDb.get(target) ?? [];
    list.push(stmt);
    byDb.set(target, list);
  });
  for (const [target, list] of byDb) {
    try { await target.batch(list); } catch { /* per-row failures don't block recoveries */ }
  }

  // Dispatch the (capped) recovery executions. Fire-and-forget via
  // ctx.waitUntil so FC returns in seconds.
  let recoveries = 0;
  for (const { mod } of toRecover) {
    const promise = executeAgent(env, mod, { trigger: 'flight_control_recovery' }, 'flight_control', 'event');
    if (execCtx) {
      execCtx.waitUntil(promise.catch(() => { /* logged by agentRunner */ }));
    } else {
      try { await promise; } catch { /* logged by agentRunner */ }
    }
    recoveries++;
  }

  return recoveries;
}

// ─── Activity Logging ────────────────────────────────────────────
//
// Each FC tick was firing ~7 logActivity calls inside
// enrichment_warnings + (UPDATE + logActivity) per stalled agent
// inside recover_stalled — all sequential awaits. With ~50-200ms
// per D1 round-trip plus tail latency, those phases were both
// clocking 4s each (28% of the 14s tick on /admin/metrics).
//
// Fix: expose a non-awaiting "build a prepared statement" variant
// alongside the awaiting helper, collect statements in each phase,
// and flush via `db.batch()` once.

async function logActivity(
  db: D1Database,
  agentId: string,
  severity: 'info' | 'warning' | 'critical',
  eventType: string,
  message: string,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    await logActivityStmt(db, agentId, severity, eventType, message, metadata).run();
  } catch {
    // Don't let activity logging failures break Flight Control
  }
}

/** Same INSERT as logActivity but returns the bound statement so
 *  the caller can batch multiple writes via `db.batch([…])`. */
function logActivityStmt(
  db: D1Database,
  agentId: string,
  severity: 'info' | 'warning' | 'critical',
  eventType: string,
  message: string,
  metadata: Record<string, unknown>
): D1PreparedStatement {
  return db.prepare(`
      INSERT INTO agent_activity_log (id, agent_id, event_type, message, metadata_json, severity)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      agentId,
      eventType,
      message,
      JSON.stringify(metadata),
      severity
    );
}

/**
 * Fire a user-facing notification on budget throttle transitions.
 *
 * Severity mapping mirrors the operational consequences, not the raw
 * percent used:
 *   → emergency  critical  (all AI paused — Cartographer scaling stops)
 *   → hard       high      (reduced AI batches, observer/curator skipped)
 *   → soft       medium    (smaller batches, but everything still runs)
 *   → none       info      (recovery — useful positive signal)
 *
 * Uses circuit_breaker_tripped as the notification type because
 * semantically that's exactly what this is — the budget-based
 * circuit breaker on AI spend has flipped. Keeping it on an existing
 * type avoids touching the notifications CHECK constraint and reuses
 * whatever routing / preferences users already have in place.
 */
async function notifyBudgetTransition(
  env: Env,
  prev: ThrottleLevel | null,
  curr: ThrottleLevel,
  status: BudgetStatus,
): Promise<void> {
  // On a clean deploy (no prior state in system_config) don't fire for
  // 'none' — there's nothing to announce, we're just recording the
  // baseline. But if we come up in a throttled state, do fire: the
  // operator needs to know the deploy landed during a live incident.
  if (prev === null && curr === 'none') return;

  const spendLine = `$${status.spent_this_month}/$${status.config.monthly_limit_usd} (${status.pct_used}% used)`;
  const prevLabel = prev ?? 'unknown';

  let severity: 'critical' | 'high' | 'medium' | 'info';
  let title: string;
  let message: string;

  if (curr === 'emergency') {
    severity = 'critical';
    title = 'AI budget exhausted — all AI agents paused';
    message = `Budget crossed emergency threshold (${status.config.emergency_pct}%). ` +
      `All AI agents are paused until spend resets or the limit is raised. ` +
      `Current: ${spendLine}. Previous state: ${prevLabel}.`;
  } else if (curr === 'hard') {
    severity = 'high';
    title = 'AI budget at hard limit — processing minimized';
    message = `Budget crossed hard threshold (${status.config.hard_pct}%). ` +
      `Observer and Curator are paused; Analyst and Cartographer are running at reduced batch sizes. ` +
      `Current: ${spendLine}. Previous state: ${prevLabel}.`;
  } else if (curr === 'soft') {
    severity = 'medium';
    title = 'AI budget at soft limit — batch sizes reduced';
    message = `Budget crossed soft threshold (${status.config.soft_pct}%). ` +
      `Batch sizes reduced; all agents still running. ` +
      `Current: ${spendLine}. Previous state: ${prevLabel}.`;
  } else {
    severity = 'info';
    title = 'AI budget back below thresholds — full processing resumed';
    message = `Budget has dropped back to normal from ${prevLabel}. ` +
      `All AI agents are running at full capacity. Current: ${spendLine}.`;
  }

  await createNotification(env, {
    type: 'circuit_breaker_tripped',
    severity,
    title,
    message,
    link: '/admin/budget',
    metadata: {
      source: 'flight_control',
      kind: 'budget_throttle',
      from: prev,
      to: curr,
      pct_used: status.pct_used,
      spent_this_month: status.spent_this_month,
      monthly_limit_usd: status.config.monthly_limit_usd,
    },
  });
}
