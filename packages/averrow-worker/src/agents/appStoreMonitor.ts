/**
 * App-Store Monitor Agent ("Marshal") — every run lands in agent_runs /
 * agent_outputs / agent_events and surfaces in Flight Control +
 * platform-diagnostics + the Agents UI.
 *
 * The iTunes SEARCH runs off-platform: Apple rate-limits per source IP and
 * the Worker egresses from Cloudflare IPs shared with many tenants (prod
 * 2026-11-30: 20/20 searches HTTP 429 before our first call). A GitHub
 * Actions workflow (`.github/workflows/app-store-search.yml`) searches and
 * posts the results to `POST /api/internal/app-store/ingest`, which runs
 * this agent with trigger `api` and `input.mode = "ingest"`. Two modes:
 *
 *   ingest  — classify / upsert / alert / schedule (+ KV backoff ladder)
 *             for the posted batch, drain the AI review queue, stamp the
 *             ingest-health marker.
 *   default — the Worker's `13 *\/6 * * *` cron: a health check. No
 *             searches; `degraded` (high-severity output) when no
 *             successful ingest landed in the last 13h; drains the AI queue.
 */

import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from "../lib/agentRunner";
import type { AppStoreIngestItem } from "../scanners/app-store-monitor";

/** Input the ingest handler passes to executeAgent. */
export interface AppStoreIngestInput {
  mode: "ingest";
  /** The runner's id for this workflow run (GitHub run id + attempt). */
  run_id: string;
  items: AppStoreIngestItem[];
}

function isIngestInput(input: Record<string, unknown>): input is Record<string, unknown> & AppStoreIngestInput {
  return input.mode === "ingest" && typeof input.run_id === "string" && Array.isArray(input.items);
}

async function runIngest(ctx: AgentContext, input: AppStoreIngestInput): Promise<AgentResult> {
  const { env } = ctx;
  const {
    ingestAppStoreSearchResults,
    recordAppStoreIngestSuccess,
  } = await import("../scanners/app-store-monitor");

  const startedAt = new Date().toISOString();
  const { stats, outcomes } = await ingestAppStoreSearchResults(env, input.items, {
    runId: ctx.runId,
    nowIso: startedAt,
  });

  // A batch that scanned at least one brand (or a heartbeat with nothing
  // due) proves the off-platform search is alive. All-failed does not.
  if (stats.brands_processed > 0 || input.items.length === 0) {
    await recordAppStoreIngestSuccess(env, startedAt);
  }

  // Every search failing means nothing was scanned — the run must not read
  // as a healthy "0 listings" success. Degraded → agent_runs 'partial' with
  // completed_at set; the error text lands in this run's agent_outputs row.
  const allSearchesFailed =
    stats.searches_attempted > 0 && stats.searches_failed === stats.searches_attempted;

  const aiPart = stats.ai_skipped_disabled
    ? "AI review skipped (task not enabled)"
    : `${stats.ai_processed} AI-reviewed (${stats.ai_upgraded} promoted)`;
  const searchPart = stats.searches_failed > 0
    ? `, ${stats.searches_failed}/${stats.searches_attempted} searches failed (first: ${stats.search_first_error ?? "unknown"})`
    : "";

  const outputs: AgentOutputEntry[] = [];
  if (stats.searches_attempted > 0) {
    outputs.push({
      type: "diagnostic",
      summary: `App-store ingest (runner ${input.run_id}): ${stats.brands_processed}/${stats.searches_attempted} brands scanned, ${stats.rows_upserted} listings upserted, ${stats.alerts_created} alerts, ${aiPart}${searchPart}`,
      severity: allSearchesFailed
        ? "high"
        : stats.alerts_created > 0 || stats.searches_failed > 0 ? "medium" : "info",
      details: { ...stats, runner_run_id: input.run_id },
    });
  }

  return {
    itemsProcessed: stats.brands_processed,
    itemsCreated: stats.rows_upserted,
    itemsUpdated: 0,
    output: { mode: "ingest", runner_run_id: input.run_id, ...stats, outcomes },
    agentOutputs: outputs,
    ...(allSearchesFailed
      ? { degraded: { reason: `all ${stats.searches_attempted} iTunes searches failed: ${stats.search_first_error ?? "unknown error"}` } }
      : {}),
  };
}

async function runHealthCheck(ctx: AgentContext): Promise<AgentResult> {
  const { runAppStoreHealthCheck } = await import("../scanners/app-store-monitor");
  const health = await runAppStoreHealthCheck(ctx.env, { runId: ctx.runId });

  const aiPart = health.ai_skipped_disabled
    ? "AI review skipped (task not enabled)"
    : `${health.ai_processed} AI-reviewed (${health.ai_upgraded} promoted)`;
  const ingestPart = health.stale
    ? health.stale_reason ?? "no recent ingest"
    : `last off-platform search ingest ${health.hours_since_last_ingest}h ago`;

  return {
    itemsProcessed: health.ai_processed,
    itemsCreated: 0,
    itemsUpdated: health.ai_upgraded,
    output: { mode: "health_check", ...health },
    agentOutputs: [{
      type: "diagnostic",
      summary: `App-store health check: ${ingestPart}; ${aiPart}`,
      severity: health.stale ? "high" : "info",
      details: health,
    }],
    ...(health.stale ? { degraded: { reason: health.stale_reason ?? "no recent app-store search ingest" } } : {}),
  };
}

export const appStoreMonitorAgent: AgentModule = {
  name: "app_store_monitor",
  displayName: "Marshal",
  description: "App-store impersonation detection — classifies every monitored brand's iOS App Store search results (searched off-platform on GitHub Actions) for spoofed listings",
  color: "#0A8AB5",
  trigger: "scheduled",
  requiresApproval: false,
  stallThresholdMinutes: 480,
  parallelMax: 1,
  costGuard: "enforced",
  budget: { monthlyTokenCap: 5_000_000 },
  // Direct SQL surface is empty — module delegates to scanners/.
  reads: [],
  writes: [],
  outputs: [{ type: "diagnostic" }],
  status: "active",
  category: "intelligence",
  pipelinePosition: 17,

  async execute(ctx: AgentContext): Promise<AgentResult> {
    return isIngestInput(ctx.input) ? runIngest(ctx, ctx.input) : runHealthCheck(ctx);
  },
};
