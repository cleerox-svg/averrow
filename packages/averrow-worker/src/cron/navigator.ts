// Navigator — lightweight agent on the every-5-min cron schedule.
//
// Navigator finds network coordinates (IP addresses) for domains before
// Cartographer maps their physical coordinates (lat/lng). Navigator finds
// the path; Cartographer maps the terrain.
//
// Previously known as `fast_tick` (implementation detail describing HOW it
// runs, not WHAT it does). Historical agent_runs rows use 'fast_tick' —
// both IDs are valid and queries spanning this transition should handle both.
//
// Cloudflare sub-hour crons have a 30-second CPU ceiling. This handler
// must stay LEAN: no agent execution, no Haiku calls, no Flight Control.
//
// Current responsibilities:
//   1. Drain pending agent_events (mark done, no routing — just housekeeping)
//   2. Run one DNS backfill batch (200 domains, 8s soft cap) — PRIMARY MISSION
//   3. Refresh the three OLAP cubes (geo + provider + brand) for the current
//      and previous UTC hour — catches retroactive cartographer enrichment
//      and keeps Observatory aggregates in sync with raw threats.
//   4. Pre-warm KV caches for heavy page-load endpoints.
//
// Budget: ~15s typical (DNS 13-18s + cube <1s), well under the 30s hard ceiling.

import type { Env } from '../types';
import { logger } from '../lib/logger';
import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from '../lib/agentRunner';
import {
  checkAllMilestones,
  type MilestoneCheckResult,
} from '../lib/platform-milestones';
import { runDomainGeoBackfillBatch, type DnsBackfillResult } from '../lib/dns-backfill';
import { reconcileDnsQueue, backfillDnsQueueHistory, type ReconcileResult } from '../lib/dns-queue-reconciler';
import { reapDnsQueue, type ReaperResult } from '../lib/dns-queue-reaper';
import { countDnsCandidatesInThreats, isDnsDrainableRecountTick, runDnsDrainableRecount } from '../lib/dns-drainable';
import { isDbInventoryHour, runDbInventory } from '../lib/db-inventory';
import { isVelocityDiagTick, runVelocityDiagRecount } from '../lib/velocity-diag';
import {
  purgeNrdDomains,
  parseNrdRetentionLastResult,
  shouldRunNrdRetention,
  NRD_RETENTION_LAST_RESULT_KEY,
  NRD_RETENTION_SOFT_CAP_MS,
  type NrdRetentionResult,
} from '../lib/nrd-retention';
import { purgeExpiredBrandScans, type BrandScanPurgeResult } from '../lib/brand-scan-retention';
import { purgeExpiredEmailRoutingEvents, type EmailRoutingPurgeResult } from '../lib/email-routing-retention';
import { purgeExpiredContactRate, type ContactRatePurgeResult } from '../lib/contact-rate';
import { runCloneBeaconHitsRetention, type CloneBeaconHitsRetentionResult } from '../lib/clone-beacon';
import { store } from '../lib/db-registry';
import { getWriteDb } from '../lib/db';
import {
  isCloneOverflowSweepHour,
  isCloneRecheckSweepHour,
  runCloneOverflowSweep,
  runCloneRecheckSweep,
  type CloneOverflowSweepResult,
  type CloneRecheckSweepResult,
} from '../lib/clone-beacon-sweeps';
import { runDmarcRollupCatchUp, type DmarcRollupCatchUpResult } from '../lib/dmarc-source-rollup';
import { purgeExpiredDmarcData, type DmarcPurgeResult } from '../lib/dmarc-retention';
import { drainAlertBackfillQueue, type AlertBackfillDrainResult } from '../lib/alert-backfill';
import { reconcileDarkWeb } from '../lib/dark-web-reconciler';
import { reapOrphanFeedPullHistory } from '../lib/feed-pull-reaper';
import { reapOrphanAgentRuns } from '../lib/agent-runs-reaper';
import { telemetryFamilyDbs } from '../lib/db-route';
import { NAVIGATOR_WARM_METER_PREFIX, withD1Meter } from '../lib/d1-meter';
import { buildGeoCubeForHour, buildProviderCubeForHour, buildBrandCubeForHour, buildStatusCubeForHour, buildArcsCubeForHour, getCubeSourceWatermark } from '../lib/cube-builder';
import type { CubeBuildResult } from '../lib/cube-builder';
import { handleObservatoryNodes, handleObservatoryArcs, handleObservatoryStats, handleObservatoryLive, handleObservatoryHeatmap } from '../handlers/observatory';
import { markCacheRefresh } from '../lib/cache-refresh';
import { handleObservatoryEvents } from '../handlers/observatoryEvents';
import { handleDashboardOverview } from '../handlers/dashboard';
import { handleListAgents } from '../handlers/agents';
import { handleAdminDashboard } from '../handlers/admin';
import type { AuthContext } from '../middleware/auth';
import { handleListOperations, handleOperationsStats } from '../handlers/operations';
import { handleFeedsAggregateStats } from '../handlers/feeds';
import {
  handleListBrands,
  handleBrandStats,
  handleBrandMovers,
  handleBrandsAggregateEmailSecurity,
  handleBrandsAggregatePressure,
  handleBrandsAggregateComposition,
  handleBrandsAggregatePosture,
} from '../handlers/brands';
import { handleThreatInflow } from '../handlers/threat-inflow';
import { handleIntelCriticalBanner } from '../handlers/intel';
import { handleListThreatActors, handleThreatActorStats } from '../handlers/threatActors';
import { getBudgetState, shouldSkipNonEssentialWarms, recordNavigatorSkip, DAILY_BUDGET, WARN_THRESHOLD } from '../lib/d1-budget';

/** Canonical agent_id written to agent_runs / agent_outputs / agent_events. */
export const NAVIGATOR_AGENT_ID = 'navigator';

/**
 * Historical agent_id used before the rename. agent_runs rows written prior
 * to the transition still carry this ID — any query that needs the full run
 * history for Navigator should filter on IN (NAVIGATOR_AGENT_ID, NAVIGATOR_LEGACY_AGENT_ID).
 */
export const NAVIGATOR_LEGACY_AGENT_ID = 'fast_tick';

// ─── Cache pre-warm targets ───────────────────────────────────────────
//
// Each entry is the EXACT path + query string a live client sends, so the
// handler builds the same KV key the client's request reads. A warm whose
// key no real request produces is pure D1 spend (PR7b audit, 2026-10):
// every target below names the consumer it serves. When a client changes
// its query string, change the matching entry here — the pin in
// test/navigator-warm-targets.test.ts compares each warm's KV key against
// the client's request key.
//
// Phases (cadence + budget gating live in runNavigatorImpl, unchanged):
//   A  — every 10 min at :x0 (Observatory landing: globe 7d + desktop side panel)
//   A2 — every 15 min at :00/:15/:30/:45 (Observatory 24h/30d period toggles
//        + 7d HEATMAP mode)
//   B  — every 15 min at :05/:20/:35/:50, SEQUENTIAL under a wall-clock
//        budget (Campaigns, Agents, Feeds, admin dashboard, MCP probe, Home
//        tempo band + critical banner)
//   C  — every 30 min at :10/:40 (Top Targeted Brands + Threat Actors pages)
//   D  — every 30 min at :25/:55, SEQUENTIAL under a wall-clock budget
//        (brand stats, movers, Explore → Brands catalog aggregates)
// No tick runs more than one of A2/B/C/D (navigatorWarmPhases), and each
// target is metered under its own label (navigatorWarmMeterLabel).

export type NavigatorWarmPhase = 'A' | 'A2' | 'B' | 'C' | 'D';

export interface NavigatorWarmTarget {
  phase: NavigatorWarmPhase;
  /** Path + query string, byte-for-byte what the consumer requests. */
  path: string;
  /** Who reads the key this warm writes. */
  consumer: string;
  handler: (request: Request, env: Env) => Promise<Response>;
  /**
   * Sequential phases only: the key is refreshed AHEAD of expiry on every
   * warm and is servable for less than two warm intervals (Phase B's
   * cachedValue staleWhileRevalidate keys: 1200s vs the 900s interval), so a
   * single skipped warm lets it lapse. These targets are walked FIRST, in
   * their declared order on even rotation slots and reversed on odd ones
   * (runWarmTargets), so one hanging target can never make another of them
   * miss two consecutive warms. Unset = fill-on-miss / long-TTL target,
   * rotated after them.
   */
  refreshAhead?: true;
}

/**
 * Synthetic super_admin context for the role-scoped warms: the admin
 * dashboard snapshot (handleAdminDashboard gates its threat_health slice on
 * role) and the Observatory event rail (its `takedown` kind, and so its cache
 * key's role segment, depends on `manage_takedowns` — super_admin, admin and
 * analyst share the warmed `td` variant). Warming is a trusted internal cron
 * path — this ctx never authorizes a request, it only selects which
 * role-scoped cache variant to populate.
 */
const DASHBOARD_WARM_CTX: AuthContext = {
  userId: 'navigator',
  email: 'navigator@averrow.internal',
  role: 'super_admin',
  orgId: null,
  orgRole: null,
  embeddedScope: undefined,
  enrollOnly: false,
};

export const NAVIGATOR_WARM_TARGETS: readonly NavigatorWarmTarget[] = [
  // ── Phase A — Observatory landing (7d default) ──
  // The ops client also sends `source_feed=` (and `limit=2000` on nodes,
  // `limit=10000` on heatmap); the handlers normalise empty / absent / `all`
  // source_feed to the `all` key segment and default an absent limit to the
  // same clamped value the client sends, so the param-less warm is the same
  // key.
  { phase: 'A', path: '/api/observatory/nodes?period=7d', consumer: 'ops ObservatoryV3 + SidePanel (useObservatoryThreats)', handler: handleObservatoryNodes },
  { phase: 'A', path: '/api/observatory/arcs?period=7d', consumer: 'ops ObservatoryV3 (useObservatoryArcs)', handler: handleObservatoryArcs },
  { phase: 'A', path: '/api/observatory/stats?period=7d', consumer: 'ops ObservatoryV3 + SidePanel (useObservatoryStats); MCP smoke probe', handler: handleObservatoryStats },
  { phase: 'A', path: '/api/observatory/live?limit=8', consumer: 'ops SidePanel LiveFeedWidget', handler: handleObservatoryLive },
  { phase: 'A', path: '/api/v1/operations?limit=4&offset=0&status=active', consumer: 'ops SidePanel OperationsWidget (useOperations)', handler: handleListOperations },
  // Event rail default (1h, 40 items, every kind). Written as a
  // manage_takedowns holder — the `td` key segment super_admin / admin /
  // analyst read; sales / support / billing / auditor read the `notd` variant
  // and fill it on their own miss. 60s TTL, so (like live) every warm
  // recomputes; the 1h window keeps that cheap.
  { phase: 'A', path: '/api/observatory/events?period=1h&limit=40', consumer: 'ops Observatory headline bar + event rail (useObservatoryEvents default request)', handler: (req, env) => handleObservatoryEvents(req, env, DASHBOARD_WARM_CTX) },

  // ── Phase A2 — Observatory alternate periods + heatmap ──
  // Heatmap is a non-default mode (the landing page renders the globe), so it
  // rides the budget-gated 15-min phase rather than Phase A. Same key as the
  // client: it sends `source_feed=` and `limit=10000`, both canonicalised to
  // the param-less warm's key (see the Phase A note above).
  { phase: 'A2', path: '/api/observatory/heatmap?period=7d', consumer: 'ops ObservatoryV3 HEATMAP mode (useObservatoryHeatmap)', handler: handleObservatoryHeatmap },
  { phase: 'A2', path: '/api/observatory/nodes?period=24h', consumer: 'ops ObservatoryV3 24H toggle', handler: handleObservatoryNodes },
  { phase: 'A2', path: '/api/observatory/arcs?period=24h', consumer: 'ops ObservatoryV3 24H toggle', handler: handleObservatoryArcs },
  { phase: 'A2', path: '/api/observatory/stats?period=24h', consumer: 'ops ObservatoryV3 24H toggle', handler: handleObservatoryStats },
  { phase: 'A2', path: '/api/observatory/nodes?period=30d', consumer: 'ops ObservatoryV3 30D toggle', handler: handleObservatoryNodes },
  { phase: 'A2', path: '/api/observatory/arcs?period=30d', consumer: 'ops ObservatoryV3 30D toggle', handler: handleObservatoryArcs },
  { phase: 'A2', path: '/api/observatory/stats?period=30d', consumer: 'ops ObservatoryV3 30D toggle', handler: handleObservatoryStats },

  // ── Phase B — Dashboard / agents / operations (SEQUENTIAL, own minute) ──
  // Run ONE AT A TIME since 2026-12-03 (NAVIGATOR_SEQUENTIAL_PHASE_LIMITS.B)
  // on :05/:20/:35/:50, ticks it shares with no other of A2/C/D (A also runs
  // at :20/:50). Prod 2026-12-03: at :00 B fired its 9 warms in parallel
  // beside A, A2 and C (and page_capture's 10-minute tick); when several
  // long-TTL inner caches lapsed together (count.threats.total / .active at
  // ~1.75M rows each, the admin dashboard composite) warm_B read up to ~8M
  // rows in one hour and page_capture failed "D1 DB is overloaded" at
  // 03:00:08 UTC. Most B warms are KV hits, so the walk normally takes a few
  // seconds.
  // Walk order: the four `refreshAhead` targets (admin dashboard, inflow 24h,
  // inflow 7d, critical banner — recomputed every warm, servable 1200s vs the
  // 900s interval) go FIRST, forward on even 15-min slots and reversed on odd
  // ones; the five fill-on-miss targets follow, rotating per slot. So a
  // hanging target ends the phase (first timeout) but can't make the same
  // refresh-ahead key miss two warms in a row, and the budget never skips one
  // (NAVIGATOR_PHASE_B_BUDGET_MS). A skipped key waits for the next B tick;
  // meanwhile its consumer gets the last entry while it is servable or
  // computes it on its own miss — the same path a cold page load takes, never
  // an error. One skipped warm of a refresh-ahead key still leaves it
  // unservable for up to ~10 min (1200s..~1800s of age) until the next warm.
  { phase: 'B', path: '/api/dashboard/overview', consumer: 'averrow-mcp platform smoke probe (auditor JWT). Writes the `global` scope key — every staff role reads it (getOrgScope null for isPlatformStaff, PR-F)', handler: handleDashboardOverview },
  { phase: 'B', path: '/api/agents', consumer: 'ops Agents (useAgents)', handler: handleListAgents },
  { phase: 'B', path: '/api/v1/operations?limit=12&offset=0', consumer: 'ops Campaigns default list (useOperations)', handler: handleListOperations },
  { phase: 'B', path: '/api/v1/operations/stats', consumer: 'ops Campaigns (useOperationsStats); MCP smoke probe', handler: handleOperationsStats },
  { phase: 'B', path: '/api/feeds/aggregate-stats', consumer: 'ops Feeds (useFeedStats)', handler: handleFeedsAggregateStats },
  // Warmed as super_admin: a super_admin compute also writes the plain-admin
  // key (same snapshot minus the super_admin-only threat_health slice), so
  // this one warm keeps BOTH role variants warm. cachedValue
  // staleWhileRevalidate (1200s servable, refreshed on every Phase B tick);
  // live reads accept ≤75s, older entries are served and refreshed in the
  // background.
  { phase: 'B', path: '/api/admin/dashboard', consumer: 'ops admin dashboard (useDashboardSnapshot), super_admin + admin variants', handler: (req, env) => handleAdminDashboard(req, env, DASHBOARD_WARM_CTX), refreshAhead: true },
  // Home TempoBand reads both windows on first paint; /threats reads one.
  // requireStaff, unscoped — one key per window for every staff role.
  { phase: 'B', path: '/api/threats/inflow?window=24h', consumer: 'ops Home TempoBand + Threats ThreatInflowChart (useThreatInflow)', handler: handleThreatInflow, refreshAhead: true },
  { phase: 'B', path: '/api/threats/inflow?window=7d', consumer: 'ops Home TempoBand + Threats ThreatInflowChart (useThreatInflow)', handler: handleThreatInflow, refreshAhead: true },
  { phase: 'B', path: '/api/intel/critical-banner', consumer: 'ops Home queue critical-intel row (useHomeQueue → useCriticalBanner)', handler: handleIntelCriticalBanner, refreshAhead: true },

  // ── Phase C — Top Targeted Brands + Threat Actors ──
  // handleListBrands keys on tab/sort/limit only (view + range are not
  // read); this is the Observatory side panel's Top Targeted Brands load.
  { phase: 'C', path: '/api/brands?view=top&limit=8&offset=0&range=7d', consumer: 'ops SidePanel TopBrandsWidget (useBrands). Writes the `global` scope key — every staff role reads it (getOrgScope null for isPlatformStaff, PR-F)', handler: handleListBrands },
  { phase: 'C', path: '/api/threat-actors?status=active', consumer: 'ops ThreatActors default active-only list (useThreatActors)', handler: handleListThreatActors },
  { phase: 'C', path: '/api/threat-actors/stats', consumer: 'ops ThreatActors (useThreatActorStats)', handler: handleThreatActorStats },

  // ── Phase D — brand catalog (SEQUENTIAL, own minute) ──
  // Brand stats, movers and the four catalog aggregates the Explore → Brands
  // tab loads together (Brands.tsx). Each refill is one or more full scans
  // of `brands` (~133K rows) or a typosquat GROUP BY over threats; fired
  // concurrently they are the burst that tripped D1's 10s overload window
  // (prod: posture/composition 500 cold, 200 on retry). So this phase runs
  // its targets ONE AT A TIME (NAVIGATOR_SEQUENTIAL_PHASES) on minutes no
  // other phase uses (:25/:55 — moved off :05/:35 on 2026-11-09, see
  // navigatorWarmPhases), under NAVIGATOR_SEQUENTIAL_BUDGET_MS with each call
  // capped at NAVIGATOR_WARM_CALL_TIMEOUT_MS. Navigator never starts a second
  // target while one is in flight: the first timed-out call ends the phase
  // (the abandoned call may still finish its scan, but nothing new is
  // started beside it). The start target rotates per tick
  // (sequentialWarmStartIndex) so a slow head can't starve the tail. All
  // requireStaff + unscoped (one global key).
  // TTLs (refresh-ahead): stats / movers 3600s → recomputed every tick
  // (threshold 1740s; stats' sector mix has its own 6h cachedValue);
  // pressure 10800s (BRAND_AGGREGATE_TTL_S) → every 5th tick; composition /
  // posture 21600s (BRAND_SLOW_AGGREGATE_TTL_S) and the email-security
  // rollup 21600s → every 11th tick.
  { phase: 'D', path: '/api/brands/stats', consumer: 'ops Brands (useBrandStats)', handler: handleBrandStats },
  { phase: 'D', path: '/api/brands/movers', consumer: 'ops Explore → Brands movers (useBrandMovers; Home digest reads the same React Query entry)', handler: handleBrandMovers },
  { phase: 'D', path: '/api/brands/aggregate/email-security', consumer: 'ops Explore → Brands (useEmailSecurityAggregate)', handler: handleBrandsAggregateEmailSecurity },
  { phase: 'D', path: '/api/brands/aggregate/pressure', consumer: 'ops Explore → Brands (usePressureAggregate)', handler: handleBrandsAggregatePressure },
  { phase: 'D', path: '/api/brands/aggregate/composition', consumer: 'ops Explore → Brands (useCompositionAggregate)', handler: handleBrandsAggregateComposition },
  { phase: 'D', path: '/api/brands/aggregate/posture', consumer: 'ops Explore → Brands (usePostureAggregate)', handler: handleBrandsAggregatePosture },
];

/**
 * Wall-clock budget (ms) for Phase D, and runWarmTargets' default budget for
 * a sequential run. Checked before each target starts: once less than
 * NAVIGATOR_WARM_MIN_REMAINING_MS of it is left, the remaining targets are
 * skipped (logged as `navigator_warm_phase_budget_exhausted`, reason
 * `budget`) and pick up on a later D tick. Each call is also capped at the
 * budget's remaining time, so the phase never holds the invocation past this
 * bound.
 *
 * Why (incident 2026-11-09): Phase D's catalog scans had no bound. Every
 * :05/:35 Navigator run from 14:35 UTC either was reaped as stuck (one with
 * "D1 DB is overloaded") or hung `partial`; the invocation died mid-phase so
 * no KV key was written and every D tick recomputed from scratch, saturating
 * D1 two minutes before the :07 orchestrator tick.
 */
export const NAVIGATOR_SEQUENTIAL_BUDGET_MS = 20_000;

/**
 * Wall-clock budget (ms) for Phase B (sequential since 2026-12-03). Sized
 * from the phase's shape, not Phase D's: 9 targets, most of them KV hits
 * (operations list, agents, feeds aggregate, ops stats and the dashboard
 * overview only recompute on a miss), plus the four staleWhileRevalidate keys
 * (admin dashboard snapshot, inflow 24h / 7d, critical banner) that every B
 * tick recomputes. A recompute that reads its inner counters from KV is
 * well under a few seconds, so a normal tick finishes far inside the budget.
 * The floor: those four refresh-ahead targets are walked first and the
 * budget must never skip one — three calls just under the 12s timeout leave
 * 45 − 36 = 9s ≥ the 5s start floor, so the fourth always starts
 * ((refreshAhead − 1) × callTimeout + minRemaining = 41s ≤ 45s, pinned by
 * test). Only a timeout can cut the group short.
 * Bounds: the B tick (:05/:20/:35/:50) runs after Navigator's other stages
 * (the warm block is not started past NAVIGATOR_SOFT_CAP_MS = 25s), plus
 * Phase A's parallel warms on :20/:50 (no per-call bound), so the WALK ends
 * by ~25s + A + 45s ≈ 80s. A call abandoned at its timeout keeps running in
 * the background (waitUntil) past that; nothing new is started beside it.
 * CPU time is unaffected (the walk awaits I/O); the walk ends far inside the
 * 5-min gap to the next tick and nowhere near the agent-runs reaper's
 * 90-min ceiling.
 */
export const NAVIGATOR_PHASE_B_BUDGET_MS = 45_000;

/**
 * Minimum budget (ms) that must remain to START another sequential target.
 * A catalog scan begun with only a sliver of budget left would just time out
 * and keep scanning D1 after it was abandoned, so it isn't started.
 */
export const NAVIGATOR_WARM_MIN_REMAINING_MS = 5_000;

/**
 * Per-call timeout (ms) for a sequential-phase warm, so one slow aggregate
 * can't hold the invocation. A timed-out handler's promise keeps running
 * (it can't be cancelled); its late result/rejection is swallowed, and it is
 * counted as failed. Effective timeout = min(this, budget remaining). A
 * timeout means D1 is saturated, so it also ENDS the phase (reason
 * `call_timeout`): starting the next target would run it concurrently with
 * the abandoned scan — the overlap the phase is sequential to avoid. 12s is
 * past D1's 10 s overload window: a read that takes longer is queued behind
 * an overloaded store, not merely slow.
 */
export const NAVIGATOR_WARM_CALL_TIMEOUT_MS = 12_000;

/** Bounds and rotation for one sequential warm phase. */
export interface NavigatorSequentialPhaseLimits {
  /** Wall-clock budget for the whole phase (ms). */
  budgetMs: number;
  /** Per-call cap (ms); the effective cap is min(this, budget remaining). */
  callTimeoutMs: number;
  /** A target is started only while at least this much budget is left (ms). */
  minRemainingMs: number;
  /**
   * Length (ms) of one start-index rotation slot — the phase's own cadence,
   * so each slot holds exactly one tick of the phase and the head target
   * advances by one per tick (sequentialWarmStartIndex).
   */
  rotationSlotMs: number;
}

/** Phase D's limits — also runWarmTargets' / sequentialWarmStartIndex's defaults. */
const PHASE_D_LIMITS: NavigatorSequentialPhaseLimits = {
  budgetMs: NAVIGATOR_SEQUENTIAL_BUDGET_MS,
  callTimeoutMs: NAVIGATOR_WARM_CALL_TIMEOUT_MS,
  minRemainingMs: NAVIGATOR_WARM_MIN_REMAINING_MS,
  rotationSlotMs: 30 * 60_000, // D fires once per 30-min slot (:25/:55)
};

/**
 * The sequential phases and their bounds. A phase listed here is warmed one
 * target at a time (each awaited) under its own budget; every other phase
 * runs its targets in parallel. Add a phase here, never special-case it in
 * runWarmTargets / runMeteredWarmPhase.
 */
export const NAVIGATOR_SEQUENTIAL_PHASE_LIMITS: Readonly<Partial<Record<NavigatorWarmPhase, NavigatorSequentialPhaseLimits>>> = {
  B: {
    budgetMs: NAVIGATOR_PHASE_B_BUDGET_MS,
    callTimeoutMs: NAVIGATOR_WARM_CALL_TIMEOUT_MS,
    minRemainingMs: NAVIGATOR_WARM_MIN_REMAINING_MS,
    rotationSlotMs: 15 * 60_000, // B fires once per 15-min slot (:05/:20/:35/:50)
  },
  D: PHASE_D_LIMITS,
};

/** Phases whose targets are warmed one at a time (each awaited) instead of in parallel. */
export const NAVIGATOR_SEQUENTIAL_PHASES: ReadonlySet<NavigatorWarmPhase> = new Set<NavigatorWarmPhase>(
  Object.keys(NAVIGATOR_SEQUENTIAL_PHASE_LIMITS) as NavigatorWarmPhase[],
);

/**
 * Index of the target a sequential phase starts with on the tick scheduled at
 * `scheduledTimeMs`. Advances by one per `slotMs` (the phase's cadence — one
 * tick per slot, see NAVIGATOR_SEQUENTIAL_PHASE_LIMITS), so over any `n`
 * consecutive ticks of the phase every target gets the head slot once and a
 * slow target near the front can't keep the ones behind it from ever being
 * warmed. Pure; deterministic from the tick time.
 */
export function sequentialWarmStartIndex(
  scheduledTimeMs: number,
  n: number,
  slotMs: number = PHASE_D_LIMITS.rotationSlotMs,
): number {
  if (n <= 0 || !Number.isFinite(scheduledTimeMs) || !(slotMs > 0)) return 0;
  const slot = Math.floor(scheduledTimeMs / slotMs);
  return ((slot % n) + n) % n;
}

/**
 * Which warm phases a Navigator tick at UTC `minute` runs (before the D1
 * budget soft-cap, which drops everything but A). Navigator fires every
 * 5 min (minute is always a multiple of 5). Grid, minute mod 30:
 *
 *   :00 A+A2  :05 B  :10 A+C  :15 A2  :20 A+B  :25 D
 *   :30 A+A2  :35 B  :40 A+C  :45 A2  :50 A+B  :55 D
 *
 * No tick runs more than one of A2/B/C/D. What this removes is the
 * four-phase parallel pile-up at :00: until 2026-12-03 A, A2, B (9 parallel
 * warms) and C all fired there, beside page_capture's 10-minute tick, and at
 * 03:00 UTC page_capture failed "D1 DB is overloaded". It does NOT isolate the
 * phases from everything: Phase A (which recomputes the observatory 7d
 * nodes/stats every other tick, arcs ~1 in 9) still shares :20/:50 with B and
 * :10/:40 with C, and page_capture's tick fires on every :x0 (any 15-min B
 * cadence must hit one of them). B relies on being sequential (one D1 read
 * stream at a time) for those shared ticks.
 * Other neighbours: B's :35 tick overlaps NEXUS's workflow lanes on
 * hour % 4 === 0 hours (they start at HH:34, NEXUS_CRON_START_MINUTE), and
 * B's :05 tick sits two minutes before the hourly :07 orchestrator tick; the
 * B walk ends by ~80s (NAVIGATOR_PHASE_B_BUDGET_MS), though a timed-out call
 * can run on in the background. This is the only grid that keeps the
 * cadences, keeps A2/B/C/D on separate ticks and keeps B and C off :00.
 * Cadences are unchanged (A 10 min, A2/B 15, C/D 30), so every TTL and
 * refresh-margin rationale that depends on a phase's interval still holds;
 * none depends on the minute it fires at. D stays on :25/:55, well clear of
 * the hourly :07 orchestrator tick (2026-11-09 incident, see
 * NAVIGATOR_SEQUENTIAL_BUDGET_MS).
 */
export function navigatorWarmPhases(minute: number): Record<NavigatorWarmPhase, boolean> {
  return {
    A: minute % 10 === 0,  // :00, :10, :20, :30, :40, :50
    A2: minute % 15 === 0, // :00, :15, :30, :45
    B: minute % 15 === 5,  // :05, :20, :35, :50
    C: minute % 30 === 10, // :10, :40
    D: minute % 30 === 25, // :25, :55
  };
}

/** Query params that never distinguish two warm targets (paging only). */
const WARM_SLUG_IGNORED_PARAMS: ReadonlySet<string> = new Set(['limit', 'offset']);

/**
 * Short, stable slug for a warm target's path, used in its D1-meter label:
 * path segments after `/api` (minus `v1`), then the values of the query
 * params other than limit / offset, joined by `_`, lowercased, and every run
 * of non-alphanumerics folded to one `_`. E.g.
 * `/api/threats/inflow?window=7d` → `threats_inflow_7d`,
 * `/api/v1/operations?limit=4&offset=0&status=active` → `operations_active`.
 * Derived from the path TEXT: editing a target's path or query string
 * renames its meter label (and splits its history across two labels).
 * Pinned unique per phase by test/navigator-warm-targets.test.ts.
 */
export function navigatorWarmTargetSlug(path: string): string {
  const url = new URL(path, 'https://averrow.com');
  const segments = url.pathname.split('/').filter((s) => s !== '' && s !== 'api' && s !== 'v1');
  const values = [...url.searchParams.entries()]
    .filter(([k, v]) => !WARM_SLUG_IGNORED_PARAMS.has(k) && v !== '')
    .map(([, v]) => v);
  return [...segments, ...values]
    .join('_')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * D1-meter endpoint for one warm target's reads (lib/d1-meter.ts):
 * `agent:navigator:warm_<phase>:<slug>` (navigatorWarmTargetSlug), plus
 * `<label>:bg` for reads an abandoned (timed-out) call issues after its
 * phase returned. Shows up in diagnostics `d1_attribution_hourly` /
 * `d1_attribution_24h` next to `agent:navigator`, which since 2026-11-23
 * holds only the non-warm stages. Per target since 2026-12-03 (was one row
 * per phase, `agent:navigator:warm_<phase>`), so a spike names its endpoint;
 * the phase is still the label's prefix. 31 targets → 31 labels (+ `:bg`),
 * each well under AE's 96-byte index limit.
 */
export function navigatorWarmMeterLabel(phase: NavigatorWarmPhase, path: string): string {
  return `${NAVIGATOR_WARM_METER_PREFIX}${phase}:${navigatorWarmTargetSlug(path)}`;
}

/** Outcome of one runWarmTargets call. */
export interface WarmRunResult {
  /** Handlers that resolved with a 2xx Response (the KV key was written). */
  ok: number;
  /** Targets started that did not succeed: non-2xx, threw, or timed out. */
  failed: number;
  /** Sequential only: started targets abandoned at the per-call timeout (also in `failed`). */
  timedOut: string[];
  /** Sequential only: paths never started (phase budget ran out, or a call timed out). */
  skipped: string[];
}

/** Sequential-phase options (and test seams for the budget / timeout). */
export interface WarmRunOptions {
  budgetMs?: number;
  callTimeoutMs?: number;
  minRemainingMs?: number;
  /**
   * Index of the fill-on-miss target to start with (after the refreshAhead
   * group); the order wraps around (see sequentialWarmStartIndex).
   */
  startIndex?: number;
  /** Walk the refreshAhead group in reverse declared order (odd rotation slots). */
  reverseRefreshAhead?: boolean;
  /** Label for the budget-exhausted log line. */
  phase?: NavigatorWarmPhase;
  /**
   * The invocation's ExecutionContext. A sequential call abandoned at its
   * timeout is handed to its waitUntil so the invocation keeps it alive —
   * when metered, via the target's meter layer's TRACKED copy, so its late
   * reads are recorded once, in `<label>:bg`.
   */
  ctx?: ExecutionContext;
  /**
   * Meter each target under its own D1-meter layer
   * (navigatorWarmMeterLabel(target.phase, target.path)).
   */
  meter?: boolean;
}

const WARM_TIMED_OUT = Symbol('warm_timed_out');

/**
 * Run one warm handler, giving up after `timeoutMs`. The handler promise
 * can't be cancelled: if it settles after the timeout its value is ignored
 * and a late rejection is swallowed here (never an unhandled rejection).
 * On a timeout the abandoned call is handed to `ctx.waitUntil` (when given),
 * so its late D1 reads are kept alive and land in the metered layer's `:bg`
 * point instead of being lost.
 */
async function warmWithTimeout(
  t: NavigatorWarmTarget,
  env: Env,
  overBudget: boolean,
  timeoutMs: number,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<Response | typeof WARM_TIMED_OUT> {
  // Promise.resolve().then(): a handler that throws synchronously becomes a rejection.
  const call = Promise.resolve().then(() => t.handler(warmRequest(t.path, overBudget), env));
  const settled = call.then(() => undefined, () => { /* late rejection after a timeout — already counted as failed */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof WARM_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(WARM_TIMED_OUT), Math.max(0, timeoutMs));
  });
  try {
    const res = await Promise.race([call, timeout]);
    if (res === WARM_TIMED_OUT) ctx?.waitUntil(settled);
    return res;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The order a sequential phase walks `targets` in: the `refreshAhead` group
 * first, in declared order (reversed when `reverseRefreshAhead`), then the
 * rest rotated to start at `startIndex` (mod their count). With alternating
 * directions on consecutive ticks, any two refreshAhead targets swap order
 * from one tick to the next, so a single hanging target (whose timeout ends
 * the phase) never skips the same other refreshAhead target twice in a row.
 * Without refreshAhead targets (Phase D) this is the plain rotation. Pure;
 * exported for tests.
 */
export function sequentialWarmOrder(
  targets: readonly NavigatorWarmTarget[],
  startIndex: number,
  reverseRefreshAhead: boolean,
): NavigatorWarmTarget[] {
  const ahead = targets.filter((t) => t.refreshAhead);
  if (reverseRefreshAhead) ahead.reverse();
  const rest = targets.filter((t) => !t.refreshAhead);
  const n = rest.length;
  const start = n > 0 ? ((startIndex % n) + n) % n : 0;
  return [...ahead, ...rest.slice(start), ...rest.slice(0, start)];
}

/**
 * Warm `targets`: in parallel (allSettled — one bad target can't sink the
 * rest), or one at a time when `sequential`. Counts only real warms —
 * handlers catch their own errors and resolve with a 500 Response, so a
 * fulfilled promise alone doesn't mean the KV key was written.
 *
 * Sequential runs walk sequentialWarmOrder (refreshAhead targets first, then
 * the rest from `startIndex`, wrapping) and are bounded: a target
 * is started only while at least `minRemainingMs`
 * (NAVIGATOR_WARM_MIN_REMAINING_MS) of `budgetMs`
 * (default: Phase D's limits; per phase,
 * NAVIGATOR_SEQUENTIAL_PHASE_LIMITS via runMeteredWarmPhase) is left; each
 * call is capped at
 * min(`callTimeoutMs`, budget remaining), and the first timeout ends the
 * phase. Either stop skips the rest and logs
 * `navigator_warm_phase_budget_exhausted` with a `reason`. At most one
 * handler is started at a time. Exported for tests.
 */
export async function runWarmTargets(
  targets: readonly NavigatorWarmTarget[],
  env: Env,
  overBudget: boolean,
  sequential: boolean,
  opts: WarmRunOptions = {},
): Promise<WarmRunResult> {
  let ok = 0;
  const timedOut: string[] = [];
  const skipped: string[] = [];
  // One target's call, inside its own exclusive D1-meter layer when metered
  // (withD1Meter unwraps an already-metered env, so the enclosing
  // `agent:navigator` layer never counts these reads too).
  const runTarget = <R>(
    t: NavigatorWarmTarget,
    fn: (e: Env, c: Pick<ExecutionContext, 'waitUntil'> | undefined) => Promise<R>,
  ): Promise<R> => opts.meter
    ? withD1Meter(env, navigatorWarmMeterLabel(t.phase, t.path), (meteredEnv, trackedCtx) => fn(meteredEnv, trackedCtx), opts.ctx)
    : fn(env, opts.ctx);
  if (sequential) {
    const budgetMs = opts.budgetMs ?? PHASE_D_LIMITS.budgetMs;
    const callTimeoutMs = opts.callTimeoutMs ?? PHASE_D_LIMITS.callTimeoutMs;
    const minRemainingMs = opts.minRemainingMs ?? PHASE_D_LIMITS.minRemainingMs;
    const ordered = sequentialWarmOrder(targets, opts.startIndex ?? 0, opts.reverseRefreshAhead ?? false);
    const n = ordered.length - ordered.filter((t) => t.refreshAhead).length;
    const start = n > 0 ? (((opts.startIndex ?? 0) % n) + n) % n : 0;
    const phaseStart = Date.now();
    const stopPhase = (i: number, reason: 'budget' | 'call_timeout'): void => {
      skipped.push(...ordered.slice(i).map((s) => s.path));
      logger.warn('navigator_warm_phase_budget_exhausted', {
        phase: opts.phase ?? ordered[0]?.phase,
        reason,
        budget_ms: budgetMs,
        min_remaining_ms: minRemainingMs,
        elapsed_ms: Date.now() - phaseStart,
        start_index: start,
        completed: i,
        ok,
        timed_out: timedOut,
        skipped,
      });
    };
    for (const [i, t] of ordered.entries()) {
      const remaining = budgetMs - (Date.now() - phaseStart);
      if (remaining < minRemainingMs || remaining <= 0) {
        stopPhase(i, 'budget');
        break;
      }
      let res: Response | typeof WARM_TIMED_OUT | null = null;
      try {
        const timeoutMs = Math.min(callTimeoutMs, remaining);
        res = await runTarget(t, (e, c) => warmWithTimeout(t, e, overBudget, timeoutMs, c));
      } catch {
        // Counted as failed below; the next target still runs.
      }
      if (res === WARM_TIMED_OUT) {
        timedOut.push(t.path);
        // D1 is saturated and the abandoned call is still scanning: starting
        // the next target now would overlap it. End the phase.
        stopPhase(i + 1, 'call_timeout');
        break;
      }
      if (res?.ok) ok++;
    }
  } else {
    const results = await Promise.allSettled(targets.map((t) =>
      runTarget(t, (e) => Promise.resolve().then(() => t.handler(warmRequest(t.path, overBudget), e)))));
    ok = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  }
  return { ok, failed: targets.length - skipped.length - ok, timedOut, skipped };
}

/**
 * One warm phase, each target under its own D1-meter layer
 * (navigatorWarmMeterLabel → `agent:navigator:warm_<phase>:<slug>`). A phase
 * listed in NAVIGATOR_SEQUENTIAL_PHASE_LIMITS runs one target at a time under
 * its limits (`opts` overrides them — test seam); any other phase runs in
 * parallel. `ctx` is the invocation's ExecutionContext: each target's layer
 * hands its call a TRACKED copy, so a sequential call abandoned at its
 * timeout is waitUntil'd there and its late reads are recorded once, in that
 * target's `<label>:bg` — never lost, never counted in `agent:navigator` or in
 * another target's row (the layers are exclusive). Exported for tests.
 */
export function runMeteredWarmPhase(
  env: Env,
  phase: NavigatorWarmPhase,
  targets: readonly NavigatorWarmTarget[],
  overBudget: boolean,
  opts: Omit<WarmRunOptions, 'phase' | 'ctx' | 'meter'>,
  ctx: ExecutionContext,
): Promise<WarmRunResult> {
  const limits = NAVIGATOR_SEQUENTIAL_PHASE_LIMITS[phase];
  return runWarmTargets(
    targets,
    env,
    overBudget,
    limits !== undefined,
    {
      ...(limits && {
        budgetMs: limits.budgetMs,
        callTimeoutMs: limits.callTimeoutMs,
        minRemainingMs: limits.minRemainingMs,
      }),
      ...opts,
      phase,
      ctx,
      meter: true,
    },
  );
}

/**
 * Walk options for `phase`'s `targets` on the tick scheduled at
 * `scheduledTimeMs`, from the phase's own rotation slot (its cadence, one tick
 * per slot): the fill-on-miss start index rotates by one per slot and the
 * refreshAhead group alternates direction (reversed on odd slots). A parallel
 * phase gets the identity walk (order is irrelevant there).
 */
export function navigatorPhaseWalk(
  phase: NavigatorWarmPhase,
  scheduledTimeMs: number,
  targets: readonly NavigatorWarmTarget[],
): { startIndex: number; reverseRefreshAhead: boolean } {
  const limits = NAVIGATOR_SEQUENTIAL_PHASE_LIMITS[phase];
  if (!limits || !Number.isFinite(scheduledTimeMs)) return { startIndex: 0, reverseRefreshAhead: false };
  const rest = targets.filter((t) => !t.refreshAhead).length;
  const slot = Math.floor(scheduledTimeMs / limits.rotationSlotMs);
  return {
    startIndex: sequentialWarmStartIndex(scheduledTimeMs, rest, limits.rotationSlotMs),
    reverseRefreshAhead: ((slot % 2) + 2) % 2 === 1,
  };
}

/**
 * Synthetic warm request for a NAVIGATOR_WARM_TARGETS path. Marked as a
 * refresh-ahead (markCacheRefresh) only while the D1 read budget is under its
 * soft-cap; when `overBudget`, the request is unmarked so every handler falls
 * back to fill-on-miss and no warm forces a recompute. Exported for tests.
 */
export function warmRequest(path: string, overBudget: boolean): Request {
  const request = new Request(`https://averrow.com${path}`);
  return overBudget ? request : markCacheRefresh(request);
}

/** How many agent_events to drain per tick. */
const EVENT_DRAIN_LIMIT = 50;

/** Hours a TARGETED pending agent_event may wait for the hourly :07
 *  consumer before Navigator expires it: an event written just after :07
 *  gets two consumer ticks (~:07 next hour and the one after). */
export const TARGETED_EVENT_EXPIRY_HOURS = 3;

/** Navigator's stale-event drain. Telemetry (no target) after 5 min;
 *  targeted events only after TARGETED_EVENT_EXPIRY_HOURS. */
export const STALE_AGENT_EVENTS_DRAIN_SQL = `
        UPDATE agent_events
        SET status = 'done', processed_at = datetime('now')
        WHERE status = 'pending'
          AND (
            ((target_agent IS NULL OR target_agent = '')
              AND created_at <= datetime('now', '-5 minutes'))
            OR (target_agent IS NOT NULL AND target_agent != ''
              AND created_at <= datetime('now', '-${TARGETED_EVENT_EXPIRY_HOURS} hours'))
          )
        LIMIT ?`;

/** Default DNS batch size — conservative for 30s ceiling. */
const DNS_BATCH_SIZE = 200;

/**
 * Navigator-wide soft cap (ms). If we've spent this long across all phases,
 * skip any remaining cube refresh work. Leaves ~5s headroom under the 30s
 * Cloudflare sub-hour cron hard ceiling for the final agent_runs INSERT.
 */
const NAVIGATOR_SOFT_CAP_MS = 25_000;

/**
 * Format a Date as a 'YYYY-MM-DD HH:00:00' UTC hour bucket string, the exact
 * format cube-builder.ts expects. Uses getUTC* explicitly — D1's datetime('now')
 * and all stored created_at timestamps are UTC, so a local-time mismatch here
 * would bucket cube rows into the wrong hour.
 */
function formatHourBucketUTC(d: Date): string {
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = String(d.getUTCHours()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:00:00`;
}

/** Internal result type returned by runNavigatorImpl(). The agent wrapper
 *  (navigatorAgent.execute) converts this into an AgentResult so the
 *  standard runner persists agent_runs + agent_outputs lifecycle. */
interface NavigatorImplResult {
  status: 'success' | 'partial' | 'failed';
  eventsDrained: number;
  itemsEnriched: number;
  errorMessage: string | null;
  cubeRows: number;
  cubeErrors: string[];
  /** Forwarded so the agent wrapper can emit a per-tick diagnostic. */
  dnsResult: DnsBackfillResult | null;
  /** DNS-queue reconciler outcome — surfaced to agent_outputs so
   *  operators can watch parity converge before PR-3 flips reads. */
  reconcileResult: ReconcileResult;
  /** DNS-queue reaper outcome — emitted on the once-per-day tick
   *  (hour===0). null on every other tick. */
  reaperResult: ReaperResult | null;
  /** nrd_domains retention outcome — only on hour-0 ticks where the
   *  once-per-day / continuation gate opened. null otherwise. */
  nrdRetentionResult: NrdRetentionResult | null;
  /** brand_scans 90-day retention outcome — hour-0 ticks only. */
  brandScanPurgeResult: BrandScanPurgeResult | null;
  /** email_routing_events 90-day retention outcome — hour-0 ticks only. */
  emailRoutingPurgeResult: EmailRoutingPurgeResult | null;
  contactRatePurgeResult: ContactRatePurgeResult | null;
  /** clone_beacon_hits 180-day retention — hour-0 ticks only. */
  cloneBeaconHitsPurgeResult: CloneBeaconHitsRetentionResult | null;
  /** Clone-beacon overflow sweep — UTC hours 1 and 2 only. */
  cloneOverflowSweepResult: CloneOverflowSweepResult | null;
  /** Clone-beacon re-check sweep — UTC hours 4 / 10 / 16 / 22 only. */
  cloneRecheckSweepResult: CloneRecheckSweepResult | null;
  /** DMARC rollup catch-up — every tick; null when skipped (soft cap). */
  dmarcRollupCatchUpResult: DmarcRollupCatchUpResult | null;
  /** DMARC aggregate-report retention — every tick; null when skipped. */
  dmarcPurgeResult: DmarcPurgeResult | null;
  /** Claim-time alert backfill drain — every tick; null when skipped. */
  alertBackfillDrainResult: AlertBackfillDrainResult | null;
}

async function runNavigatorImpl(
  env: Env,
  _ctx: ExecutionContext,
  scheduledTime: Date,
): Promise<NavigatorImplResult> {
  const start = Date.now();
  const isOverCap = () => Date.now() - start > NAVIGATOR_SOFT_CAP_MS;
  console.log(`[navigator] start ${scheduledTime.toISOString()}`);

  let eventsDrained = 0;
  let dnsResult = { processed: 0, resolved: 0, enriched: 0, graduatedDead: 0, durationMs: 0, softCapHit: false, readSource: 'threats' as 'queue' | 'threats' };
  let reconcileResult: ReconcileResult = {
    skipped: true, reason: 'not_run', enqueued: 0, scanned: 0,
    cursorBefore: null, cursorAfter: null, cursorLagMinutes: 0,
    cursorStuck: false, queueSize: 0, durationMs: 0,
    batchesAttempted: 0, batchesFailed: 0,
  };
  let reaperResult: ReaperResult | null = null;
  let nrdRetentionResult: NrdRetentionResult | null = null;
  let brandScanPurgeResult: BrandScanPurgeResult | null = null;
  let emailRoutingPurgeResult: EmailRoutingPurgeResult | null = null;
  let contactRatePurgeResult: ContactRatePurgeResult | null = null;
  let cloneBeaconHitsPurgeResult: CloneBeaconHitsRetentionResult | null = null;
  let cloneOverflowSweepResult: CloneOverflowSweepResult | null = null;
  let cloneRecheckSweepResult: CloneRecheckSweepResult | null = null;
  let dmarcRollupCatchUpResult: DmarcRollupCatchUpResult | null = null;
  let dmarcPurgeResult: DmarcPurgeResult | null = null;
  let alertBackfillDrainResult: AlertBackfillDrainResult | null = null;
  let status: 'success' | 'partial' | 'failed' = 'success';
  let errorMessage: string | undefined;

  try {
    // ── 1. Drain stale pending agent_events ──
    // The hourly tick's processAgentEvents does full routing + execution.
    // Here we only mark old pending TELEMETRY events (target_agent NULL/'')
    // 'done' after 5 min so they don't pile up between hourly ticks.
    // TARGETED events (pivot_detected → observer) stay pending for the :07
    // consumer: NEXUS emits them at ~:10-:15, and the old 5-min rule marked
    // every one 'done' undispatched before the next :07 tick could see it —
    // the nexus → observer edge never fired (2026-11-10). They expire only
    // after TARGETED_EVENT_EXPIRY_HOURS, i.e. two missed :07 ticks.
    try {
      // Every DB that can hold agent_events (core, and TELEMETRY_DB when
      // bound — Track B1c): each drains its own stale rows.
      for (const { db } of telemetryFamilyDbs(env)) {
        const stale = await db.prepare(STALE_AGENT_EVENTS_DRAIN_SQL).bind(EVENT_DRAIN_LIMIT).run();
        // D1 .run() returns meta with changes count
        eventsDrained += stale.meta?.changes ?? 0;
      }
      if (eventsDrained > 0) {
        console.log(`[navigator] drained ${eventsDrained} stale agent_events`);
      }
    } catch (err) {
      console.error('[navigator] event drain error:', err);
      // Non-fatal — continue to DNS backfill
    }

    // ── 1b. Reap orphan feed_pull_history rows ──
    try {
      const reapedCount = await reapOrphanFeedPullHistory(env);
      if (reapedCount > 0) {
        console.warn(`[navigator] reaped ${reapedCount} orphan feed_pull_history rows (status=partial, > 15min)`);
      }
    } catch (err) {
      console.error('[navigator] orphan pull-history reap error:', err);
      // Non-fatal — continue to DNS backfill
    }

    // ── 1c. Reap orphan agent_runs rows ──
    // Same architectural pattern as 1b, applied to the agent_runs
    // lifecycle. Without this, the diagnostic surfaces killed_runs
    // but the rows themselves stay 'partial' forever, and downstream
    // metrics (avg_duration_ms, last_completed_at) drift.
    try {
      const reapedAgentCount = await reapOrphanAgentRuns(env);
      if (reapedAgentCount > 0) {
        console.warn(`[navigator] reaped ${reapedAgentCount} orphan agent_runs rows (status=partial|running, past per-agent ceiling)`);
      }
    } catch (err) {
      console.error('[navigator] orphan agent_runs reap error:', err);
      // Non-fatal — continue to DNS backfill
    }

    // ── 2. DNS backfill batch ──
    dnsResult = await runDomainGeoBackfillBatch(env, {
      batchSize: DNS_BATCH_SIZE,
      timeoutMs: 8000,
    });

    console.log(
      `[navigator] dns-backfill: source=${dnsResult.readSource} processed=${dnsResult.processed} resolved=${dnsResult.resolved} enriched=${dnsResult.enriched} graduatedDead=${dnsResult.graduatedDead} softCapHit=${dnsResult.softCapHit} duration=${dnsResult.durationMs}ms`,
    );

    if (dnsResult.softCapHit || dnsResult.enriched < dnsResult.resolved) {
      status = 'partial';
    }

    // ── 2b. DNS queue reconcile (PR-BI cursor architecture) ──
    // Cursor-paginated enqueue: reads only threats added since the
    // last cursor (~37 rows/tick at current inflow) and INSERT OR
    // IGNOREs them into dns_queue. Stale-row removal lives in the
    // reaper (phase 2c, daily). Never throws — if DNS_QUEUE_DB is
    // unbound it returns {skipped:true} silently.
    try {
      reconcileResult = await reconcileDnsQueue(env);
      if (!reconcileResult.skipped) {
        console.log(
          `[navigator] dns-queue-reconcile: scanned=${reconcileResult.scanned} enqueued=${reconcileResult.enqueued} queue=${reconcileResult.queueSize} cursor=${reconcileResult.cursorBefore ?? 'null'}→${reconcileResult.cursorAfter ?? 'unchanged'} lag=${reconcileResult.cursorLagMinutes}m${reconcileResult.cursorStuck ? ' STUCK' : ''} duration=${reconcileResult.durationMs}ms`,
        );
      }
    } catch (err) {
      // Belt-and-suspenders — the reconciler already catches its own
      // errors. This try/catch ensures any escape doesn't degrade
      // Navigator's overall status.
      console.error('[navigator] dns-queue-reconcile escape:', err);
    }

    // ── 2b-2. DNS queue historical backfill (one-time tail drain) ──
    // The forward reconciler above only enqueues threats newer than its
    // cursor. This drains the pre-cursor backlog (~63K unresolved-DNS
    // threats found outside the queue in the 2026-05-27 audit) one
    // bounded page per tick, then self-terminates via a KV done flag
    // (zero D1 cost thereafter). Never throws.
    try {
      const bf = await backfillDnsQueueHistory(env);
      if (!bf.skipped && bf.scanned > 0) {
        console.log(
          `[navigator] dns-queue-backfill: scanned=${bf.scanned} enqueued=${bf.enqueued} cursor→${bf.cursorAfter ?? 'unchanged'} done=${bf.done} duration=${bf.durationMs}ms`,
        );
      }
    } catch (err) {
      console.error('[navigator] dns-queue-backfill escape:', err);
    }

    // ── 2b-3. Dark Web reconciler (Telegram → dark_web_mentions) ──
    // Cursor-paginated promotion of brand-matched Telegram leak-
    // channel messages from social_mentions into dark_web_mentions
    // (source='telegram'). Classification is deterministic — no AI
    // tokens. Never throws — returns {skipped} on any failure.
    try {
      const dwResult = await reconcileDarkWeb(env);
      if (!dwResult.skipped && (dwResult.scanned > 0 || dwResult.inserted > 0)) {
        console.log(
          `[navigator] dark-web-reconcile: scanned=${dwResult.scanned} qualified=${dwResult.qualified} inserted=${dwResult.inserted} cursor=${dwResult.cursorBefore ?? 'null'}→${dwResult.cursorAfter ?? 'unchanged'} lag=${dwResult.cursorLagMinutes}m duration=${dwResult.durationMs}ms`,
        );
      }
    } catch (err) {
      console.error('[navigator] dark-web-reconcile escape:', err);
    }

    // ── 2c. DNS queue reaper (PR-BI, daily) ──
    // Sweeps stale rows whose underlying threat is no longer a
    // candidate (status flipped, deleted, etc). Runs once per day
    // gated on hour===0. Hour-only gate (no minute check) per
    // CLAUDE.md §6 cron-audit rule — Navigator fires every 5 min
    // and the reaper is idempotent under KV-throttle if multiple
    // ticks within hour 0 race. Bounded ~17K reads/run; comfortably
    // fits the 25s Navigator soft-cap.
    if (scheduledTime.getUTCHours() === 0) {
      try {
        reaperResult = await reapDnsQueue(env);
        if (!reaperResult.skipped) {
          console.log(
            `[navigator] dns-queue-reap: scanned=${reaperResult.scanned} candidates=${reaperResult.candidatesInThreats} stale_removed=${reaperResult.staleRemoved} exhausted_marked=${reaperResult.exhaustedMarked} softCap=${reaperResult.softCapHit ? 'YES' : 'no'} duration=${reaperResult.durationMs}ms`,
          );
        }
      } catch (err) {
        console.error('[navigator] dns-queue-reap escape:', err);
      }
    }

    // ── 2d. nrd_domains retention (daily, 30d hot, matched rows kept, clamped matcher holds) ──
    // Hour-only gate (CLAUDE.md §6 cron-audit rule — no minute check).
    // Inside hour 0 it runs once per UTC day; a run that hit its soft cap
    // (more_remaining) or errored is continued on the next hour-0 tick.
    // The KV last-result read happens only inside hour 0 (≤12 reads/day).
    // Its soft cap is min(own cap, Navigator's remaining budget); skipped
    // when Navigator has no budget left — a later hour-0 tick picks it up
    // (the gate re-opens because no stamp was written today). Never throws.
    if (scheduledTime.getUTCHours() === 0 && !isOverCap()) {
      try {
        let last: NrdRetentionResult | null = null;
        try {
          last = parseNrdRetentionLastResult(await env.CACHE.get(NRD_RETENTION_LAST_RESULT_KEY));
        } catch {
          last = null;
        }
        // Respect Navigator's remaining budget, not just the purge's own cap.
        const softCapMs = Math.min(
          NRD_RETENTION_SOFT_CAP_MS,
          NAVIGATOR_SOFT_CAP_MS - (Date.now() - start),
        );
        if (softCapMs > 0 && shouldRunNrdRetention(scheduledTime, last)) {
          nrdRetentionResult = await purgeNrdDomains(env, { softCapMs });
        }
      } catch (err) {
        console.error('[navigator] nrd-retention escape:', err);
      }
    }

    // ── 2e. brand_scans + auto-report retention (free-scan results, 90 days) ──
    // Hour-only gate (CLAUDE.md §6 cron-audit rule). Runs on every hour-0
    // tick: when nothing is due it is two indexed reads (one per table —
    // brand_scans, then auto-delivered qualified_reports), and a backlog over
    // one run's batch cap drains on the next tick. Never throws.
    if (scheduledTime.getUTCHours() === 0 && !isOverCap()) {
      brandScanPurgeResult = await purgeExpiredBrandScans(env, {
        softCapMs: Math.max(0, NAVIGATOR_SOFT_CAP_MS - (Date.now() - start)),
      });
    }

    // ── 2e2. email_routing_events retention (cf_email_routing feed, 90 days) ──
    // Hour-only gate (cron-audit rule). One indexed read on
    // idx_email_routing_events_event_at when nothing is due; bounded batched
    // DELETEs otherwise, a backlog continues next hour-0 tick. Never throws.
    if (scheduledTime.getUTCHours() === 0 && !isOverCap()) {
      emailRoutingPurgeResult = await purgeExpiredEmailRoutingEvents(env, {
        softCapMs: Math.max(0, NAVIGATOR_SOFT_CAP_MS - (Date.now() - start)),
      });
    }

    // ── 2f. contact_rate expiry (public contact-form counters) ──
    // Hour-only gate (cron-audit rule). Keys are window-scoped, so expired
    // rows are dead weight; one indexed read when nothing is due, at most
    // CONTACT_RATE_PURGE_MAX_BATCHES bounded DELETEs otherwise. Never throws.
    if (scheduledTime.getUTCHours() === 0 && !isOverCap()) {
      contactRatePurgeResult = await purgeExpiredContactRate(env);
    }

    // ── 2f2. clone_beacon_hits expiry (clone beacon daily counters, 180 days) ──
    // Hour-only gate (cron-audit rule), skipped over the soft cap like its
    // neighbours. One indexed seek on idx_clone_beacon_hits_day when nothing
    // is due, at most CLONE_BEACON_HITS_PURGE_MAX_BATCHES bounded DELETEs on
    // the primary otherwise; a backlog continues next hour-0 tick. Never throws.
    if (scheduledTime.getUTCHours() === 0 && !isOverCap()) {
      cloneBeaconHitsPurgeResult = await runCloneBeaconHitsRetention(store(env, 'core'), scheduledTime.toISOString());
    }

    // ── 2f3. clone beacon sweeps (lib/clone-beacon-sweeps.ts) ──
    // Hour-only gates (cron-audit rule), so each sweep runs on EVERY */5 tick
    // of its hours: the overflow sweep on the 24 UTC hour-1 / hour-2 ticks a
    // day (finished days' reservoir samples → ≤ 5 target-only
    // captures per beacon-day, the cap diagnostic's sampled hosts, 14-day
    // retention), the re-check sweep on the 48 UTC hour-4 / 10 / 16 / 22
    // ticks a day (round-robin over beacons via a KV cursor, ≤ 5 beacons and ≤ 200 host
    // rows per beacon per tick; closed hosts with recent clone hits, oldest
    // first; ≤ 10 per beacon per day). Both retry failed overflow rescues (≤ 5
    // per tick, ≥ 6 h apart per slot). Both bounded per tick, on the primary, overload-only
    // retries, stop ≤ 8 s or at the soft cap, skipped over it. Never throw.
    {
      const hour = scheduledTime.getUTCHours();
      const sweepDeadline = () => Math.min(Date.now() + 8_000, start + NAVIGATOR_SOFT_CAP_MS);
      if (isCloneOverflowSweepHour(hour) && !isOverCap()) {
        cloneOverflowSweepResult = await runCloneOverflowSweep(env, getWriteDb(env, { bookmark: null }), scheduledTime, { deadline: sweepDeadline() });
      }
      if (isCloneRecheckSweepHour(hour) && !isOverCap()) {
        cloneRecheckSweepResult = await runCloneRecheckSweep(env, getWriteDb(env, { bookmark: null }), scheduledTime, { deadline: sweepDeadline() });
      }
    }

    // ── 2g. DMARC aggregate-report retention (reports/records/sources 180d,
    //        seen 63d, rate counters 2d) ──
    // Every tick, no time gate: it must keep pace with what the ingest caps
    // allow (lib/dmarc-retention.ts has the numbers). Four indexed seeks
    // that return nothing when nothing is due; bounded batches otherwise.
    // Never throws.
    if (!isOverCap()) {
      dmarcPurgeResult = await purgeExpiredDmarcData(env, {
        softCapMs: Math.max(0, NAVIGATOR_SOFT_CAP_MS - (Date.now() - start)),
      });
    }

    // ── 2h. DMARC source-rollup catch-up (every tick) ──
    // Stored reports whose rollup never landed (receiver's waitUntil killed,
    // KV degraded, D1 overload). One read of the partial
    // idx_dmarc_reports_rollup_pending — a no-op when nothing is pending —
    // and at most DMARC_ROLLUP_CATCHUP_LIMIT (3) rollups, no ipinfo.
    // Never throws.
    if (!isOverCap()) {
      dmarcRollupCatchUpResult = await runDmarcRollupCatchUp(env);
    }

    // ── 2i. Claim-time alert backfill drain (every tick) ──
    // Org claim / invite acceptance queue a brand in KV
    // (`alert_backfill:pending:<brandId>`, lib/alert-backfill.ts) instead of
    // running its ~700-row backfill inline. One KV list per tick when idle;
    // otherwise ONE brand per tick, ≤ ALERT_BACKFILL_DRAIN_MAX_CREATES
    // createAlert attempts and ≤ 10 s (clipped to the soft cap left); the key
    // stays until a run finishes. No time gate. Never throws.
    if (!isOverCap()) {
      alertBackfillDrainResult = await drainAlertBackfillQueue(env, {
        softCapMs: Math.max(0, NAVIGATOR_SOFT_CAP_MS - (Date.now() - start)),
      });
    }
  } catch (err) {
    status = 'failed';
    errorMessage = err instanceof Error ? err.message : String(err);
    console.error('[navigator] fatal error:', errorMessage);
  }

  // ── 3. Cube refresh ──
  // Rebuild current hour + previous hour for both cubes. Previous-hour rebuild
  // catches cartographer's retroactive lat/lng enrichment so cube aggregates
  // don't drift from raw threats. Hours further back are left alone — the
  // admin backfill endpoint handles historical rebuilds.
  //
  // cube-builder functions catch their own errors and return {error} results;
  // the outer try is purely defensive. A cube failure never fails Navigator
  // overall — it just downgrades status from 'success' to 'partial'.
  const cubeResults: {
    currentHour: { geo: CubeBuildResult | null; provider: CubeBuildResult | null; brand: CubeBuildResult | null; status: CubeBuildResult | null; arcs: CubeBuildResult | null };
    prevHour: { geo: CubeBuildResult | null; provider: CubeBuildResult | null; brand: CubeBuildResult | null; status: CubeBuildResult | null; arcs: CubeBuildResult | null };
    totalRows: number;
    totalMs: number;
    errors: string[];
    prevHourSkipped: boolean;
  } = {
    currentHour: { geo: null, provider: null, brand: null, status: null, arcs: null },
    prevHour: { geo: null, provider: null, brand: null, status: null, arcs: null },
    totalRows: 0,
    totalMs: 0,
    errors: [],
    prevHourSkipped: false,
  };

  if (status !== 'failed') {
    try {
      if (!isOverCap()) {
        const currentHourBucket = formatHourBucketUTC(scheduledTime);
        const prevHourBucket = formatHourBucketUTC(new Date(scheduledTime.getTime() - 60 * 60 * 1000));

        // Current hour — geo
        if (!isOverCap()) {
          const r = await buildGeoCubeForHour(env, currentHourBucket);
          cubeResults.currentHour.geo = r;
          cubeResults.totalMs += r.durationMs;
          if (r.error) cubeResults.errors.push(`geo ${currentHourBucket}: ${r.error}`);
          else cubeResults.totalRows += r.rowsWritten;
        }
        // Current hour — provider
        if (!isOverCap()) {
          const r = await buildProviderCubeForHour(env, currentHourBucket);
          cubeResults.currentHour.provider = r;
          cubeResults.totalMs += r.durationMs;
          if (r.error) cubeResults.errors.push(`provider ${currentHourBucket}: ${r.error}`);
          else cubeResults.totalRows += r.rowsWritten;
        }
        // Current hour — brand
        if (!isOverCap()) {
          const r = await buildBrandCubeForHour(env, currentHourBucket);
          cubeResults.currentHour.brand = r;
          cubeResults.totalMs += r.durationMs;
          if (r.error) cubeResults.errors.push(`brand ${currentHourBucket}: ${r.error}`);
          else cubeResults.totalRows += r.rowsWritten;
        }
        // Current hour — status
        if (!isOverCap()) {
          const r = await buildStatusCubeForHour(env, currentHourBucket);
          cubeResults.currentHour.status = r;
          cubeResults.totalMs += r.durationMs;
          if (r.error) cubeResults.errors.push(`status ${currentHourBucket}: ${r.error}`);
          else cubeResults.totalRows += r.rowsWritten;
        }
        // Current hour — arcs (PR-Z)
        if (!isOverCap()) {
          const r = await buildArcsCubeForHour(env, currentHourBucket);
          cubeResults.currentHour.arcs = r;
          cubeResults.totalMs += r.durationMs;
          if (r.error) cubeResults.errors.push(`arcs ${currentHourBucket}: ${r.error}`);
          else cubeResults.totalRows += r.rowsWritten;
        }
        // Previous-hour rebuilds — gated by a stale-check watermark.
        //
        // Pre-2026-05-20 the prev-hour block fired on every 5-min tick
        // (12 rebuilds/hour × 5 cubes = the dominant cube-write driver
        // in the diagnostics top-write attribution). But once an hour
        // ticks over, the prev hour's threats are mostly stable —
        // feeds occasionally backfill late within the first few minutes,
        // but the per-tick rebuild after that produces zero new data.
        //
        // Strategy: take a cheap "shape" probe of the prev hour's
        // threats (MAX created_at + COUNT). Compare against the
        // watermark stored in KV after the LAST successful rebuild.
        // If unchanged, skip all 5 prev-hour cubes for this tick.
        //
        // Status transitions (active → remediated) on past hours are
        // NOT detected by this watermark — they're handled by the
        // 6-hourly cube-healer's full 30-day rebuild, same as before.
        // The 5-min cadence was never the right place to chase those.
        const prevHourWatermarkKey = `cube:built:prev_hour:${prevHourBucket}`;
        let prevHourWatermark: string | null = null;
        let shouldRebuildPrev = true;
        try {
          prevHourWatermark = await getCubeSourceWatermark(env, prevHourBucket);
          const lastBuilt = await env.CACHE.get(prevHourWatermarkKey);
          if (lastBuilt === prevHourWatermark) {
            shouldRebuildPrev = false;
            cubeResults.prevHourSkipped = true;
          }
        } catch (e) {
          // Watermark probe failed → fall through to rebuild. The
          // existing behavior is the safe default; we only skip on
          // confirmed-stable.
          cubeResults.errors.push(`prev_hour_watermark: ${e instanceof Error ? e.message : String(e)}`);
        }

        if (shouldRebuildPrev) {
          // Previous hour — geo
          if (!isOverCap()) {
            const r = await buildGeoCubeForHour(env, prevHourBucket);
            cubeResults.prevHour.geo = r;
            cubeResults.totalMs += r.durationMs;
            if (r.error) cubeResults.errors.push(`geo ${prevHourBucket}: ${r.error}`);
            else cubeResults.totalRows += r.rowsWritten;
          }
          // Previous hour — provider
          if (!isOverCap()) {
            const r = await buildProviderCubeForHour(env, prevHourBucket);
            cubeResults.prevHour.provider = r;
            cubeResults.totalMs += r.durationMs;
            if (r.error) cubeResults.errors.push(`provider ${prevHourBucket}: ${r.error}`);
            else cubeResults.totalRows += r.rowsWritten;
          }
          // Previous hour — brand
          if (!isOverCap()) {
            const r = await buildBrandCubeForHour(env, prevHourBucket);
            cubeResults.prevHour.brand = r;
            cubeResults.totalMs += r.durationMs;
            if (r.error) cubeResults.errors.push(`brand ${prevHourBucket}: ${r.error}`);
            else cubeResults.totalRows += r.rowsWritten;
          }
          // Previous hour — status
          if (!isOverCap()) {
            const r = await buildStatusCubeForHour(env, prevHourBucket);
            cubeResults.prevHour.status = r;
            cubeResults.totalMs += r.durationMs;
            if (r.error) cubeResults.errors.push(`status ${prevHourBucket}: ${r.error}`);
            else cubeResults.totalRows += r.rowsWritten;
          }
          // Previous hour — arcs (PR-Z)
          if (!isOverCap()) {
            const r = await buildArcsCubeForHour(env, prevHourBucket);
            cubeResults.prevHour.arcs = r;
            cubeResults.totalMs += r.durationMs;
            if (r.error) cubeResults.errors.push(`arcs ${prevHourBucket}: ${r.error}`);
            else cubeResults.totalRows += r.rowsWritten;
          }

          // Store watermark only AFTER a fully-clean rebuild — any
          // per-cube error means the next tick should retry rather
          // than trust the watermark. 2h TTL is plenty: the cube-
          // healer's 6h pass would rewrite the cube anyway, but a
          // KV miss before then just causes one extra rebuild,
          // which is the pre-fix behavior so a safe degradation.
          const noPrevHourErrors = cubeResults.errors.every(e => !e.includes(prevHourBucket));
          if (noPrevHourErrors && prevHourWatermark !== null) {
            try {
              await env.CACHE.put(prevHourWatermarkKey, prevHourWatermark, { expirationTtl: 7200 });
            } catch (e) {
              // Non-fatal — next tick will see the cache miss and rebuild.
              console.warn('[navigator] prev_hour watermark cache write failed:', e);
            }
          }
        }
      } else {
        cubeResults.errors.push('skipped: over soft cap from DNS phase');
      }
    } catch (e) {
      // Defensive: cube-builder functions shouldn't throw, but if they do,
      // log and continue — cube failures never fail Navigator overall.
      cubeResults.errors.push(`fatal: ${e instanceof Error ? e.message : String(e)}`);
    }

    // Cube errors downgrade to 'partial' but never to 'failed'.
    if (cubeResults.errors.length > 0 && status === 'success') {
      status = 'partial';
    }
  }

  // ── 4. Cache pre-warming ──
  // Call handler functions with synthetic requests to populate KV caches.
  // While the D1 read budget is under its soft-cap, each request is passed
  // through markCacheRefresh() (lib/cache-refresh.ts — an in-process WeakSet
  // marker no HTTP caller can set). Handlers that honour it (the Observatory
  // ones) treat the warm as refresh-ahead: they recompute and rewrite the key
  // once its AGE reaches ttl − min(1800s, ttl/2) − min(60s, ttl/8)
  // (refreshAfterSeconds: margin + jitter skew) instead of returning the
  // cached copy, so a key
  // the landing page reads never lapses between warms. Over the soft-cap the
  // warm is NOT marked: every handler falls back to fill-on-miss and no warm
  // forces a recompute. Handlers that don't honour the marker are always
  // fill-on-miss.
  //
  // Tiered by scheduled minute. Navigator fires every 5 min, but only the
  // Observatory 7d hot path needs that cadence — it's what the landing
  // page renders. Alternate-period toggles, dashboard, and deep-nav
  // modules are kept warm on slower cadences so Navigator doesn't
  // recompute the same page-load queries 288 times a day just because
  // someone *might* visit.
  //
  //   Phase A   — every 10 min at :x0 (Observatory 7d + side-panel live/operations)
  //   Phase A2  — every 15 min at :00/:15/:30/:45 (Observatory 24h/30d alt
  //               periods + 7d heatmap)
  //   Phase B   — every 15 min at :05/:20/:35/:50, SEQUENTIAL (Dashboard +
  //               agents + operations + feeds + Home inflow 24h/7d + critical
  //               banner), bounded by NAVIGATOR_PHASE_B_BUDGET_MS (45s) + a
  //               per-call timeout
  //   Phase C   — every 30 min at :10/:40 (Top Targeted Brands + Threat Actors)
  //   Phase D   — every 30 min at :25/:55, SEQUENTIAL (brand stats, movers,
  //               the four Explore → Brands catalog aggregates), bounded by
  //               NAVIGATOR_SEQUENTIAL_BUDGET_MS (20s) + a per-call timeout
  // No tick runs more than one of A2/B/C/D; Phase A (and page_capture's
  // 10-minute tick) still share :10/:20/:40/:50 with C or B — see
  // navigatorWarmPhases for what the grid does and doesn't isolate.
  //
  // The exact targets (and the consumer each serves) are the module-level
  // NAVIGATOR_WARM_TARGETS table — 31 warms across the five phases; the
  // minute gates are navigatorWarmPhases().
  //
  // Warm CALLS over a 30-day month if Navigator runs clean (*/5 cron =
  // 8,640 ticks; the minute gates below pick the subset each phase runs on):
  //   A:  6 warms × 4,320 ticks (minute % 10) = 25,920
  //   A2: 7 warms × 2,880 ticks (minute % 15) = 20,160
  //   B:  9 warms × 2,880 ticks (minute % 15 === 5) = 25,920 (upper bound —
  //       the phase budget can skip the tail of a tick)
  //   C:  3 warms × 1,440 ticks (minute % 30 === 10) =  4,320
  //   D:  6 warms × 1,440 ticks (minute % 30 === 25) = 8,640 (upper bound —
  //       the phase budget can skip the tail of a tick)
  // A warm call is not a D1 recompute. A refresh-marked Observatory warm
  // recomputes only once the key's age ≥ refreshAfterSeconds(ttl):
  //   - nodes/stats 7d (1800s TTL, Phase A every 600s): threshold 840s —
  //     hit at age 600s, recompute at age 1200s → every OTHER warm (3/h per
  //     key), never lapses;
  //   - arcs 7d (7200s TTL): recompute once age ≥ 5340s (~1 in 9 warms);
  //   - live (60s TTL): always expired by the next warm → recompute (cheap,
  //     LIMIT 8 on an index);
  //   - events 1h (600s TTL, cachedValue — not refresh-aware): the TTL equals the
  //     Phase A interval, so each warm lands as the previous entry expires and
  //     recomputes once (~2 cube-hours + bounded index ranges,
  //     handlers/observatoryEvents.ts) while clients read KV in between. The
  //     key carries no `limit` (entries hold 100 items, sliced per request);
  //   - A2 nodes/stats 24h + heatmap 7d (1800s TTL, every 900s):
  //     threshold 840s, so every A2 warm (age ≈900s) recomputes (4/h per
  //     key) even when tick jitter reads the age back as 899.x s — without
  //     the 60s skew such a warm landed exactly ON the old 900s threshold,
  //     counted as a hit, and the key lapsed before the next warm;
  //   - A2 arcs 24h (7200s TTL): recompute at age 6300s (~14/day);
  //   - A2 nodes/arcs/stats 30d (14400s TTL — observatoryTtl, 4h for
  //     30d/90d): threshold 12540s, recompute at age 12600s (one per 3.5h,
  //     ~7/day per key, was 96/day for nodes/stats), with one spare A2 slot
  //     (13500s) before the key could lapse.
  //   - B admin dashboard / inflow / critical banner (cachedValue
  //     staleWhileRevalidate, 1200s servable): threshold 540s, so every B
  //     warm (age ≈900s; sequential B shifts a target by its position in the
  //     walk, ≤ the 45s budget, so the age stays well inside 540s..1200s)
  //     recomputes (4/h per key; the admin dashboard's
  //     super_admin compute also writes the plain-admin key). Live reads
  //     accept 75s / 300s / 60s old entries and have the refill-lock holder
  //     refresh older ones in the background — the same compute rate the
  //     old short TTLs had, minus the cold first paint;
  //   - D brand stats / movers (3600s): threshold 1740s, every D warm (age
  //     ≈1800s) recomputes (2/h per key); pressure (10800s, 2026-11-23):
  //     threshold 8940s → every 5th warm (~2.5h); composition / posture and
  //     the email-security rollup (21600s, 2026-11-23): threshold 19740s →
  //     every 11th warm (~5.5h).
  //     Navigator starts one target at a time and ends the phase on the first
  //     per-call timeout, so it never starts a scan beside another (an
  //     abandoned scan may finish on its own). The start target rotates
  //     each tick, so these cadences assume a target isn't budget-skipped.
  //     Phase B works the same way (own 45s budget, 15-min rotation slot),
  //     except its four refresh-ahead keys are walked first in alternating
  //     order (sequentialWarmOrder), so one hanging target can't make the
  //     same one miss two consecutive warms.
  // The operations list warms are plain fill-on-miss (1800s TTL).
  // The operations-stats / feeds-aggregate keys (900s TTL, fill-on-miss) are
  // warmed once per 900s, so a warm usually finds them just expired either
  // way; sequential B does not change that.
  // Over the D1 soft-cap, A2/B/C/D drop out entirely and Phase A runs
  // unmarked (fill-on-miss), so no warm forces a recompute.
  const phases = navigatorWarmPhases(scheduledTime.getUTCMinutes());

  // ── D1 read-budget soft-cap ──────────────────────────────────────
  // If we're already over 95% of the daily ceiling, skip Phase A2/B/C/D.
  // Phase A still runs because it's the user-facing landing page, but as
  // fill-on-miss only (no refresh-ahead recompute — see warmRequest); the
  // optional warms (alt periods, heatmap, deep-nav modules) get dropped first.
  // Hourly-cached, so this costs at most one CF GraphQL call/hour.
  const budgetState = await getBudgetState(env);
  const skipNonEssential = shouldSkipNonEssentialWarms(budgetState);
  if (skipNonEssential) {
    console.warn(
      `[navigator] D1 budget over SKIP threshold — read=${budgetState!.rowsRead24h.toLocaleString()} ` +
      `daily=${DAILY_BUDGET.toLocaleString()} pct=${((budgetState!.rowsRead24h / DAILY_BUDGET) * 100).toFixed(1)}% — ` +
      `skipping Phase A2/B/C/D this tick`,
    );
    // Diagnostics signal — bump the 24h skip counter + last_skip_at
    // so platform-diagnostics can prove the soft-cap is actually
    // firing (not just configured).
    await recordNavigatorSkip(env);
  } else if (budgetState && budgetState.rowsRead24h >= WARN_THRESHOLD) {
    console.warn(
      `[navigator] D1 budget in WARN zone — read=${budgetState.rowsRead24h.toLocaleString()} ` +
      `daily=${DAILY_BUDGET.toLocaleString()} pct=${((budgetState.rowsRead24h / DAILY_BUDGET) * 100).toFixed(1)}%`,
    );
  }

  let cacheWarmed = 0;
  if (!isOverCap() && status !== 'failed') {
    const warmStart = Date.now();
    let cacheWarmFailed = 0;
    let cacheWarmSkipped = 0;
    // One phase's targets: in parallel, or one at a time under the phase's
    // own limits for the NAVIGATOR_SEQUENTIAL_PHASE_LIMITS phases (B, D).
    const warmPhase = async (phase: NavigatorWarmPhase): Promise<number> => {
      const targets = NAVIGATOR_WARM_TARGETS.filter(t => t.phase === phase);
      // Own D1-meter row per TARGET (navigatorWarmMeterLabel,
      // `agent:navigator:warm_<phase>:<slug>`): the warms' page-load
      // recomputes are split out of `agent:navigator`, and a spike hour names
      // the endpoint, not just the phase. Layers are exclusive — nothing is
      // counted twice. With _ctx, reads an abandoned (timed-out) sequential
      // call issues after its phase returns land in that target's `:bg` row
      // instead of being lost.
      const { ok, failed, skipped } = await runMeteredWarmPhase(
        env,
        phase,
        targets,
        skipNonEssential,
        navigatorPhaseWalk(phase, scheduledTime.getTime(), targets),
        _ctx,
      );
      cacheWarmFailed += failed;
      cacheWarmSkipped += skipped.length;
      return ok;
    };
    try {
      // Phase A: Observatory landing (highest impact — 10-15s cold load).
      // Throttled to every 10 min — nodes/stats cache for 30 min and are
      // refreshed ahead of expiry, so the landing page hits warm cache on
      // every visit. Over the D1 soft-cap it still runs, but fill-on-miss
      // only (warmRequest leaves the request unmarked).
      if (phases.A) {
        cacheWarmed += await warmPhase('A');
      }

      // Phase A2: Observatory alternate periods (24h/30d) — every 15 min
      if (phases.A2 && !isOverCap() && !skipNonEssential) {
        cacheWarmed += await warmPhase('A2');
      }

      // Phase B: Dashboard + agents + operations — every 15 min at
      // :05/:20/:35/:50, one target at a time under NAVIGATOR_PHASE_B_BUDGET_MS
      // (refresh-ahead keys first in alternating order, then the rest
      // rotating; first timeout ends the phase).
      // Includes the Tier 2a admin dashboard snapshot (P7): servable 1200s
      // (cachedValue staleWhileRevalidate) so the 15-min warm covers the gap;
      // live reads keep the 75s freshness via a background refresh.
      if (phases.B && !isOverCap() && !skipNonEssential) {
        cacheWarmed += await warmPhase('B');
      }

      // Phase C: Top Targeted Brands, Threat Actors — every 30 min at :10/:40
      // (Breaches / ATO / Email-auth / Cloud-incidents pre-warm dropped
      // in WS-B cull — those endpoints had no producers and warming the
      // empty cache was burning ~4 D1 reads per Navigator tick.)
      if (phases.C && !isOverCap() && !skipNonEssential) {
        cacheWarmed += await warmPhase('C');
      }

      // Phase D: brand catalog aggregates — every 30 min at :25/:55, one
      // target at a time (heavy catalog scans), rotating start target, under
      // NAVIGATOR_SEQUENTIAL_BUDGET_MS with a per-call timeout; the first
      // timeout ends the phase so no new scan starts beside an abandoned
      // one. Like A2/B/C it is dropped entirely over the D1 read-budget
      // soft-cap.
      if (phases.D && !isOverCap() && !skipNonEssential) {
        cacheWarmed += await warmPhase('D');
      }

      console.log(`[navigator] cache-warm: ${cacheWarmed} endpoints warmed, ${cacheWarmFailed} failed, ${cacheWarmSkipped} skipped (phase budget) in ${Date.now() - warmStart}ms (A=${phases.A} A2=${phases.A2} B=${phases.B} C=${phases.C} D=${phases.D})`);
    } catch (e) {
      console.error('[navigator] cache-warm error:', e instanceof Error ? e.message : String(e));
    }
  }

  // ── 4b. Threats-side DNS candidate count (daily, 03:45 UTC tick) ──
  // The full-table COUNT(DISTINCT malicious_domain) behind FC's
  // platform_dns_queue_drift / diagnostics dns_queue_parity
  // (lib/dns-drainable.ts). It reads 1.5–2.7M rows, so it runs here — in
  // Navigator's own invocation, as a waitUntil tail after every other
  // stage — instead of inside the hourly orchestrator tick whose FC run
  // used to carry it (2026-11-07: those ticks were killed before feed
  // ingestion). Gated to the single 03:45 UTC tick (hour + minute of
  // scheduledTime, like navigatorWarmPhases): off page_capture's */10
  // grid and on an A2-only warm tick. Until 2026-12-08 it was hour-only,
  // so it started at 03:00 beside warm A+A2 and page_capture, which then
  // failed "D1 DB is overloaded". A KV claim stops a re-delivered tick
  // from scanning twice, an entry < 1h old skips, and it is skipped while
  // the D1 read budget is over its soft-cap (FC then simply has no fresh
  // count — drift goes unevaluated, never false-alerts). Never throws.
  if (isDnsDrainableRecountTick(scheduledTime.getTime())) {
    _ctx.waitUntil(
      runDnsDrainableRecount({
        env,
        nowMs: scheduledTime.getTime(),
        overBudget: skipNonEssential,
        recount: () => countDnsCandidatesInThreats(env.DB),
      }).then((r) => {
        if (r.ran) {
          console.log(`[navigator] dns-drainable recount: drainable=${r.drainable} duration=${r.durationMs}ms`);
        } else if (r.reason === 'error' || r.reason === 'over_budget') {
          console.warn(`[navigator] dns-drainable recount skipped: ${r.reason}${r.error ? ` (${r.error})` : ''}`);
        }
      }),
    );
  }

  // ── 4b-2. Diagnostics `velocity` block (05:45/09:45/17:45/21:45 UTC) ──
  // The (weaponization_flag, has_reg) distribution over every threats row
  // (lib/velocity-diag.ts), as a RESUMABLE walk: each allowed tick advances a
  // KV-persisted rowid cursor for ≤ 60 s (100K-rowid chunks, 2 s apart, an
  // overloaded chunk retried in place after 10.5 s), and the block is stored
  // only when the walk reaches the end (~2 ticks). Gated on hour AND minute of
  // scheduledTime (like the 03:45 dns-drainable recount): :45 is an A2-only
  // warm tick, off page_capture's 10-minute grid and clear of the :07-:19
  // orchestrator / enricher / cartographer / greynoise window; hours
  // 5/9/17/21 are hour % 4 = 1 (no NEXUS) and not cube_healer's. Until 2026-12-09 it was an
  // hour-only gate (the :00 tick beside page_capture and warm A+A2) running an
  // all-or-nothing walk that never stored a block. KV claim per tick, skipped
  // over the D1 read-budget soft-cap. waitUntil tail; never throws.
  if (isVelocityDiagTick(scheduledTime.getTime())) {
    _ctx.waitUntil(
      runVelocityDiagRecount({ env, nowMs: scheduledTime.getTime(), overBudget: skipNonEssential }).then((r) => {
        if (r.ran && r.completed) {
          console.log(`[navigator] velocity-diag walk complete: total=${r.total} chunks=${r.chunks} ticks=${r.ticks}`);
        } else if (r.ran) {
          console.log(`[navigator] velocity-diag walk advanced: cursor=${r.cursor}/${r.hi} chunks=${r.chunksThisTick} stop=${r.stop}`);
        } else if (r.reason === 'error' || r.reason === 'over_budget') {
          console.warn(`[navigator] velocity-diag recount skipped: ${r.reason}${r.error ? ` (${r.error})` : ''}`);
        }
      }),
    );
  }

  // ── 4c. Daily database inventory + size samples (UTC hour 4) ──
  // Per registry store: table list + bounded row estimates, dbstat bytes
  // where allowed, one size sample (lib/db-inventory.ts → KV, read by the
  // Databases page). Hour-only gate (cron-audit rule, no minute check), KV
  // day stamp + claim so it runs once, skipped over the D1 read-budget
  // soft-cap. Own agent_runs ('db_inventory') + telemetry agent_events.
  // waitUntil tail; never throws.
  if (isDbInventoryHour(scheduledTime.getTime())) {
    _ctx.waitUntil(
      runDbInventory({ env, nowMs: scheduledTime.getTime(), overBudget: skipNonEssential }).then((r) => {
        if (r.ran) {
          console.log(`[navigator] db-inventory: status=${r.status} stores=${r.stores.join(',')} failed=${r.failed.join(',')}`);
        } else if (r.reason === 'error' || r.reason === 'over_budget') {
          console.warn(`[navigator] db-inventory skipped: ${r.reason}${r.error ? ` (${r.error})` : ''}`);
        }
      }),
    );
  }

  // ── 5. Build result struct ──
  // The standard runner (executeAgent) writes the agent_runs row from
  // navigatorAgent.execute()'s AgentResult. Per-stage failures travel
  // back as agent_outputs diagnostics via the wrapper below.
  const durationMs = Date.now() - start;
  const errorParts: string[] = [];
  if (errorMessage) errorParts.push(`dns: ${errorMessage}`);
  if (cubeResults.errors.length > 0) {
    errorParts.push(`cube: ${cubeResults.errors.join('; ')}`);
  }
  const finalErrorMessage = errorParts.length > 0 ? errorParts.join(' | ') : null;

  console.log(
    `[navigator] done status=${status} events_drained=${eventsDrained} processed=${dnsResult.processed} resolved=${dnsResult.resolved} enriched=${dnsResult.enriched} cube_rows=${cubeResults.totalRows} cube_ms=${cubeResults.totalMs} cube_errors=${cubeResults.errors.length} cache_warmed=${cacheWarmed} d1_skip=${skipNonEssential} d1_read24h=${budgetState?.rowsRead24h ?? 'unknown'} softCapHit=${dnsResult.softCapHit} duration=${durationMs}ms`,
  );

  return {
    status,
    eventsDrained,
    itemsEnriched: dnsResult.enriched,
    errorMessage: finalErrorMessage,
    cubeRows: cubeResults.totalRows,
    cubeErrors: cubeResults.errors,
    dnsResult,
    reconcileResult,
    reaperResult,
    nrdRetentionResult,
    brandScanPurgeResult,
    emailRoutingPurgeResult,
    contactRatePurgeResult,
    cloneBeaconHitsPurgeResult,
    cloneOverflowSweepResult,
    cloneRecheckSweepResult,
    dmarcRollupCatchUpResult,
    dmarcPurgeResult,
    alertBackfillDrainResult,
  };
}

// ─── AgentModule wrapper ─────────────────────────────────────────
//
// Phase 2.4 of the agent audit: navigator was a hidden agent — its
// own dedicated cron, its own raw INSERT into agent_runs, no
// AgentModule. Now wraps the impl in the standard runner pattern
// per AGENT_STANDARD §3-4.
//
// The dedicated `*/5 * * * *` cron entry is unchanged. The orchestrator
// dispatches via executeAgent() instead of calling runNavigator()
// directly, so the agent_runs lifecycle, FC stall recovery, and
// circuit breaker all work uniformly.

export const navigatorAgent: AgentModule = {
  name: 'navigator',
  displayName: 'Navigator',
  description: 'DNS resolution — independent 5-min cron',
  color: '#38BDF8',
  trigger: 'scheduled',
  requiresApproval: false,
  // Navigator runs every 5 min — a 30-min threshold tolerates ~6
  // missed ticks before FC flags it stalled. Cost guard exempt:
  // Navigator does DNS / KV / cube work, no AI calls.
  stallThresholdMinutes: 30,
  parallelMax: 1,
  costGuard: 'exempt',
  // No AI calls — DNS / KV / cube only. Cap=0 surfaces regressions.
  budget: { monthlyTokenCap: 0 },
  // Direct SQL surface is one UPDATE on agent_events; the cube + DNS
  // work goes through lib/cube-builder + lib/dns-resolver helpers.
  reads: [],
  writes: [
    { kind: 'd1_table', name: 'agent_events' },
    // PR-2 reconciler — INSERT/UPDATE/DELETE on the dns_queue side
    // DB. Declared so the architect resource-drift check sees it.
    { kind: 'd1_table', name: 'dns_queue' },
  ],
  outputs: [],
  status: 'active',
  category: 'intelligence',
  pipelinePosition: 2,

  async execute(ctx: AgentContext): Promise<AgentResult> {
    // The orchestrator passes scheduledTime via input so per-tick
    // hour-bucket math survives cron jitter (CLAUDE.md cron-audit
    // rule — never derive from `new Date()`).
    const inputScheduledTime = ctx.input.scheduledTime;
    const scheduledTime =
      typeof inputScheduledTime === 'string'
        ? new Date(inputScheduledTime)
        : inputScheduledTime instanceof Date
          ? inputScheduledTime
          : new Date();

    // ExecutionContext is threaded through ctx.input._executionCtx
    // (matches flightControlAgent's pattern). Falls back to a no-op
    // for non-cron call sites — the impl only uses it for waitUntil
    // best-effort tasks.
    const execCtx = (ctx.input._executionCtx as ExecutionContext | undefined)
      ?? ({ waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext);

    const result = await runNavigatorImpl(ctx.env, execCtx, scheduledTime);

    // Surface partial-stage failures as severity='high' diagnostic
    // agent_outputs so operators see them in the Agents UI even
    // though agent_runs.status will land as 'success' (limitation
    // documented in Phase 2.3 / cube_healer migration; lifted in
    // Phase 4 when AgentResult gains a `partial: boolean` field).
    const agentOutputs: AgentOutputEntry[] = [];

    // Platform milestones (best-effort — never blocks the agent return).
    // Cheap: one cached aggregate per metric + a SELECT on the milestone
    // table, all indexed. Fires the celebration banner via the public
    // endpoint /api/v1/public/milestones/latest when any registered metric
    // (threats, lifetime ingest, brands, clusters, providers, campaigns)
    // crosses a new threshold.
    let milestoneResults: MilestoneCheckResult[] = [];
    try {
      milestoneResults = await checkAllMilestones(ctx.env, ctx.runId);
    } catch (err) {
      console.error('[navigator] milestone check failed:', err);
    }
    const milestonesFired = milestoneResults.flatMap((r) =>
      r.fired.map((v) => `${r.metric}=${v}`),
    );
    if (milestonesFired.length > 0) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `milestone(s) crossed: ${milestonesFired.join(', ')}`,
        severity: 'info',
        details: Object.fromEntries(
          milestoneResults.flatMap((r) => [
            [`${r.metric}_current`, r.current],
            [`${r.metric}_fired`, r.fired],
          ]),
        ),
      });
    }
    if (result.errorMessage) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `Navigator partial failure: ${result.errorMessage}`,
        severity: 'high',
        details: {
          eventsDrained: result.eventsDrained,
          itemsEnriched: result.itemsEnriched,
          cubeRows: result.cubeRows,
          cubeErrors: result.cubeErrors,
        },
      });
    }

    // Always emit a DNS-throughput diagnostic so per-tick numbers
    // are queryable after the fact. Prior to this we only had
    // ephemeral console logs and `agent_runs.records_processed`,
    // which only counts enriched + events_drained — invisible to
    // the resolution and stamping work that dominates a normal
    // tick. Diagnostic queries (`SELECT details FROM agent_outputs
    // WHERE agent_id='navigator' AND type='dns_throughput'`) can
    // now distinguish "SELECT empty" from "softCapHit early" from
    // "all transient" without re-deploying instrumentation.
    if (result.dnsResult) {
      const dr = result.dnsResult;
      const severity = dr.softCapHit ? 'medium' : 'info';
      agentOutputs.push({
        type: 'diagnostic',
        summary: `dns-backfill: source=${dr.readSource} processed=${dr.processed} resolved=${dr.resolved} dead=${dr.graduatedDead} enriched_rows=${dr.enriched} softCap=${dr.softCapHit ? 'YES' : 'no'} ${dr.durationMs}ms`,
        severity,
        details: {
          read_source: dr.readSource,
          processed: dr.processed,
          resolved: dr.resolved,
          graduated_dead: dr.graduatedDead,
          enriched_rows: dr.enriched,
          soft_cap_hit: dr.softCapHit,
          duration_ms: dr.durationMs,
        },
      });
    }

    // DNS-queue reconciler diagnostic (PR-BI cursor architecture).
    // `cursor_lag_minutes` is the key health signal: if it grows
    // unbounded, threats are being ingested faster than the
    // reconciler is enqueuing. Steady-state lag should hover near
    // 0-5 min. Batch failures medium-severity; high lag (>30 min,
    // ie 6+ stalled ticks) also medium.
    {
      const rr = result.reconcileResult;
      const errSuffix = rr.batchesFailed > 0
        ? ` batchFails=${rr.batchesFailed}/${rr.batchesAttempted} err="${(rr.lastError ?? '').slice(0, 120)}"`
        : '';
      agentOutputs.push({
        type: 'diagnostic',
        summary: rr.skipped
          ? `dns-queue-reconcile: SKIPPED (${rr.reason ?? 'unknown'})`
          : `dns-queue-reconcile: scanned=${rr.scanned} enqueued=${rr.enqueued} queue=${rr.queueSize} lag=${rr.cursorLagMinutes}m ${rr.durationMs}ms${errSuffix}`,
        severity: rr.skipped || rr.batchesFailed > 0 || rr.cursorStuck ? 'medium'
          : rr.cursorLagMinutes > 30 ? 'medium'
          : 'info',
        details: {
          skipped: rr.skipped,
          reason: rr.reason,
          scanned: rr.scanned,
          enqueued: rr.enqueued,
          cursor_before: rr.cursorBefore,
          cursor_after: rr.cursorAfter,
          cursor_lag_minutes: rr.cursorLagMinutes,
          // True when a full page made no keyset progress and the
          // reconciler self-healed by skipping ahead — read by Flight
          // Control's platform_dns_queue_stalled check.
          cursor_stuck: rr.cursorStuck,
          queue_size: rr.queueSize,
          duration_ms: rr.durationMs,
          batches_attempted: rr.batchesAttempted,
          batches_failed: rr.batchesFailed,
          last_error: rr.lastError,
        },
      });
    }

    // DNS-queue reaper diagnostic (PR-BI, hour===0 only).
    // `stale_removed` is the daily clean-up volume. Spikes can mean
    // a feed mass-deactivated threats; sustained low values are
    // normal steady-state. softCapHit means the queue is growing
    // faster than the reaper can sweep — escalate to medium.
    if (result.reaperResult) {
      const rp = result.reaperResult;
      const errSuffix = rp.batchesFailed > 0
        ? ` batchFails=${rp.batchesFailed}/${rp.batchesAttempted} err="${(rp.lastError ?? '').slice(0, 120)}"`
        : '';
      agentOutputs.push({
        type: 'diagnostic',
        summary: rp.skipped
          ? `dns-queue-reap: SKIPPED (${rp.reason ?? 'unknown'})`
          : `dns-queue-reap: scanned=${rp.scanned} candidates=${rp.candidatesInThreats} stale_removed=${rp.staleRemoved} softCap=${rp.softCapHit ? 'YES' : 'no'} ${rp.durationMs}ms${errSuffix}`,
        severity: rp.skipped || rp.batchesFailed > 0 || rp.softCapHit ? 'medium' : 'info',
        details: {
          skipped: rp.skipped,
          reason: rp.reason,
          scanned: rp.scanned,
          candidates_in_threats: rp.candidatesInThreats,
          stale_removed: rp.staleRemoved,
          delta: rp.delta,
          soft_cap_hit: rp.softCapHit,
          duration_ms: rp.durationMs,
          batches_attempted: rp.batchesAttempted,
          batches_failed: rp.batchesFailed,
          last_error: rp.lastError,
        },
      });
    }

    // nrd_domains retention diagnostic (hour-0 ticks where the gate opened).
    // held_by_matcher is informational: the purge waits on the phantom
    // matcher's nrd cursor by design. An error is medium.
    if (result.nrdRetentionResult) {
      const nr = result.nrdRetentionResult;
      const errSuffix = nr.error ? ` err="${nr.error.slice(0, 120)}"` : '';
      agentOutputs.push({
        type: 'diagnostic',
        summary: nr.skipped
          ? `nrd-retention: SKIPPED (${nr.skipped})${errSuffix}`
          : `nrd-retention: deleted=${nr.deleted} cutoff=${nr.cutoff ?? 'none'} held_by_matcher=${nr.held_by_matcher ? 'yes' : 'no'} more=${nr.more_remaining ? 'yes' : 'no'} ${nr.duration_ms}ms${errSuffix}`,
        severity: nr.error ? 'medium' : 'info',
        details: { ...nr },
      });
    }

    // brand_scans retention diagnostic — only when it did something or
    // failed, so the 12 empty hour-0 runs a day don't add noise.
    if (result.brandScanPurgeResult && (result.brandScanPurgeResult.deleted > 0 || result.brandScanPurgeResult.reports_deleted > 0 || result.brandScanPurgeResult.error)) {
      const bp = result.brandScanPurgeResult;
      agentOutputs.push({
        type: 'diagnostic',
        summary: `brand-scan-retention: deleted=${bp.deleted} reports=${bp.reports_deleted} batches=${bp.batches} more=${bp.more_remaining ? 'yes' : 'no'}${bp.error ? ` err="${bp.error.slice(0, 120)}"` : ''}`,
        severity: bp.error ? 'medium' : 'info',
        details: { ...bp },
      });
    }

    // email_routing_events retention — only when it deleted something or failed.
    if (result.emailRoutingPurgeResult && (result.emailRoutingPurgeResult.deleted > 0 || result.emailRoutingPurgeResult.error)) {
      const ep = result.emailRoutingPurgeResult;
      agentOutputs.push({
        type: 'diagnostic',
        summary: `email-routing-retention: deleted=${ep.deleted} batches=${ep.batches} more=${ep.more_remaining ? 'yes' : 'no'}${ep.error ? ` err="${ep.error.slice(0, 120)}"` : ''}`,
        severity: ep.error ? 'medium' : 'info',
        details: { ...ep },
      });
    }

    // contact_rate expiry — only when it deleted something or failed.
    if (result.contactRatePurgeResult && (result.contactRatePurgeResult.deleted > 0 || result.contactRatePurgeResult.error)) {
      const cp = result.contactRatePurgeResult;
      agentOutputs.push({
        type: 'diagnostic',
        summary: `contact-rate-expiry: deleted=${cp.deleted} batches=${cp.batches} more=${cp.more_remaining ? 'yes' : 'no'}${cp.error ? ` err="${cp.error.slice(0, 120)}"` : ''}`,
        severity: cp.error ? 'medium' : 'info',
        details: { ...cp },
      });
    }

    // clone_beacon_hits expiry — only when it deleted something or failed.
    if (result.cloneBeaconHitsPurgeResult && (result.cloneBeaconHitsPurgeResult.deleted > 0 || result.cloneBeaconHitsPurgeResult.error)) {
      const cb = result.cloneBeaconHitsPurgeResult;
      agentOutputs.push({
        type: 'diagnostic',
        summary: `clone-beacon-hits-expiry: deleted=${cb.deleted} batches=${cb.batches} more=${cb.more_remaining ? 'yes' : 'no'}${cb.error ? ` err="${cb.error.slice(0, 120)}"` : ''}`,
        severity: cb.error ? 'medium' : 'info',
        details: { ...cb },
      });
    }

    // Clone beacon sweeps — only when they did something or failed.
    const co = result.cloneOverflowSweepResult;
    if (co && (co.groups + co.purged > 0 || co.errors.length > 0)) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `clone-beacon-overflow-sweep: groups=${co.groups} queued=${co.queued} deduped=${co.deduped} not_selected=${co.not_selected} purged=${co.purged}${co.errors.length ? ` err="${co.errors[0]!.slice(0, 120)}"` : ''}`,
        severity: co.errors.length ? 'medium' : 'info',
        details: { ...co, errors: co.errors.slice(0, 10) },
      });
    }
    const cr = result.cloneRecheckSweepResult;
    if (cr && (cr.results.length > 0 || cr.rescue_retries > 0 || cr.errors.length > 0)) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `clone-beacon-recheck-sweep: beacons=${cr.beacons} at_cap=${cr.beacons_at_cap} rows=${cr.rows_read} candidates=${cr.candidates} queued=${cr.results.filter((r) => r.outcome === 'queued').length} deprioritized=${cr.deprioritized} rescue_retries=${cr.rescue_retries}${cr.errors.length ? ` err="${cr.errors[0]!.slice(0, 120)}"` : ''}`,
        severity: cr.errors.length || cr.results.some((r) => r.outcome === 'failed') ? 'medium' : 'info',
        details: {
          beacons: cr.beacons, beacons_at_cap: cr.beacons_at_cap, rows_read: cr.rows_read, candidates: cr.candidates,
          deprioritized: cr.deprioritized, not_due: cr.not_due, rescue_retries: cr.rescue_retries,
          results: cr.results.slice(0, 10), errors: cr.errors.slice(0, 10),
        },
      });
    }

    // DMARC retention / rollup catch-up — only when they did something or
    // failed, so empty ticks add no noise.
    const dp = result.dmarcPurgeResult;
    if (dp && (dp.records_deleted + dp.reports_deleted + dp.sources_deleted + dp.seen_deleted + dp.counters_deleted > 0 || dp.error)) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `dmarc-retention: records=${dp.records_deleted} reports=${dp.reports_deleted} sources=${dp.sources_deleted} seen=${dp.seen_deleted} counters=${dp.counters_deleted} statements=${dp.statements} more=${dp.more_remaining ? 'yes' : 'no'}${dp.error ? ` err="${dp.error.slice(0, 120)}"` : ''}`,
        severity: dp.error ? 'medium' : 'info',
        details: { ...dp },
      });
    }
    const dc = result.dmarcRollupCatchUpResult;
    if (dc && (dc.pending > 0 || dc.staleReset > 0 || dc.error)) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `dmarc-rollup-catchup: stale_reset=${dc.staleReset} pending=${dc.pending} rolled_up=${dc.rolledUp} abandoned=${dc.abandoned} failed=${dc.failed}${dc.error ? ` err="${dc.error.slice(0, 120)}"` : ''}`,
        severity: dc.error ? 'medium' : 'info',
        details: { ...dc },
      });
    }
    // Alert backfill drain: only when a brand was processed or it failed.
    const ab = result.alertBackfillDrainResult;
    if (ab && (ab.brand_id || ab.error)) {
      agentOutputs.push({
        type: 'diagnostic',
        summary: `alert-backfill-drain: brand=${ab.brand_id ?? '-'} created=${ab.created} errors=${ab.errors} incomplete=${ab.incomplete ? 'yes' : 'no'} removed=${ab.removed ? 'yes' : 'no'}${ab.error ? ` err="${ab.error.slice(0, 120)}"` : ''}`,
        severity: ab.error || ab.errors > 0 ? 'medium' : 'info',
        details: { ...ab },
      });
    }

    return {
      itemsProcessed: result.itemsEnriched + result.eventsDrained,
      itemsCreated: result.cubeRows,
      itemsUpdated: 0,
      output: {
        status: result.status,
        eventsDrained: result.eventsDrained,
        itemsEnriched: result.itemsEnriched,
        cubeRows: result.cubeRows,
        cubeErrors: result.cubeErrors.length,
        milestones_fired: milestonesFired,
        milestones: Object.fromEntries(
          milestoneResults.map((r) => [r.metric, r.current]),
        ),
      },
      agentOutputs,
    };
  },
};
