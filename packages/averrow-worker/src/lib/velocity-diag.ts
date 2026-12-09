/**
 * velocity-diag.ts — the platform-diagnostics `velocity` block, computed
 * OFF the request path (2026-11-23), as a RESUMABLE walk (2026-12-09).
 *
 * The block is a (weaponization_flag, has_reg) GROUP BY over EVERY threats
 * row. As one statement it read ~3.3M rows (sampled top queries) and, run
 * inside a diagnostics request, spent D1's 10-second overload window by
 * itself: the sections read right after it failed "D1 DB is overloaded".
 *
 * 2026-11-23 → 12-09 it was one all-or-nothing walk per claim (200K-rowid
 * chunks, 500 ms apart, on the :00 Navigator tick of UTC hours 05 and 17)
 * and it NEVER stored a block (diagnostics kept answering "not computed
 * yet"): every chunk read went to D1 with no overload handling, beside
 * page_capture's 10-minute run and warm phases A + A2 at :00 — ~1.3M+ rows
 * per 10 s window — so a chunk was rejected "overloaded", the walk threw, the
 * partial counts (held only in memory) were dropped, and the next claim (the
 * 20-min claim TTL let :20 and :40 start over from rowid 0) re-read the table
 * again. A walk cut short by the end of the invocation lost everything the
 * same way. 2026-12-09 05:00 UTC: `agent:navigator:bg` read 6.78M rows (two
 * near-complete walks), flight_control (05:07) and page_capture (05:20)
 * failed overloaded, and still nothing was stored.
 *
 * Now (all knobs below):
 *   - Tick gate on hour AND minute (`isVelocityDiagTick`): 05:45, 09:45,
 *     17:45, 21:45 UTC — 4 ticks/day. :45 is an A2-only warm tick
 *     (navigatorWarmPhases) off page_capture's 10-minute grid, well after the
 *     :07 orchestrator / :08 enricher / :09 cartographer / :19 greynoise
 *     window (:15 sat inside it); same minute as the dns-drainable recount's
 *     03:45 tick. Hours 5/9/17/21 are hour % 4 = 1 (attributor, never the
 *     NEXUS hour % 4 = 0 workflow) and not cube_healer's 0/6/12/18.
 *   - The walk state (rowid snapshot `hi`, cursor, merged groups) lives in KV
 *     (`VELOCITY_DIAG_WALK_KEY`) and is written after EVERY chunk, so a killed
 *     tail or a failed chunk loses at most that one chunk; the next allowed
 *     tick continues from the cursor. The final chunk's write stamps
 *     `completedAt`; the block is then stored with THAT timestamp and the
 *     walk state deleted. A finished walk left behind (failed delete or failed
 *     block save) is finalized on a later tick without re-reading D1 and
 *     without a fresh timestamp.
 *   - KV accepts one write per key per second (429 otherwise): there is no
 *     write before the first chunk (the tick counter rides on it), and every
 *     put/delete of the walk key waits until ≥ VELOCITY_DIAG_KV_MIN_GAP_MS
 *     after the previous one (`walkKeyWriter`). In production the chunk
 *     pause already spaces them; the guard covers the final delete.
 *   - Per tick: a VELOCITY_DIAG_TICK_BUDGET_MS wall budget (60 s; Navigator
 *     is a scheduled handler, so its waitUntil tail runs inside the cron
 *     invocation's 15-min wall limit, not a fetch handler's 30 s
 *     post-response limit), 100K-rowid chunks with 2 s pauses (≈ 370K rows
 *     per 10 s window, ~1/4 of the old walk's rate), a chunk starts only with
 *     ≥ VELOCITY_DIAG_MIN_CHUNK_START_MS left. A chunk rejected as overloaded
 *     waits D1_OVERLOAD_WINDOW_WAIT_MS (past D1's 10 s window) and is retried
 *     in place through `withD1Retry`, never with a wait ending past the tick
 *     budget; out of budget or retries, the tick just stops (cursor saved).
 *   - Each chunk is `rowid > ? AND rowid <= ?` (a PK range seek) and the
 *     per-chunk groups are merged, so a finished walk is exactly the single
 *     statement's result over rowids ≤ `hi` (rows added later wait for the
 *     next walk). A walk spans ~2 ticks at ~3.3M rowids (05:45 + 09:45, or
 *     17:45 + 21:45 — 4h apart), so the block is a sum of chunks read at
 *     different times — fine for metadata that never gates triage.
 *   - KV claim per tick (re-delivered tick), skipped over the D1 read-budget
 *     soft-cap, no new walk while the stored block is < 6h old. A walk older
 *     than VELOCITY_DIAG_WALK_MAX_AGE_MS, or whose state was not touched for
 *     VELOCITY_DIAG_WALK_STATE_TTL_S, starts over. A KV error reading the
 *     walk skips the tick (it never restarts over saved progress).
 *   - diagnostics only READS the stored entry (`readVelocityDiag`).
 *
 * Lag: a block is stored at 09:45 / 21:45 and covers rows read from the
 * walk's first tick 4h earlier, so it is normally at most ~16h behind the
 * table; it stays servable VELOCITY_DIAG_TTL_S (72h, several missed windows).
 */

import type { Env } from "../types";
import { peekValue, seedValue } from "./cached-value";
import { sleep as realSleep } from "./run-sequential";
import { store } from "./db-registry";
import { D1_OVERLOAD_WINDOW_WAIT_MS, isD1OverloadError, isD1RetryDeadlineGiveUp, withD1Retry } from "./d1-retry";

/** KV key (cachedValue envelope) of the stored block. Same key as the old
 *  in-request cachedValue: the shape is unchanged. */
export const VELOCITY_DIAG_CACHE_KEY = "diag.weaponization.distribution.v3";
/** How long a stored block stays servable (72h: rides out several missed windows). */
export const VELOCITY_DIAG_TTL_S = 259_200;
/** UTC hours Navigator advances the walk on (hour % 4 = 1: no NEXUS, not cube_healer's hours). */
export const VELOCITY_DIAG_HOURS_UTC: readonly number[] = [5, 9, 17, 21];
/** UTC minutes (of those hours) Navigator advances the walk on — the A2-only
 *  :45 warm tick, off page_capture's 10-minute grid (see the header). */
export const VELOCITY_DIAG_MINUTES_UTC: readonly number[] = [45];
/** No NEW walk starts while the stored block is younger than this. */
export const VELOCITY_DIAG_SKIP_IF_YOUNGER_S = 6 * 3600;
export const VELOCITY_DIAG_CLAIM_KEY = "velocity_diag:recount_claim";
/** One tick's claim (10 min): outlives the tick's ≤ 60 s budget plus overload
 *  waits and a re-delivered tick, expires long before the next allowed tick
 *  (≥ 4h later). */
export const VELOCITY_DIAG_CLAIM_TTL_S = 600;
/** KV key of the in-progress walk (cursor + partial groups). */
export const VELOCITY_DIAG_WALK_KEY = "velocity_diag:walk";
/** KV TTL of the walk state, refreshed on every chunk: survives the 8h gap
 *  between windows plus several missed ticks. */
export const VELOCITY_DIAG_WALK_STATE_TTL_S = 129_600;
/** A walk that started longer ago than this starts over. */
export const VELOCITY_DIAG_WALK_MAX_AGE_MS = 96 * 3_600_000;
/** Minimum gap between two writes (put / delete) of the walk key: KV allows
 *  one write per key per second and answers 429 to a faster one. */
export const VELOCITY_DIAG_KV_MIN_GAP_MS = 1_100;
/** Rowid span per chunk (~threats rows per statement). */
export const VELOCITY_DIAG_CHUNK_ROWS = 100_000;
/** Pause between chunks, ms. */
export const VELOCITY_DIAG_CHUNK_PAUSE_MS = 2_000;
/**
 * Wall budget of one tick's share of the walk, ms. Navigator is a scheduled
 * (cron) handler: its waitUntil tail runs within the invocation's 15-min
 * wall limit, not the 30 s post-response limit of fetch handlers. 60 s at
 * ~2.5–3 s per chunk (read + 2 s pause) is ~20 chunks ≈ 2M rowids, so a
 * ~3.3M-rowid walk finishes in about 2 ticks (05:45 + 09:45). Progress is
 * saved after every chunk, so a tail cut short loses at most one chunk.
 */
export const VELOCITY_DIAG_TICK_BUDGET_MS = 60_000;
/** A chunk (or the bounds read) starts only with at least this much of the tick budget left. */
export const VELOCITY_DIAG_MIN_CHUNK_START_MS = 5_000;
/** Wait before retrying a chunk rejected as D1-overloaded (past the 10 s window). */
export const VELOCITY_DIAG_OVERLOAD_WAIT_MS = D1_OVERLOAD_WINDOW_WAIT_MS;
/** Overload retries per chunk (each bounded by the tick budget). */
export const VELOCITY_DIAG_OVERLOAD_RETRIES = 2;
/** `velocity_error` when no stored block exists yet. */
export const VELOCITY_DIAG_PENDING_ERROR =
  "velocity: not computed yet (Navigator walks threats in steps at 05:45, 09:45, 17:45 and 21:45 UTC; a full walk takes ~2 ticks)";

/** One chunk of the grouped distribution. Binds: lo (exclusive), hi (inclusive). */
export const VELOCITY_CHUNK_SQL = `
      SELECT weaponization_flag AS flag,
             CASE WHEN domain_created_at IS NULL THEN 0 ELSE 1 END AS has_reg,
             COUNT(*) AS n
      FROM threats
      WHERE rowid > ? AND rowid <= ?
      GROUP BY weaponization_flag, has_reg`;

function pct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

// ── Weaponization velocity distribution (Wave 3, rec 5) ─────────────
// Distribution over the STORED threats.weaponization_flag column
// (migration 0259) — the whole-hours registration→first-live band,
// bucketed very_fast (≤24h) | fast (≤72h) | normal (>72h) | NULL. NULL
// is compute-time not-computable (missing/unparseable WHOIS created
// date, negative delta, pre-1985 sentinel), kept DISTINCT from `normal`.
// This reads the pre-computed column only — never a live per-row
// julianday(first_seen - domain_created_at) scan. Migration 0259
// explicitly sanctions this cached diagnostics GROUP BY (at most once
// per TTL) as the reason no index is warranted on the low-cardinality
// column.
export interface VelocityDiag {
  /** Counts per flag band, ordered very_fast → fast → normal → not_computable. */
  by_flag: Array<{ flag: string; n: number }>;
  /** Sum across all bands (= total threats rows). */
  total: number;
  /**
   * Writer-coverage split (VELOCITY_DARK_2026-09). `by_flag`'s
   * `not_computable` bucket is NULL-derived and therefore CONFLATES two
   * states that need different responses:
   *
   *   * "inherently not computable" — the row carries no WHOIS
   *     registration date at all (`domain_created_at IS NULL`), so
   *     `decideWeaponizationVelocity` could never produce a band. Nothing
   *     to run; this is the permanent floor.
   *   * "never computed" — the row DOES carry a registration date but
   *     `runVelocityBackfill` has not swept it yet (`lib/velocity-writer.ts`
   *     is admin-endpoint-dispatched; there is no cron, so a fresh
   *     deployment sits at 100% unstamped and looks identical to the case
   *     above in `by_flag`).
   *
   * That conflation is exactly what let the feature ship 100% dark and go
   * unnoticed. `unstamped_candidates` is the actionable number: while it is
   * large, `POST /api/admin/velocity/backfill?dry_run=0` has real work to do.
   * It never reaches 0 — rows whose registration date fails a decide-fn
   * guard (negative delta, pre-1985 sentinel, unparseable) are deliberately
   * left NULL — so after a completed sweep the residual IS the guard-rejected
   * set, not a backlog.
   *
   * Free: derived from the SAME single GROUP BY scan as `by_flag` (one extra
   * low-cardinality grouping key, ≤8 groups), not additional COUNT(*) passes.
   */
  coverage: {
    /** Rows in the writer's candidate set (`domain_created_at IS NOT NULL`).
     *  Mirrors `computeVelocityDryRun`'s `candidates_total` predicate exactly. */
    candidates_total: number;
    /** Rows carrying a non-NULL `weaponization_flag` AND in the candidate
     *  set. Gating on `has_reg` is required: counting flagged non-candidates
     *  here lets `stamped_pct_of_candidates` exceed 100 and clamps
     *  `unstamped_candidates` to 0, reporting a completed sweep over a real
     *  backlog. Those rows go to `stamped_orphans` instead. */
    stamped: number;
    /** candidates_total − stamped: never-computed backlog + guard-rejected residual. */
    unstamped_candidates: number;
    /** Rows with a non-NULL `weaponization_flag` but NULL `domain_created_at`
     *  — flagged yet outside the candidate set. Counted in neither `stamped`
     *  nor `candidates_total`. Expected 0; non-zero means the writer's
     *  CANDIDATE_SELECT and this block's predicate have diverged. */
    stamped_orphans: number;
    /** total − candidates_total: no registration date, inherently not computable. */
    no_registration_date: number;
    /** candidates_total as a % of total — the feature's ceiling on this corpus. */
    candidate_pct: number;
    /** stamped as a % of candidates_total — sweep progress. 0 = never run. */
    stamped_pct_of_candidates: number;
  };
}

/** Pure fold of the `(weaponization_flag, has_reg)` group rows into the
 *  `velocity` diagnostics block. Shared by the chunked recompute below, so
 *  the coverage arithmetic is unit-testable without a D1 —
 *  test/geo-exhaustion-and-diag-folds.test.ts. */
export function foldVelocityDistribution(
  rows: Array<{ flag: string | null; has_reg: number; n: number }>,
): VelocityDiag {
  const flagTotals = new Map<string, number>();
  let total = 0;
  let candidatesTotal = 0;
  let stamped = 0;
  let stampedOrphans = 0;
  for (const r of rows) {
    const label = r.flag ?? 'not_computable';
    flagTotals.set(label, (flagTotals.get(label) ?? 0) + r.n);
    total += r.n;
    if (r.has_reg === 1) {
      candidatesTotal += r.n;
      // `stamped` MUST be gated on has_reg too, or it counts rows that
      // never entered `candidatesTotal`. Ungated, a row with a flag but
      // no domain_created_at subtracted from `unstamped_candidates`
      // without adding to the denominator: enough of them and
      // `stamped_pct_of_candidates` exceeds 100 while
      // `unstamped_candidates` clamps to 0 — the block reports "sweep
      // complete" over a real backlog, defeating its own purpose.
      if (r.flag !== null) stamped += r.n;
    } else if (r.flag !== null) {
      // Flagged but not a candidate. Surfaced as its own field rather
      // than silently dropped: a non-zero value means the writer's
      // CANDIDATE_SELECT and this block's predicate have diverged, or
      // domain_created_at was cleared after stamping.
      stampedOrphans += r.n;
    }
  }

  const order = ['very_fast', 'fast', 'normal', 'not_computable'];
  const byFlag = [...flagTotals.entries()]
    .map(([flag, n]) => ({ flag, n }))
    .sort((a, b) => order.indexOf(a.flag) - order.indexOf(b.flag));

  return {
    by_flag: byFlag,
    total,
    coverage: {
      candidates_total: candidatesTotal,
      // Candidates only — see the has_reg gate above.
      stamped,
      unstamped_candidates: Math.max(0, candidatesTotal - stamped),
      // Flagged rows with no domain_created_at. Not in `stamped`, not
      // in `candidates_total`. Expected 0; non-zero = writer/reader
      // predicate divergence.
      stamped_orphans: stampedOrphans,
      no_registration_date: Math.max(0, total - candidatesTotal),
      candidate_pct: pct(candidatesTotal, total),
      stamped_pct_of_candidates: pct(stamped, candidatesTotal),
    },
  };
}


type VelocityGroupRow = { flag: string | null; has_reg: number; n: number };

/** Merge per-chunk group rows into one row per (flag, has_reg). Pure. */
export function mergeVelocityGroups(rows: readonly VelocityGroupRow[]): VelocityGroupRow[] {
  const acc = new Map<string, VelocityGroupRow>();
  for (const r of rows) {
    const k = `${r.flag === null ? "\u0000" : r.flag}|${r.has_reg}`;
    const cur = acc.get(k);
    if (cur) cur.n += Number(r.n) || 0;
    else acc.set(k, { flag: r.flag, has_reg: r.has_reg, n: Number(r.n) || 0 });
  }
  return [...acc.values()];
}

/** The in-progress walk, persisted in KV after every chunk. */
export interface VelocityWalkState {
  v: 1;
  /** Epoch ms the walk started. */
  startedAt: number;
  /** MAX(rowid) of threats when the walk started; the walk covers (0, hi]. */
  hi: number;
  /** Rowids ≤ cursor are counted in `groups`. */
  cursor: number;
  /** Merged (flag, has_reg) groups of every chunk read so far. */
  groups: VelocityGroupRow[];
  /** Chunks read so far (all ticks). */
  chunks: number;
  /** Ticks that advanced this walk. */
  ticks: number;
  /** Epoch ms the last chunk was read (cursor reached hi); null while in progress.
   *  The stored block carries this as its computed-at time. */
  completedAt: number | null;
}

function isWalkState(x: unknown): x is VelocityWalkState {
  if (x === null || typeof x !== "object") return false;
  const s = x as Record<string, unknown>;
  return s.v === 1
    && typeof s.startedAt === "number" && typeof s.hi === "number" && typeof s.cursor === "number"
    && typeof s.chunks === "number" && typeof s.ticks === "number"
    && (s.completedAt === null || typeof s.completedAt === "number")
    && Array.isArray(s.groups)
    && s.groups.every((g: unknown) => {
      if (g === null || typeof g !== "object") return false;
      const r = g as Record<string, unknown>;
      return (r.flag === null || typeof r.flag === "string") && typeof r.has_reg === "number" && typeof r.n === "number";
    });
}

/** Why one tick's share of the walk ended. */
export type VelocityWalkStop = "done" | "budget" | "overload" | "persist_failed";

export interface VelocityWalkStepOptions {
  chunkRows?: number;
  pauseMs?: number;
  /** Epoch ms (on `now`'s clock) the tick must be finished by. */
  deadline: number;
  minChunkStartMs?: number;
  overloadWaitMs?: number;
  overloadRetries?: number;
  /** Persist the state after a chunk; false stops the tick. */
  persist?: (s: VelocityWalkState) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type OverloadRetry = {
  deadline: number;
  overloadWaitMs: number;
  overloadRetries: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const retryOnlyOverload = (err: unknown): boolean =>
  isD1OverloadError(err instanceof Error ? err.message : String(err));

/**
 * One D1 read through `withD1Retry`, retrying ONLY D1's overload rejection,
 * on a fixed schedule (`overloadWaitMs` per retry, past the 10 s window) and
 * never with a wait ending past `deadline`. An overload it gives up on (out
 * of retries or budget) is a stop, not an error; anything else is re-thrown.
 */
async function readRidingOverload<T>(
  read: () => Promise<T>,
  o: OverloadRetry,
): Promise<{ ok: true; value: T } | { ok: false; why: "budget" | "overload" }> {
  try {
    const value = await withD1Retry(read, {
      delaysMs: Array.from({ length: Math.max(0, o.overloadRetries) }, () => o.overloadWaitMs),
      shouldRetry: retryOnlyOverload,
      deadline: o.deadline,
      now: o.now,
      sleep: o.sleep,
    });
    return { ok: true, value };
  } catch (err) {
    if (!retryOnlyOverload(err)) throw err;
    return { ok: false, why: isD1RetryDeadlineGiveUp(err) ? "budget" : "overload" };
  }
}

/**
 * Advance a walk by as many chunks as fit before `deadline`. The state is
 * persisted after every chunk (the final one stamps `completedAt`), so
 * whatever stops the tick (budget, overload, the invocation dying) loses at
 * most the chunk in flight. Returns the new state and why it stopped; "done"
 * once cursor reaches hi. A non-overload D1 error is thrown (the persisted
 * state keeps every finished chunk).
 */
export async function advanceVelocityWalk(
  db: Pick<D1Database, "prepare">,
  start: VelocityWalkState,
  opts: VelocityWalkStepOptions,
): Promise<{ state: VelocityWalkState; stop: VelocityWalkStop; chunksThisTick: number }> {
  const step = Math.max(1, opts.chunkRows ?? VELOCITY_DIAG_CHUNK_ROWS);
  const pauseMs = opts.pauseMs ?? VELOCITY_DIAG_CHUNK_PAUSE_MS;
  const minStart = opts.minChunkStartMs ?? VELOCITY_DIAG_MIN_CHUNK_START_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const retry: OverloadRetry = {
    deadline: opts.deadline,
    overloadWaitMs: opts.overloadWaitMs ?? VELOCITY_DIAG_OVERLOAD_WAIT_MS,
    overloadRetries: opts.overloadRetries ?? VELOCITY_DIAG_OVERLOAD_RETRIES,
    now,
    sleep,
  };
  let state = start;
  let chunksThisTick = 0;
  while (state.cursor < state.hi) {
    if (chunksThisTick > 0 && pauseMs > 0) {
      if (now() + pauseMs + minStart > opts.deadline) return { state, stop: "budget", chunksThisTick };
      await sleep(pauseMs);
    }
    if (now() + minStart > opts.deadline) return { state, stop: "budget", chunksThisTick };
    const lo = state.cursor;
    const hiChunk = Math.min(lo + step, state.hi);
    const r = await readRidingOverload(
      () => db.prepare(VELOCITY_CHUNK_SQL).bind(lo, hiChunk).all<VelocityGroupRow>(),
      retry,
    );
    if (!r.ok) return { state, stop: r.why, chunksThisTick };
    state = {
      ...state,
      cursor: hiChunk,
      groups: mergeVelocityGroups([...state.groups.map((g) => ({ ...g })), ...(r.value.results ?? [])]),
      chunks: state.chunks + 1,
      completedAt: hiChunk >= state.hi ? now() : null,
    };
    chunksThisTick++;
    if (opts.persist && !(await opts.persist(state))) return { state, stop: "persist_failed", chunksThisTick };
  }
  return { state, stop: "done", chunksThisTick };
}

/** A fresh walk state over rowids (0, hi]. */
export function newVelocityWalk(hi: number, startedAt: number): VelocityWalkState {
  return { v: 1, startedAt, hi: Math.max(0, Math.floor(hi)), cursor: 0, groups: [], chunks: 0, ticks: 0, completedAt: null };
}

/**
 * Walk threats in rowid chunks in one go (no budget, no persistence) and
 * return the merged group rows — exactly what the single GROUP BY returns.
 * The reference path for tests and one-off use; Navigator uses the
 * resumable `runVelocityDiagRecount`. Throws on a D1 error.
 */
export async function computeVelocityGroupsChunked(
  db: Pick<D1Database, "prepare">,
  opts: { chunkRows?: number; pauseMs?: number } = {},
): Promise<VelocityGroupRow[]> {
  const top = await db.prepare("SELECT MAX(rowid) AS hi FROM threats").first<{ hi: number | null }>();
  const r = await advanceVelocityWalk(db, newVelocityWalk(Number(top?.hi) || 0, Date.now()), {
    chunkRows: opts.chunkRows,
    pauseMs: opts.pauseMs,
    deadline: Number.POSITIVE_INFINITY,
    minChunkStartMs: 0,
    overloadRetries: 0,
  });
  if (r.stop !== "done") throw new Error(`velocity walk stopped: ${r.stop}`);
  return r.state.groups;
}

/** True on a tick (UTC hour + minute of scheduledTime) Navigator advances the walk on. */
export function isVelocityDiagTick(nowMs: number): boolean {
  const d = new Date(nowMs);
  return VELOCITY_DIAG_HOURS_UTC.includes(d.getUTCHours())
    && VELOCITY_DIAG_MINUTES_UTC.includes(d.getUTCMinutes());
}

/**
 * The persisted walk. `state: null` when absent, malformed or too old (start
 * a new walk); `ok: false` when KV itself failed — the caller must skip the
 * tick rather than restart over progress it could not read. Never throws.
 */
export async function readVelocityWalk(
  env: { CACHE?: KVNamespace },
  nowMs: number,
): Promise<{ ok: true; state: VelocityWalkState | null } | { ok: false; error: string }> {
  if (!env.CACHE) return { ok: false, error: "CACHE binding unset" };
  let raw: string | null;
  try {
    raw = await env.CACHE.get(VELOCITY_DIAG_WALK_KEY);
  } catch (err) {
    return { ok: false, error: `velocity walk state read failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!raw) return { ok: true, state: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: true, state: null };
  }
  if (!isWalkState(parsed)) return { ok: true, state: null };
  if (nowMs - parsed.startedAt > VELOCITY_DIAG_WALK_MAX_AGE_MS) return { ok: true, state: null };
  return { ok: true, state: parsed };
}

/**
 * Writes (put / delete) of the walk key, spaced ≥ VELOCITY_DIAG_KV_MIN_GAP_MS
 * apart: KV rejects a second write to one key within ~1 s (429). The first
 * write of a tick is not delayed (the previous tick's last write is ≥ 4h old).
 */
function walkKeyWriter(cache: KVNamespace, now: () => number, sleep: (ms: number) => Promise<void>) {
  let lastAt = Number.NEGATIVE_INFINITY;
  async function spaced(op: () => Promise<void>): Promise<boolean> {
    const wait = lastAt + VELOCITY_DIAG_KV_MIN_GAP_MS - now();
    if (wait > 0) await sleep(wait);
    try {
      await op();
      return true;
    } catch {
      return false;
    } finally {
      lastAt = now();
    }
  }
  return {
    put: (s: VelocityWalkState) =>
      spaced(() => cache.put(VELOCITY_DIAG_WALK_KEY, JSON.stringify(s), { expirationTtl: VELOCITY_DIAG_WALK_STATE_TTL_S })),
    del: () => spaced(() => cache.delete(VELOCITY_DIAG_WALK_KEY)),
  };
}

export type VelocityDiagRecountResult =
  | {
      ran: true;
      completed: true;
      total: number;
      durationMs: number;
      chunks: number;
      ticks: number;
      /** True when this tick only stored a walk that had already finished. */
      finalizedOnly?: boolean;
    }
  | {
      ran: true;
      completed: false;
      stop: Exclude<VelocityWalkStop, "done">;
      cursor: number;
      hi: number;
      chunksThisTick: number;
      durationMs: number;
    }
  | { ran: false; reason: "not_recount_tick" | "over_budget" | "fresh" | "claimed" | "error"; error?: string };

/**
 * Navigator's resumable recompute (waitUntil tail). Tick gate, then: skip
 * over the D1 soft-cap; skip the tick if the walk state can't be read; with
 * no walk in progress, skip while the stored block is fresh; skip when
 * another delivery holds this tick's claim; otherwise claim, then either
 * finalize a walk that already finished (no D1 reads) or continue / start the
 * walk for one tick budget, and store the block when it finishes. Never throws.
 */
export async function runVelocityDiagRecount(opts: {
  env: Env;
  nowMs: number;
  overBudget?: boolean;
  chunkRows?: number;
  pauseMs?: number;
  tickBudgetMs?: number;
  minChunkStartMs?: number;
  overloadWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<VelocityDiagRecountResult> {
  if (!isVelocityDiagTick(opts.nowMs)) return { ran: false, reason: "not_recount_tick" };
  if (opts.overBudget) return { ran: false, reason: "over_budget" };
  const { env } = opts;
  const cache = env.CACHE;
  if (!cache) return { ran: false, reason: "error", error: "CACHE binding unset" };
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  try {
    const walk = await readVelocityWalk(env, opts.nowMs);
    if (!walk.ok) return { ran: false, reason: "error", error: walk.error };
    let state = walk.state;
    if (!state && (await peekValue<VelocityDiag>(env, VELOCITY_DIAG_CACHE_KEY, VELOCITY_DIAG_SKIP_IF_YOUNGER_S))) {
      return { ran: false, reason: "fresh" };
    }
    if (await cache.get(VELOCITY_DIAG_CLAIM_KEY)) return { ran: false, reason: "claimed" };
    await cache.put(VELOCITY_DIAG_CLAIM_KEY, new Date(opts.nowMs).toISOString(), {
      expirationTtl: VELOCITY_DIAG_CLAIM_TTL_S,
    });
    const start = now();
    const writer = walkKeyWriter(cache, now, sleep);

    // A walk that already finished on an earlier tick (its block save or the
    // state delete failed): store it under its own completion time — never a
    // fresh one — unless that block is already stored, then drop the state.
    if (state && state.completedAt !== null) {
      const done = state;
      const completedAt = state.completedAt;
      const stored = await peekValue<VelocityDiag>(env, VELOCITY_DIAG_CACHE_KEY, VELOCITY_DIAG_TTL_S);
      if (stored && stored.t >= completedAt) {
        await writer.del();
        return { ran: false, reason: "fresh" };
      }
      const block = foldVelocityDistribution(done.groups);
      if (!(await seedValue(env, VELOCITY_DIAG_CACHE_KEY, block, VELOCITY_DIAG_TTL_S, completedAt))) {
        return { ran: false, reason: "error", error: "velocity diag computed but not saved to KV" };
      }
      await writer.del();
      return { ran: true, completed: true, total: block.total, durationMs: now() - start, chunks: done.chunks, ticks: done.ticks, finalizedOnly: true };
    }

    const deadline = start + (opts.tickBudgetMs ?? VELOCITY_DIAG_TICK_BUDGET_MS);
    const overloadWaitMs = opts.overloadWaitMs ?? VELOCITY_DIAG_OVERLOAD_WAIT_MS;
    const db = store(env, "core");
    if (!state) {
      const top = await readRidingOverload(
        () => db.prepare("SELECT MAX(rowid) AS hi FROM threats").first<{ hi: number | null }>(),
        { deadline, overloadWaitMs, overloadRetries: VELOCITY_DIAG_OVERLOAD_RETRIES, now, sleep },
      );
      if (!top.ok) {
        return { ran: true, completed: false, stop: top.why, cursor: 0, hi: 0, chunksThisTick: 0, durationMs: now() - start };
      }
      state = newVelocityWalk(Number(top.value?.hi) || 0, opts.nowMs);
    }
    // The tick counter rides on the first chunk's write — no write before
    // it, so two walk-key writes never land < 1 s apart.
    state = { ...state, ticks: state.ticks + 1 };
    const r = await advanceVelocityWalk(db, state, {
      chunkRows: opts.chunkRows,
      pauseMs: opts.pauseMs,
      deadline,
      minChunkStartMs: opts.minChunkStartMs,
      overloadWaitMs,
      persist: writer.put,
      now,
      sleep,
    });
    if (r.stop !== "done") {
      return {
        ran: true,
        completed: false,
        stop: r.stop,
        cursor: r.state.cursor,
        hi: r.state.hi,
        chunksThisTick: r.chunksThisTick,
        durationMs: now() - start,
      };
    }
    const block = foldVelocityDistribution(r.state.groups);
    const completedAt = r.state.completedAt ?? now();
    if (!(await seedValue(env, VELOCITY_DIAG_CACHE_KEY, block, VELOCITY_DIAG_TTL_S, completedAt))) {
      // The finished walk (completedAt stamped) stays in KV: a later tick
      // stores it under that time without re-reading D1.
      return { ran: false, reason: "error", error: "velocity diag computed but not saved to KV" };
    }
    // Best-effort: a finished walk left behind is dropped (block already
    // stored at ≥ completedAt) by the next tick, never re-stored.
    await writer.del();
    return { ran: true, completed: true, total: block.total, durationMs: now() - start, chunks: r.state.chunks, ticks: r.state.ticks };
  } catch (err) {
    return { ran: false, reason: "error", error: err instanceof Error ? err.message : String(err) };
  }
}

/** The stored block and when it was computed, or null. KV only. */
export async function readVelocityDiag(
  env: { CACHE?: KVNamespace },
): Promise<{ value: VelocityDiag; computedAt: number } | null> {
  const e = await peekValue<VelocityDiag>(env, VELOCITY_DIAG_CACHE_KEY, VELOCITY_DIAG_TTL_S);
  return e ? { value: e.v, computedAt: e.t } : null;
}
