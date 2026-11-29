/**
 * Duplicate-delivery guard for scheduled invocations.
 *
 * Cloudflare occasionally delivers one cron trigger twice for the same
 * `scheduledTime` (prod 2026-11-27 16:07 / 21:07 / 23:07 and 2026-11-28
 * 04:07: the whole `7 * * * *` mesh ran twice, both copies started within ms
 * of each other, every feed pull duplicated, D1's 10 s overload window
 * spent). `claimCronTick` lets exactly one delivery of a given
 * (`event.cron`, `event.scheduledTime`) pair run.
 *
 * Race safety: the claim is ONE `INSERT … ON CONFLICT DO NOTHING` on the
 * `cron_tick_claims` primary key (migration 0339). D1 serialises writes to a
 * database, so of two concurrent deliveries exactly one insert changes a row
 * (`meta.changes === 1`) and the other changes 0. A KV read-then-write would
 * let both through (no compare-and-set, ~60 s propagation).
 *
 * FAILS OPEN: any error (D1 overloaded, table missing before the migration
 * is applied, store unbound) or a slow write past CLAIM_TIMEOUT_MS returns
 * `claimed: true` — a guard must never silence the mesh. The claim is never
 * retried: a retry after a write that landed but lost its response would see
 * 0 changes and wrongly skip the only delivery. A test double whose `run()`
 * carries no numeric `meta.changes` also counts as claimed.
 *
 * Limits (deliberate):
 *   - A claim is NEVER released. If Cloudflare re-delivered the same
 *     (cron, scheduledTime) after the first delivery died mid-tick, the
 *     redelivery is dropped. Each path's own recovery covers that case:
 *     the agent-runs and feed-pull reapers finalize the dead tick's rows,
 *     Flight Control's stall catch-up re-dispatches stalled agents, and
 *     the next scheduled tick resumes the work (cursors / budgets are
 *     tick-independent). Releasing on failure would reopen the race.
 *   - It cannot stop a duplicate pair while D1 is already overloaded: both
 *     claim writes fail, both fail open, both run (the pre-guard behaviour).
 *   - It assumes a duplicate carries the IDENTICAL `scheduledTime` (true of
 *     every observed prod duplicate); a re-delivery with a shifted
 *     scheduledTime is a different key and runs.
 *
 * Covers EVERY trigger in wrangler.toml (called at the top of runScheduled,
 * before any branch), Navigator `*\/5` included: it is idempotent, but a
 * duplicate still repeats its cube rebuilds, DNS drain and up to 31 page
 * warms, and the claim is one small indexed write per 5 min. The key
 * includes the cron string, so `*\/5` and `*\/10` firing at the same instant
 * are different claims.
 *
 * Retention: rows older than CLAIM_RETENTION_MS are deleted by
 * `purgeOldCronTickClaims`, called after a successful hourly-mesh claim
 * (~700 rows/day across all triggers → ~30 rows per hourly purge; PK range
 * seek on scheduled_time). Best-effort.
 */

import { store } from "./db-registry";
import { logger } from "./logger";
import type { Env } from "../types";

export const CRON_TICK_CLAIM_TIMEOUT_MS = 5_000;
export const CRON_TICK_CLAIM_RETENTION_MS = 7 * 24 * 3600_000;

export type CronTickClaim =
  | { claimed: true; failOpen: false }
  | { claimed: true; failOpen: true; error: string }
  | { claimed: false };

const CLAIM_SQL =
  `INSERT INTO cron_tick_claims (scheduled_time, cron) VALUES (?, ?)
   ON CONFLICT (scheduled_time, cron) DO NOTHING`;

const PURGE_SQL = `DELETE FROM cron_tick_claims WHERE scheduled_time < ?`;

function changesOf(result: unknown): number | null {
  if (typeof result !== "object" || result === null) return null;
  const meta = (result as { meta?: unknown }).meta;
  if (typeof meta !== "object" || meta === null) return null;
  const changes = (meta as { changes?: unknown }).changes;
  return typeof changes === "number" ? changes : null;
}

export async function claimCronTick(
  env: Env,
  cron: string,
  scheduledTime: number,
  timeoutMs: number = CRON_TICK_CLAIM_TIMEOUT_MS,
): Promise<CronTickClaim> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const write = store(env, "core").prepare(CLAIM_SQL).bind(scheduledTime, cron).run();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`claim timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    const result = await Promise.race([write, timeout]);
    const changes = changesOf(result);
    if (changes === 0) return { claimed: false };
    return { claimed: true, failOpen: false };
  } catch (err) {
    return { claimed: true, failOpen: true, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Delete claim rows older than the retention window. Returns rows deleted (0 on error). */
export async function purgeOldCronTickClaims(env: Env, now: number = Date.now()): Promise<number> {
  try {
    const r = await store(env, "core").prepare(PURGE_SQL).bind(now - CRON_TICK_CLAIM_RETENTION_MS).run();
    return changesOf(r) ?? 0;
  } catch {
    return 0;
  }
}

/** The cron whose clean claims carry the retention purge (once an hour). */
export const CRON_TICK_PURGE_CRON = "7 * * * *";

/**
 * The guard as runScheduled uses it: claim, log, and on a clean hourly-mesh
 * claim schedule the retention purge through `ctx.waitUntil` (off the
 * critical path). Returns false for a duplicate delivery — the caller must
 * return before doing any work.
 */
export async function guardCronTick(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  cron: string,
  scheduledTime: number,
): Promise<boolean> {
  const claim = await claimCronTick(env, cron, scheduledTime);
  if (!claim.claimed) {
    logger.warn("orchestrator_duplicate_tick_skipped", {
      cron,
      scheduledTime: new Date(scheduledTime).toISOString(),
    });
    return false;
  }
  if (claim.failOpen) {
    logger.warn("cron_tick_claim_failed_open", { cron, error: claim.error });
  } else if (cron === CRON_TICK_PURGE_CRON) {
    ctx.waitUntil(purgeOldCronTickClaims(env).then(() => undefined));
  }
  return true;
}
