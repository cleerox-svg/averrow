// Averrow — KV-backed JSON value cache
//
// Generic helper for caching arbitrary JSON-serializable results from
// expensive D1 queries. Sister utility to `lib/cached-count.ts` —
// same TTL/fallthrough/observability semantics, but the value can be
// any shape (arrays, objects, nested) instead of a single integer.
//
// Use for handler responses, list-of-rows results, multi-column
// aggregates, etc. KV reads don't count against the D1 budget so
// every cache hit shaves a full query off the platform's main D1
// spend.
//
// Usage:
//   const recent = await cachedValue<Array<{ agent_id: string; last: string }>>(
//     env, 'agents.last_output_per_agent', 60,
//     async () => {
//       const res = await env.DB.prepare(
//         `SELECT agent_id, MAX(created_at) AS last FROM agent_outputs
//          WHERE created_at >= datetime('now', '-30 days') GROUP BY agent_id`
//       ).all<{ agent_id: string; last: string }>();
//       return res.results;
//     });
//
// Design rules (mirror cached-count.ts):
//   - Eventual-consistency is fine. If you need strict freshness,
//     pass a small TTL (60s).
//   - On any KV failure (get OR put) the helper falls through to the
//     compute path. Never crashes, never returns stale data on KV
//     errors — just slower.
//   - TTL is per-call; pass `0` to bypass the cache (kill-switch).
//   - Hit/miss/bypass outcomes recorded into the same KV stats ring
//     used by `cached-count.ts` so platform diagnostics show a
//     unified `cached_count.hit_rate` covering both helpers.
//
// See `docs/ARCHITECTURE.md` and `CLAUDE.md` §8 for the canonical
// pattern and migration story.

import type { Env } from "../types";
import { refreshAfterSeconds } from "./cache-refresh";

const CACHE_PREFIX = "cv:"; // distinct namespace from cc: (counter cache)
const STATS_KEY = "cc:_stats"; // shared stats ring with cached-count.ts
const STATS_RING_SIZE = 50;
const LOCK_PREFIX = "cvlock:"; // single-flight refill locks

/** Upper bound on a single-flight wait — far under the ~100s edge timeout. */
export const SINGLE_FLIGHT_MAX_WAIT_MS = 10_000;

/**
 * Opt-in stale-while-revalidate for `cachedValue` (see its doc): `ttlSeconds`
 * becomes how long an entry may be SERVED, `freshSeconds` how long it is
 * served without a refresh.
 */
export interface StaleWhileRevalidateOptions {
  /** Max entry age (s) served without a refresh — the endpoint's freshness promise. */
  freshSeconds: number;
  /**
   * `ExecutionContext.waitUntil`. With it, an entry older than
   * `freshSeconds` (but younger than `ttlSeconds`) is returned at once and
   * ONE caller — the holder of the `cvlock:` refill lock — recomputes it in
   * the background. Without it (no ExecutionContext) the entry is
   * recomputed inline, i.e. plain `freshSeconds` TTL semantics.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** KV TTL of the background-refill lock (KV minimum 60s). Default 60. */
  lockTtlSeconds?: number;
}

/** Opt-in single-flight refill for `cachedValue` (see its doc). */
export interface SingleFlightOptions {
  /** KV TTL of the refill lock (KV minimum 60s). Bounds how long a crashed holder's lock lingers. */
  lockTtlSeconds: number;
  /**
   * Only when there is NO entry at all (cold key) and another caller holds
   * the lock: how long to wait for its write before computing anyway.
   * Clamped to SINGLE_FLIGHT_MAX_WAIT_MS.
   */
  waitMs: number;
  /** Re-read interval during that wait. Default 1000ms. */
  pollMs?: number;
  /**
   * Cold key, lock held, and the wait ran out with no write: `compute`
   * (default, fail-open) computes here anyway; `throw` throws
   * SingleFlightBusyError instead. Use `throw` for a compute that is
   * expensive enough that a second concurrent run would hurt (e.g. a
   * whole-table walk that takes about as long as the wait): the caller
   * degrades and retries later while the holder finishes. Waiters poll for
   * the entry, not the lock, so they also throw when the holder's compute
   * failed (lock released, nothing written): under overload that is the
   * intended back-off. A crashed
   * holder's lock still expires after `lockTtlSeconds`, after which the
   * next caller takes it and computes.
   */
  onColdWaitExpired?: "compute" | "throw";
}

/** Thrown by `cachedValue` with `singleFlight.onColdWaitExpired: 'throw'` (see there). */
export class SingleFlightBusyError extends Error {
  constructor(key: string) {
    super(`cachedValue ${key}: another caller is computing it (single-flight lock held, no value yet)`);
    this.name = "SingleFlightBusyError";
  }
}

interface CachedEntry<T> {
  /** Cached payload. JSON-serializable. */
  v: T;
  /** Epoch ms when the entry was written. */
  t: number;
  /**
   * Epoch ms of the original write when `t` was re-stamped by a
   * `keepExistingWhen` back-off (absent otherwise). Bounds how long a kept
   * entry can live: never past `w + 2 * ttlSeconds`.
   */
  w?: number;
}

/**
 * Read a JSON value from KV if fresh, otherwise run `compute`, write
 * the result back, and return it. On any KV error the helper falls
 * through to `compute()` — never crashes, never returns stale data
 * (except via the opt-in `singleFlight` / `staleWhileRevalidate` /
 * `keepExistingWhen` options below).
 *
 * @param env          Worker environment (provides `CACHE` KV binding)
 * @param key          Stable cache key (e.g. `agents.last_output_per_agent`)
 * @param ttlSeconds   Freshness budget. Pass `0` to bypass cache entirely.
 * @param compute      Async function to run on a miss. Should return
 *                     the JSON-serializable value to cache.
 * @param opts.ttlFor  Optional per-result freshness: return a SHORTER ttl (seconds) for a
 *                     result that should not live the full `ttlSeconds` (e.g. a degraded
 *                     response). The entry is stamped as if written `ttlSeconds - ttlFor`
 *                     ago, so readers (who only know `ttlSeconds`) treat it as expired
 *                     after `ttlFor`. A value <= 0 skips the write. Never lengthens.
 * @param opts.keepExistingWhen Optional "don't overwrite good data with bad" guard.
 *                     When it returns true for the freshly computed value (e.g. a
 *                     degraded/partial result) AND an entry for the key is still in
 *                     KV (fresh or expired) whose value it returns false for, that
 *                     existing value is returned instead of writing the fresh one.
 *                     With `ttlFor` set, the kept entry is re-stamped fresh for
 *                     `ttlFor(fresh)` seconds (a refill back-off), keeping its
 *                     original write time in `w`; its KV expiry never passes
 *                     `w + 2 * ttlSeconds` (assumes the kept entry was written with
 *                     the full `ttlSeconds`). If the key changed since it was read
 *                     (another caller refilled), nothing is written. With no usable entry
 *                     (cold key, or the existing one also matches) the fresh value
 *                     is written as usual (subject to `ttlFor`). Uses the entry this
 *                     call last read: the first read, or the single-flight lock
 *                     holder's re-read. Omitted = always write (default), i.e.
 *                     exactly the behaviour without this option.
 *                     Staleness: the kept entry may be EXPIRED (it stays in KV for
 *                     2× its TTL), so with this option a caller WITHOUT
 *                     `singleFlight` can also serve data up to `2 * ttlSeconds` old
 *                     while its refills keep coming back degraded (e.g. a D1
 *                     overload) — the same bound `singleFlight` already has.
 *                     Within the last 60s of the kept entry's KV life no back-off
 *                     is written (KV's 60s minimum `expirationTtl` would outlive
 *                     it), so each request in that minute recomputes; once it
 *                     expires the key is cold and a degraded value is written.
 * @param opts.singleFlight Optional best-effort refill lock with
 *                     stale-while-revalidate. On an expired entry: if another
 *                     caller holds the lock, the STALE value is returned at once
 *                     (entries stay in KV for 2× their TTL, so stale ≤ 2× TTL
 *                     old); otherwise this caller takes the lock, re-reads, and
 *                     recomputes. Only a cold key (no entry at all) with the
 *                     lock held waits — at most `waitMs` (≤10s) — then computes.
 *                     Fails open on KV errors. With `keepExistingWhen` (and the
 *                     SWR window of `staleWhileRevalidate`), one of the cases
 *                     where the helper can return data older than `ttlSeconds`.
 * @param opts.staleWhileRevalidate Serve-stale-then-refresh: see
 *                     StaleWhileRevalidateOptions. `ttlSeconds` is then the
 *                     max servable age (keep it >= the warm interval) and
 *                     `freshSeconds` the live freshness. Ignored on a
 *                     `refresh` (warm) call.
 * @param opts.refresh Refresh-ahead for a Navigator warm (pass
 *                     `isCacheRefresh(request)`): the entry is treated as
 *                     expired once it is `refreshAfterSeconds(ttlSeconds)` old
 *                     (lib/cache-refresh.ts), so a warm on a cadence ≤ the TTL
 *                     recomputes the key before live readers see it lapse.
 *                     Live callers leave it unset.
 */
export async function cachedValue<T>(
  env: Env,
  key: string,
  ttlSeconds: number,
  compute: () => Promise<T>,
  opts: {
    ttlFor?: (value: T) => number;
    keepExistingWhen?: (value: T) => boolean;
    singleFlight?: SingleFlightOptions;
    refresh?: boolean;
    staleWhileRevalidate?: StaleWhileRevalidateOptions;
  } = {},
): Promise<T> {
  if (ttlSeconds <= 0) {
    const value = await compute();
    void recordStat(env, "bypass");
    return value;
  }

  const cacheKey = CACHE_PREFIX + key;
  // Refresh-ahead (Navigator warm): an entry counts as fresh only until
  // refreshAfterSeconds(ttl), so the warm recomputes it before it expires.
  // Stale-while-revalidate: a live read is fresh only for `freshSeconds`
  // (a warm keeps the refresh-ahead rule on the full TTL).
  const swr = opts.refresh ? undefined : opts.staleWhileRevalidate;
  const freshFor = opts.refresh
    ? refreshAfterSeconds(ttlSeconds)
    : swr
      ? Math.min(swr.freshSeconds, ttlSeconds)
      : ttlSeconds;

  /** The stored entry (fresh or expired-but-still-in-KV), or null. */
  const readEntry = async (): Promise<{ entry: CachedEntry<T>; fresh: boolean; servable: boolean } | null> => {
    try {
      const raw = await env.CACHE.get(cacheKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CachedEntry<T>;
        const ageSeconds = (Date.now() - parsed.t) / 1000;
        return { entry: parsed, fresh: ageSeconds < freshFor, servable: ageSeconds < ttlSeconds };
      }
    } catch {
      // KV transient — fall through to compute.
    }
    return null;
  };

  const first = await readEntry();
  if (first?.fresh) {
    void recordStat(env, "hit");
    return first.entry.v;
  }

  // The newest entry this call has seen (expired, since a fresh one returned
  // above). Updated by the single-flight lock holder's re-read.
  let existing: CachedEntry<T> | null = first?.entry ?? null;

  const computeAndStore = async (): Promise<T> => {
    const value = await compute();
    void recordStat(env, "miss");

    if (
      opts.keepExistingWhen &&
      existing &&
      opts.keepExistingWhen(value) &&
      !opts.keepExistingWhen(existing.v)
    ) {
      // Keep the existing (good, possibly stale) value. Back off the next
      // refill by re-stamping it fresh for `ttlFor(value)` seconds (e.g. 60s
      // for a degraded result) — otherwise, under the overload that degraded
      // this refill, the very next request would recompute again at once.
      // The KV expiry stays bounded by the entry's ORIGINAL write.
      const backoff = opts.ttlFor ? Math.min(ttlSeconds, opts.ttlFor(value)) : 0;
      if (backoff > 0) {
        const writtenAt = existing.w ?? existing.t;
        const remaining = Math.floor((writtenAt + ttlSeconds * 2000 - Date.now()) / 1000);
        if (remaining >= 60) {
          try {
            // Another caller may have refilled the key while we computed; never
            // clobber a newer entry with this older value.
            const current = await env.CACHE.get(cacheKey);
            const cur = current ? (JSON.parse(current) as CachedEntry<T>) : null;
            if (!cur || cur.t !== existing.t || (cur.w ?? null) !== (existing.w ?? null)) {
              return cur && !opts.keepExistingWhen(cur.v) ? cur.v : existing.v;
            }
            const kept: CachedEntry<T> = {
              v: existing.v,
              t: Date.now() - (ttlSeconds - backoff) * 1000,
              w: writtenAt,
            };
            await env.CACHE.put(cacheKey, JSON.stringify(kept), { expirationTtl: remaining });
          } catch {
            // Non-fatal: the entry stays as it was.
          }
        }
      }
      return existing.v;
    }

    const effective = opts.ttlFor ? Math.min(ttlSeconds, opts.ttlFor(value)) : ttlSeconds;
    if (effective <= 0) return value;
    try {
      const entry: CachedEntry<T> = { v: value, t: Date.now() - (ttlSeconds - effective) * 1000 };
      await env.CACHE.put(cacheKey, JSON.stringify(entry), {
        expirationTtl: Math.max(effective * 2, 60),
      });
    } catch {
      // Non-fatal.
    }

    return value;
  };

  const lockKey = LOCK_PREFIX + key;

  // Stale-while-revalidate (opt-in): serve a stale-but-servable entry now;
  // the caller that takes the refill lock recomputes it under waitUntil,
  // everyone else just serves the stale value. Best-effort like singleFlight
  // (KV is not transactional) and fail-open.
  if (swr?.waitUntil && first?.servable) {
    let held = false;
    try {
      held = (await env.CACHE.get(lockKey)) !== null;
    } catch {
      held = false;
    }
    if (!held) {
      let locked = false;
      try {
        await env.CACHE.put(lockKey, String(Date.now()), {
          expirationTtl: Math.max(swr.lockTtlSeconds ?? 60, 60),
        });
        locked = true;
      } catch {
        // Fail open — refill without the lock.
      }
      swr.waitUntil((async () => {
        try {
          await computeAndStore();
        } catch {
          // Background refill failed: the stale entry keeps serving until ttlSeconds.
        } finally {
          if (locked) {
            try { await env.CACHE.delete(lockKey); } catch { /* expires on its TTL */ }
          }
        }
      })());
    }
    void recordStat(env, "hit");
    return first.entry.v;
  }

  // Single-flight (opt-in), stale-while-revalidate: only one caller
  // refills an expensive key while the rest keep serving the expired entry.
  // KV is not transactional, so this is best-effort — it collapses the
  // common "several tabs miss at once" herd, not every race — and fails
  // open: a KV error, or a cold key whose lock holder hasn't written within
  // `waitMs`, falls through to computing here.
  let ownLock = false;
  if (opts.singleFlight) {
    const sf = opts.singleFlight;
    let held = false;
    try {
      held = (await env.CACHE.get(lockKey)) !== null;
    } catch {
      held = false;
    }
    if (held) {
      if (first) {
        // Someone is already refilling: serve the stale value, no wait.
        void recordStat(env, "hit");
        return first.entry.v;
      }
      // Cold key: nothing to serve. Wait briefly for the holder's write.
      const deadline = Date.now() + Math.min(sf.waitMs, SINGLE_FLIGHT_MAX_WAIT_MS);
      const pollMs = sf.pollMs ?? 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        const filled = await readEntry();
        if (filled) {
          void recordStat(env, "hit");
          return filled.entry.v;
        }
      }
      if (sf.onColdWaitExpired === "throw") throw new SingleFlightBusyError(key);
    } else {
      try {
        await env.CACHE.put(lockKey, String(Date.now()), {
          expirationTtl: Math.max(sf.lockTtlSeconds, 60),
        });
        ownLock = true;
      } catch {
        // Fail open — compute without the lock.
      }
      if (ownLock) {
        // Another caller may have finished a refill between our first read
        // and taking the lock.
        const again = await readEntry();
        // A null re-read is a KV miss or a KV error; keep the first read's
        // entry in the latter case rather than writing over good data.
        if (again) existing = again.entry;
        if (again?.fresh) {
          try { await env.CACHE.delete(lockKey); } catch { /* expires on its TTL */ }
          void recordStat(env, "hit");
          return again.entry.v;
        }
      }
    }
  }

  try {
    return await computeAndStore();
  } finally {
    if (ownLock) {
      try {
        await env.CACHE.delete(lockKey);
      } catch {
        // Lock expires on its own TTL.
      }
    }
  }
}

/** The KV key `cachedValue(env, key, …)` stores under — for callers that delete it. */
export function cachedValueKvKey(key: string): string {
  return CACHE_PREFIX + key;
}

/**
 * Read a `cachedValue` entry WITHOUT computing on a miss: the stored value and
 * when it was computed (epoch ms), or null when absent, unparsable or older
 * than `ttlSeconds`. For readers whose value is produced only by a background
 * job (seedValue) and must never run the expensive compute in-request. No
 * hit/miss stat. Never throws.
 */
export async function peekValue<T>(
  env: { CACHE?: KVNamespace },
  key: string,
  ttlSeconds: number,
): Promise<{ v: T; t: number } | null> {
  if (ttlSeconds <= 0 || !env.CACHE) return null;
  try {
    const raw = await env.CACHE.get(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedEntry<T>>;
    if (typeof parsed?.t !== "number" || parsed.v === undefined) return null;
    return (Date.now() - parsed.t) / 1000 < ttlSeconds ? { v: parsed.v as T, t: parsed.t } : null;
  } catch {
    return null;
  }
}

/**
 * Write a value into the `cachedValue` cache from an authoritative path,
 * so the next `cachedValue(env, key, ttlSeconds, …)` read is a hit. Sister
 * of `seedCount` (lib/cached-count.ts): same envelope, key prefix and padded
 * `expirationTtl` as cachedValue's own PUT. Keep `ttlSeconds` equal to the
 * reader's TTL. Never throws: a missing CACHE binding or KV failure is
 * swallowed. Resolves true only when the KV put resolved; false when
 * `ttlSeconds <= 0`, CACHE is unbound, or the put threw. Callers whose whole
 * job is producing the cached value (cube_healer's Threats base, Navigator's
 * velocity diag) must check it and report a failed save; best-effort primers
 * may ignore it.
 */
export async function seedValue<T>(
  env: { CACHE?: KVNamespace },
  key: string,
  value: T,
  ttlSeconds: number,
  /** When the value was computed (epoch ms); default now. A job that stores
   *  a result computed earlier passes it so readers see its true age. */
  computedAt?: number,
): Promise<boolean> {
  if (ttlSeconds <= 0 || !env.CACHE) return false;
  try {
    const entry: CachedEntry<T> = { v: value, t: computedAt ?? Date.now() };
    await env.CACHE.put(CACHE_PREFIX + key, JSON.stringify(entry), {
      expirationTtl: Math.max(ttlSeconds * 2, 60),
    });
    return true;
  } catch {
    // Non-fatal — same contract as cachedValue's PUT.
    return false;
  }
}

// ─── Internal: hit/miss recording ─────────────────────────────────
//
// Shares the stats ring with cached-count.ts so the diagnostics
// endpoint surfaces a unified hit/miss view across both helpers.
async function recordStat(env: Env, outcome: "hit" | "miss" | "bypass"): Promise<void> {
  try {
    const raw = await env.CACHE.get(STATS_KEY);
    const ring = raw ? (JSON.parse(raw) as Array<string>) : [];
    ring.push(outcome);
    while (ring.length > STATS_RING_SIZE) ring.shift();
    await env.CACHE.put(STATS_KEY, JSON.stringify(ring), {
      expirationTtl: 86_400,
    });
  } catch {
    // Stats are observability — never fail the response path because of them.
  }
}
