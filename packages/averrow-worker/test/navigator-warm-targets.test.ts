// Pin: Navigator's KV pre-warm hits the keys the live UI actually reads.
//
// PR7b audit (2026-10): most warms wrote KV keys no client request ever
// produced — the Observatory warms omitted `source_feed` while the ops
// client sends `source_feed=` (empty), live/threat-actors/operations/brands
// warmed parameter sets no page uses, and two warms
// (`/api/observatory/operations`, `/api/dashboard/top-brands`) had no live
// consumer at all. A warm on an unread key is pure D1 spend.
//
// What this pins:
//   1. The exact warm list (phase + path + query string).
//   2. Observatory handlers collapse absent / empty / `all` source_feed to
//      one cache key and treat it as "no filter" in SQL; `feeds` /
//      `spam_trap` get their own key and filter; any other value is a 400
//      that reads no KV key and runs no SQL.
//   3. For every warm whose consumer sends query params, the KV key the
//      warm reads/writes equals the key the consumer's request reads.
//      The client query strings are duplicated as LITERALS below (no
//      imports from averrow-ops) with a pointer to the source line — if a
//      client hook changes its params, update both the literal and the
//      matching NAVIGATOR_WARM_TARGETS entry.
//   4. Client-source drift: the literals in (3) can't notice a client
//      change on their own, so section 4 reads the ops / MCP source files
//      with node fs and asserts every param name/value each warm relies on
//      still appears there (and that the unparameterised warms are still
//      requested with no query string). A client edit that changes a
//      warmed param fails here and points at both places to update.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  NAVIGATOR_WARM_TARGETS,
  NAVIGATOR_SEQUENTIAL_PHASES,
  navigatorWarmPhases,
  runWarmTargets,
  warmRequest,
  NAVIGATOR_SEQUENTIAL_BUDGET_MS,
  NAVIGATOR_PHASE_B_BUDGET_MS,
  NAVIGATOR_SEQUENTIAL_PHASE_LIMITS,
  NAVIGATOR_WARM_CALL_TIMEOUT_MS,
  NAVIGATOR_WARM_MIN_REMAINING_MS,
  sequentialWarmStartIndex,
  navigatorPhaseWalk,
  sequentialWarmOrder,
  navigatorWarmMeterLabel,
  navigatorWarmTargetSlug,
  type NavigatorWarmTarget,
} from "../src/cron/navigator";
import { isCacheRefresh, refreshAfterSeconds } from "../src/lib/cache-refresh";
import { DASHBOARD_SNAPSHOT_TTL_S } from "../src/handlers/admin/dashboard";
import { THREAT_INFLOW_TTL_S, handleThreatInflow } from "../src/handlers/threat-inflow";
import { CRITICAL_BANNER_TTL_S } from "../src/handlers/intel";
import { BRAND_STATS_TTL_S, BRAND_MOVERS_TTL_S } from "../src/handlers/brands";
import { BRAND_AGGREGATE_TTL_S, BRAND_SLOW_AGGREGATE_TTL_S } from "../src/lib/brand-aggregates";
import { EMAIL_POSTURE_ROLLUP_TTL_S } from "../src/lib/email-posture-rollup";
import {
  handleObservatoryNodes,
  handleObservatoryArcs,
  handleObservatoryStats,
  handleObservatoryLive,
  handleObservatoryHeatmap,
  parseObservatorySourceFeed,
} from "../src/handlers/observatory";
import { handleListOperations } from "../src/handlers/operations";
import { handleListBrands } from "../src/handlers/brands";
import { handleListThreatActors } from "../src/handlers/threatActors";
import { handleDashboardOverview } from "../src/handlers/dashboard";
import { handleObservatoryEvents } from "../src/handlers/observatoryEvents";
import { readdirSync } from "node:fs";
import type { Env, UserRole } from "../src/types";

// ─── Harness ────────────────────────────────────────────────────────

interface Harness {
  env: Env;
  cacheReads: string[];
  sql: string[];
  binds: unknown[][];
}

/**
 * `hit: true` → every CACHE.get returns a payload so the handler
 * short-circuits right after building its key (we only want the key).
 * `hit: false` → cache misses so the handler runs its SQL against a
 * stub DB that records every statement + bind.
 */
function makeHarness(hit: boolean): Harness {
  const cacheReads: string[] = [];
  const sql: string[] = [];
  const binds: unknown[][] = [];

  const stmt = (text: string) => {
    sql.push(text);
    const run = {
      async first<T>(): Promise<T | null> {
        return { n: 0 } as unknown as T;
      },
      async all<T>(): Promise<{ results: T[]; meta: Record<string, unknown> }> {
        return { results: [], meta: {} };
      },
      async run() {
        return { success: true, meta: {} };
      },
    };
    return {
      bind: (...args: unknown[]) => {
        binds.push(args);
        return run;
      },
      ...run,
    };
  };

  const db = {
    prepare: (text: string) => stmt(text),
    withSession: () => ({ prepare: (text: string) => stmt(text), getBookmark: () => null }),
  };

  const cache = {
    async get(key: string): Promise<string | null> {
      cacheReads.push(key);
      return hit ? JSON.stringify({ success: true, data: [] }) : null;
    },
    async put(): Promise<void> {},
  };

  return { env: { DB: db, CACHE: cache } as unknown as Env, cacheReads, sql, binds };
}

const req = (path: string) => new Request(`https://averrow.com${path}`);

type Handler = (request: Request, env: Env) => Promise<Response>;

/** The first KV key `handler` reads for `path`. */
async function firstCacheKey(handler: Handler, path: string): Promise<string> {
  const h = makeHarness(true);
  await handler(req(path), h.env);
  expect(h.cacheReads.length).toBeGreaterThan(0);
  return h.cacheReads[0];
}

// ─── 1. Warm list pin ───────────────────────────────────────────────

describe("NAVIGATOR_WARM_TARGETS — pinned list", () => {
  it("warms exactly these paths, in these phases", () => {
    expect(NAVIGATOR_WARM_TARGETS.map((t) => `${t.phase} ${t.path}`)).toEqual([
      "A /api/observatory/nodes?period=7d",
      "A /api/observatory/arcs?period=7d",
      "A /api/observatory/stats?period=7d",
      "A /api/observatory/live?limit=8",
      "A /api/v1/operations?limit=4&offset=0&status=active",
      "A /api/observatory/events?period=1h&limit=40",
      "A2 /api/observatory/heatmap?period=7d",
      "A2 /api/observatory/nodes?period=24h",
      "A2 /api/observatory/arcs?period=24h",
      "A2 /api/observatory/stats?period=24h",
      "A2 /api/observatory/nodes?period=30d",
      "A2 /api/observatory/arcs?period=30d",
      "A2 /api/observatory/stats?period=30d",
      "B /api/dashboard/overview",
      "B /api/agents",
      "B /api/v1/operations?limit=12&offset=0",
      "B /api/v1/operations/stats",
      "B /api/feeds/aggregate-stats",
      "B /api/admin/dashboard",
      "B /api/threats/inflow?window=24h",
      "B /api/threats/inflow?window=7d",
      "B /api/intel/critical-banner",
      "C /api/brands?view=top&limit=8&offset=0&range=7d",
      "C /api/threat-actors?status=active",
      "C /api/threat-actors/stats",
      "D /api/brands/stats",
      "D /api/brands/movers",
      "D /api/brands/aggregate/email-security",
      "D /api/brands/aggregate/pressure",
      "D /api/brands/aggregate/composition",
      "D /api/brands/aggregate/posture",
    ]);
  });

  it("the documented warm count matches the list (CLAUDE.md §6/§8, docs/ARCHITECTURE.md)", () => {
    expect(NAVIGATOR_WARM_TARGETS).toHaveLength(31);
  });

  it("every page-load warm added in perf PR 3 reads a KV key before touching D1", async () => {
    const paths = [
      "/api/threats/inflow?window=24h",
      "/api/threats/inflow?window=7d",
      "/api/intel/critical-banner",
      "/api/brands/movers",
      "/api/brands/aggregate/email-security",
      "/api/brands/aggregate/pressure",
      "/api/brands/aggregate/composition",
      "/api/brands/aggregate/posture",
    ];
    const keys = new Set<string>();
    for (const p of paths) {
      const t = NAVIGATOR_WARM_TARGETS.find((w) => w.path === p)!;
      keys.add(await firstCacheKey(t.handler, p));
    }
    // One distinct key per warm (the two inflow windows never share one).
    expect(keys.size).toBe(paths.length);
  });

  // Each warmed key must outlive its phase interval AND be recomputed by
  // a warm before it lapses: warms see the entry at ages k × interval, and a
  // refresh-marked warm recomputes once age ≥ refreshAfterSeconds(ttl), so
  // the first warm past the threshold must land before the TTL.
  const PHASE_INTERVAL_S = { B: 900, D: 1800 } as const;
  const TTLS: Array<{ name: string; phase: keyof typeof PHASE_INTERVAL_S; ttl: number; everyWarm: boolean }> = [
    { name: "admin dashboard", phase: "B", ttl: DASHBOARD_SNAPSHOT_TTL_S, everyWarm: true },
    { name: "threat inflow", phase: "B", ttl: THREAT_INFLOW_TTL_S, everyWarm: true },
    { name: "critical banner", phase: "B", ttl: CRITICAL_BANNER_TTL_S, everyWarm: true },
    { name: "brand stats", phase: "D", ttl: BRAND_STATS_TTL_S, everyWarm: true },
    { name: "brand movers", phase: "D", ttl: BRAND_MOVERS_TTL_S, everyWarm: true },
    // Sources written by 6-hourly crons (3h TTL, 2026-11-23): every 5th Phase D warm (~2.5h).
    { name: "pressure aggregate", phase: "D", ttl: BRAND_AGGREGATE_TTL_S, everyWarm: false },
    // Weekly-moving data (6h TTL): refreshed every 11th Phase D warm (~5.5h).
    { name: "email-security aggregate (shared rollup)", phase: "D", ttl: EMAIL_POSTURE_ROLLUP_TTL_S, everyWarm: false },
    // Daily-moving data (6h TTL, 2026-11-23): refreshed every 11th Phase D warm (~5.5h), never lapses.
    { name: "composition / posture aggregates", phase: "D", ttl: BRAND_SLOW_AGGREGATE_TTL_S, everyWarm: false },
  ];
  // Sequential B (2026-12-03): a key's warm lands at tick start + (Navigator's
  // earlier stages, ≤ the 25 s soft cap past which the warm block is not
  // started) + (Phase A's parallel warms on :20/:50 — no per-call bound; a
  // 60 s allowance here, double A's usual worst case) + (its position in the B
  // walk, ≤ the 45 s budget). Two consecutive warms of one key are therefore
  // 900 s ± that spread apart. EXCLUDES a skipped warm (covered by the
  // walk-order tests below) and a Phase A that hangs past 60 s.
  it("sequential Phase B: a warm shifted by earlier stages + Phase A + the B walk still refreshes every B key before it lapses", () => {
    const NAVIGATOR_SOFT_CAP_S = 25;
    const PHASE_A_ALLOWANCE_S = 60;
    const shift = NAVIGATOR_SOFT_CAP_S + PHASE_A_ALLOWANCE_S + NAVIGATOR_PHASE_B_BUDGET_MS / 1000;
    expect(readSource("averrow-worker/src/cron/navigator.ts")).toContain("const NAVIGATOR_SOFT_CAP_MS = 25_000;");
    for (const { phase, ttl, everyWarm } of TTLS) {
      if (phase !== "B") continue;
      expect(everyWarm).toBe(true);
      expect(refreshAfterSeconds(ttl)).toBeLessThanOrEqual(PHASE_INTERVAL_S.B - shift);
      expect(PHASE_INTERVAL_S.B + shift).toBeLessThan(ttl);
    }
  });

  for (const { name, phase, ttl, everyWarm } of TTLS) {
    it(`${name}: TTL ${ttl}s outlives the Phase ${phase} warm and a warm refreshes it before it lapses`, () => {
      const interval = PHASE_INTERVAL_S[phase];
      expect(ttl).toBeGreaterThan(interval);
      const firstRefreshingWarmAge = Math.max(1, Math.ceil(refreshAfterSeconds(ttl) / interval)) * interval;
      expect(firstRefreshingWarmAge).toBeLessThan(ttl);
      expect(refreshAfterSeconds(ttl) < interval).toBe(everyWarm);
    });
  }

  it("composition / posture use the slow (daily-data) TTL: recomputed every 11th Phase D warm", () => {
    expect(BRAND_SLOW_AGGREGATE_TTL_S).toBe(21_600);
    expect(Math.ceil(refreshAfterSeconds(BRAND_SLOW_AGGREGATE_TTL_S) / 1800)).toBe(11);
  });

  it("pressure is recomputed every 5th Phase D warm", () => {
    expect(BRAND_AGGREGATE_TTL_S).toBe(10_800);
    expect(Math.ceil(refreshAfterSeconds(BRAND_AGGREGATE_TTL_S) / 1800)).toBe(5);
  });

  it("Phase D holds exactly the brand-catalog warms and runs them sequentially", () => {
    expect(NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "D").map((t) => t.path)).toEqual([
      "/api/brands/stats",
      "/api/brands/movers",
      "/api/brands/aggregate/email-security",
      "/api/brands/aggregate/pressure",
      "/api/brands/aggregate/composition",
      "/api/brands/aggregate/posture",
    ]);
    expect([...NAVIGATOR_SEQUENTIAL_PHASES].sort()).toEqual(["B", "D"]);
    // No brand-catalog aggregate is left in a parallel phase.
    for (const t of NAVIGATOR_WARM_TARGETS) {
      if (/^\/api\/brands\/(stats|movers|aggregate\/)/.test(t.path)) expect(t.phase).toBe("D");
    }
  });

  it("Phase D runs every 30 min on minutes no other phase uses, clear of the :07 orchestrator tick (:25, :55)", () => {
    const fires = Array.from({ length: 12 }, (_, i) => i * 5); // */5 cron
    const dMinutes = fires.filter((m) => navigatorWarmPhases(m).D);
    expect(dMinutes).toEqual([25, 55]);
    // 2026-11-09 incident: D at :05/:35 saturated D1 right before :07.
    expect(dMinutes).not.toContain(5);
    for (const m of dMinutes) expect(Math.abs(m - 7)).toBeGreaterThanOrEqual(10);
    for (const m of dMinutes) {
      const p = navigatorWarmPhases(m);
      expect([p.A, p.A2, p.B, p.C]).toEqual([false, false, false, false]);
    }
    expect(fires.filter((m) => navigatorWarmPhases(m).A)).toEqual([0, 10, 20, 30, 40, 50]);
    expect(fires.filter((m) => navigatorWarmPhases(m).A2)).toEqual([0, 15, 30, 45]);
  });

  it("de-stacked grid (2026-12-03): B at :05/:20/:35/:50, C at :10/:40, never at :00", () => {
    const fires = Array.from({ length: 12 }, (_, i) => i * 5); // */5 cron
    const on = (ph: "A" | "A2" | "B" | "C" | "D") => fires.filter((m) => navigatorWarmPhases(m)[ph]);
    expect(on("B")).toEqual([5, 20, 35, 50]);
    expect(on("C")).toEqual([10, 40]);
    expect(on("B")).not.toContain(0);
    expect(on("C")).not.toContain(0);
    // Cadences unchanged: B every 15 min, C every 30.
    expect(on("B").map((m, i, a) => (a[(i + 1) % a.length] - m + 60) % 60)).toEqual([15, 15, 15, 15]);
    expect(on("C").map((m, i, a) => (a[(i + 1) % a.length] - m + 60) % 60)).toEqual([30, 30]);
    // The full grid: no tick runs more than one of A2/B/C/D.
    const grid = fires.map((m) => {
      const p = navigatorWarmPhases(m);
      return (["A", "A2", "B", "C", "D"] as const).filter((k) => p[k]).join("+");
    });
    expect(grid).toEqual(["A+A2", "B", "A+C", "A2", "A+B", "D", "A+A2", "B", "A+C", "A2", "A+B", "D"]);
    for (const m of fires) {
      const p = navigatorWarmPhases(m);
      expect([p.A2, p.B, p.C, p.D].filter(Boolean).length).toBeLessThanOrEqual(1);
    }
  });

  it("Phase B runs sequentially under its own limits; Phase D keeps its 20s budget", () => {
    expect(NAVIGATOR_SEQUENTIAL_PHASE_LIMITS.B).toEqual({
      budgetMs: NAVIGATOR_PHASE_B_BUDGET_MS,
      callTimeoutMs: NAVIGATOR_WARM_CALL_TIMEOUT_MS,
      minRemainingMs: NAVIGATOR_WARM_MIN_REMAINING_MS,
      rotationSlotMs: 15 * 60_000,
    });
    expect(NAVIGATOR_SEQUENTIAL_PHASE_LIMITS.D).toEqual({
      budgetMs: NAVIGATOR_SEQUENTIAL_BUDGET_MS,
      callTimeoutMs: NAVIGATOR_WARM_CALL_TIMEOUT_MS,
      minRemainingMs: NAVIGATOR_WARM_MIN_REMAINING_MS,
      rotationSlotMs: 30 * 60_000,
    });
    expect(NAVIGATOR_PHASE_B_BUDGET_MS).toBe(45_000);
    // Room for several full-length calls, bounded well inside the 5-min tick.
    expect(NAVIGATOR_PHASE_B_BUDGET_MS).toBeGreaterThanOrEqual(3 * NAVIGATOR_WARM_CALL_TIMEOUT_MS);
    expect(NAVIGATOR_PHASE_B_BUDGET_MS).toBeLessThanOrEqual(60_000);
    for (const ph of ["A", "A2", "C"] as const) expect(NAVIGATOR_SEQUENTIAL_PHASE_LIMITS[ph]).toBeUndefined();
    expect(NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "B")).toHaveLength(9);
  });

  it("each sequential phase's rotation slot holds exactly one of its ticks, so the head advances every tick", () => {
    for (const ph of ["B", "D"] as const) {
      const slot = NAVIGATOR_SEQUENTIAL_PHASE_LIMITS[ph]!.rotationSlotMs;
      const ticks = Array.from({ length: 24 * 12 }, (_, i) => i * 5).filter((m) => navigatorWarmPhases(m % 60)[ph]);
      const slots = ticks.map((m) => Math.floor((m * 60_000) / slot));
      expect(new Set(slots).size).toBe(ticks.length);
    }
    // B: consecutive ticks (:05 → :20 → :35) advance the fill-on-miss head by
    // one (5 fill-on-miss targets) and flip the refresh-ahead direction.
    const bTargets = NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "B");
    const n = bTargets.filter((t) => !t.refreshAhead).length;
    expect(n).toBe(5);
    const at = (iso: string) => navigatorPhaseWalk("B", new Date(iso).getTime(), bTargets);
    const a = at("2026-12-03T03:05:00Z");
    expect(at("2026-12-03T03:20:00Z")).toEqual({ startIndex: (a.startIndex + 1) % n, reverseRefreshAhead: !a.reverseRefreshAhead });
    expect(at("2026-12-03T03:35:00Z")).toEqual({ startIndex: (a.startIndex + 2) % n, reverseRefreshAhead: a.reverseRefreshAhead });
    expect(at("2026-12-03T03:05:04Z")).toEqual(a); // tick jitter, same slot
    // Parallel phases don't rotate.
    expect(navigatorPhaseWalk("A", new Date("2026-12-03T03:20:00Z").getTime(), bTargets)).toEqual({ startIndex: 0, reverseRefreshAhead: false });
  });

  describe("Phase B walk order: refresh-ahead keys first, alternating (review M1)", () => {
    const B_SWR = ["/api/admin/dashboard", "/api/threats/inflow?window=24h", "/api/threats/inflow?window=7d", "/api/intel/critical-banner"];
    const bTargets = NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "B");

    it("exactly the four 1200s-servable keys are flagged refreshAhead, and only in Phase B", () => {
      expect(NAVIGATOR_WARM_TARGETS.filter((t) => t.refreshAhead).map((t) => t.path)).toEqual(B_SWR);
      for (const t of NAVIGATOR_WARM_TARGETS) if (t.refreshAhead) expect(t.phase).toBe("B");
    });

    it("the budget can never skip a refresh-ahead key: (n − 1) full calls still leave the start floor", () => {
      const b = NAVIGATOR_SEQUENTIAL_PHASE_LIMITS.B!;
      expect((B_SWR.length - 1) * b.callTimeoutMs + b.minRemainingMs).toBeLessThanOrEqual(b.budgetMs);
    });

    it("sequentialWarmOrder: refresh-ahead group first (forward / reversed), rest rotated after it; D order is the plain rotation", () => {
      const fwd = sequentialWarmOrder(bTargets, 2, false).map((t) => t.path);
      expect(fwd.slice(0, 4)).toEqual(B_SWR);
      expect(fwd.slice(4)).toEqual(["/api/v1/operations?limit=12&offset=0", "/api/v1/operations/stats", "/api/feeds/aggregate-stats", "/api/dashboard/overview", "/api/agents"]);
      expect(sequentialWarmOrder(bTargets, 2, true).map((t) => t.path).slice(0, 4)).toEqual([...B_SWR].reverse());
      const d = NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "D");
      expect(sequentialWarmOrder(d, 2, true)).toEqual([...d.slice(2), ...d.slice(0, 2)]);
    });

    // Drive the real B targets (handlers stubbed) through consecutive B ticks
    // with one hanging target, under Phase B's real limits.
    const simulate = async (hangPath: string, ticks: number): Promise<string[][]> => {
      const skippedPerTick: string[][] = [];
      vi.useFakeTimers({ now: new Date("2026-12-03T03:05:00Z") });
      vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const targets: NavigatorWarmTarget[] = bTargets.map((t) => ({
          ...t,
          handler: async () => {
            if (t.path === hangPath) await new Promise((r) => setTimeout(r, 10 * 60_000));
            else await new Promise((r) => setTimeout(r, 200));
            return new Response("{}");
          },
        }));
        const b = NAVIGATOR_SEQUENTIAL_PHASE_LIMITS.B!;
        for (let k = 0; k < ticks; k++) {
          const tick = new Date("2026-12-03T03:05:00Z").getTime() + k * 15 * 60_000;
          vi.setSystemTime(tick);
          const p = runWarmTargets(targets, {} as Env, false, true, {
            budgetMs: b.budgetMs, callTimeoutMs: b.callTimeoutMs, minRemainingMs: b.minRemainingMs,
            ...navigatorPhaseWalk("B", tick, targets),
          });
          await vi.advanceTimersByTimeAsync(b.budgetMs + 1_000);
          const r = await p;
          // A refresh-ahead key "misses" a warm when it is skipped or is the hung call.
          skippedPerTick.push([...r.skipped, ...r.timedOut]);
        }
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
      return skippedPerTick;
    };

    for (const hang of B_SWR) {
      it(`a hanging ${hang} never makes another refresh-ahead key miss two consecutive warms`, async () => {
        const misses = await simulate(hang, 8);
        let anySkipped = false;
        for (const x of B_SWR) {
          if (x === hang) continue;
          for (let k = 0; k + 1 < misses.length; k++) {
            expect(misses[k].includes(x) && misses[k + 1].includes(x)).toBe(false);
          }
          anySkipped ||= misses.some((m) => m.includes(x));
        }
        // The hung target itself ends the phase on every tick (first-timeout rule kept).
        for (const m of misses) expect(m).toContain(hang);
        if (hang !== B_SWR[0] && hang !== B_SWR[B_SWR.length - 1]) expect(anySkipped).toBe(true);
      });
    }

    it("a hanging fill-on-miss target never skips a refresh-ahead key", async () => {
      for (const hang of bTargets.filter((t) => !t.refreshAhead).map((t) => t.path)) {
        const misses = await simulate(hang, 6);
        for (const m of misses) for (const x of B_SWR) expect(m).not.toContain(x);
      }
    });
  });

  it("per-target meter labels: one stable, unique `agent:navigator:warm_<phase>:<slug>` per warm", () => {
    const labels = NAVIGATOR_WARM_TARGETS.map((t) => navigatorWarmMeterLabel(t.phase, t.path));
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).toHaveLength(31);
    for (const [i, l] of labels.entries()) {
      expect(l).toMatch(/^agent:navigator:warm_(A|A2|B|C|D):[a-z0-9]+(_[a-z0-9]+)*$/);
      expect(l.startsWith(`agent:navigator:warm_${NAVIGATOR_WARM_TARGETS[i].phase}:`)).toBe(true);
      // `:bg` tail must stay under AE's 96-byte blob/index limit.
      expect(`${l}:bg`.length).toBeLessThanOrEqual(96);
    }
    expect(NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "B").map((t) => navigatorWarmTargetSlug(t.path))).toEqual([
      "dashboard_overview",
      "agents",
      "operations",
      "operations_stats",
      "feeds_aggregate_stats",
      "admin_dashboard",
      "threats_inflow_24h",
      "threats_inflow_7d",
      "intel_critical_banner",
    ]);
    expect(navigatorWarmTargetSlug("/api/v1/operations?limit=4&offset=0&status=active")).toBe("operations_active");
    expect(navigatorWarmTargetSlug("/api/observatory/nodes?period=30d")).toBe("observatory_nodes_30d");
    expect(navigatorWarmTargetSlug("/api/brands?view=top&limit=8&offset=0&range=7d")).toBe("brands_top_7d");
    expect(navigatorWarmTargetSlug("/api/brands/aggregate/email-security")).toBe("brands_aggregate_email_security");
    expect(navigatorWarmMeterLabel("B", "/api/threats/inflow?window=7d")).toBe("agent:navigator:warm_B:threats_inflow_7d");
  });

  it("runWarmTargets: sequential runs one handler at a time; parallel overlaps; failures are counted, not fatal", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const target = (path: string, outcome: "ok" | "500" | "throw"): NavigatorWarmTarget => ({
      phase: "D",
      path,
      consumer: "test",
      handler: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start ${path}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end ${path}`);
        inFlight--;
        if (outcome === "throw") throw new Error("boom");
        return new Response("{}", { status: outcome === "ok" ? 200 : 500 });
      },
    });
    const targets = [target("/a", "ok"), target("/b", "throw"), target("/c", "500"), target("/d", "ok")];
    const env = {} as Env;

    expect(await runWarmTargets(targets, env, false, true)).toEqual({ ok: 2, failed: 2, timedOut: [], skipped: [] });
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(["start /a", "end /a", "start /b", "end /b", "start /c", "end /c", "start /d", "end /d"]);

    maxInFlight = 0;
    expect(await runWarmTargets(targets, env, false, false)).toEqual({ ok: 2, failed: 2, timedOut: [], skipped: [] });
    expect(maxInFlight).toBe(4);
  });

  describe("sequential phase wall-clock budget + per-call timeout", () => {
    // Fake timers (Date.now + setTimeout) make every budget/timeout boundary
    // exact instead of racing real sleeps against a real budget.
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date("2026-11-09T14:25:00Z") });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    const sleeper = (path: string, ms: number, started: string[], outcome: "ok" | "throw" = "ok"): NavigatorWarmTarget => ({
      phase: "D",
      path,
      consumer: "test",
      handler: async () => {
        started.push(path);
        await new Promise((r) => setTimeout(r, ms));
        if (outcome === "throw") throw new Error(`late ${path}`);
        return new Response("{}", { status: 200 });
      },
    });
    const env = {} as Env;
    /** Start runWarmTargets, advance fake time until it settles, return its result. */
    const run = async (...args: Parameters<typeof runWarmTargets>) => {
      const p = runWarmTargets(...args);
      await vi.advanceTimersByTimeAsync(120_000);
      return p;
    };
    const budgetWarns = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls
        .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
        .filter((e) => e.event === "navigator_warm_phase_budget_exhausted");

    it("budget is ~20s, a single call can't outlast it, and the start floor leaves room for a real call", () => {
      expect(NAVIGATOR_SEQUENTIAL_BUDGET_MS).toBe(20_000);
      expect(NAVIGATOR_WARM_CALL_TIMEOUT_MS).toBeGreaterThan(0);
      expect(NAVIGATOR_WARM_CALL_TIMEOUT_MS).toBeLessThan(NAVIGATOR_SEQUENTIAL_BUDGET_MS);
      expect(NAVIGATOR_WARM_MIN_REMAINING_MS).toBe(5_000);
      expect(NAVIGATOR_WARM_MIN_REMAINING_MS).toBeLessThan(NAVIGATOR_SEQUENTIAL_BUDGET_MS);
    });

    it("stops the phase once the budget is spent and skips the remaining targets (logged, reason=budget)", async () => {
      const started: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const targets = [sleeper("/a", 8_000, started), sleeper("/b", 8_000, started), sleeper("/c", 10, started), sleeper("/d", 10, started)];
      // Default budget 20s / floor 5s: /a ends at 8s (12s left), /b at 16s (4s left < 5s floor).
      const r = await run(targets, env, false, true);
      expect(started).toEqual(["/a", "/b"]);
      expect(r).toEqual({ ok: 2, failed: 0, timedOut: [], skipped: ["/c", "/d"] });
      const warns = budgetWarns(logSpy);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({
        level: "warn", phase: "D", reason: "budget", budget_ms: 20_000, min_remaining_ms: 5_000,
        elapsed_ms: 16_000, completed: 2, ok: 2, skipped: ["/c", "/d"], timed_out: [],
      });
    });

    it("min-remaining floor: does not start a target with less than the floor left", async () => {
      const started: string[] = [];
      vi.spyOn(console, "log").mockImplementation(() => {});
      // 10s budget, 5s floor: /a ends at 5.001s → 4.999s left → /b is not started.
      const r1 = await run([sleeper("/a", 5_001, started), sleeper("/b", 10, started)], env, false, true, { budgetMs: 10_000 });
      expect(started).toEqual(["/a"]);
      expect(r1.skipped).toEqual(["/b"]);
      // Exactly the floor left → it still starts.
      started.length = 0;
      const r2 = await run([sleeper("/a", 5_000, started), sleeper("/b", 10, started)], env, false, true, { budgetMs: 10_000 });
      expect(started).toEqual(["/a", "/b"]);
      expect(r2).toEqual({ ok: 2, failed: 0, timedOut: [], skipped: [] });
    });

    it("the first per-call timeout ends the phase — nothing starts beside the abandoned call (reason=call_timeout)", async () => {
      const started: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const targets = [sleeper("/fast", 100, started), sleeper("/slow", 60_000, started), sleeper("/c", 10, started), sleeper("/d", 10, started)];
      const p = runWarmTargets(targets, env, false, true);
      // /fast ends at 0.1s; /slow is abandoned at its 12s per-call timeout.
      await vi.advanceTimersByTimeAsync(NAVIGATOR_WARM_CALL_TIMEOUT_MS + 100);
      const r = await p;
      expect(started).toEqual(["/fast", "/slow"]);
      expect(r).toEqual({ ok: 1, failed: 1, timedOut: ["/slow"], skipped: ["/c", "/d"] });
      expect(budgetWarns(logSpy)[0]).toMatchObject({ reason: "call_timeout", completed: 2, skipped: ["/c", "/d"], timed_out: ["/slow"] });
      // Even after the abandoned call settles, no further target was started.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual(["/fast", "/slow"]);
    });

    it("a call is capped at the budget remaining, not the full per-call timeout", async () => {
      const started: string[] = [];
      vi.spyOn(console, "log").mockImplementation(() => {});
      const p = runWarmTargets([sleeper("/a", 9_000, started), sleeper("/slow", 60_000, started)], env, false, true);
      // /a ends at 9s → 11s left < 12s timeout → /slow is cut at 20s total.
      await vi.advanceTimersByTimeAsync(20_000);
      const r = await p;
      expect(Date.now() - new Date("2026-11-09T14:25:00Z").getTime()).toBe(20_000);
      expect(r).toEqual({ ok: 1, failed: 1, timedOut: ["/slow"], skipped: [] });
    });

    it("a timed-out call that rejects later is swallowed (no unhandled rejection)", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => unhandled.push(e);
      process.on("unhandledRejection", onUnhandled);
      vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const started: string[] = [];
        const p = runWarmTargets([sleeper("/late-throw", 30_000, started, "throw")], env, false, true, { callTimeoutMs: 5_000, minRemainingMs: 0 });
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await p).timedOut).toEqual(["/late-throw"]);
        await vi.advanceTimersByTimeAsync(30_000); // let the handler reject
        vi.useRealTimers();
        await new Promise((res) => setTimeout(res, 10)); // give Node a turn to report it
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    it("a handler that throws synchronously is counted as failed, not fatal", async () => {
      const boom: NavigatorWarmTarget = { phase: "D", path: "/sync", consumer: "test", handler: () => { throw new Error("sync"); } };
      const started: string[] = [];
      const r = await run([boom, sleeper("/next", 1, started)], env, false, true);
      expect(r).toEqual({ ok: 1, failed: 1, timedOut: [], skipped: [] });
    });

    it("parallel phases are unaffected by the sequential budget", async () => {
      const started: string[] = [];
      const r = await run([sleeper("/p1", 30, started), sleeper("/p2", 30, started)], env, false, false, { budgetMs: 1, callTimeoutMs: 1 });
      expect(r).toEqual({ ok: 2, failed: 0, timedOut: [], skipped: [] });
    });
  });

  describe("sequential start-index rotation (tail-starvation guard)", () => {
    const SLOT = 30 * 60_000;
    const d = (iso: string) => new Date(iso).getTime();

    it("is deterministic from the tick time and advances by one per Phase D tick (:25 → :55 → next :25)", () => {
      const n = 6;
      const a = sequentialWarmStartIndex(d("2026-11-09T14:25:00Z"), n);
      const b = sequentialWarmStartIndex(d("2026-11-09T14:55:00Z"), n);
      const c = sequentialWarmStartIndex(d("2026-11-09T15:25:00Z"), n);
      expect(sequentialWarmStartIndex(d("2026-11-09T14:25:00Z"), n)).toBe(a);
      expect(b).toBe((a + 1) % n);
      expect(c).toBe((a + 2) % n);
      // Tick jitter inside the same slot doesn't change it.
      expect(sequentialWarmStartIndex(d("2026-11-09T14:25:00Z") + 4_321, n)).toBe(a);
    });

    it("every target reaches the head within n consecutive D ticks", () => {
      const n = NAVIGATOR_WARM_TARGETS.filter((t) => t.phase === "D").length;
      expect(n).toBe(6);
      const first = d("2026-11-09T14:25:00Z");
      const heads = new Set(Array.from({ length: n }, (_, k) => sequentialWarmStartIndex(first + k * SLOT, n)));
      expect(heads.size).toBe(n);
      for (let i = 0; i < n; i++) expect(heads.has(i)).toBe(true);
    });

    it("degenerate inputs return 0", () => {
      expect(sequentialWarmStartIndex(d("2026-11-09T14:25:00Z"), 0)).toBe(0);
      expect(sequentialWarmStartIndex(Number.NaN, 6)).toBe(0);
    });

    it("runWarmTargets starts at startIndex and wraps around", async () => {
      const order: string[] = [];
      const t = (path: string): NavigatorWarmTarget => ({
        phase: "D", path, consumer: "test",
        handler: async () => { order.push(path); return new Response("{}"); },
      });
      const targets = [t("/0"), t("/1"), t("/2"), t("/3")];
      const r = await runWarmTargets(targets, {} as Env, false, true, { startIndex: 2 });
      expect(order).toEqual(["/2", "/3", "/0", "/1"]);
      expect(r.ok).toBe(4);
      order.length = 0;
      await runWarmTargets(targets, {} as Env, false, true, { startIndex: 9 }); // 9 % 4 = 1
      expect(order).toEqual(["/1", "/2", "/3", "/0"]);
    });

    it("a skipped tail is warmed first on a later tick", async () => {
      vi.useFakeTimers({ now: new Date("2026-11-09T14:25:00Z") });
      try {
        vi.spyOn(console, "log").mockImplementation(() => {});
        const order: string[] = [];
        const slowHead = (path: string): NavigatorWarmTarget => ({
          phase: "D", path, consumer: "test",
          handler: async () => { order.push(path); await new Promise((r) => setTimeout(r, 8_000)); return new Response("{}"); },
        });
        const targets = ["/stats", "/movers", "/email", "/pressure", "/composition", "/posture"].map(slowHead);
        const seen = new Set<string>();
        for (let k = 0; k < targets.length; k++) {
          const tick = Date.now();
          const p = runWarmTargets(targets, {} as Env, false, true, { startIndex: sequentialWarmStartIndex(tick, targets.length) });
          await vi.advanceTimersByTimeAsync(20_000);
          await p;
          order.forEach((x) => seen.add(x));
          order.length = 0;
          vi.setSystemTime(tick + SLOT);
        }
        // Each tick only fits 2 of the 8s targets, but rotation still covers all 6.
        expect(seen.size).toBe(6);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });
  });

  it("never warms a retired target", () => {
    const paths = NAVIGATOR_WARM_TARGETS.map((t) => t.path);
    expect(paths.some((p) => p.startsWith("/api/observatory/operations"))).toBe(false);
    expect(paths.some((p) => p.startsWith("/api/dashboard/top-brands"))).toBe(false);
  });

  it("heatmap is not a Phase A (un-budget-gated) warm", () => {
    const heat = NAVIGATOR_WARM_TARGETS.filter((t) => t.path.startsWith("/api/observatory/heatmap"));
    expect(heat.map((t) => t.phase)).toEqual(["A2"]);
  });

  it("warm requests are refresh-marked only while under the D1 budget soft-cap", () => {
    expect(isCacheRefresh(warmRequest("/api/observatory/nodes?period=7d", false))).toBe(true);
    // Over budget → plain fill-on-miss request, no forced recompute.
    expect(isCacheRefresh(warmRequest("/api/observatory/nodes?period=7d", true))).toBe(false);
    expect(warmRequest("/api/observatory/nodes?period=7d", true).url).toBe("https://averrow.com/api/observatory/nodes?period=7d");
  });

  it("every target names its consumer and paths are unique", () => {
    for (const t of NAVIGATOR_WARM_TARGETS) expect(t.consumer.length).toBeGreaterThan(0);
    const paths = NAVIGATOR_WARM_TARGETS.map((t) => t.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

// ─── 2. Observatory source_feed normalisation ───────────────────────

describe("parseObservatorySourceFeed", () => {
  it("collapses absent, empty and 'all' to null; keeps feeds / spam_trap; rejects everything else", () => {
    expect(parseObservatorySourceFeed(null)).toEqual({ ok: true, feed: null });
    expect(parseObservatorySourceFeed("")).toEqual({ ok: true, feed: null });
    expect(parseObservatorySourceFeed("all")).toEqual({ ok: true, feed: null });
    expect(parseObservatorySourceFeed("spam_trap")).toEqual({ ok: true, feed: "spam_trap" });
    expect(parseObservatorySourceFeed("feeds")).toEqual({ ok: true, feed: "feeds" });
    // No caller sends a raw feed id — it is rejected, not bound.
    for (const bad of ["urlhaus", "ALL", "Feeds", " spam_trap", "spam_trap ", "x".repeat(41), "a:b", "'; DROP"]) {
      expect(parseObservatorySourceFeed(bad), bad).toEqual({ ok: false });
    }
  });
});

const SOURCE_FEED_HANDLERS: Array<{ name: string; handler: Handler; base: string; prefix: string }> = [
  { name: "nodes", handler: handleObservatoryNodes, base: "/api/observatory/nodes?period=7d", prefix: "observatory_nodes:7d:" },
  { name: "arcs", handler: handleObservatoryArcs, base: "/api/observatory/arcs?period=7d", prefix: "observatory_arcs:7d:" },
  { name: "stats", handler: handleObservatoryStats, base: "/api/observatory/stats?period=7d", prefix: "observatory_stats:7d:" },
  { name: "live", handler: handleObservatoryLive, base: "/api/observatory/live?limit=8", prefix: "observatory_live:" },
  { name: "heatmap", handler: handleObservatoryHeatmap, base: "/api/observatory/heatmap?period=7d", prefix: "observatory_heatmap:7d:" },
];

describe("observatory handlers — source_feed cache key", () => {
  for (const { name, handler, base, prefix } of SOURCE_FEED_HANDLERS) {
    it(`${name}: absent, empty and 'all' source_feed share one key`, async () => {
      const absent = await firstCacheKey(handler, base);
      const empty = await firstCacheKey(handler, `${base}&source_feed=`);
      const all = await firstCacheKey(handler, `${base}&source_feed=all`);
      expect(absent.startsWith(prefix)).toBe(true);
      expect(absent).toContain(":all");
      expect(empty).toBe(absent);
      expect(all).toBe(absent);
    });

    it(`${name}: a real source_feed gets a distinct key`, async () => {
      const absent = await firstCacheKey(handler, base);
      const spam = await firstCacheKey(handler, `${base}&source_feed=spam_trap`);
      expect(spam).not.toBe(absent);
      expect(spam).toContain("spam_trap");
    });

    it(`${name}: empty source_feed applies no SQL filter; feeds / spam_trap do, unbound`, async () => {
      const empty = makeHarness(false);
      await handler(req(`${base}&source_feed=`), empty.env);
      expect(empty.sql.length).toBeGreaterThan(0);
      expect(empty.sql.some((s) => /source_feed\s*(=|!=)/.test(s))).toBe(false);

      const spam = makeHarness(false);
      await handler(req(`${base}&source_feed=spam_trap`), spam.env);
      expect(spam.sql.some((s) => /source_feed\s*=\s*'spam_trap'/.test(s))).toBe(true);

      const feeds = makeHarness(false);
      await handler(req(`${base}&source_feed=feeds`), feeds.env);
      expect(feeds.sql.some((s) => /source_feed\s*!=\s*'spam_trap'/.test(s))).toBe(true);
      // The filter is a literal — the source value is never a bind.
      for (const h of [spam, feeds]) {
        expect(h.binds.some((b) => b.includes("spam_trap") || b.includes("feeds"))).toBe(false);
      }
    });

    it(`${name}: an unknown source_feed is a 400 — no KV key read, no SQL`, async () => {
      for (const bad of ["urlhaus", "nope", "ALL"]) {
        const hit = makeHarness(true);
        const res = await handler(req(`${base}&source_feed=${encodeURIComponent(bad)}`), hit.env);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ success: false });
        expect(hit.cacheReads).toEqual([]);
        const miss = makeHarness(false);
        await handler(req(`${base}&source_feed=${encodeURIComponent(bad)}`), miss.env);
        expect(miss.sql).toEqual([]);
      }
    });
  }
});

// ─── 3. Warm key === live client key ────────────────────────────────

/**
 * Client requests, duplicated as literals. Query-string order matters
 * only where a handler would key on it (none do today), but the literals
 * are kept byte-for-byte to what the client builds.
 */
const OBS_HOOK = "averrow-ops/src/hooks/useObservatory.ts (buildObservatoryUrl drops undefined params; sourceParam('all') → undefined)";
const CLIENT_REQUESTS: Array<{ warm: string; client: string; source: string; handler: Handler }> = [
  // TanStack hooks: buildObservatoryUrl keeps insertion order (period,
  // source_feed, limit) and DROPS source_feed for "all".
  { warm: "/api/observatory/nodes?period=7d", client: "/api/observatory/nodes?period=7d&limit=2000", source: OBS_HOOK, handler: handleObservatoryNodes },
  { warm: "/api/observatory/arcs?period=7d", client: "/api/observatory/arcs?period=7d", source: OBS_HOOK, handler: handleObservatoryArcs },
  { warm: "/api/observatory/stats?period=7d", client: "/api/observatory/stats?period=7d", source: OBS_HOOK, handler: handleObservatoryStats },
  { warm: "/api/observatory/heatmap?period=7d", client: "/api/observatory/heatmap?period=7d&limit=10000", source: OBS_HOOK, handler: handleObservatoryHeatmap },
  { warm: "/api/observatory/nodes?period=24h", client: "/api/observatory/nodes?period=24h&limit=2000", source: OBS_HOOK, handler: handleObservatoryNodes },
  { warm: "/api/observatory/arcs?period=24h", client: "/api/observatory/arcs?period=24h", source: OBS_HOOK, handler: handleObservatoryArcs },
  { warm: "/api/observatory/stats?period=24h", client: "/api/observatory/stats?period=24h", source: OBS_HOOK, handler: handleObservatoryStats },
  { warm: "/api/observatory/nodes?period=30d", client: "/api/observatory/nodes?period=30d&limit=2000", source: OBS_HOOK, handler: handleObservatoryNodes },
  { warm: "/api/observatory/arcs?period=30d", client: "/api/observatory/arcs?period=30d", source: OBS_HOOK, handler: handleObservatoryArcs },
  { warm: "/api/observatory/stats?period=30d", client: "/api/observatory/stats?period=30d", source: OBS_HOOK, handler: handleObservatoryStats },
  // Legacy client spelling (`source_feed=` for All Sources, old
  // useObservatoryQuery) and the explicit `all` spelling still share the key.
  { warm: "/api/observatory/nodes?period=7d", client: "/api/observatory/nodes?period=7d&source_feed=&limit=2000", source: "legacy useObservatoryQuery", handler: handleObservatoryNodes },
  { warm: "/api/observatory/heatmap?period=7d", client: "/api/observatory/heatmap?period=7d&source_feed=all", source: "explicit all", handler: handleObservatoryHeatmap },
  // SidePanel LiveFeedWidget → useObservatoryLive (LIVE_FEED_LIMIT = 8).
  { warm: "/api/observatory/live?limit=8", client: "/api/observatory/live?limit=8", source: OBS_HOOK, handler: handleObservatoryLive },
  // useOperations: URLSearchParams({limit, offset}) then .set('status').
  { warm: "/api/v1/operations?limit=4&offset=0&status=active", client: "/api/v1/operations?limit=4&offset=0&status=active", source: "averrow-ops/src/features/observatory-v3/components/SidePanel.tsx:310 + hooks/useOperations.ts:44-46", handler: handleListOperations },
  { warm: "/api/v1/operations?limit=12&offset=0", client: "/api/v1/operations?limit=12&offset=0", source: "averrow-ops/src/features/campaigns/Campaigns.tsx:681 + hooks/useOperations.ts:44-46", handler: handleListOperations },
  // useBrands: URLSearchParams({view, limit, offset, range}). The route
  // passes getOrgScope() — null for every staff role ("global" key, PR-F).
  { warm: "/api/brands?view=top&limit=8&offset=0&range=7d", client: "/api/brands?view=top&limit=8&offset=0&range=7d", source: "averrow-ops/src/features/observatory-v3/components/SidePanel.tsx:235 + hooks/useBrands.ts:95-97", handler: (r, e) => handleListBrands(r, e, null) },
  // ThreatActors default: status=active, no country/q, no limit.
  { warm: "/api/threat-actors?status=active", client: "/api/threat-actors?status=active", source: "averrow-ops/src/features/threat-actors/ThreatActors.tsx:353-357 + hooks/useThreatActors.ts:91-98", handler: handleListThreatActors },
  // useThreatInflow: `/api/threats/inflow?window=${window}`; TempoBand asks for
  // both windows. Any other `window` value is the 24h key (handler default).
  { warm: "/api/threats/inflow?window=24h", client: "/api/threats/inflow?window=24h", source: "averrow-ops/src/features/threats/useThreatInflow.ts + features/home/TempoBand.tsx", handler: handleThreatInflow },
  { warm: "/api/threats/inflow?window=7d", client: "/api/threats/inflow?window=7d", source: "averrow-ops/src/features/threats/useThreatInflow.ts + features/home/TempoBand.tsx", handler: handleThreatInflow },
  { warm: "/api/threats/inflow?window=24h", client: "/api/threats/inflow", source: "inflow key canonicalisation, absent window", handler: handleThreatInflow },
  // MCP smoke probe (service JWT, auditor → scope null).
  { warm: "/api/dashboard/overview", client: "/api/dashboard/overview", source: "averrow-mcp/src/index.ts:354", handler: (r, e) => handleDashboardOverview(r, e, null) },
  // Observatory intel-feed default — what the ops client
  // (hooks/useObservatoryEvents.ts, shared by the headline bar and the event
  // rail's 1h view) sends: `period=1h&limit=40`, every kind. The route hands
  // the handler the caller's role; analyst / admin / super_admin
  // (manage_takedowns) share the warmed key. The reordered / param-less
  // spellings pin the handler's key canonicalisation (the client sends the
  // first form; section 4 pins that against its source).
  ...(["analyst", "admin", "super_admin"] as UserRole[]).flatMap((role) => [
    { warm: "/api/observatory/events?period=1h&limit=40", client: "/api/observatory/events?period=1h&limit=40", source: `useObservatoryEvents default (${role})`, handler: eventsAs(role) },
    { warm: "/api/observatory/events?period=1h&limit=40", client: "/api/observatory/events?limit=40&period=1h", source: `events key canonicalisation, reordered (${role})`, handler: eventsAs(role) },
  ]),
  { warm: "/api/observatory/events?period=1h&limit=40", client: "/api/observatory/events", source: "events key canonicalisation, defaults", handler: eventsAs("analyst") },
];

function eventsAs(role: UserRole): Handler {
  return (r, e) => handleObservatoryEvents(r, e, { role });
}

describe("warm KV key === live client KV key", () => {
  for (const { warm, client, source, handler } of CLIENT_REQUESTS) {
    it(`${warm} serves ${client} (${source})`, async () => {
      const target = NAVIGATOR_WARM_TARGETS.find((t) => t.path === warm);
      expect(target, `no warm target for ${warm}`).toBeDefined();
      const warmKey = await firstCacheKey(target!.handler, warm);
      const clientKey = await firstCacheKey(handler, client);
      expect(warmKey).toBe(clientKey);
    });
  }

  it("every param-bearing warm target is covered above", () => {
    const covered = new Set(CLIENT_REQUESTS.map((c) => c.warm));
    const parameterised = NAVIGATOR_WARM_TARGETS.filter((t) => t.path.includes("?")).map((t) => t.path);
    expect(parameterised.filter((p) => !covered.has(p))).toEqual([]);
  });

  it("events: the warm writes the manage_takedowns (`td`) variant; other staff roles read their own key", async () => {
    const target = NAVIGATOR_WARM_TARGETS.find((t) => t.path.startsWith("/api/observatory/events"))!;
    const warmKey = await firstCacheKey(target.handler, target.path);
    expect(warmKey).toBe("cv:observatory_events.1h:all:g-takedown");
    for (const role of ["sales", "support", "billing", "auditor"] as UserRole[]) {
      expect(await firstCacheKey(eventsAs(role), target.path)).toBe("cv:observatory_events.1h:all:g-none");
    }
    // A different period is a different key (nothing else is warmed) ...
    expect(await firstCacheKey(eventsAs("analyst"), "/api/observatory/events?period=24h&limit=40")).not.toBe(warmKey);
    // ... but `limit` is not part of the key: any limit is served from the warmed entry (sliced per request).
    expect(await firstCacheKey(eventsAs("analyst"), "/api/observatory/events?period=1h&limit=20")).toBe(warmKey);
    expect(await firstCacheKey(eventsAs("analyst"), "/api/observatory/events?period=1h&limit=100")).toBe(warmKey);
  });

  it("regression: the pre-PR7b warm params missed the client keys", async () => {
    // threat-actors warmed ?limit=50 while the page sends ?status=active.
    expect(await firstCacheKey(handleListThreatActors, "/api/threat-actors?limit=50"))
      .not.toBe(await firstCacheKey(handleListThreatActors, "/api/threat-actors?status=active"));
    // live warmed ?limit=20 while the side panel sends ?limit=8.
    expect(await firstCacheKey(handleObservatoryLive, "/api/observatory/live?limit=20"))
      .not.toBe(await firstCacheKey(handleObservatoryLive, "/api/observatory/live?limit=8"));
  });
});

// ─── 4. Client-source drift ─────────────────────────────────────────

/** Repo `packages/` dir, resolved from this test file. */
const PACKAGES_DIR = resolve(__dirname, "../..");

interface SourceCheck {
  /** Repo-relative to `packages/`. */
  file: string;
  /** Each must match somewhere in the file. */
  present: RegExp[];
  /** Each must NOT match anywhere in the file. */
  absent?: RegExp[];
}

/**
 * Per warm path: the client source(s) whose request the warm mirrors,
 * and the param names/values it depends on. Regexes target the param
 * name + value with `\s*` between tokens so reformatting (spacing,
 * line breaks, quote-adjacent whitespace) doesn't trip them; only a
 * change to WHAT is sent does.
 *
 * Unparameterised warms assert the client requests the path as a
 * closed string literal (`'/api/agents'` — the quote right after the
 * path means no `?query` is appended).
 */
const OPS = "averrow-ops/src";
const USE_OBS = `${OPS}/hooks/useObservatory.ts`;
const URL_STATE = `${OPS}/features/observatory-v3/lib/url-state.ts`;
const SIDE_PANEL = `${OPS}/features/observatory-v3/components/SidePanel.tsx`;
const USE_OPS = `${OPS}/hooks/useOperations.ts`;
const USE_BRANDS = `${OPS}/hooks/useBrands.ts`;
const USE_TA = `${OPS}/hooks/useThreatActors.ts`;
const USE_EVENTS = `${OPS}/hooks/useObservatoryEvents.ts`;
const EVENTS_LIB = `${OPS}/features/observatory-v3/lib/events.ts`;
const OBSERVATORY_PAGE = `${OPS}/features/observatory-v3/ObservatoryV3.tsx`;
const MCP = "averrow-mcp/src/index.ts";

/** Closed string literal for `path` — any quote style, nothing after the path. */
const closedLiteral = (path: string) =>
  new RegExp(`['"\`]${path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}['"\`]`);

/**
 * Observatory hook: endpoint + `source_feed` OMITTED for the `all` view
 * (sourceParam('all') → undefined, dropped by buildObservatoryUrl) — the
 * handlers key absent source_feed as `all`, like the warm.
 */
const observatoryHook = (endpoint: string, extra: RegExp[] = []): SourceCheck => ({
  file: USE_OBS,
  present: [
    closedLiteral(endpoint),
    /\bsource_feed\s*:\s*sourceParam\(\s*source\s*\)/,
    /!source\s*\|\|\s*source\s*===\s*['"]all['"]\s*\?\s*undefined\b/,
    /\bsource\s*=\s*['"]all['"]/,
    /\bperiod\s*=\s*['"]7d['"]/,
    ...extra,
  ],
});

/** Nodes: default limit 2000 — the handler's default, so the warm needs no limit. */
const NODES_LIMIT = [/\bNODES_MAX_LIMIT\s*=\s*2_?000\b/, /\blimit\s*=\s*NODES_MAX_LIMIT\b/];
/** Heatmap: default limit 10000 — the handler's default. */
const HEATMAP_LIMIT = [/\bHEATMAP_DEFAULT_LIMIT\s*=\s*10_?000\b/, /\blimit\s*=\s*HEATMAP_DEFAULT_LIMIT\b/];

/** Period ids offered by the page (7d is the default state). */
const observatoryPeriod = (period: string): SourceCheck => ({
  file: URL_STATE,
  present: period === "7d"
    ? [/\bperiod\s*:\s*['"]7d['"]/]
    : [new RegExp(`PERIOD_IDS\\s*=\\s*\\[[^\\]]*['"]${period}['"]`)],
});

const useOperationsHook: SourceCheck = {
  file: USE_OPS,
  present: [
    /\/api\/v1\/operations\?\$\{params\}/,
    /\blimit\s*:\s*String\(\s*limit\s*\)/,
    /\boffset\s*:\s*String\(\s*offset\s*\)/,
    /\boffset\s*=\s*0\b/,
    /params\.set\(\s*['"]status['"]\s*,\s*status\s*\)/,
  ],
};

const SOURCE_CHECKS: Record<string, SourceCheck[]> = {
  // Phase A / A2 — Observatory.
  ...Object.fromEntries(
    (["7d", "24h", "30d"] as const).flatMap((period) =>
      (["nodes", "arcs", "stats"] as const).map((kind) => [
        `/api/observatory/${kind}?period=${period}`,
        [observatoryHook(`/api/observatory/${kind}`, kind === "nodes" ? NODES_LIMIT : []), observatoryPeriod(period)],
      ]),
    ),
  ),
  "/api/observatory/heatmap?period=7d": [observatoryHook("/api/observatory/heatmap", HEATMAP_LIMIT), observatoryPeriod("7d")],
  "/api/observatory/live?limit=8": [
    {
      file: USE_OBS,
      present: [closedLiteral("/api/observatory/live"), /\bLIVE_FEED_LIMIT\s*=\s*8\b/, /\blimit\s*=\s*LIVE_FEED_LIMIT\b/],
    },
    {
      file: SIDE_PANEL,
      present: [/useObservatoryLive\(/],
      // No explicit limit → LIVE_FEED_LIMIT, which the warm sends.
      absent: [/useObservatoryLive\(\s*\{[^}]*\blimit\s*:/],
    },
  ],
  "/api/v1/operations?limit=4&offset=0&status=active": [
    {
      file: SIDE_PANEL,
      present: [
        /useOperations\(\s*\{[^}]*\bstatus\s*:\s*['"]active['"][^}]*\}\s*\)/,
        /useOperations\(\s*\{[^}]*\blimit\s*:\s*4\b[^}]*\}\s*\)/,
      ],
      // No explicit offset → the hook's default 0, which the warm sends.
      absent: [/useOperations\(\s*\{[^}]*\boffset\s*:[^}]*\}\s*\)/],
    },
    useOperationsHook,
  ],
  // Phase B.
  "/api/dashboard/overview": [
    { file: MCP, present: [/\bpath\s*:\s*['"]\/api\/dashboard\/overview['"]/] },
  ],
  "/api/agents": [{ file: `${OPS}/hooks/useAgents.ts`, present: [closedLiteral("/api/agents")] }],
  "/api/v1/operations?limit=12&offset=0": [
    {
      file: `${OPS}/features/campaigns/Campaigns.tsx`,
      // `useOperations({ limit: focusId ? 100 : 12 })` — default list is 12, no status.
      present: [/useOperations\(\s*\{[^}]*\blimit\s*:[^}]*:\s*12\b[^}]*\}\s*\)/],
      absent: [/useOperations\(\s*\{[^}]*\b(status|offset)\s*:[^}]*:\s*12\b[^}]*\}\s*\)/],
    },
    useOperationsHook,
  ],
  "/api/v1/operations/stats": [{ file: USE_OPS, present: [closedLiteral("/api/v1/operations/stats")] }],
  "/api/feeds/aggregate-stats": [{ file: `${OPS}/hooks/useFeeds.ts`, present: [closedLiteral("/api/feeds/aggregate-stats")] }],
  "/api/admin/dashboard": [{ file: `${OPS}/hooks/useDashboardSnapshot.ts`, present: [closedLiteral("/api/admin/dashboard")] }],
  ...Object.fromEntries((["24h", "7d"] as const).map((w) => [
    `/api/threats/inflow?window=${w}`,
    [
      {
        file: `${OPS}/features/threats/useThreatInflow.ts`,
        present: [
          /['"`]\/api\/threats\/inflow\?window=\$\{\s*window\s*\}['"`]/,
          /\bInflowWindow\s*=\s*['"]24h['"]\s*\|\s*['"]7d['"]/,
        ],
      },
      { file: `${OPS}/features/home/TempoBand.tsx`, present: [new RegExp(`useThreatInflow\\(\\s*['"]${w}['"]\\s*\\)`)] },
    ],
  ])),
  "/api/intel/critical-banner": [{ file: `${OPS}/hooks/useCriticalBanner.ts`, present: [closedLiteral("/api/intel/critical-banner")] }],
  // Phase C.
  "/api/brands?view=top&limit=8&offset=0&range=7d": [
    {
      file: SIDE_PANEL,
      present: [
        /useBrands\(\s*\{[^}]*\bview\s*:\s*['"]top['"][^}]*\}\s*\)/,
        /useBrands\(\s*\{[^}]*\blimit\s*:\s*8\b[^}]*\}\s*\)/,
        /useBrands\(\s*\{[^}]*\btimeRange\s*:\s*period\b[^}]*\}\s*\)/,
      ],
      absent: [/useBrands\(\s*\{[^}]*\b(offset|search)\s*:[^}]*\}\s*\)/],
    },
    {
      file: USE_BRANDS,
      present: [
        /\/api\/brands\?\$\{params\}/,
        /\bview\s*=\s*['"]top['"]/,
        /\boffset\s*=\s*0\b/,
        /\btimeRange\s*=\s*['"]7d['"]/,
        /\blimit\s*:\s*String\(\s*limit\s*\)/,
        /\boffset\s*:\s*String\(\s*offset\s*\)/,
        /\brange\s*:\s*timeRange\b/,
      ],
    },
  ],
  "/api/brands/stats": [{ file: USE_BRANDS, present: [closedLiteral("/api/brands/stats")] }],
  "/api/threat-actors?status=active": [
    {
      file: `${OPS}/features/threat-actors/ThreatActors.tsx`,
      // Default (non-broadened) view sends status=active.
      present: [/\bstatus\s*:[^,}]*['"]active['"]/],
    },
    {
      file: USE_TA,
      present: [
        /params\.set\(\s*['"]status['"]\s*,\s*status\s*\)/,
        /\/api\/threat-actors\$\{\s*qs\b/,
      ],
      // The warm sends no limit/offset; a client that starts paginating
      // the list changes the key.
      absent: [/params\.set\(\s*['"](limit|offset)['"]/],
    },
  ],
  "/api/threat-actors/stats": [{ file: USE_TA, present: [closedLiteral("/api/threat-actors/stats")] }],
  "/api/brands/movers": [{ file: `${OPS}/hooks/useBrandMovers.ts`, present: [closedLiteral("/api/brands/movers")] }],
  ...Object.fromEntries((["email-security", "pressure", "composition", "posture"] as const).map((agg) => [
    `/api/brands/aggregate/${agg}`,
    [{ file: `${OPS}/hooks/useBrandAggregates.ts`, present: [closedLiteral(`/api/brands/aggregate/${agg}`)] }],
  ])),
  // Phase A — Intel Feed (headline bar + event rail). The default request is
  // exactly `period=1h&limit=40` with `kinds` dropped when there is no filter.
  "/api/observatory/events?period=1h&limit=40": [
    {
      file: USE_EVENTS,
      present: [
        closedLiteral("/api/observatory/events"),
        // Param order is period, kinds, limit (buildObservatoryUrl keeps insertion order).
        /['"]\/api\/observatory\/events['"]\s*,\s*\{\s*period\s*,\s*kinds\s*:[^}]*\blimit\s*,?\s*\}/,
        /\bkinds\s*:\s*kinds\.length\s*>\s*0\s*\?\s*kinds\.join\(\s*['"],['"]\s*\)\s*:\s*undefined\b/,
        /\bperiod\s*=\s*EVENTS_DEFAULT_PERIOD\b/,
        /\blimit\s*=\s*EVENTS_DEFAULT_LIMIT\b/,
        // 7d never polls faster than every 5 minutes; nothing polls in a background tab.
        /\bEVENTS_POLL_7D_MS\s*=\s*300_?000\b/,
        /\brefetchIntervalInBackground\s*:\s*false\b/,
      ],
    },
    {
      file: EVENTS_LIB,
      present: [/\bEVENTS_DEFAULT_PERIOD\s*:\s*EventPeriod\s*=\s*['"]1h['"]/, /\bEVENTS_DEFAULT_LIMIT\s*=\s*40\b/],
    },
    {
      file: OBSERVATORY_PAGE,
      // The headline bar asks with no period / kinds / limit, so it lands on the warmed key.
      present: [/useObservatoryEvents\(\s*\{\s*enabled\s*:[^}]*\}\s*\)/],
      absent: [/useObservatoryEvents\(\s*\{[^}]*\b(period|kinds|limit)\s*:/],
    },
  ],
};

const sourceCache = new Map<string, string>();
function readSource(file: string): string {
  let src = sourceCache.get(file);
  if (src === undefined) {
    src = readFileSync(resolve(PACKAGES_DIR, file), "utf-8");
    sourceCache.set(file, src);
  }
  return src;
}

/** Human-readable list of every failed expectation for `check` against `src`. */
function sourceViolations(check: SourceCheck, src: string): string[] {
  const out: string[] = [];
  for (const re of check.present) if (!re.test(src)) out.push(`${check.file}: missing ${re}`);
  for (const re of check.absent ?? []) if (re.test(src)) out.push(`${check.file}: unexpected ${re}`);
  return out;
}

function opsSourceFiles(): string[] {
  const root = resolve(PACKAGES_DIR, OPS);
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => `${OPS}/${f}`);
}

describe("client source still sends what each warm mirrors", () => {
  it("every warm target has a client source check (no warm is allowed to lack a consumer)", () => {
    const missing = NAVIGATOR_WARM_TARGETS.map((t) => t.path).filter((p) => !SOURCE_CHECKS[p]);
    expect(missing).toEqual([]);
    for (const p of Object.keys(SOURCE_CHECKS)) {
      expect(NAVIGATOR_WARM_TARGETS.some((t) => t.path === p), `stale source check ${p}`).toBe(true);
    }
  });

  it("the events endpoint is requested from exactly one place in the ops client (the shared hook the warm mirrors)", () => {
    const requested = closedLiteral("/api/observatory/events");
    const users = opsSourceFiles().filter((f) => requested.test(readSource(f)));
    expect(users).toEqual([USE_EVENTS]);
  });

  for (const [warm, checks] of Object.entries(SOURCE_CHECKS)) {
    it(`${warm} — client source unchanged`, () => {
      const violations = checks.flatMap((c) => sourceViolations(c, readSource(c.file)));
      expect(
        violations,
        `client drifted from warm ${warm}; update the client or NAVIGATOR_WARM_TARGETS + CLIENT_REQUESTS`,
      ).toEqual([]);
    });
  }

  // Mutation check: apply a realistic client edit to an in-memory copy of
  // the real source (the ops files are never touched) and confirm the
  // matching check now reports it. Guards against regexes that silently
  // match anything.
  const MUTATIONS: Array<{ warm: string; file: string; from: RegExp; to: string }> = [
    { warm: "/api/observatory/live?limit=8", file: USE_OBS, from: /LIVE_FEED_LIMIT = 8/, to: "LIVE_FEED_LIMIT = 10" },
    { warm: "/api/observatory/nodes?period=7d", file: USE_OBS, from: /source_feed: sourceParam/g, to: "feed: sourceParam" },
    { warm: "/api/observatory/stats?period=7d", file: USE_OBS, from: /\? undefined : source/g, to: "? 'all' : source" },
    { warm: "/api/observatory/nodes?period=7d", file: USE_OBS, from: /NODES_MAX_LIMIT = 2_?000/, to: "NODES_MAX_LIMIT = 500" },
    { warm: "/api/observatory/heatmap?period=7d", file: USE_OBS, from: /HEATMAP_DEFAULT_LIMIT = 10_?000/, to: "HEATMAP_DEFAULT_LIMIT = 5_000" },
    { warm: "/api/observatory/arcs?period=30d", file: URL_STATE, from: /'30d'/, to: "'60d'" },
    { warm: "/api/v1/operations?limit=4&offset=0&status=active", file: SIDE_PANEL, from: /status: 'active', limit: 4/, to: "status: 'active', limit: 5" },
    { warm: "/api/v1/operations?limit=4&offset=0&status=active", file: USE_OPS, from: /params\.set\('status'/, to: "params.set('state'" },
    { warm: "/api/v1/operations?limit=12&offset=0", file: `${OPS}/features/campaigns/Campaigns.tsx`, from: /: 12 \}/, to: ": 20 }" },
    { warm: "/api/brands?view=top&limit=8&offset=0&range=7d", file: SIDE_PANEL, from: /view: 'top', limit: 8/, to: "view: 'top', limit: 8, offset: 8" },
    { warm: "/api/threat-actors?status=active", file: USE_TA, from: /if \(status\) params\.set\('status', status\);/, to: "if (status) params.set('status', status); params.set('limit', '50');" },
    { warm: "/api/agents", file: `${OPS}/hooks/useAgents.ts`, from: /'\/api\/agents'/, to: "'/api/agents?include=retired'" },
    { warm: "/api/observatory/events?period=1h&limit=40", file: EVENTS_LIB, from: /EVENTS_DEFAULT_LIMIT = 40/, to: "EVENTS_DEFAULT_LIMIT = 50" },
    { warm: "/api/observatory/events?period=1h&limit=40", file: EVENTS_LIB, from: /EVENTS_DEFAULT_PERIOD: EventPeriod = '1h'/, to: "EVENTS_DEFAULT_PERIOD: EventPeriod = '24h'" },
    { warm: "/api/observatory/events?period=1h&limit=40", file: USE_EVENTS, from: /period,\n    kinds:/, to: "kinds: undefined,\n    period,\n    kinds:" },
    { warm: "/api/observatory/events?period=1h&limit=40", file: USE_EVENTS, from: /EVENTS_POLL_7D_MS = 300_000/, to: "EVENTS_POLL_7D_MS = 30_000" },
    { warm: "/api/observatory/events?period=1h&limit=40", file: OBSERVATORY_PAGE, from: /useObservatoryEvents\(\{ enabled: !wall \}\)/, to: "useObservatoryEvents({ limit: 20, enabled: !wall })" },
    { warm: "/api/brands/stats", file: USE_BRANDS, from: /'\/api\/brands\/stats'/, to: "`/api/brands/stats?range=${r}`" },
  ];

  for (const { warm, file, from, to } of MUTATIONS) {
    it(`mutation ${file.split("/").pop()} ${from} → ${to} is caught for ${warm}`, () => {
      const original = readSource(file);
      const mutated = original.replace(from, to);
      expect(mutated, `mutation pattern ${from} no longer matches ${file}`).not.toBe(original);
      const checks = SOURCE_CHECKS[warm].filter((c) => c.file === file);
      expect(checks.length).toBeGreaterThan(0);
      expect(checks.flatMap((c) => sourceViolations(c, original))).toEqual([]);
      expect(checks.flatMap((c) => sourceViolations(c, mutated)).length).toBeGreaterThan(0);
    });
  }
});
