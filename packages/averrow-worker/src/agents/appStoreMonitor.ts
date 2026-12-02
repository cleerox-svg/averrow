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
 * this agent with trigger `api` via `runAppStoreIngestAgent` (the only way
 * in — caller input never selects the mode). Two modes:
 *
 *   ingest  — classify / upsert / alert / schedule (+ KV backoff ladder)
 *             for the posted batch, drain the AI review queue, stamp the
 *             ingest-health marker.
 *   default — the Worker's `13 *\/6 * * *` cron: a health check. No
 *             searches; `degraded` (high-severity output) when no
 *             successful ingest landed in the last 13h; drains the AI queue.
 */

import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from "../lib/agentRunner";
import type { Env } from "../types";
import type {
  AppStoreBrandOutcome,
  AppStoreIngestItem,
  AppStoreSearchResultInput,
} from "../scanners/app-store-monitor";

/** A validated runner batch: brand ids + search results only, never brand data. */
export interface AppStoreIngestBatch {
  /** The runner's id for this workflow run (GitHub run id + attempt). */
  run_id: string;
  results: AppStoreSearchResultInput[];
}

/**
 * Module-private ingest channel. ctx.input is caller-controlled (e.g. the
 * admin `POST /api/agents/:name/trigger` passes its body straight through),
 * so it must never select the ingest path or carry the batch. Only
 * `runAppStoreIngestAgent` — called by the OIDC-gated ingest handler after
 * validation — can register a batch; the key is an object identity that no
 * JSON body can reproduce. Anything else in ctx.input is ignored and the
 * run is the health check.
 */
const INGEST_TOKEN_KEY = "_app_store_ingest_token";
const pendingIngests = new WeakMap<object, AppStoreIngestBatch>();

function takeIngestBatch(input: Record<string, unknown>): AppStoreIngestBatch | null {
  const token = input[INGEST_TOKEN_KEY];
  if (token === null || typeof token !== "object") return null;
  const batch = pendingIngests.get(token) ?? null;
  pendingIngests.delete(token);
  return batch;
}

/**
 * Run the app_store_monitor agent on a validated runner batch (trigger
 * `api`). The ONLY way into the ingest path; callers must have verified the
 * GitHub OIDC token and validated the body (handlers/appStoreSearchIngest.ts).
 */
export async function runAppStoreIngestAgent(env: Env, batch: AppStoreIngestBatch) {
  const { executeAgent } = await import("../lib/agentRunner");
  const token = {};
  pendingIngests.set(token, batch);
  try {
    return await executeAgent(env, appStoreMonitorAgent, { [INGEST_TOKEN_KEY]: token }, "github_actions", "api");
  } finally {
    pendingIngests.delete(token);
  }
}

function aiSummary(ai: { ai_skipped_disabled: boolean; ai_processed: number; ai_upgraded: number }): string {
  return ai.ai_skipped_disabled
    ? "AI review skipped (task not enabled)"
    : `${ai.ai_processed} AI-reviewed (${ai.ai_upgraded} promoted)`;
}

async function runIngest(ctx: AgentContext, batch: AppStoreIngestBatch): Promise<AgentResult> {
  const { env } = ctx;
  const {
    ingestAppStoreSearchResults,
    resolveIngestableAppStoreBrands,
    appStoreIngestTermRejection,
    anyAppStoreBrandDue,
    recordAppStoreIngestSuccess,
  } = await import("../scanners/app-store-monitor");

  const startedAt = new Date().toISOString();

  // Brand rows always come from D1 by id, re-checked here (monitored, the
  // primary row of its same-name group, group due, every term one the server
  // derives for the row) — the batch carries ids, terms and search results only.
  const { brands, rejected: refused } = await resolveIngestableAppStoreBrands(env, batch.results.map((r) => r.brand_id), startedAt);
  const byId = new Map(brands.map((b) => [b.id, b]));
  const items: AppStoreIngestItem[] = [];
  const rejected: AppStoreBrandOutcome[] = [];
  for (const r of batch.results) {
    const brand = byId.get(r.brand_id);
    const reason = brand ? appStoreIngestTermRejection(brand, r.terms) : refused.get(r.brand_id) ?? "unknown, not monitored, or not due";
    if (brand && reason === null) {
      items.push({ brand, search: r.search, sibling_ids: brand.sibling_ids });
    } else {
      rejected.push({
        brand_id: r.brand_id, outcome: "rejected", rows_upserted: 0, alerts_created: 0,
        reason: reason ?? "unknown, not monitored, or not due",
      });
    }
  }

  const { stats, outcomes } = await ingestAppStoreSearchResults(env, items, {
    runId: ctx.runId,
    nowIso: startedAt,
  });

  // A batch that scanned at least one brand proves the off-platform search
  // is alive. An empty heartbeat only does when nothing is due right now
  // (otherwise the runner skipped work). All-failed never does.
  const heartbeatOk = batch.results.length === 0 && !(await anyAppStoreBrandDue(env, startedAt));
  if (stats.brands_processed > 0 || heartbeatOk) {
    await recordAppStoreIngestSuccess(env, startedAt);
  }

  // Nothing scanned — every search failed or every brand errored in
  // processing — must not read as a healthy "0 listings" success. Degraded →
  // agent_runs 'partial' with completed_at set; the error text lands in this
  // run's agent_outputs row.
  const noneScanned = stats.searches_attempted > 0 &&
    stats.searches_failed + stats.brands_errored === stats.searches_attempted;

  const aiPart = aiSummary(stats);
  const searchPart = stats.searches_failed > 0
    ? `, ${stats.searches_failed}/${stats.searches_attempted} searches failed (first: ${stats.search_first_error ?? "unknown"})`
    : "";
  const errorPart = stats.brands_errored > 0 ? `, ${stats.brands_errored} brands errored in processing` : "";
  const rejectedPart = rejected.length > 0 ? `, ${rejected.length} rejected on re-check` : "";

  const outputs: AgentOutputEntry[] = [];
  if (stats.searches_attempted > 0 || rejected.length > 0) {
    outputs.push({
      type: "diagnostic",
      summary: `App-store ingest (runner ${batch.run_id}): ${stats.brands_processed}/${stats.searches_attempted} brands scanned, ${stats.rows_upserted} listings upserted, ${stats.alerts_created} alerts, ${aiPart}${searchPart}${errorPart}${rejectedPart}`,
      severity: noneScanned
        ? "high"
        : stats.alerts_created > 0 || stats.searches_failed > 0 || stats.brands_errored > 0 || rejected.length > 0
          ? "medium" : "info",
      details: { ...stats, runner_run_id: batch.run_id, rejected: rejected.length },
    });
  }

  return {
    itemsProcessed: stats.brands_processed,
    itemsCreated: stats.rows_upserted,
    itemsUpdated: 0,
    output: {
      mode: "ingest",
      runner_run_id: batch.run_id,
      ...stats,
      heartbeat_counted: heartbeatOk,
      outcomes: [...outcomes, ...rejected],
    },
    agentOutputs: outputs,
    ...(noneScanned
      ? {
          degraded: {
            reason: stats.brands_errored === 0
              ? `all ${stats.searches_attempted} iTunes searches failed: ${stats.search_first_error ?? "unknown error"}`
              : `no brand scanned: ${stats.searches_failed} searches failed, ${stats.brands_errored} brands errored in processing`,
          },
        }
      : {}),
  };
}

async function runHealthCheck(ctx: AgentContext): Promise<AgentResult> {
  const { runAppStoreHealthCheck } = await import("../scanners/app-store-monitor");
  const health = await runAppStoreHealthCheck(ctx.env, { runId: ctx.runId });

  const aiPart = aiSummary(health);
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
    // Mode is chosen ONLY by a batch registered through runAppStoreIngestAgent;
    // any other input (admin trigger body, cron {}) runs the health check.
    const batch = takeIngestBatch(ctx.input);
    return batch ? runIngest(ctx, batch) : runHealthCheck(ctx);
  },
};
