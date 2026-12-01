// Daily brand-score batch — run wrapper (dedicated `16 0 * * *` cron and the
// manual `POST /api/admin/brand-scores/recompute-all`).
//
// Handler-dispatched writer (agent_id 'brand_scores'), same pattern as
// daily_snapshots (`handlers/dailySnapshots.ts`) and the daily briefing: NOT
// a registered AgentModule (no agents/*.ts entry, so no architect manifest /
// resource-drift entry), but it honours the agent-run contract (CLAUDE.md
// §6): an `agent_runs` row at start, a records_processed heartbeat, a
// finalize with `completed_at` + `records_processed` (or `error_message`)
// in a `finally` with overload-sized backoff, then a telemetry
// `agent_events` row (`brand_scores_computed`, target_agent NULL).
//
// Status: success when every target was scored; partial (completed_at set)
// when the budget ran out before the last target or any brand errored;
// failed only when the batch itself threw (e.g. the target read).

import { createAgentRun, finalizeAgentRun, updateAgentRunProgress, type AgentRunHandle, telemetryDbForRun } from "../db/agent-runs";
import { D1_OVERLOAD_RETRY_BASE_MS, withD1Retry } from "../lib/d1-retry";
import { logger } from "../lib/logger";
import {
  computeBrandScoresBatch,
  type BatchScoreSummary,
  type BrandScoresBatchOptions,
} from "../lib/brand-scoring";
import type { Env } from "../types";

export const BRAND_SCORES_AGENT_ID = "brand_scores";
export const BRAND_SCORES_CRON = "16 0 * * *";

/** Finalize backoff past D1's 10-second overload window (3 s + 6 s + 12 s). */
export const BRAND_SCORES_FINALIZE_BACKOFF_MS: readonly number[] = [3_000, 6_000, 12_000];

/** Overload retries for the completion event write. */
export const BRAND_SCORES_EVENT_RETRIES = 3;

/** Heartbeat records_processed every N waves (one telemetry write each). */
export const BRAND_SCORES_HEARTBEAT_EVERY_WAVES = 25;

export interface BrandScoresRunResult {
  status: "success" | "partial" | "failed";
  summary: BatchScoreSummary;
  /** Set when status is 'failed' (the batch threw). */
  error?: string;
}

export interface BrandScoresRunOptions extends Omit<BrandScoresBatchOptions, "onProgress" | "skipScoredToday"> {
  /** Finalize retry backoff (tests). */
  finalizeBackoffMs?: readonly number[];
  /** Overload retry base for the completion event write (tests). */
  overloadBaseMs?: number;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const emptySummary = (): BatchScoreSummary => ({
  scanned: 0, scored: 0, skipped: 0, errors: 0, overloads: 0, duration_ms: 0, budget_hit: false,
});

/** Run status for a finished batch (pure; exported for tests). */
export function brandScoresRunStatus(s: BatchScoreSummary): "success" | "partial" {
  return s.budget_hit || s.errors > 0 || s.scored < s.scanned ? "partial" : "success";
}

function partialReason(s: BatchScoreSummary): string | null {
  const parts: string[] = [];
  if (s.budget_hit) parts.push(`budget exhausted after ${s.scored + s.errors} of ${s.scanned} brands`);
  if (s.errors > 0) parts.push(`${s.errors} brand(s) failed`);
  if (s.overloads > 0) parts.push(`${s.overloads} D1 overload rejection(s)`);
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * Run the batch with agent-run bookkeeping. Never throws: a batch failure
 * is recorded on the run row and returned as status 'failed'. Bookkeeping
 * is best-effort, so an agent_runs hiccup never stops the scoring.
 */
export async function runBrandScores(
  env: Env,
  trigger = "cron",
  opts: BrandScoresRunOptions = {},
): Promise<BrandScoresRunResult> {
  let runId: AgentRunHandle | null = null;
  try {
    runId = await createAgentRun(env, BRAND_SCORES_AGENT_ID);
  } catch (err) {
    logger.error("brand_scores_run_start_error", { error: errMsg(err) });
  }

  let summary = emptySummary();
  let status: BrandScoresRunResult["status"] = "failed";
  let error: string | undefined;
  let waves = 0;

  try {
    summary = await computeBrandScoresBatch(env, {
      budgetMs: opts.budgetMs,
      concurrency: opts.concurrency,
      overloadPauseMs: opts.overloadPauseMs,
      now: opts.now,
      sleep: opts.sleep,
      // The cron skips brands already snapshotted today (a same-day re-run
      // is near-free); a manual recompute re-scores every target.
      skipScoredToday: trigger === "cron",
      onProgress: async (scored) => {
        waves++;
        if (!runId || waves % BRAND_SCORES_HEARTBEAT_EVERY_WAVES !== 0) return;
        try {
          await updateAgentRunProgress(env, runId, scored);
        } catch (err) {
          logger.warn("brand_scores_heartbeat_error", { error: errMsg(err) });
        }
      },
    });
    status = brandScoresRunStatus(summary);
  } catch (err) {
    error = errMsg(err);
    status = "failed";
    logger.error("brand_scores_batch_error", { error });
  } finally {
    const backoff = opts.finalizeBackoffMs ?? BRAND_SCORES_FINALIZE_BACKOFF_MS;
    if (runId) {
      const fin = await finalizeAgentRun(
        env,
        runId,
        status === "failed"
          ? { kind: "failed", error_message: error ?? "brand score batch failed" }
          : {
              kind: "complete",
              stats: {
                records_processed: summary.scored,
                outputs_generated: summary.scored,
                status,
                error_message: status === "partial" ? partialReason(summary) : null,
              },
            },
        { backoffMs: backoff, attempts: backoff.length + 1 },
      );
      if (!fin.ok) {
        logger.error("brand_scores_run_complete_error", { run_id: runId.id, error: fin.error });
      }
    }

    // Telemetry-only completion event (target_agent NULL: recorded, never
    // dispatched). One id + OR IGNORE so a retry can't write it twice.
    const eventId = crypto.randomUUID();
    const payload = JSON.stringify({ trigger, status, ...summary, ...(error ? { error } : {}) });
    try {
      await withD1Retry(
        async () =>
          (await telemetryDbForRun(env, runId)).prepare(
            `INSERT OR IGNORE INTO agent_events (id, event_type, source_agent, target_agent, payload_json, priority, status)
             VALUES (?, 'brand_scores_computed', ?, NULL, ?, 3, 'pending')`,
          )
            .bind(eventId, BRAND_SCORES_AGENT_ID, payload)
            .run(),
        {
          label: "brand_scores event",
          retries: BRAND_SCORES_EVENT_RETRIES,
          overloadBaseMs: opts.overloadBaseMs ?? D1_OVERLOAD_RETRY_BASE_MS,
        },
      );
    } catch (err) {
      logger.error("brand_scores_event_write_error", { error: errMsg(err) });
    }
  }

  return error === undefined ? { status, summary } : { status, summary, error };
}
