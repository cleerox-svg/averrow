/**
 * App-Store Monitor Agent — wraps the per-brand app-store scanner as a
 * first-class AgentModule so every run lands in agent_runs / agent_outputs
 * and surfaces in Flight Control + platform-diagnostics + the Agents UI.
 *
 * The scanner batch (`runAppStoreMonitorBatch`) already handles:
 *   - brand-monitor-schedule seeding
 *   - due-brand selection
 *   - per-brand alerts on HIGH / CRITICAL findings
 *   - Haiku AI review promotion of ambiguous rows
 *   - post-scan brand exposure score recompute
 *
 * This wrapper just converts the batch return into an AgentResult and
 * emits a single insight-level agent_outputs row when the tick did work.
 */

import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from "../lib/agentRunner";

export const appStoreMonitorAgent: AgentModule = {
  name: "app_store_monitor",
  displayName: "Marshal",
  description: "App-store impersonation detection — checks every monitored brand's apps for spoofed listings (iOS today; Google Play + 3rd-party stores later)",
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
    const { env } = ctx;
    const { runAppStoreMonitorBatch } = await import("../scanners/app-store-monitor");

    const stats = await runAppStoreMonitorBatch(env);

    // Every search failing means nothing was scanned — the run must not
    // read as a healthy "0 listings" success (prod sat like that for months
    // while the iTunes call failed from the Worker). Degraded → agent_runs
    // finalizes status 'partial' with completed_at set (executeAgent does
    // not write the reason to agent_runs.error_message). The error text
    // itself lands in this run's agent_outputs row: the summary and
    // details.search_first_error / search_failure_status_counts.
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
        summary: `App-store scan: ${stats.brands_processed}/${stats.searches_attempted} brands scanned, ${stats.rows_upserted} listings upserted, ${stats.alerts_created} alerts, ${aiPart}${searchPart}`,
        severity: allSearchesFailed
          ? "high"
          : stats.alerts_created > 0 || stats.searches_failed > 0 ? "medium" : "info",
        details: stats,
      });
    }

    return {
      itemsProcessed: stats.brands_processed,
      itemsCreated: stats.rows_upserted,
      itemsUpdated: 0,
      output: stats,
      agentOutputs: outputs,
      ...(allSearchesFailed
        ? { degraded: { reason: `all ${stats.searches_attempted} iTunes searches failed: ${stats.search_first_error ?? "unknown error"}` } }
        : {}),
    };
  },
};
