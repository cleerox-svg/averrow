/**
 * Strategist Agent — Campaign correlation & clustering intelligence.
 *
 * Runs every 6 hours. Identifies threat campaigns by correlating
 * shared infrastructure (IPs, ASNs, registrars, timing patterns).
 * Creates/updates campaign records in the campaigns table.
 */

import type { AgentModule, AgentResult, AgentContext, AgentOutputEntry } from "../lib/agentRunner";
import { generateCampaignName, checkCostGuard } from "../lib/haiku";
import { createNotification } from "../lib/notifications";
import { evaluateCampaignSignificance } from "../lib/campaign-significance";
import { createBrandAlertsForCampaign } from "../lib/alert-fanout";
import { withIndexHintFallback } from "../lib/indexed-by-fallback";
import { withOverloadRetry, isTransientD1Failure } from "../lib/d1-retry";

/**
 * Per-run wall-clock budget guard.
 *
 * Strategist issues up to ~35 SEQUENTIAL Haiku calls per run (20 IP-cluster
 * names + 10 registrar-cluster names + 5 retroactive renames), each with a
 * multi-second gateway round-trip, on top of heavy GROUP BY scans over the active-threats table. On slow-gateway ticks the
 * cumulative run exceeded the Worker's ~300s cpu_ms budget (wrangler.toml
 * cpu_ms=300000), so CF killed the invocation BEFORE agentRunner's completion
 * write could land — leaving `agent_runs` at status='partial',
 * completed_at=NULL, later reaped by flight_control as an orphan.
 *
 * This is the same failure class documented for greynoise/seclookup, which got
 * a per-run wall-clock guard (see src/feeds/greynoise.ts `BUDGET_MS`). Strategist
 * never got one. 210s (~3.5 min) sits safely under the ~300s cpu budget and the
 * 45-min orphan-reap floor (flightControl.ts:2140-2143). When the guard trips,
 * the AI-driven loops stop cleanly and the tail (bounded by TAIL_DEADLINE_MS
 * below) still runs so the run finishes and writes completion; residual clusters (unlinked threats stay
 * `campaign_id IS NULL`) are naturally picked up on the next tick.
 */
export const RUN_BUDGET_MS = 210_000;

/**
 * Tail deadline, ms after run start (2026-12): the dormant sweep, rename
 * reads/updates and the count refreshes never START work (a chunk, a retry
 * sleep) that would end past it, leaving headroom for executeAgent's
 * finalize. The head reads' overload retries are bounded by RUN_BUDGET_MS.
 * Strategist runs on its own `10 *\/6 * * *` cron invocation (executeAgent,
 * trigger 'scheduled'), cpu_ms 300 s; before this deadline the unbounded
 * full count UPDATE ran 96–853 s and failed or orphaned most 00:10 runs.
 */
export const TAIL_DEADLINE_MS = 270_000;

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

/** Pure, testable wall-clock budget predicate used by every AI-loop guard. */
export function isOverRunBudget(runStart: number, now: number, budgetMs: number = RUN_BUDGET_MS): boolean {
  return now - runStart > budgetMs;
}

/**
 * Cluster key kinds Strategist writes into `campaigns.attack_pattern`:
 *   {"type":"shared_ip","ip":"…",…} and {"type":"shared_registrar","registrar":"…"}.
 * The JSON path is a code constant, never caller data.
 */
const CAMPAIGN_KEY_PATHS = {
  shared_ip: "$.ip",
  shared_registrar: "$.registrar",
} as const;
export type CampaignKeyType = keyof typeof CAMPAIGN_KEY_PATHS;

/**
 * ASCII-only lowercase — the same folding SQLite's built-in `lower()` (and
 * LIKE's case-insensitivity) applies without ICU. JS `toLowerCase()` would also
 * fold non-ASCII letters and disagree with the SQL side for e.g. "É".
 */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Resolve existing campaigns for a set of cluster keys in ONE statement.
 *
 * Replaces the per-cluster `attack_pattern LIKE '%<key>%'` probes. D1 caps a
 * LIKE/GLOB pattern at 50 bytes (verified against prod 2026-10-21: a 50-byte
 * pattern runs, 51 bytes raises "LIKE or GLOB pattern too complex"), so the
 * registrar probe `%"registrar":"<name>"%` (16 bytes of framing) threw for any
 * registrar over 34 bytes — e.g. "NICENIC INTERNATIONAL GROUP CO., LIMITED"
 * (40) — and the uncaught D1_ERROR failed the whole run until the breaker
 * auto-paused the agent. The IP probe was a bare substring match, so
 * 1.2.3.4 also matched a campaign for 11.2.3.45.
 *
 * Semantics: exact match on the parsed JSON field, ASCII case-insensitive
 * (what the anchored LIKE effectively did, minus its accidental `_`/`%`
 * wildcards and JSON-escaping misses). Rows whose attack_pattern is not valid
 * JSON (prod holds a hand-seeded comma list) are skipped by the CASE guard —
 * CASE evaluates in order, so json_extract never sees them and cannot throw.
 * When several campaigns share a key the lowest rowid wins, matching the old
 * unordered `.first()` over a table scan.
 *
 * Read cost: one scan of `campaigns` (~6K rows) per call, vs one scan per
 * cluster (up to 30/run) before.
 */
export async function loadCampaignIdsByKey(
  db: D1Database,
  type: CampaignKeyType,
  values: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const keys = [...new Set(values.map(asciiLower))];
  if (keys.length === 0) return out;
  const placeholders = keys.map(() => "?").join(",");
  const rows = await db.prepare(
    // GROUP BY k + bare `id` beside MIN(rid): SQLite returns `id` from the
    // min-rowid row of each group, so at most one row per key comes back
    // (prod holds hundreds of pre-dedup duplicate registrar campaigns).
    `SELECT k, id, MIN(rid) AS rid FROM (
       SELECT id, rowid AS rid,
              CASE WHEN json_valid(attack_pattern) THEN
                CASE WHEN json_extract(attack_pattern, '$.type') = ?
                     THEN lower(json_extract(attack_pattern, ?)) END
              END AS k
         FROM campaigns
        WHERE attack_pattern IS NOT NULL
     )
     WHERE k IN (${placeholders})
     GROUP BY k`
  ).bind(type, CAMPAIGN_KEY_PATHS[type], ...keys).all<{ k: string; id: string; rid: number }>();
  for (const r of rows.results) out.set(r.k, r.id);
  return out;
}

/**
 * Both counts from ONE correlated subquery (row-value SET, 2026-11-23). The
 * old statement had one subquery per column, so every campaign's threats
 * were walked twice on idx_threats_campaign (prod sampled top queries
 * 2026-11-23: ~753K rows read per full refresh). COUNT(DISTINCT x) skips
 * NULLs and an aggregate with no GROUP BY returns 0 on an empty campaign, so
 * the dropped `x IS NOT NULL` filters and COALESCE(…, 0) change no value
 * (pinned against the old statement in test/strategist-d1-reads.test.ts).
 */
export const CAMPAIGN_COUNTS_SET_SQL = `UPDATE campaigns SET
        (brand_count, provider_count) = (
          SELECT COUNT(DISTINCT target_brand_id), COUNT(DISTINCT hosting_provider_id)
            FROM threats WHERE campaign_id = campaigns.id
        )`;

/**
 * Recompute `campaigns.brand_count` / `provider_count` for the campaigns this
 * run created or grew (seeks campaigns by PK and each campaign's threats via
 * idx_threats_campaign). ≤30 ids per run in practice (20 IP + 10 registrar
 * clusters); chunked under D1's 100-bind cap regardless. `run` wraps each
 * statement (strategist passes its overload-retry wrapper).
 *
 * Every campaign is recomputed by the chunked full pass instead
 * (runFullCountRefreshPass) — there is no single-statement "all" path any
 * more: the one correlated UPDATE over every campaign (~6,600 campaigns,
 * ~343K linked threats) ran for minutes with no deadline and failed or
 * orphaned most 00:10 runs (2026-11).
 */
export async function refreshCampaignCounts(
  db: D1Database,
  ids: Iterable<string>,
  run: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): Promise<void> {
  const list = [...new Set(ids)];
  for (let i = 0; i < list.length; i += COUNT_REFRESH_MAX_IDS) {
    const chunk = list.slice(i, i + COUNT_REFRESH_MAX_IDS);
    await run(() => db.prepare(`${CAMPAIGN_COUNTS_SET_SQL} WHERE id IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).run());
  }
}

// ─── Chunked full count refresh ─────────────────────────────────────────
//
// Every campaign's brand/provider counts are recomputed once per UTC day,
// because other writers move the inputs of untouched campaigns: analyst links
// threats to geopolitical campaigns and enrichment later sets target_brand_id
// / hosting_provider_id on threats already in a campaign. The pass walks
// campaigns by id keyset and recomputes them in chunks of ≤ ~20K linked
// threats (by the stored campaigns.threat_count — possibly stale, which only
// affects chunk sizing, never the values written) and ≤ 90 ids, each chunk
// its own statement under the overload retry, with a pause between chunks.
// A KV cursor (last completed id) lets a run that hits its deadline or is
// killed resume where it stopped; the day stamp is written only after the
// last chunk.
//
// Schedule: only the 06:10 and 18:10 UTC runs (hour-only gate on the run's
// UTC hour; 6 % 4 and 18 % 4 ≠ 0, so neither overlaps NEXUS's hour % 4 === 0
// workflow), once per UTC day via the stamp. 18:10 resumes a pass 06:10 did
// not finish; the next day's 06:10 resumes yesterday's unfinished pass
// before starting a new one. No minute gate (CLAUDE.md cron-audit rule).

/** Max linked threats (by campaigns.threat_count) per full-refresh UPDATE. A bigger campaign stands alone. */
export const COUNT_REFRESH_MAX_THREATS = 20_000;
/** Max campaign ids per count UPDATE (D1's 100-bind cap). */
export const COUNT_REFRESH_MAX_IDS = 90;
/** Campaigns read per keyset page of the full pass. */
export const COUNT_REFRESH_PAGE_SIZE = 500;
/** Pause between full-refresh chunks, so the pass never fills D1's 10 s window on its own. */
export const COUNT_REFRESH_PAUSE_MS = 1_500;
/** A chunk (or page read) is not started with less than this left before the deadline. */
export const COUNT_REFRESH_START_MARGIN_MS = 15_000;
/** UTC hours whose run does the full pass. */
export const FULL_COUNT_REFRESH_HOURS: readonly number[] = [6, 18];
const KV_DAY_TTL_S = 2 * 86_400;

/** Hour-only gate: true on the 06:xx and 18:xx UTC runs. */
export function isFullCountRefreshHour(hour: number): boolean {
  return FULL_COUNT_REFRESH_HOURS.includes(hour);
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** KV stamp: the full brand/provider count pass that started on this UTC day finished. */
export function fullCountRefreshKey(day: Date | string): string {
  return `strategist:campaign_counts_full:${typeof day === "string" ? day : utcDay(day)}`;
}

/** KV cursor: last campaign id the pass that started on `day` completed. */
export function countRefreshCursorKey(day: string): string {
  return `strategist:campaign_counts_cursor:${day}`;
}

export interface FullCountRefreshPass {
  /** UTC day the pass started on (its stamp + cursor keys). */
  day: string;
  /** Resume after this campaign id ("" = from the start). */
  after: string;
}

async function kvGet(kv: KVNamespace, key: string): Promise<string | null> {
  try {
    return await kv.get(key);
  } catch {
    return null;
  }
}

/**
 * Which full pass, if any, this run should work on: yesterday's unfinished
 * pass (cursor present, not stamped) first, else today's unless stamped.
 * A KV read error reads as "absent" (fails open to a pass, bounded by the
 * run's deadline, as before).
 */
export async function pickFullCountRefreshPass(kv: KVNamespace, now: Date): Promise<FullCountRefreshPass | null> {
  const today = utcDay(now);
  const yesterday = utcDay(new Date(now.getTime() - 86_400_000));
  const yCursor = await kvGet(kv, countRefreshCursorKey(yesterday));
  if (yCursor !== null && (await kvGet(kv, fullCountRefreshKey(yesterday))) === null) {
    return { day: yesterday, after: yCursor };
  }
  if ((await kvGet(kv, fullCountRefreshKey(today))) !== null) return null;
  return { day: today, after: (await kvGet(kv, countRefreshCursorKey(today))) ?? "" };
}

export interface CountRefreshCampaign {
  id: string;
  threat_count: number | null;
}

/**
 * Group an id-ordered page into UPDATE chunks: consecutive campaigns while the
 * summed threat_count stays ≤ maxThreats and the chunk holds ≤ maxIds. A
 * campaign over maxThreats on its own forms a chunk alone. NULL/negative
 * threat_count counts as 0. Order is preserved, so a chunk's last id is the
 * cursor once it completes.
 */
export function groupCampaignsForCountRefresh(
  page: readonly CountRefreshCampaign[],
  maxThreats: number = COUNT_REFRESH_MAX_THREATS,
  maxIds: number = COUNT_REFRESH_MAX_IDS,
): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let sum = 0;
  for (const c of page) {
    const n = Math.max(0, Number(c.threat_count ?? 0) || 0);
    if (cur.length > 0 && (sum + n > maxThreats || cur.length >= maxIds)) {
      out.push(cur);
      cur = [];
      sum = 0;
    }
    cur.push(c.id);
    sum += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export interface FullCountRefreshResult {
  day: string;
  complete: boolean;
  /** Why an incomplete pass stopped. */
  stopReason?: "deadline" | "error";
  error?: string;
  chunks: number;
  campaigns: number;
  /** Last completed id (the stored cursor). */
  cursor: string;
}

const COUNT_REFRESH_PAGE_SQL = `SELECT id, threat_count FROM campaigns WHERE id > ? ORDER BY id LIMIT ?`;

/**
 * Work on one full pass until it finishes or `deadline` nears. Each statement
 * goes through `run` (strategist's overload retry). A transient D1 error that
 * survives the retries stops the pass (`stopReason: 'error'`, cursor kept);
 * any other error re-throws. The day stamp is written, and the cursor
 * deleted, only after the last chunk.
 */
export async function runFullCountRefreshPass(
  db: D1Database,
  kv: KVNamespace,
  pass: FullCountRefreshPass,
  opts: {
    deadline: number;
    run?: <T>(fn: () => Promise<T>) => Promise<T>;
    sleep?: (ms: number) => Promise<void>;
    pauseMs?: number;
    now?: () => number;
  },
): Promise<FullCountRefreshResult> {
  const run = opts.run ?? ((fn) => fn());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pauseMs = opts.pauseMs ?? COUNT_REFRESH_PAUSE_MS;
  const now = opts.now ?? Date.now;
  const res: FullCountRefreshResult = { day: pass.day, complete: false, chunks: 0, campaigns: 0, cursor: pass.after };
  const tooLate = () => now() + COUNT_REFRESH_START_MARGIN_MS > opts.deadline;

  try {
    for (;;) {
      if (tooLate()) { res.stopReason = "deadline"; return res; }
      const page = (await run(() =>
        db.prepare(COUNT_REFRESH_PAGE_SQL).bind(res.cursor, COUNT_REFRESH_PAGE_SIZE).all<CountRefreshCampaign>(),
      )).results;
      for (const ids of groupCampaignsForCountRefresh(page)) {
        if (res.chunks > 0) await sleep(pauseMs);
        if (tooLate()) { res.stopReason = "deadline"; return res; }
        await run(() =>
          db.prepare(`${CAMPAIGN_COUNTS_SET_SQL} WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).run(),
        );
        res.chunks++;
        res.campaigns += ids.length;
        res.cursor = ids[ids.length - 1]!;
        try {
          await kv.put(countRefreshCursorKey(pass.day), res.cursor, { expirationTtl: KV_DAY_TTL_S });
        } catch {
          // Cursor lost → a resumed pass redoes some chunks; harmless.
        }
      }
      if (page.length < COUNT_REFRESH_PAGE_SIZE) break;
    }
  } catch (err) {
    if (!isTransientD1Failure(err)) throw err;
    res.stopReason = "error";
    res.error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    return res;
  }

  res.complete = true;
  try {
    await kv.put(fullCountRefreshKey(pass.day), "1", { expirationTtl: KV_DAY_TTL_S });
    await kv.delete(countRefreshCursorKey(pass.day));
  } catch {
    // Stamp lost → the next eligible run repeats the pass; harmless.
  }
  return res;
}

export const strategistAgent: AgentModule = {
  name: "strategist",
  displayName: "Strategist",
  description: "Campaign correlation & clustering intelligence",
  color: "#8A8F9C",
  trigger: "scheduled",
  requiresApproval: false,
  // NOT a per-run runtime ceiling. A CF Worker can't run 8h — the real
  // wall-clock ceiling is the ~300s cpu_ms budget, enforced in-run by the
  // RUN_BUDGET_MS guard above; a killed run is reaped by flight_control at
  // the fixed 45-min orphan floor (flightControl.ts:2140-2143) regardless of
  // this value, and by agent-runs-reaper at stallThresholdMinutes + buffer.
  // Kept high (like geoip-refresh/observer) purely so the age-based stall
  // path never races a legitimately slow tick; the guard is the real fix.
  stallThresholdMinutes: 480,
  parallelMax: 1,
  costGuard: "enforced",
  budget: { monthlyTokenCap: 5_000_000 },
  reads: [
    { kind: "d1_table", name: "brands" },
    { kind: "d1_table", name: "campaigns" },
    { kind: "d1_table", name: "hosting_providers" },
    { kind: "d1_table", name: "threats" },
    // Day stamp for the once-a-day full campaign count refresh.
    { kind: "kv", namespace: "CACHE" },
  ],
  writes: [
    { kind: "d1_table", name: "campaigns" },
    { kind: "d1_table", name: "threats" },
  ],
  outputs: [{ type: "correlation" }, { type: "diagnostic" }],
  status: "active",
  category: "intelligence",
  pipelinePosition: 8,

  async execute(ctx: AgentContext): Promise<AgentResult> {
    const { env, runId } = ctx;
    const callCtx = { agentId: "strategist", runId };

    // Per-run wall-clock budget (see RUN_BUDGET_MS above). Every AI-driven loop
    // checks `isOverRunBudget(runStart, Date.now())` at its top and breaks when
    // over budget so the run finishes cleanly instead of being worker-killed.
    const runStart = Date.now();
    let budgetHit = false;
    const headDeadline = runStart + RUN_BUDGET_MS;
    const tailDeadline = runStart + TAIL_DEADLINE_MS;
    // Overload retry (3 s / 6 s / 12 s past D1's 10 s window) for every
    // run-level statement — one rejection used to fail the whole run.
    const d1 = <T>(fn: () => Promise<T>, label: string, deadline: number = headDeadline): Promise<T> =>
      withOverloadRetry(fn, deadline, `strategist ${label}`);
    // Tail diagnostics: best-effort steps that failed without failing the run.
    const tailFailures: string[] = [];

    // Cost guard: strategist naming is non-critical
    const blocked = await checkCostGuard(env, false);
    if (blocked) {
      console.warn(`[strategist] ${blocked}`);
      return { itemsProcessed: 0, itemsCreated: 0, itemsUpdated: 0, output: { skipped: true, reason: blocked } };
    }

    let itemsProcessed = 0;
    let itemsCreated = 0;
    let itemsUpdated = 0;
    const outputs: AgentOutputEntry[] = [];
    // Per-cluster isolation tallies (see the try/catch in each cluster loop).
    let clustersOk = 0;
    const clusterErrors: Array<{ key: string; error: string }> = [];

    // ─── Strategy 1: IP-based clustering ────────────────────────
    // Find IPs hosting 3+ active threats (likely infrastructure)
    //
    // INDEXED BY idx_threats_no_campaign_ip (migration 0315): a covering,
    // ip-ordered scan of only the active, campaign-less, has-IP rows. Unpinned,
    // the planner took idx_threats_campaign (campaign_id=?) — stat1 can't see
    // that NULL is ~80% of threats — and read ~2.0M rows. The WHERE must keep
    // the index's partial terms verbatim; if it drifts (or the index is
    // missing) withIndexHintFallback re-runs the query unhinted.
    const ipClusters = await withIndexHintFallback(
      `SELECT ip_address, COUNT(*) as threat_count,
              GROUP_CONCAT(DISTINCT source_feed) as sources,
              GROUP_CONCAT(DISTINCT threat_type) as types
       FROM threats INDEXED BY idx_threats_no_campaign_ip
       WHERE ip_address IS NOT NULL AND status = 'active' AND campaign_id IS NULL
       GROUP BY ip_address
       HAVING COUNT(*) >= 3
       ORDER BY threat_count DESC LIMIT 20`,
      (q) => d1(() => env.DB.prepare(q).all<{
        ip_address: string; threat_count: number;
        sources: string; types: string;
      }>(), "ip clusters"),
    );

    // Campaigns created or grown this run — the only ones whose
    // brand/provider counts need recomputing (see refreshCampaignCounts).
    const touchedCampaignIds = new Set<string>();

    // ── Pre-batch context for all IP clusters ──────────────────────
    // Fetch domains, brands, and providers for all cluster IPs in 3 queries
    // instead of 3 queries × N clusters inside the loop.
    const allClusterIps = ipClusters.results.map(c => c.ip_address);
    const ipPlaceholders = allClusterIps.map(() => '?').join(',');

    // Initialize maps empty; only populate when there are IPs to query.
    // Avoids type-assertion hacks: maps remain empty [] on zero-IP runs.
    const ipDomainsMap = new Map<string, string[]>();
    const ipBrandsMap = new Map<string, string[]>();
    const ipProvidersMap = new Map<string, string[]>();

    if (allClusterIps.length > 0) {
      const [domainsRes, brandsRes, providersRes] = await Promise.all([
        d1(() => env.DB.prepare(
          `SELECT ip_address, malicious_domain FROM threats
           WHERE ip_address IN (${ipPlaceholders}) AND status = 'active' AND malicious_domain IS NOT NULL
           GROUP BY ip_address, malicious_domain`
        ).bind(...allClusterIps).all<{ ip_address: string; malicious_domain: string }>(), "ip domains"),
        d1(() => env.DB.prepare(
          `SELECT DISTINCT t.ip_address, b.name FROM threats t
           JOIN brands b ON b.id = t.target_brand_id
           WHERE t.ip_address IN (${ipPlaceholders}) AND t.status = 'active'`
        ).bind(...allClusterIps).all<{ ip_address: string; name: string }>(), "ip brands"),
        d1(() => env.DB.prepare(
          `SELECT DISTINCT t.ip_address, COALESCE(hp.name, t.hosting_provider_id) AS name
           FROM threats t LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id
           WHERE t.ip_address IN (${ipPlaceholders}) AND t.hosting_provider_id IS NOT NULL`
        ).bind(...allClusterIps).all<{ ip_address: string; name: string }>(), "ip providers"),
      ]);

      for (const r of domainsRes.results) {
        const arr = ipDomainsMap.get(r.ip_address) ?? [];
        arr.push(r.malicious_domain);
        ipDomainsMap.set(r.ip_address, arr);
      }
      for (const r of brandsRes.results) {
        const arr = ipBrandsMap.get(r.ip_address) ?? [];
        arr.push(r.name);
        ipBrandsMap.set(r.ip_address, arr);
      }
      for (const r of providersRes.results) {
        const arr = ipProvidersMap.get(r.ip_address) ?? [];
        arr.push(r.name);
        ipProvidersMap.set(r.ip_address, arr);
      }
    }

    // Existing campaign per IP, resolved in one statement (see
    // loadCampaignIdsByKey — replaces a per-IP data-derived LIKE probe).
    const ipCampaignIds = await d1(() => loadCampaignIdsByKey(env.DB, "shared_ip", allClusterIps), "ip campaign keys");

    for (const cluster of ipClusters.results) {
      // Budget guard: stop the AI-driven IP loop before the run can be killed.
      if (isOverRunBudget(runStart, Date.now())) { budgetHit = true; break; }
      itemsProcessed++;

      // Per-cluster isolation: one bad cluster (odd data, transient D1 error)
      // is recorded and skipped instead of failing the whole run.
      try {
        const existingId = ipCampaignIds.get(asciiLower(cluster.ip_address));

        let campaignId: string;

        if (existingId) {
          campaignId = existingId;
          // Get old count before update
          const oldCount = await env.DB.prepare(
            `SELECT threat_count FROM campaigns WHERE id = ?`
          ).bind(campaignId).first<{ threat_count: number }>();
          // Update existing campaign
          await env.DB.prepare(
            `UPDATE campaigns SET
               last_seen = datetime('now'),
               threat_count = (SELECT COUNT(*) FROM threats WHERE campaign_id = ?),
               status = 'active'
             WHERE id = ?`
          ).bind(campaignId, campaignId).run();
          itemsUpdated++;
          // Get new count and notify on escalation
          const newCount = await env.DB.prepare(
            `SELECT name, threat_count FROM campaigns WHERE id = ?`
          ).bind(campaignId).first<{ name: string; threat_count: number }>();
          const addedThreats = (newCount?.threat_count ?? 0) - (oldCount?.threat_count ?? 0);
          if (addedThreats > 0 && newCount) {
            try {
              await createNotification(env, {
                // N1: explicit super_admin audience — campaign escalation is
                // intelligence the operator acts on, not tenant brand business.
                audience: 'super_admin',
                type: 'campaign_escalation',
                severity: 'medium',
                title: `Campaign growing: ${newCount.name}`,
                message: `${addedThreats} new threats added to campaign`,
                link: `/campaigns/${campaignId}`,
                metadata: { campaign_id: campaignId },
              });
            } catch (e) {
              console.error(`[strategist] escalation notification error:`, e);
            }

            // NX4: re-check significance on escalation. The "spike" branch
            // is the relevant one here — a campaign that just 3x'd is the
            // canonical "growing fast" signal we want to surface to the
            // affected tenants. Volume + wide-net branches re-trigger when
            // already-significant campaigns add more threats; the fanout
            // helper is idempotent so re-firing is safe.
            try {
              const tcAgoRow = await env.DB.prepare(
                `SELECT COUNT(*) AS n FROM threats
                  WHERE campaign_id = ?
                    AND created_at < datetime('now', '-24 hours')`
              ).bind(campaignId).first<{ n: number }>();
              const bcRow = await env.DB.prepare(
                `SELECT brand_count_at_first_detection AS n FROM campaigns WHERE id = ?`
              ).bind(campaignId).first<{ n: number }>();
              const sigEsc = evaluateCampaignSignificance({
                threat_count: newCount.threat_count,
                threat_count_24h_ago: tcAgoRow?.n ?? 0,
                brand_count_at_first_detection: bcRow?.n ?? 0,
              });
              if (sigEsc.significant) {
                await createBrandAlertsForCampaign(env, {
                  campaign_id: campaignId,
                  campaign_name: newCount.name,
                  threat_count: newCount.threat_count,
                  reasons: sigEsc.reasons,
                });
              }
            } catch (e) {
              console.error(`[strategist] escalation fanout error:`, e);
            }
          }
        } else {
          // Create new campaign — use pre-fetched context maps (no per-IP DB calls)
          campaignId = crypto.randomUUID();
          const fallbackName = `IP-cluster-${cluster.ip_address.replace(/\./g, "-")}`;

          const campDomainsList = (ipDomainsMap.get(cluster.ip_address) ?? []).slice(0, 10);
          const campBrandsList  = (ipBrandsMap.get(cluster.ip_address) ?? []).slice(0, 5);
          const campProvidersList = (ipProvidersMap.get(cluster.ip_address) ?? []).slice(0, 3);

          // Generate AI name at creation time (fall back to technical ID if Haiku fails)
          let name = fallbackName;
          const nameResult = await generateCampaignName(env, callCtx, {
            domains: campDomainsList,
            target_brands: campBrandsList,
            threat_types: cluster.types ? cluster.types.split(",") : [],
            providers: campProvidersList,
            threat_count: cluster.threat_count,
            ip_count: 1,
          });
          if (nameResult.success && nameResult.data?.name) {
            name = nameResult.data.name;
          }

          // NX4: snapshot brand_count_at_first_detection for the
          // significance rule. Counts distinct brands among threats sharing
          // this campaign's IP — same scope as the upcoming threats-table
          // assignment a few lines below.
          const brandCountRow = await env.DB.prepare(`
            SELECT COUNT(DISTINCT target_brand_id) AS n
              FROM threats
             WHERE ip_address = ?
               AND target_brand_id IS NOT NULL
               AND status = 'active'
          `).bind(cluster.ip_address).first<{ n: number }>();
          const brandCountAtFirst = brandCountRow?.n ?? 0;

          // description stores the technical ID; name gets the AI name (or fallback)
          await env.DB.prepare(
            `INSERT INTO campaigns (id, name, description, threat_count, attack_pattern, status, brand_count_at_first_detection)
             VALUES (?, ?, ?, ?, ?, 'active', ?)`
          ).bind(
            campaignId, name, fallbackName, cluster.threat_count,
            JSON.stringify({
              type: "shared_ip",
              ip: cluster.ip_address,
              sources: cluster.sources,
              threat_types: cluster.types,
            }),
            brandCountAtFirst,
          ).run();
          ipCampaignIds.set(asciiLower(cluster.ip_address), campaignId);
          itemsCreated++;

          outputs.push({
            type: "correlation",
            summary: `New campaign detected: "${name}" — ${cluster.threat_count} threats sharing IP ${cluster.ip_address}`,
            severity: cluster.threat_count >= 10 ? "high" : "medium",
            details: {
              ip: cluster.ip_address,
              threat_count: cluster.threat_count,
              sources: cluster.sources.split(","),
              ai_name: name,
            },
          });

          // Notify: new campaign identified
          try {
            await createNotification(env, {
              // N1: explicit super_admin audience — "new campaign identified"
              // is intel for the operator. NX4 fans out per-brand tenant
              // alerts when the campaign passes the significance threshold.
              audience: 'super_admin',
              type: 'agent_milestone',
              severity: 'medium',
              title: 'New campaign identified',
              message: `Strategist found: ${name}`,
              link: `/campaigns/${campaignId}`,
              metadata: { campaign_id: campaignId },
            });
          } catch (e) {
            console.error(`[strategist] notification error:`, e);
          }

          // NX4: tenant fan-out. New campaigns can be significant on
          // first detection via the "wide net" branch (>=10 brands) or
          // the volume branch (>=20 threats). Spike branch is moot here
          // (no 24h-ago baseline at creation). Fanout helper is itself
          // tier-gated + idempotent — safe to call unconditionally past
          // the significance check.
          const sigNew = evaluateCampaignSignificance({
            threat_count: cluster.threat_count,
            threat_count_24h_ago: 0,
            brand_count_at_first_detection: brandCountAtFirst,
          });
          if (sigNew.significant) {
            try {
              await createBrandAlertsForCampaign(env, {
                campaign_id: campaignId,
                campaign_name: name,
                threat_count: cluster.threat_count,
                reasons: sigNew.reasons,
              });
            } catch (e) {
              console.error('[strategist] campaign fanout error:', e);
            }
          }
        }

        // Assign unlinked threats to this campaign
        await env.DB.prepare(
          `UPDATE threats SET campaign_id = ?
           WHERE ip_address = ? AND campaign_id IS NULL AND status = 'active'`
        ).bind(campaignId, cluster.ip_address).run();
        touchedCampaignIds.add(campaignId);
        clustersOk++;
      } catch (e) {
        clusterErrors.push({ key: `ip:${cluster.ip_address}`, error: e instanceof Error ? e.message : String(e) });
      }
    }

    // ─── Strategy 2: Domain-pattern clustering ──────────────────
    // Find domains with similar patterns (same registrar + recent creation)
    // INDEXED BY idx_threats_no_campaign_registrar (migration 0315): a
    // covering range seek over the 7-day window of campaign-less rows.
    // Unpinned it planned via idx_threats_campaign (~1.2M rows read).
    const registrarClusters = await withIndexHintFallback(
      `SELECT registrar, COUNT(*) as threat_count
       FROM threats INDEXED BY idx_threats_no_campaign_registrar
       WHERE registrar IS NOT NULL AND status = 'active' AND campaign_id IS NULL
         AND created_at >= datetime('now', '-7 days')
       GROUP BY registrar
       HAVING COUNT(*) >= 5
       ORDER BY threat_count DESC LIMIT 10`,
      (q) => d1(() => env.DB.prepare(q).all<{ registrar: string; threat_count: number }>(), "registrar clusters"),
    );

    // ── Pre-batch context for all registrar clusters ───────────────
    const allRegistrars = registrarClusters.results.map(c => c.registrar);
    const regPlaceholders = allRegistrars.map(() => '?').join(',');

    const regDomainsMap = new Map<string, string[]>();
    const regBrandsMap = new Map<string, string[]>();
    // NX4 brand_count_at_first_detection per registrar: distinct
    // target_brand_id over the same 7-day active scope. Derived from the
    // brands context read below instead of a per-registrar COUNT(DISTINCT)
    // that planned via idx_threats_brand_created (~315K rows each, ≤10/run).
    const regBrandIdsMap = new Map<string, Set<string>>();

    if (allRegistrars.length > 0) {
      const [regDomainsRes, regBrandsRes] = await Promise.all([
        d1(() => env.DB.prepare(
          `SELECT DISTINCT registrar, malicious_domain FROM threats
           WHERE registrar IN (${regPlaceholders}) AND status = 'active' AND malicious_domain IS NOT NULL
             AND created_at >= datetime('now', '-7 days')`
        ).bind(...allRegistrars).all<{ registrar: string; malicious_domain: string }>(), "registrar domains"),
        // LEFT JOIN + target_brand_id so one read yields both the brand
        // names (non-NULL b.name, as the old inner join gave) and the
        // distinct brand ids (dangling ids included, as the NX4 COUNT did).
        d1(() => env.DB.prepare(
          `SELECT DISTINCT t.registrar, t.target_brand_id, b.name FROM threats t
           LEFT JOIN brands b ON b.id = t.target_brand_id
           WHERE t.registrar IN (${regPlaceholders}) AND t.status = 'active'
             AND t.target_brand_id IS NOT NULL
             AND t.created_at >= datetime('now', '-7 days')`
        ).bind(...allRegistrars).all<{ registrar: string; target_brand_id: string; name: string | null }>(), "registrar brands"),
      ]);

      for (const r of regDomainsRes.results) {
        const arr = regDomainsMap.get(r.registrar) ?? [];
        arr.push(r.malicious_domain);
        regDomainsMap.set(r.registrar, arr);
      }
      for (const r of regBrandsRes.results) {
        const ids = regBrandIdsMap.get(r.registrar) ?? new Set<string>();
        ids.add(r.target_brand_id);
        regBrandIdsMap.set(r.registrar, ids);
        if (r.name === null) continue;
        // Rows are distinct on (registrar, id, name); two brands can share a
        // name, so dedup to keep the old DISTINCT (registrar, name) list.
        const arr = regBrandsMap.get(r.registrar) ?? [];
        if (!arr.includes(r.name)) arr.push(r.name);
        regBrandsMap.set(r.registrar, arr);
      }
    }

    // Dedup: mirror the IP path — resolve an existing campaign for each
    // registrar BEFORE spending a Haiku call + INSERTing a duplicate. The match
    // is exact on the parsed {"type":"shared_registrar","registrar":"..."}
    // field (ASCII case-insensitive), so distinct registrars that share a
    // prefix — "Gname" vs "Gname.com Pte. Ltd." — never collide, and a
    // shared_ip pattern can't match. This used to be a per-registrar
    // `LIKE '%"registrar":"<name>"%'`, which exceeded D1's 50-byte LIKE pattern
    // cap for registrars over 34 bytes and failed the run (2026-10-02 →
    // auto-paused). See loadCampaignIdsByKey.
    const regCampaignIds = await d1(() => loadCampaignIdsByKey(env.DB, "shared_registrar", allRegistrars), "registrar campaign keys");

    for (const cluster of registrarClusters.results) {
      // Budget guard: stop the AI-driven registrar loop before the run can be killed.
      if (isOverRunBudget(runStart, Date.now())) { budgetHit = true; break; }
      itemsProcessed++;

      try {
        const existingId = regCampaignIds.get(asciiLower(cluster.registrar));

        let campaignId: string;

        if (existingId) {
          campaignId = existingId;
          // Refresh the existing campaign — no new INSERT, no wasted AI call.
          await env.DB.prepare(
            `UPDATE campaigns SET
               last_seen = datetime('now'),
               threat_count = (SELECT COUNT(*) FROM threats WHERE campaign_id = ?),
               status = 'active'
             WHERE id = ?`
          ).bind(campaignId, campaignId).run();
          itemsUpdated++;
        } else {
          campaignId = crypto.randomUUID();
          const fallbackName = `Registrar-cluster-${cluster.registrar.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 30)}`;

          // Use pre-fetched context maps (no per-registrar DB calls)
          const regDomainsList = (regDomainsMap.get(cluster.registrar) ?? []).slice(0, 10);
          const regBrandsList  = (regBrandsMap.get(cluster.registrar) ?? []).slice(0, 5);

          let name = fallbackName;
          const nameResult = await generateCampaignName(env, callCtx, {
            domains: regDomainsList,
            target_brands: regBrandsList,
            threat_types: [],
            providers: [cluster.registrar],
            threat_count: cluster.threat_count,
          });
          if (nameResult.success && nameResult.data?.name) {
            name = nameResult.data.name;
          }

          // NX4: snapshot brand_count_at_first_detection for the
          // significance rule. Distinct brands among active threats sharing
          // this registrar in the last 7 days (campaign or not) — from the
          // pre-batched context read (see regBrandIdsMap).
          const regBrandCountAtFirst = regBrandIdsMap.get(cluster.registrar)?.size ?? 0;

          await env.DB.prepare(
            `INSERT INTO campaigns (id, name, description, threat_count, attack_pattern, status, brand_count_at_first_detection)
             VALUES (?, ?, ?, ?, ?, 'active', ?)`
          ).bind(
            campaignId, name, fallbackName, cluster.threat_count,
            JSON.stringify({ type: "shared_registrar", registrar: cluster.registrar }),
            regBrandCountAtFirst,
          ).run();
          regCampaignIds.set(asciiLower(cluster.registrar), campaignId);

          itemsCreated++;

          outputs.push({
            type: "correlation",
            summary: `Registrar campaign: "${name}" — ${cluster.threat_count} threats via ${cluster.registrar}`,
            severity: "medium",
            details: { registrar: cluster.registrar, count: cluster.threat_count, ai_name: name },
          });

          // NX4: tenant fan-out for new registrar-cluster campaigns —
          // same gating as the IP-cluster path above.
          const regSig = evaluateCampaignSignificance({
            threat_count: cluster.threat_count,
            threat_count_24h_ago: 0,
            brand_count_at_first_detection: regBrandCountAtFirst,
          });
          if (regSig.significant) {
            try {
              await createBrandAlertsForCampaign(env, {
                campaign_id: campaignId,
                campaign_name: name,
                threat_count: cluster.threat_count,
                reasons: regSig.reasons,
              });
            } catch (e) {
              console.error('[strategist] registrar-campaign fanout error:', e);
            }
          }
        }

        // Assign unlinked threats to this campaign (new or existing).
        // INDEXED BY idx_threats_no_campaign_registrar: a 7-day range of the
        // campaign-less entries, registrar tested on the index entry. The
        // redundant `registrar IS NOT NULL` spells out the partial-index term
        // literally rather than relying on `registrar = ?` implying it. Each
        // assignment removes its rows from the index, so later registrars
        // read less. Unpinned: idx_threats_campaign, ~1.2M rows per UPDATE.
        const cid = campaignId;
        await withIndexHintFallback(
          `UPDATE threats INDEXED BY idx_threats_no_campaign_registrar SET campaign_id = ?
           WHERE registrar = ? AND registrar IS NOT NULL AND campaign_id IS NULL AND status = 'active'
             AND created_at >= datetime('now', '-7 days')`,
          (q) => env.DB.prepare(q).bind(cid, cluster.registrar).run(),
        );
        touchedCampaignIds.add(campaignId);
        clustersOk++;
      } catch (e) {
        clusterErrors.push({ key: `registrar:${cluster.registrar}`, error: e instanceof Error ? e.message : String(e) });
      }
    }

    // Every attempted cluster failed → the run is genuinely broken; surface it
    // as a failed run (agent_runs.error_message) rather than a quiet success.
    if (clusterErrors.length > 0 && clustersOk === 0) {
      throw new Error(`strategist: all ${clusterErrors.length} clusters failed; first (${clusterErrors[0]!.key}): ${clusterErrors[0]!.error}`);
    }
    if (clusterErrors.length > 0) {
      outputs.push({
        type: "diagnostic",
        summary: `Strategist skipped ${clusterErrors.length} cluster(s) after errors; ${clustersOk} processed`,
        severity: "high",
        details: { cluster_errors: clusterErrors.slice(0, 5), cluster_error_count: clusterErrors.length, clusters_ok: clustersOk },
      });
    }

    // Mark stale campaigns as dormant. Best-effort: a late rejection must
    // not fail a run that already did its clustering work.
    try {
      await d1(() => env.DB.prepare(`
      UPDATE campaigns SET status = 'dormant'
      WHERE status = 'active'
        AND last_seen < datetime('now', '-30 days')
    `).run(), "dormant sweep", tailDeadline);
    } catch (e) {
      tailFailures.push(`dormant sweep: ${errText(e)}`);
    }

    // ─── Retroactive rename: fix campaigns with technical names ───
    // Reads are best-effort for transient D1 errors (the rename is cosmetic
    // and retried next run); anything else still fails the run.
    let technicalCampaigns: { results: Array<{ id: string; name: string; attack_pattern: string | null }> } = { results: [] };
    const techCampDomainsMap = new Map<string, string[]>();
    const techCampBrandsMap = new Map<string, string[]>();
    const techCampProvidersMap = new Map<string, string[]>();
    const techCampTypesMap = new Map<string, string[]>();
    const techCampCountMap = new Map<string, number>();
    try {
      technicalCampaigns = await d1(() => env.DB.prepare(
        `SELECT id, name, attack_pattern FROM campaigns
       WHERE name LIKE 'IP-cluster-%' OR name LIKE 'Registrar-cluster-%'
       LIMIT 5`
      ).all<{ id: string; name: string; attack_pattern: string | null }>(), "rename candidates", tailDeadline);

      // Pre-fetch context for all technical campaigns to avoid N+1
      const techCampIds = technicalCampaigns.results.map(c => c.id);

      if (techCampIds.length > 0) {
        const placeholders = techCampIds.map(() => '?').join(',');

        const [domainsRes, brandsRes, providersRes, typesRes, countsRes] = await Promise.all([
          d1(() => env.DB.prepare(
            `SELECT campaign_id, malicious_domain FROM threats WHERE campaign_id IN (${placeholders}) AND malicious_domain IS NOT NULL GROUP BY campaign_id, malicious_domain`
          ).bind(...techCampIds).all<{ campaign_id: string; malicious_domain: string }>(), "rename domains", tailDeadline),
          d1(() => env.DB.prepare(
            `SELECT DISTINCT t.campaign_id, b.name FROM threats t JOIN brands b ON b.id = t.target_brand_id WHERE t.campaign_id IN (${placeholders})`
          ).bind(...techCampIds).all<{ campaign_id: string; name: string }>(), "rename brands", tailDeadline),
          d1(() => env.DB.prepare(
            `SELECT DISTINCT t.campaign_id, COALESCE(hp.name, t.hosting_provider_id) AS name FROM threats t LEFT JOIN hosting_providers hp ON hp.id = t.hosting_provider_id WHERE t.campaign_id IN (${placeholders}) AND t.hosting_provider_id IS NOT NULL`
          ).bind(...techCampIds).all<{ campaign_id: string; name: string }>(), "rename providers", tailDeadline),
          d1(() => env.DB.prepare(
            `SELECT DISTINCT campaign_id, threat_type FROM threats WHERE campaign_id IN (${placeholders}) AND threat_type IS NOT NULL`
          ).bind(...techCampIds).all<{ campaign_id: string; threat_type: string }>(), "rename types", tailDeadline),
          d1(() => env.DB.prepare(
            `SELECT campaign_id, COUNT(*) as n FROM threats WHERE campaign_id IN (${placeholders}) GROUP BY campaign_id`
          ).bind(...techCampIds).all<{ campaign_id: string; n: number }>(), "rename counts", tailDeadline),
        ]);

        for (const row of domainsRes.results) {
          const arr = techCampDomainsMap.get(row.campaign_id) ?? [];
          arr.push(row.malicious_domain);
          techCampDomainsMap.set(row.campaign_id, arr);
        }
        for (const row of brandsRes.results) {
          const arr = techCampBrandsMap.get(row.campaign_id) ?? [];
          arr.push(row.name);
          techCampBrandsMap.set(row.campaign_id, arr);
        }
        for (const row of providersRes.results) {
          const arr = techCampProvidersMap.get(row.campaign_id) ?? [];
          arr.push(row.name);
          techCampProvidersMap.set(row.campaign_id, arr);
        }
        for (const row of typesRes.results) {
          const arr = techCampTypesMap.get(row.campaign_id) ?? [];
          arr.push(row.threat_type);
          techCampTypesMap.set(row.campaign_id, arr);
        }
        for (const row of countsRes.results) {
          techCampCountMap.set(row.campaign_id, row.n);
        }
      }
    } catch (e) {
      if (!isTransientD1Failure(e)) throw e;
      technicalCampaigns = { results: [] };
      tailFailures.push(`rename reads: ${errText(e)}`);
    }

    let renameSuccessCount = 0;
    let renameFailCount = 0;
    let firstRenameResult: { campaign: string; success: boolean; newName?: string; error?: string } | null = null;

    for (const camp of technicalCampaigns.results) {
      // Budget guard: stop the AI-driven rename loop before the run can be killed.
      if (isOverRunBudget(runStart, Date.now())) { budgetHit = true; break; }
      const campDomains = (techCampDomainsMap.get(camp.id) ?? []).slice(0, 10);
      const campBrands = (techCampBrandsMap.get(camp.id) ?? []).slice(0, 5);
      const campProviders = (techCampProvidersMap.get(camp.id) ?? []).slice(0, 3);
      const campTypes = (techCampTypesMap.get(camp.id) ?? []).slice(0, 5);
      const campCount = techCampCountMap.get(camp.id) ?? 0;

      const nameResult = await generateCampaignName(env, callCtx, {
        domains: campDomains,
        target_brands: campBrands,
        threat_types: campTypes,
        providers: campProviders,
        threat_count: campCount,
      });

      if (!firstRenameResult) {
        firstRenameResult = {
          campaign: camp.name,
          success: nameResult.success,
          newName: nameResult.data?.name,
          error: nameResult.error,
        };
      }

      if (nameResult.success && nameResult.data?.name) {
        const newName = nameResult.data.name;
        try {
          await d1(() => env.DB.prepare(
            `UPDATE campaigns SET name = ?, description = ? WHERE id = ?`
          ).bind(newName, camp.name, camp.id).run(), "rename update", tailDeadline);
        } catch (e) {
          if (!isTransientD1Failure(e)) throw e;
          tailFailures.push(`rename update: ${errText(e)}`);
          renameFailCount++;
          continue;
        }
        itemsUpdated++;
        renameSuccessCount++;
      } else {
        renameFailCount++;
      }
    }

    // Emit diagnostic output for rename telemetry
    outputs.push({
      type: "diagnostic",
      summary: `Retroactive rename: ${technicalCampaigns.results.length} candidates, ${renameSuccessCount} renamed, ${renameFailCount} failed`,
      severity: renameFailCount > 0 ? "medium" : technicalCampaigns.results.length > 0 ? "info" : "info",
      details: {
        campaigns_needing_rename: technicalCampaigns.results.length,
        rename_success: renameSuccessCount,
        rename_failed: renameFailCount,
        first_rename_attempt: firstRenameResult,
        budget_truncated: budgetHit,
      },
    });

    // ─── Update campaign brand/provider counts ──────────────────
    // Campaigns touched this run, every run (cheap PK seeks).
    let touchedCountsFailed = false;
    if (touchedCampaignIds.size > 0) {
      try {
        await refreshCampaignCounts(env.DB, touchedCampaignIds, (fn) => d1(fn, "touched counts", tailDeadline));
      } catch (e) {
        if (!isTransientD1Failure(e)) throw e;
        touchedCountsFailed = true;
        tailFailures.push(`touched counts: ${errText(e)}`);
      }
    }

    // Every campaign, chunked, on the 06:xx / 18:xx UTC runs only (hour-only
    // gate on the run's start hour; see runFullCountRefreshPass). Last in the
    // run so it gets whatever time is left before the tail deadline; an
    // unfinished pass resumes from its KV cursor on the next eligible run.
    let fullPass: FullCountRefreshResult | null = null;
    let fullPassStatus: "not_scheduled_hour" | "done_today" | "complete" | "incomplete" = "not_scheduled_hour";
    if (isFullCountRefreshHour(new Date(runStart).getUTCHours())) {
      const pass = await pickFullCountRefreshPass(env.CACHE, new Date(runStart));
      if (!pass) {
        fullPassStatus = "done_today";
      } else {
        fullPass = await runFullCountRefreshPass(env.DB, env.CACHE, pass, {
          deadline: tailDeadline,
          run: (fn) => d1(fn, "full counts", tailDeadline),
        });
        fullPassStatus = fullPass.complete ? "complete" : "incomplete";
      }
    }

    // (A former "outputs empty" fallback ran two COUNT(DISTINCT) walks over
    // the 0315 partial indexes (~1.2M rows each). It was unreachable — the
    // rename diagnostic above is always pushed — and was dropped 2026-12.)

    if (tailFailures.length > 0) {
      outputs.push({
        type: "diagnostic",
        summary: `Strategist: ${tailFailures.length} best-effort tail step(s) failed`,
        severity: "medium",
        details: { tail_failures: tailFailures.slice(0, 5) },
      });
    }

    const degradedReasons: string[] = [];
    if (clusterErrors.length > 0) {
      degradedReasons.push(
        `${clusterErrors.length} cluster(s) failed (${clustersOk} ok); first (${clusterErrors[0]!.key}): ${clusterErrors[0]!.error}`,
      );
    }
    if (touchedCountsFailed) degradedReasons.push("touched_campaign_counts_failed");
    if (fullPass && !fullPass.complete) degradedReasons.push("campaign_counts_incomplete");

    // Coordination detection: the former Haiku "are these campaigns
    // coordinated?" call was removed in AI Strategy Phase 1 (#8,
    // docs/AI_STRATEGY_2026-10.md). Infrastructure-linked campaign
    // correlation is done deterministically by NEXUS's connected-
    // components post-pass (lib/cluster-components.ts) — SQL does
    // correlation, AI does narrative.

    return {
      itemsProcessed,
      itemsCreated,
      itemsUpdated,
      output: {
        ipClusters: ipClusters.results.length,
        registrarClusters: registrarClusters.results.length,
        campaignsCreated: itemsCreated,
        campaignsUpdated: itemsUpdated,
        // Surface truncated runs so operators can tell "processed everything"
        // from "hit the wall-clock guard"; residual clusters roll to next tick.
        budget_truncated: budgetHit,
        clusterErrors: clusterErrors.length,
        // Touched campaigns recomputed this run.
        campaignCountsRefreshed: touchedCountsFailed ? 0 : touchedCampaignIds.size,
        // The chunked every-campaign pass (06/18 UTC runs only).
        campaignCountsFull: fullPass
          ? { status: fullPassStatus, day: fullPass.day, chunks: fullPass.chunks, campaigns: fullPass.campaigns,
              cursor: fullPass.cursor, ...(fullPass.stopReason ? { stop_reason: fullPass.stopReason } : {}),
              ...(fullPass.error ? { error: fullPass.error } : {}) }
          : { status: fullPassStatus },
        tailFailures: tailFailures.length,
      },
      agentOutputs: outputs,
      // Some (not all — that threw above) clusters failed, or the count
      // refresh ran out of time / hit a persistent overload: the run did
      // real work but skipped part of it, so finalize 'partial'
      // (completed_at set) instead of a quiet 'success' or a failure.
      ...(degradedReasons.length > 0 ? { degraded: { reason: degradedReasons.join("; ") } } : {}),
    };
  },
};
