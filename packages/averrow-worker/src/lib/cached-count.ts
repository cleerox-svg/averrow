// Averrow — KV-backed counter cache
//
// Generic helper for caching the result of expensive `SELECT COUNT(*)`
// queries against the threats table (and any other counter that
// tolerates a few seconds of staleness). Replaces ad-hoc per-handler
// cache code and the legacy `system_metrics` D1-backed counter cache —
// KV reads do not count against the D1 budget, so every cache hit
// shaves rows-read from the platform's main D1 spend.
//
// Design rules:
//   - Eventual-consistency is fine. Counters are tile/dashboard data;
//     a 60s lag is invisible to the operator.
//   - On any KV failure (get OR put) the helper falls through to the
//     compute path. We never serve a stale value from a previous
//     compute when KV is unavailable, and we never crash the request.
//   - TTL is per-call, not global, so callers can pick a freshness
//     budget appropriate to the underlying drift rate. Total threat
//     count drifts <0.1%/min so 60-300s is generous; less-volatile
//     counters (brands, providers) can use 3600s.
//   - Hit/miss is recorded in a tiny KV ring so we can verify the
//     cache is doing real work after deploy. The ring is best-effort —
//     a write failure here must not affect the response path.
//
// Usage:
//   const total = await cachedCount(env, 'count.threats.total', 60,
//     () => env.DB.prepare('SELECT COUNT(*) AS n FROM threats')
//       .first<{ n: number }>().then(r => r?.n ?? 0));
//
// See `docs/ARCHITECTURE.md` and `CLAUDE.md` §8 for the canonical
// pattern and migration story.

import type { Env } from "../types";

const CACHE_PREFIX = "cc:"; // namespace KV keys to avoid collision with other caches
const STATS_KEY = "cc:_stats"; // small ring-buffer for hit/miss observability
const STATS_RING_SIZE = 50;

/**
 * Freshness budget for the shared `count.threats.total` key (6h).
 *
 * cachedCount checks freshness against the CALLER's TTL, so every caller of
 * one key must pass the same TTL — a shorter one rejects entries the others
 * warmed and forces a full-table COUNT(*) over threats (~1.25M rows). All
 * callers import this constant so they cannot drift. Every caller uses the
 * total for display or diagnostics (dashboard/admin/public tiles, health,
 * milestones, sentinel + enrichment run summaries); none gates work on it,
 * so a few hours of lag on a number that grows <1%/h is invisible.
 */
export const THREATS_TOTAL_TTL_S = 21600;

/**
 * Shared TTL of `count.threats.active` (11h). Every computing caller
 * (handlers/dashboard.ts overview, handlers/admin/stats.ts) and the
 * peek-only Cartographer log line pass this constant, for the same reason
 * as THREATS_TOTAL_TTL_S. Each recompute is a ~1.85M-row index walk (prod,
 * 2026-12-08), and Navigator's 15-min Phase B dashboard-overview warm is
 * the reader that pays it: at 6h that was ~7.4M rows/day. At 11h it is
 * ~4M. 11h is deliberately not a multiple of THREATS_TOTAL_TTL_S (6h), so
 * the two ~1.9M-row counters stop lapsing on the same warm every time.
 * Trade-off: the active-threat headline can lag by up to 11h (was 6h); it
 * moves by a few % per day and gates no work.
 */
export const THREATS_ACTIVE_TTL_S = 39_600;

interface CachedEntry {
  /** Integer value being cached. */
  v: number;
  /** Epoch ms when the entry was written — used to compute age in diagnostics. */
  t: number;
}

/**
 * Read a counter from KV if fresh, otherwise run `compute`, write the
 * result back, and return it. On any KV error the helper falls through
 * to `compute()` — never crashes, never returns stale data.
 *
 * @param env          Worker environment (provides `CACHE` KV binding)
 * @param key          Stable cache key (e.g. `count.threats.total`)
 * @param ttlSeconds   Freshness budget. Pass `0` to bypass cache entirely
 *                     (useful as a kill-switch without code changes).
 * @param compute      Async function to run on a miss. Should return the
 *                     fresh integer value.
 */
export async function cachedCount(
  env: Env,
  key: string,
  ttlSeconds: number,
  compute: () => Promise<number>,
): Promise<number> {
  // Bypass: TTL of 0 (or negative) means never use the cache. Lets
  // operators kill-switch a key by setting the TTL to 0 in code.
  if (ttlSeconds <= 0) {
    const value = await compute();
    void recordStat(env, "bypass");
    return value;
  }

  const cacheKey = CACHE_PREFIX + key;

  // GET — never throw out to the caller.
  let cached: CachedEntry | null = null;
  try {
    const raw = await env.CACHE.get(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw) as CachedEntry;
      const ageSeconds = (Date.now() - parsed.t) / 1000;
      if (ageSeconds < ttlSeconds) {
        cached = parsed;
      }
    }
  } catch {
    // KV transient — fall through to compute. Don't log every failure;
    // KV is generally rock-solid, and noisy logs would obscure real issues.
  }

  if (cached) {
    void recordStat(env, "hit");
    return cached.v;
  }

  // MISS — compute fresh value.
  const value = await compute();
  void recordStat(env, "miss");

  // PUT — best-effort. If this fails, the caller still gets the
  // correct fresh value; next request will just be another miss.
  try {
    const entry: CachedEntry = { v: value, t: Date.now() };
    // expirationTtl gives KV its own GC trigger so dead keys don't
    // accumulate. We pad it slightly past ttlSeconds so a request
    // racing past the TTL boundary still finds the entry to overwrite.
    await env.CACHE.put(cacheKey, JSON.stringify(entry), {
      expirationTtl: Math.max(ttlSeconds * 2, 60),
    });
  } catch {
    // Non-fatal.
  }

  return value;
}

/**
 * Read a counter from KV WITHOUT ever computing it. Returns `null` when
 * the key is absent, unparseable, or older than `ttlSeconds`.
 *
 * Use from a caller that wants the number for logging/telemetry but must
 * not be the one that pays for it. Two cases in practice:
 *
 *   1. The caller runs as a HERD. `cachedCount` is a read-through cache
 *      with no single-flight: when N instances of the same agent reach
 *      the same key before any of them has written it, all N recompute.
 *      No TTL can suppress that — the misses scale with the invocation
 *      count, not the TTL boundary count. A herd member should peek; a
 *      single designated instance should be the one to `cachedCount`.
 *      (See agents/cartographer.ts Phase 2 for the worked example.)
 *
 *   2. The key is SHARED and owned by cheaper/more frequent callers
 *      (e.g. `count.threats.active`, warmed by the navigator-pre-warmed
 *      dashboard). A secondary reader that only wants to log the number
 *      should never be the one to trigger the full-table scan.
 *
 * Deliberately records NO hit/miss stat: a peek never computes, so
 * counting it would skew `cached_count.hit_rate`, whose whole purpose is
 * to tell operators how many D1 recomputes the cache is suppressing.
 */
export async function peekCount(
  env: Env,
  key: string,
  ttlSeconds: number,
): Promise<number | null> {
  if (ttlSeconds <= 0) return null;
  try {
    const raw = await env.CACHE.get(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedEntry>;
    if (typeof parsed?.v !== "number" || typeof parsed?.t !== "number") return null;
    return (Date.now() - parsed.t) / 1000 < ttlSeconds ? parsed.v : null;
  } catch {
    // KV transient / missing binding — the caller logs `null`, which is
    // the correct answer for "nobody has warmed this yet".
    return null;
  }
}

/**
 * Like `peekCount`, but also returns the entry's write time (`t`, epoch ms)
 * so a caller can judge freshness on its own terms (e.g. "computed within
 * the last 90 min") independently of the key's TTL. Never computes, records
 * no stat; null when absent, unparseable, older than `ttlSeconds`, or on any
 * KV error.
 */
export async function peekCountEntry(
  env: { CACHE?: KVNamespace },
  key: string,
  ttlSeconds: number,
): Promise<{ v: number; t: number } | null> {
  if (ttlSeconds <= 0 || !env.CACHE) return null;
  try {
    const raw = await env.CACHE.get(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedEntry>;
    if (typeof parsed?.v !== "number" || typeof parsed?.t !== "number") return null;
    return (Date.now() - parsed.t) / 1000 < ttlSeconds ? { v: parsed.v, t: parsed.t } : null;
  } catch {
    return null;
  }
}

/**
 * Prime the counter cache with a value that was already computed by an
 * authoritative write path, so the next `cachedCount` read of the same
 * key is a hit instead of re-running the expensive scan.
 *
 * Use when a caller has JUST produced the true count as a side effect of
 * doing real work (e.g. the geoip refresh workflow's post-import live-row
 * count) and wants to save downstream readers — diagnostics,
 * `getGeoMmdbStatus` — from re-scanning the same table.
 *
 * The stored envelope shape + KV key prefix + padded `expirationTtl` are
 * IDENTICAL to the PUT path in `cachedCount`, so a subsequent
 * `cachedCount(env, key, ttlSeconds, …)` parses this as a fresh hit.
 * Keep the `ttlSeconds` passed here equal to the reader's TTL. Never throws:
 * a missing `CACHE` binding or a KV failure is swallowed, exactly like
 * `cachedCount`'s own PUT — priming the cache must never break the caller.
 * Resolves true only when the KV put resolved; false when `ttlSeconds <= 0`,
 * CACHE is unbound, or the put threw (a caller whose job is the cached count,
 * e.g. Navigator's DNS-drainable recount, reports that as a failed save).
 *
 * Typed against a minimal `{ CACHE?: KVNamespace }` (rather than the full
 * `Env`) so narrow Workflow env shapes with an optional CACHE binding can
 * seed too.
 */
export async function seedCount(
  env: { CACHE?: KVNamespace },
  key: string,
  value: number,
  ttlSeconds: number,
): Promise<boolean> {
  if (ttlSeconds <= 0 || !env.CACHE) return false;
  try {
    const entry: CachedEntry = { v: value, t: Date.now() };
    await env.CACHE.put(CACHE_PREFIX + key, JSON.stringify(entry), {
      expirationTtl: Math.max(ttlSeconds * 2, 60),
    });
    return true;
  } catch {
    // Non-fatal — same contract as cachedCount's PUT.
    return false;
  }
}

/**
 * Drop a cached count so the next `cachedCount` call recomputes it (a writer
 * that just changed the counted rows). Best-effort: never throws.
 */
export async function invalidateCount(env: { CACHE?: KVNamespace }, key: string): Promise<void> {
  if (!env.CACHE) return;
  try {
    await env.CACHE.delete(CACHE_PREFIX + key);
  } catch {
    // Non-fatal — the TTL bounds the staleness.
  }
}

/**
 * Snapshot of cache hit/miss stats over the recent ring window. Used
 * by `/api/internal/platform-diagnostics` to verify the cache is
 * doing meaningful work after deploy.
 */
export interface CachedCountStats {
  hits: number;
  misses: number;
  bypasses: number;
  ring_size: number;
  /** hits / (hits + misses) — null when ring is empty. */
  hit_rate: number | null;
}

export async function getCachedCountStats(env: Env): Promise<CachedCountStats> {
  try {
    const raw = await env.CACHE.get(STATS_KEY);
    if (!raw) {
      return { hits: 0, misses: 0, bypasses: 0, ring_size: 0, hit_rate: null };
    }
    const ring = JSON.parse(raw) as Array<"hit" | "miss" | "bypass">;
    const hits = ring.filter((s) => s === "hit").length;
    const misses = ring.filter((s) => s === "miss").length;
    const bypasses = ring.filter((s) => s === "bypass").length;
    const denom = hits + misses;
    return {
      hits,
      misses,
      bypasses,
      ring_size: ring.length,
      hit_rate: denom > 0 ? Math.round((hits / denom) * 1000) / 10 : null,
    };
  } catch {
    return { hits: 0, misses: 0, bypasses: 0, ring_size: 0, hit_rate: null };
  }
}

// ─── Internal: hit/miss recording ─────────────────────────────────
//
// A fixed-size ring of recent outcomes. Bounded write rate, bounded
// storage. Concurrent writes can race — KV reads/writes aren't atomic —
// but for a stats counter that's fine; we'll lose a few samples and
// the rate stays representative.
async function recordStat(env: Env, outcome: "hit" | "miss" | "bypass"): Promise<void> {
  try {
    const raw = await env.CACHE.get(STATS_KEY);
    const ring = raw ? (JSON.parse(raw) as Array<string>) : [];
    ring.push(outcome);
    while (ring.length > STATS_RING_SIZE) ring.shift();
    await env.CACHE.put(STATS_KEY, JSON.stringify(ring), {
      // Long enough that idle environments still keep stats; short
      // enough that the ring rolls over after a quiet period.
      expirationTtl: 86_400,
    });
  } catch {
    // Stats are observability — never fail the response path because of them.
  }
}
