// TODO: Refactor to use handler-utils (Phase 6 continuation)
//
// Telemetry cut-over (Track B1d): feed_configs / feed_status are read and
// written on the routed feeds store (familyStore(env, "feeds")); history
// (feed_pull_history) is read as a telemetry ∪ core union
// (lib/telemetry-read.ts). With the feeds flag unset each read is one core
// statement, exactly the pre-cut-over query.
import { json } from "../lib/cors";
import { FeedTimeoutError, runAllFeeds, runFeedOnDemand } from "../lib/feedRunner";
import type { FeedConfigRow } from "../lib/feedRunner";
import { feedModules, findFeedModule, isRunnableFeed } from "../feeds";
import type { Env, UpdateFeedBody } from "../types";
import { familyStore, resolveFamily } from "../lib/db-route";
import { audit } from "../lib/audit";
import { byDesc, byId, historyParts, unionGrouped, unionRows } from "../lib/telemetry-read";

/** Mask a credential for safe display: show last 4 chars only */
function maskSecret(val: string | null): string | null {
  if (!val) return null;
  if (val.length <= 4) return "****";
  return "****" + val.slice(-4);
}

/** feed_configs credential columns: never returned or audited in clear. */
const FEED_CREDENTIAL_COLUMNS = ["api_key_encrypted", "taxii_username"] as const;

/** A feed_configs row with every credential column masked (maskSecret). */
function maskFeedCredentials<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const col of FEED_CREDENTIAL_COLUMNS) {
    if (col in out) out[col] = maskSecret(out[col] as string | null);
  }
  return out as T;
}

/** Latest pull per feed (count + duration), across both DBs during the cut-over. */
async function latestPullPerFeed(env: Env): Promise<Array<{ feed_name: string; last_pull_count: number; duration_ms: number | null; started_at: string }>> {
  const parts = await historyParts(env, "feed_pull_history");
  // One row per feed per part; across parts the newest started_at wins (a
  // backfilled copy is identical, so either duplicate is fine).
  return unionRows<{ feed_name: string; last_pull_count: number; duration_ms: number | null; started_at: string }>(parts, () => ({
    sql: `SELECT feed_name, records_ingested AS last_pull_count, duration_ms, started_at
       FROM feed_pull_history
       WHERE id IN (SELECT id FROM feed_pull_history GROUP BY feed_name HAVING started_at = MAX(started_at))`,
    binds: [],
  }), {
    key: (r) => r.feed_name,
    prefer: (seen, other) => (String(other.started_at ?? "") > String(seen.started_at ?? "") ? other : seen),
  });
}

// ─── List all feed configs ──────────────────────────────────────
export async function handleListFeeds(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const feedsDb = await familyStore(env, "feeds");
    const configs = await feedsDb.prepare(
      `SELECT c.*, s.last_successful_pull, s.last_failure, s.records_ingested_today, s.health_status
       FROM feed_configs c
       LEFT JOIN feed_status s ON c.feed_name = s.feed_name
       ORDER BY c.feed_name ASC
       LIMIT 100`
    ).all();

    // Enrich with last pull count and avg duration from feed_pull_history
    const lastPulls = await latestPullPerFeed(env);

    const parts = await historyParts(env, "feed_pull_history");
    const avgDurations = await unionGrouped<{ feed_name: string; avg_duration_ms: number; n_dur: number }>(parts, () => ({
      sql: `SELECT feed_name, AVG(duration_ms) AS avg_duration_ms, COUNT(duration_ms) AS n_dur
       FROM feed_pull_history
       WHERE started_at >= datetime('now', '-1 day') AND duration_ms IS NOT NULL/*split*/
       GROUP BY feed_name`,
      binds: [],
    }), { groupBy: ["feed_name"], avg: [{ col: "avg_duration_ms", weight: "n_dur" }], sum: ["n_dur"], drop: ["n_dur"] });

    const lastPullMap = new Map(lastPulls.map(r => [r.feed_name, r]));
    const avgDurMap = new Map(avgDurations.map(r => [r.feed_name, r.avg_duration_ms]));

    const masked = configs.results.map((r: Record<string, unknown>) => ({
      ...maskFeedCredentials(r),
      last_pull_count: lastPullMap.get(r.feed_name as string)?.last_pull_count ?? null,
      avg_duration_ms: avgDurMap.get(r.feed_name as string) ?? null,
    }));
    return json({ success: true, data: masked }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Get single feed detail ─────────────────────────────────────
export async function handleGetFeed(request: Request, env: Env, feedName: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const feedsDb = await familyStore(env, "feeds");
    const feed = await feedsDb.prepare(
      `SELECT c.*, s.last_successful_pull, s.last_failure, s.records_ingested_today, s.health_status
       FROM feed_configs c
       LEFT JOIN feed_status s ON c.feed_name = s.feed_name
       WHERE c.feed_name = ?`
    ).bind(feedName).first();

    if (!feed) return json({ success: false, error: "Feed not found" }, 404, origin);

    // Recent pull history
    const parts = await historyParts(env, "feed_pull_history");
    const pulls = await unionRows<{ id: string; started_at: string }>(parts, (p) => ({
      sql: `SELECT id, status, records_ingested, records_rejected, error_message, duration_ms, started_at, completed_at
       FROM feed_pull_history WHERE feed_name = ?/*split*/ ORDER BY started_at DESC LIMIT ?`,
      binds: [feedName, p.limit],
    }), { key: byId, sort: byDesc("started_at"), limit: 20 });

    const result = withSanitizedError(maskFeedCredentials(feed as Record<string, unknown>), "last_error");

    return json({
      success: true,
      data: { feed: result, pulls: pulls.map((r) => withSanitizedError(r as Record<string, unknown>, "error_message")) },
    }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

/** origin + path of a URL (no query / fragment, which may hold a key). */
function redactUrlForAudit(url: string): string {
  try {
    const u = new URL(url);
    return u.search || u.hash ? `${u.origin}${u.pathname} [query redacted]` : `${u.origin}${u.pathname}`;
  } catch {
    return "[unparseable url]";
  }
}

/** Longest feed error text returned to a client (the stored row keeps the full text). */
export const FEED_ERROR_RESPONSE_MAX_CHARS = 300;

/** Any `scheme://…` URL inside free text. */
const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;
/** A path segment that looks like a credential: a long opaque token, or a Telegram `bot<id>:<token>`. */
const TOKEN_PATH_SEGMENT_RE = /^(?:[A-Za-z0-9_-]{32,}|bot\d+:[A-Za-z0-9_-]+)$/i;
/** `Authorization`-style scheme + credential (masks the credential, keeps the scheme). */
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token|ApiKey|Digest)\s+[A-Za-z0-9._~+/=:-]+/gi;
/**
 * `name<sep>value` where the name ENDS in a credential word, incl. snake /
 * kebab / camel prefixes (auth_token, client_secret, refresh-token, apiKey)
 * and quoted JSON / dict keys ({"api_key":"S"}, {'apiKey': 'S'}). The
 * separator must be `=` or `:` — plain prose ("auth probe failed (HTTP
 * 401)") never matches.
 */
const CREDENTIAL_PAIR_RE =
  /(?<![A-Za-z0-9])([A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?key|token|secret|password|passwd|auth|authorization|key|credentials?|session|sig|signature))(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|"[^"]*$|'[^']*$|[^\s"'&,;)}\]]+)/gi;
// The `"[^"]*$` / `'[^']*$` alternatives mask a quoted value whose closing
// quote was cut off (the 2,000-char input bound, or a feed that truncated
// its own error), e.g. `{"password":"correct horse … [truncated]`.

/**
 * A URL cut to scheme + host + path for a response: userinfo dropped (any
 * scheme — ftp://u:p@h too), query / fragment replaced by `[query
 * redacted]`. Path segments are kept (they say which endpoint failed), so a
 * token embedded in an ordinary path segment is NOT masked — except a
 * segment of 32+ [A-Za-z0-9_-] chars or a Telegram `bot<id>:<token>`, which
 * become `[redacted]`.
 */
function redactUrlForResponse(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "[unparseable url]";
  }
  const path = u.pathname
    .split("/")
    .map((seg) => {
      let decoded = seg;
      try { decoded = decodeURIComponent(seg); } catch { /* keep raw */ }
      return TOKEN_PATH_SEGMENT_RE.test(decoded) ? "[redacted]" : seg;
    })
    .join("/");
  const base = `${u.protocol}//${u.host}${path}`;
  return u.search || u.hash ? `${base} [query redacted]` : base;
}

/**
 * A feed error text (feed_pull_history.error_message, feed_status.last_error,
 * a trigger's thrown error) made safe to return in an HTTP response: URLs
 * through redactUrlForResponse, auth-scheme credentials (`Basic X`, `Bearer
 * X`, …) and credential-named `key=value` / `"key":"value"` pairs masked,
 * then truncated to FEED_ERROR_RESPONSE_MAX_CHARS. Feed errors can carry
 * request URLs (dataplane, digitalside_osint, phishdestroy) and upstream
 * bodies (cloudflare_scanner). The stored text is never rewritten.
 */
export function sanitizeFeedErrorForResponse(message: string): string {
  const redacted = boundFeedErrorInput(message)
    .replace(URL_IN_TEXT_RE, (u) => redactUrlForResponse(u))
    .replace(AUTH_SCHEME_RE, (_m, scheme: string) => `${scheme} [redacted]`)
    .replace(CREDENTIAL_PAIR_RE, (_m, name: string, sep: string) => `${name}${sep}[redacted]`);
  return redacted.length > FEED_ERROR_RESPONSE_MAX_CHARS
    ? `${redacted.slice(0, FEED_ERROR_RESPONSE_MAX_CHARS)}… [truncated]`
    : redacted;
}

/**
 * Longest input the sanitizer's regexes ever see. They are linear per match
 * but quadratic on adversarial text (50,000 × '_' took ~3 s), and stored
 * error texts are unbounded upstream bodies; the output is capped at 300
 * chars anyway.
 */
export const FEED_ERROR_SANITIZE_INPUT_MAX_CHARS = 2_000;

/**
 * `message` cut to FEED_ERROR_SANITIZE_INPUT_MAX_CHARS BEFORE any regex.
 * When it is cut, the partial last word is dropped (cut back to the last
 * whitespace), so a URL, long path token or credential value split at the
 * boundary is never returned half-unredacted; no whitespace at all → only
 * the marker. A plain backwards scan, no regex.
 */
function boundFeedErrorInput(message: string): string {
  if (message.length <= FEED_ERROR_SANITIZE_INPUT_MAX_CHARS) return message;
  let end = FEED_ERROR_SANITIZE_INPUT_MAX_CHARS;
  // If the char right after the cut is whitespace, the last word is whole.
  if (!/\s/.test(message.charAt(end))) {
    while (end > 0 && !/\s/.test(message.charAt(end - 1))) end--;
  }
  return `${message.slice(0, end).trimEnd()} … [truncated]`;
}

/** Sanitize one nullable error column of a response row (sanitizeFeedErrorForResponse). */
function withSanitizedError<T extends Record<string, unknown>>(row: T, col: string): T {
  const v = row[col];
  return typeof v === "string" ? { ...row, [col]: sanitizeFeedErrorForResponse(v) } : row;
}

async function readMaskedFeedConfig(feedsDb: D1Database, feedName: string): Promise<Record<string, unknown> | null> {
  const row = await feedsDb.prepare("SELECT * FROM feed_configs WHERE feed_name = ?").bind(feedName).first<Record<string, unknown>>();
  return row ? maskFeedCredentials(row) : null;
}

// ─── Update feed config ─────────────────────────────────────────
//
// `enabled` changes get the same protection as POST /unpause
// (handleUnpauseFeed): re-enabling a `manual:<reason>` pause is refused 409
// with nothing changed unless `?force=1`; the write is pinned to the
// enabled / paused_reason read here (a concurrent change → 409); every
// enabled-state write and every refusal is audited (`feed_update_enable` /
// `feed_update_disable` / `feed_update_refused`). Disabling keeps an
// existing `manual:<reason>` instead of downgrading it to the bare
// `manual`, which would otherwise let a disable + unpause skip the force
// check. Edits that don't send `enabled` are unchanged and need no force.
export async function handleUpdateFeed(request: Request, env: Env, feedName: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const force = new URL(request.url).searchParams.get("force") === "1";
  try {
    const body = await request.json() as UpdateFeedBody;
    const updates: string[] = [];
    const values: unknown[] = [];
    const enabling = body.enabled != null ? Boolean(body.enabled) : null;
    // Audit view of the edit: field → new value. source_url can carry an
    // API key in its query string, so only its origin + path is recorded.
    const changed: Record<string, unknown> = {};

    if (enabling !== null) {
      updates.push("enabled = ?");
      values.push(enabling ? 1 : 0);
      // Mirror the new pause metadata so manual vs auto-pause stays
      // distinguishable from now on. Disabling via this endpoint is
      // by definition a human action → 'manual' (a recorded `manual:`
      // decision is kept). Re-enabling clears the marker.
      if (enabling) {
        updates.push("paused_reason = NULL");
      } else {
        updates.push(`paused_reason = ${KEEP_MANUAL_DECISION_ELSE_MANUAL_SQL}`);
      }
    }
    if (body.display_name) {
      updates.push("display_name = ?");
      values.push(body.display_name);
      changed.display_name = body.display_name;
    }
    if (body.description != null) {
      updates.push("description = ?");
      values.push(body.description);
      changed.description = body.description;
    }
    if (body.source_url) {
      updates.push("source_url = ?");
      values.push(body.source_url);
      changed.source_url = redactUrlForAudit(body.source_url);
    }
    if (body.schedule_cron) {
      updates.push("schedule_cron = ?");
      values.push(body.schedule_cron);
      changed.schedule_cron = body.schedule_cron;
    }
    if (body.rate_limit != null) {
      updates.push("rate_limit = ?");
      values.push(body.rate_limit);
      changed.rate_limit = body.rate_limit;
    }
    if (body.batch_size != null) {
      updates.push("batch_size = ?");
      values.push(body.batch_size);
      changed.batch_size = body.batch_size;
    }

    if (updates.length === 0) {
      return json({ success: false, error: "No valid fields to update" }, 400, origin);
    }

    updates.push("updated_at = datetime('now')");
    values.push(feedName);

    const feedsDb = await familyStore(env, "feeds");

    if (enabling === null) {
      const res = await feedsDb.prepare(
        `UPDATE feed_configs SET ${updates.join(", ")} WHERE feed_name = ?`
      ).bind(...values).run();
      if ((res.meta?.changes ?? 0) === 0) return json({ success: false, error: "Feed not found" }, 404, origin);
      await audit(env, {
        action: "feed_update", userId, resourceType: "feed", resourceId: feedName,
        details: { feed_name: feedName, fields: Object.keys(changed), changed }, request,
      });
      await bustFeedsCache(env);
      return json({ success: true, data: await readMaskedFeedConfig(feedsDb, feedName) }, 200, origin);
    }

    const existing = await feedsDb.prepare(
      "SELECT enabled, paused_reason FROM feed_configs WHERE feed_name = ?"
    ).bind(feedName).first<{ enabled: number; paused_reason: string | null }>();
    if (!existing) return json({ success: false, error: "Feed not found" }, 404, origin);
    const details = {
      feed_name: feedName,
      prior_enabled: existing.enabled,
      prior_paused_reason: existing.paused_reason,
      enabled: enabling,
      force,
      fields: Object.keys(changed),
      changed,
    };

    if (enabling && !isRunnableFeed(feedName)) {
      await audit(env, {
        action: "feed_update_refused", userId, resourceType: "feed", resourceId: feedName,
        details: { ...details, reason: "no_feed_module" }, outcome: "denied", request,
      });
      return json({ success: false, error: NO_MODULE_ERROR(feedName) }, 409, origin);
    }

    if (enabling && isManualDecisionPause(existing.paused_reason) && !force) {
      await audit(env, {
        action: "feed_update_refused", userId, resourceType: "feed", resourceId: feedName,
        details: { ...details, reason: "manual_pause_needs_force" }, outcome: "denied", request,
      });
      return json({
        success: false,
        error: `Feed "${feedName}" was paused by a recorded decision (${existing.paused_reason}). Resolve that first, then re-enable with ?force=1.`,
      }, 409, origin);
    }

    const action = enabling ? "feed_update_enable" : "feed_update_disable";
    // Pinned to the state read above, like handleUnpauseFeed.
    const res = await feedsDb.prepare(
      `UPDATE feed_configs SET ${updates.join(", ")}
        WHERE feed_name = ? AND enabled = ? AND paused_reason IS ?`
    ).bind(...values, existing.enabled, existing.paused_reason).run();
    if ((res.meta?.changes ?? 0) === 0) {
      await audit(env, {
        action, userId, resourceType: "feed", resourceId: feedName,
        details: { ...details, reason: "concurrent_change" }, outcome: "failure", request,
      });
      return json({ success: false, error: "Feed state changed while updating — reload and retry" }, 409, origin);
    }
    await audit(env, { action, userId, resourceType: "feed", resourceId: feedName, details, request });
    await bustFeedsCache(env);

    return json({ success: true, data: await readMaskedFeedConfig(feedsDb, feedName) }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Manually trigger a single feed ─────────────────────────────
//
// Any registered feed: ingest (feedModules), enrichment (enrichmentModules)
// or social (socialModules), resolved by findFeedModule. Before 2026-12-01
// only feedModules was read, so every enrichment / social feed answered 501
// "Feed module not implemented" before its audit row. 501 now means the
// name is in no registry.
//
// A `manual:<reason>` pause (licence, removed feed …) is refused 409
// unless `?force=1` — a one-off pull of spamhaus_dbl would breach its
// licence just like re-enabling it. The audit row is written BEFORE the
// pull starts (`feed_trigger`, or `feed_trigger_refused`), so a pull whose
// request dies mid-run still leaves a trace. The pull runs the way its
// scheduled path does (runFeedOnDemand: own timeout, unclipped; the
// dedicated-cron enrichment feeds without the wrapper) and is awaited.
export async function handleTriggerFeed(request: Request, env: Env, feedName: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const force = new URL(request.url).searchParams.get("force") === "1";
  try {
    const found = findFeedModule(feedName);
    if (!found) {
      return json({ success: false, error: "Feed module not implemented" }, 501, origin);
    }

    // One feeds route for the config read and the pull it starts.
    const feeds = await resolveFamily(env, "feeds");
    const config = await feeds.db.prepare("SELECT * FROM feed_configs WHERE feed_name = ?").bind(feedName).first<FeedConfigRow & { paused_reason?: string | null }>();
    if (!config) return json({ success: false, error: "Feed not found" }, 404, origin);

    const pausedReason = config.paused_reason ?? null;
    const details = {
      feed_name: feedName, feed_kind: found.kind,
      prior_enabled: config.enabled, prior_paused_reason: pausedReason, force,
    };
    if (isManualDecisionPause(pausedReason) && !force) {
      await audit(env, {
        action: "feed_trigger_refused", userId, resourceType: "feed", resourceId: feedName,
        details: { ...details, reason: "manual_pause_needs_force" }, outcome: "denied", request,
      });
      return json({
        success: false,
        error: `Feed "${feedName}" was paused by a recorded decision (${pausedReason}). Resolve that first, then trigger with ?force=1.`,
      }, 409, origin);
    }
    await audit(env, { action: "feed_trigger", userId, resourceType: "feed", resourceId: feedName, details, request });

    // runFeed (inside runFeedOnDemand) updates feed_status and
    // feed_pull_history like a scheduled pull.
    let result;
    try {
      result = await runFeedOnDemand(env, config, found.mod, feeds);
    } catch (err) {
      // Either way runFeed / the timeout path has already finalized the pull
      // row `failed` and penalized the breaker (or left it to the reaper), so
      // the page caches are stale — drop them before answering.
      await bustFeedsCache(env);
      if (err instanceof FeedTimeoutError) {
        return json({ success: false, error: `Feed "${feedName}" timed out after ${Math.round(err.timeoutMs / 1000)}s — pull abandoned` }, 504, origin);
      }
      // The pull itself failed (`Feed <name> failed: <ingest error>`): 502
      // with that message, sanitized — feed errors can carry upstream bodies
      // and request URLs whose query strings may hold a key.
      console.error(`[triggerFeed] "${feedName}" pull failed:`, err);
      return json({ success: false, error: sanitizeFeedErrorForResponse(err instanceof Error ? err.message : String(err)) }, 502, origin);
    }

    // Bust the feeds_overview cache so the UI sees the new pull
    // immediately (was stale up to 5 min after PR #1178 added KV).
    await bustFeedsCache(env);

    return json({ success: true, data: result }, 200, origin);
  } catch (err) {
    console.error(`[triggerFeed] "${feedName}" threw:`, err);
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

/** The page-load KV keys every feed state change / pull must drop:
 *  /api/feeds/overview, /api/feeds/aggregate-stats, /api/feeds/stats. */
export const FEEDS_CACHE_KEYS = ["feeds_overview:v2", "feeds_aggregate_stats:v1", "feed_configs_status"] as const;

async function bustFeedsCache(env: Env): Promise<void> {
  for (const key of FEEDS_CACHE_KEYS) {
    try { await env.CACHE.delete(key); } catch { /* best-effort */ }
  }
}

// ─── Trigger all feeds (full ingest cycle) ──────────────────────
//
// runAllFeeds reads `feed_configs WHERE enabled = 1` only, so a disabled
// feed — every `manual:` pause included — is never pulled here (only
// autoRecoverStalePausedFeeds may re-enable first, and it touches
// 'auto:consecutive_failures' rows only). One `feed_trigger_all` audit row
// per call, written before the run.
export async function handleTriggerAll(request: Request, env: Env, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    await audit(env, { action: "feed_trigger_all", userId, resourceType: "feed", resourceId: "*", details: {}, request });
    const result = await runAllFeeds(env, feedModules);
    await bustFeedsCache(env);
    return json({ success: true, data: result }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Trigger feeds by tier (stub — tiers removed in v2) ─────────
export async function handleTriggerTier(request: Request, env: Env, _tier: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  return json({ success: false, error: "Tier-based triggering not available in v2. Use /api/feeds/trigger-all." }, 410, origin);
}

// ─── Feed stats ─────────────────────────────────────────────────
export async function handleFeedStats(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    // KV cache: feed stats rarely change — cache for 5 minutes
    const cacheKey = "feed_configs_status";
    const cached = await env.CACHE.get(cacheKey);
    if (cached) return json(JSON.parse(cached), 200, origin);

    const feedsDb = await familyStore(env, "feeds");
    const totals = await feedsDb.prepare(`
      SELECT
        COUNT(*) as total_feeds,
        SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as enabled_feeds
      FROM feed_configs
    `).first();

    const statusSummary = await feedsDb.prepare(`
      SELECT health_status, COUNT(*) as count
      FROM feed_status GROUP BY health_status
    `).all();

    const parts = await historyParts(env, "feed_pull_history");
    const recentPulls = await unionRows<{ id: string; started_at: string }>(parts, (p) => ({
      sql: `SELECT id, feed_name, status, records_ingested, duration_ms, started_at
      FROM feed_pull_history WHERE 1 = 1/*split*/ ORDER BY started_at DESC LIMIT ?`,
      binds: [p.limit],
    }), { key: byId, sort: byDesc("started_at"), limit: 50, drop: ["id"] });

    const data = {
      success: true,
      data: {
        summary: totals,
        statusBreakdown: statusSummary.results,
        recentPulls,
      },
    };

    await env.CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: 300 });
    return json(data, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Pull history (replaces ingestion jobs) ─────────────────────
export async function handleIngestionJobs(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const url = new URL(request.url);
    const limit = Math.min(500, parseInt(url.searchParams.get("limit") ?? "20", 10));
    const parts = await historyParts(env, "feed_pull_history");
    const rows = await unionRows<{ id: string; started_at: string }>(parts, (p) => ({
      sql: "SELECT * FROM feed_pull_history WHERE 1 = 1/*split*/ ORDER BY started_at DESC LIMIT ?",
      binds: [p.limit],
    }), { key: byId, sort: byDesc("started_at"), limit });
    return json({ success: true, data: rows.map((r) => withSanitizedError(r as Record<string, unknown>, "error_message")) }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Reset feed health (replaces circuit breaker reset) ─────────
//
// Clears the health badge only (not enabled / paused_reason / the breaker's
// consecutive_failures or next_retry_at — unpause owns those). Audited as
// `feed_reset_health` and drops the feeds page caches.
export async function handleResetCircuit(request: Request, env: Env, feedName: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const feedsDb = await familyStore(env, "feeds");
    const res = await feedsDb.prepare(
      `UPDATE feed_status SET health_status = 'healthy', last_failure = NULL WHERE feed_name = ?`
    ).bind(feedName).run();
    await audit(env, {
      action: "feed_reset_health", userId, resourceType: "feed", resourceId: feedName,
      details: { feed_name: feedName, rows: res.meta?.changes ?? 0 }, request,
    });
    await bustFeedsCache(env);
    return json({ success: true }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Feed quota (stub — quota tracking deferred to Phase 2) ─────
export async function handleFeedQuota(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  return json({ success: true, data: [] }, 200, origin);
}

interface OverviewRow {
  feed_name: string;
  total_pulls: number;
  total_ingested: number;
  total_rejected: number;
  successes: number;
  errors: number;
  last_run: string | null;
  last_completed: string | null;
  [k: string]: unknown;
}

// ─── Feeds overview with aggregated pull stats ─────────────────
//
// KV cache: 2 parallel queries — cache for 5 minutes. v1 prefix
// is the first cached version of this handler; bump if the
// response shape changes. Rides the same Navigator pre-warm
// pattern as /api/agents (see CLAUDE.md §8).
export async function handleFeedsOverview(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  // v2 — adds fc.feed_type ('ingest' | 'enrichment' | 'social', migration
  // 0051) so the ops Agents Network view can place each feed by its role.
  const cacheKey = 'feeds_overview:v2';
  try {
    const cached = await env.CACHE.get(cacheKey);
    if (cached) return json(JSON.parse(cached), 200, origin);

    // Track B1d: config ⋈ status ⋈ history all live in the feeds family, so
    // each part runs the whole JOIN on its own DB; the per-feed groups are
    // merged (counts summed, last_* maxed) and the config columns come from
    // the routed store's part (routedFirst + first-seen wins).
    const parts = await historyParts(env, "feed_pull_history", { alias: "fph", routedFirst: true });

    // Bug fix: status='error' never matched the CHECK constraint
    // (schema only allows 'success'/'partial'/'failed'), so the
    // `errors` field in the response has been 0 forever. Switched
    // to status='failed' to count actual failed pulls.
    const [rows, hourly] = await Promise.all([
      unionGrouped<OverviewRow>(parts, () => ({
        sql: `
        SELECT
          fc.feed_name,
          fc.display_name,
          fc.description,
          fc.source_url,
          fc.enabled,
          fc.schedule_cron,
          fc.batch_size,
          fc.rate_limit,
          fc.filters,
          fc.retry_count,
          fc.retry_delay_seconds,
          fc.paused_reason,
          fc.consecutive_failure_threshold,
          fc.feed_type,
          fs.consecutive_failures,
          fs.last_error,
          COUNT(fph.id) as total_pulls,
          COALESCE(SUM(fph.records_ingested), 0) as total_ingested,
          COALESCE(SUM(fph.records_rejected), 0) as total_rejected,
          SUM(CASE WHEN fph.status='success' THEN 1 ELSE 0 END) as successes,
          SUM(CASE WHEN fph.status='failed'  THEN 1 ELSE 0 END) as errors,
          MAX(fph.started_at) as last_run,
          MAX(fph.completed_at) as last_completed
        FROM feed_configs fc
        LEFT JOIN feed_status fs ON fs.feed_name = fc.feed_name
        LEFT JOIN feed_pull_history fph ON fph.feed_name = fc.feed_name/*split*/
        GROUP BY fc.feed_name
        ORDER BY total_ingested DESC
      `,
        binds: [],
      }), {
        groupBy: ["feed_name"],
        sum: ["total_pulls", "total_ingested", "total_rejected", "successes", "errors"],
        max: ["last_run", "last_completed"],
        sort: (a, b) => Number(b.total_ingested ?? 0) - Number(a.total_ingested ?? 0),
      }),

      // Hourly buckets for the per-card sparkline. 24h window keeps
      // the index range scan cheap (idx_feed_pulls_feed). One row
      // per (feed_name, hour) bucket; frontend rebuilds 24-element
      // arrays from these.
      historyParts(env, "feed_pull_history").then((hp) =>
        unionGrouped<{ feed_name: string; hour: number; pulls: number; ingested: number; errors: number }>(hp, () => ({
          sql: `
        SELECT
          feed_name,
          CAST(strftime('%H', started_at) AS INTEGER) AS hour,
          COUNT(*) AS pulls,
          COALESCE(SUM(records_ingested), 0) AS ingested,
          SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS errors
        FROM feed_pull_history
        WHERE started_at >= datetime('now', '-1 day')/*split*/
        GROUP BY feed_name, hour
      `,
          binds: [],
        }), { groupBy: ["feed_name", "hour"], sum: ["pulls", "ingested", "errors"] })),
    ]);

    // Build per-feed 24-element arrays, indexed so position 0 is
    // 24h ago and position 23 is the current hour. Same convention
    // /api/agents uses for activity[].
    const currentHour = new Date().getUTCHours();
    const pullsMap    = new Map<string, number[]>();
    const ingestedMap = new Map<string, number[]>();
    const errorsMap   = new Map<string, number[]>();
    for (const row of hourly) {
      if (!pullsMap.has(row.feed_name))    pullsMap.set(row.feed_name,    new Array(24).fill(0));
      if (!ingestedMap.has(row.feed_name)) ingestedMap.set(row.feed_name, new Array(24).fill(0));
      if (!errorsMap.has(row.feed_name))   errorsMap.set(row.feed_name,   new Array(24).fill(0));
      const idx = (row.hour - currentHour + 24) % 24;
      pullsMap.get(row.feed_name)![idx]    = row.pulls    ?? 0;
      ingestedMap.get(row.feed_name)![idx] = row.ingested ?? 0;
      errorsMap.get(row.feed_name)![idx]   = row.errors   ?? 0;
    }

    const data = (rows as Record<string, unknown>[]).map(r => ({
      ...withSanitizedError(r, "last_error"),
      pulls_per_hour:    pullsMap.get(r.feed_name as string)    ?? new Array(24).fill(0),
      ingested_per_hour: ingestedMap.get(r.feed_name as string) ?? new Array(24).fill(0),
      errors_per_hour:   errorsMap.get(r.feed_name as string)   ?? new Array(24).fill(0),
    }));

    const responseData = { success: true, data };
    await env.CACHE.put(cacheKey, JSON.stringify(responseData), { expirationTtl: 300 });
    return json(responseData, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Unpause a feed (manual or auto-paused) ─────────────────────
//
// Single server-side call that clears all three fields in one
// logical transaction:
//   1. feed_configs: enabled = 1, paused_reason = NULL
//   2. feed_status:  consecutive_failures = 0,
//                    health_status = 'healthy',
//                    last_error = NULL, next_retry_at = NULL
//
// D1 doesn't expose multi-statement transactions to Workers, but
// db.batch([...]) runs the statements atomically from the caller's
// point of view. If any statement fails the whole batch is rejected.
// Both tables are in the feeds family, so the batch runs on ONE DB.
//
// A `manual:<reason>` pause is a recorded decision (licence, retired
// upstream, removed feed — set by migrations such as 0326), not a
// breaker trip: unpausing it is refused 409 unless the caller passes
// `?force=1`. The bare `manual` reason written by the Pause button /
// PATCH is not covered, so Pause → Resume keeps working from the UI.
// Every unpause and every refusal writes one `audit_log` row
// (`feed_unpause` / `feed_unpause_refused`); before 2026-12-01 there was
// none, which is how spamhaus_dbl was silently re-enabled on telemetry
// and then looped through auto-pause / auto-recovery.
export const MANUAL_PAUSE_PREFIX = "manual:";

// A feed_configs row with no registered module (a retired feed whose code
// was removed) can never run: enabling it only makes Flight Control's
// silent-ingest watchdog fire. Refused outright, `?force=1` or not — on
// 2026-11-09 the five feeds retired by migration 0311 were re-enabled and
// raised "Ingest stalled" until migration 0349 switched them off again.
const NO_MODULE_ERROR = (feedName: string): string =>
  `Feed "${feedName}" has no ingestion module (retired or removed), so it cannot be enabled.`;

export function isManualDecisionPause(pausedReason: string | null | undefined): boolean {
  return typeof pausedReason === "string" && pausedReason.startsWith(MANUAL_PAUSE_PREFIX);
}

/** SQL for a disable's paused_reason: keep a `manual:<reason>` decision
 *  (case-sensitive, like isManualDecisionPause), else the bare 'manual'. */
const KEEP_MANUAL_DECISION_ELSE_MANUAL_SQL =
  "CASE WHEN substr(paused_reason, 1, 7) = 'manual:' THEN paused_reason ELSE 'manual' END";

export async function handleUnpauseFeed(request: Request, env: Env, feedName: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  const force = new URL(request.url).searchParams.get("force") === "1";
  try {
    const feedsDb = await familyStore(env, "feeds");
    const existing = await feedsDb.prepare(
      "SELECT feed_name, enabled, paused_reason FROM feed_configs WHERE feed_name = ?"
    ).bind(feedName).first<{ feed_name: string; enabled: number; paused_reason: string | null }>();
    if (!existing) return json({ success: false, error: "Feed not found" }, 404, origin);

    const prior = { prior_enabled: existing.enabled, prior_paused_reason: existing.paused_reason };

    if (!isRunnableFeed(feedName)) {
      await audit(env, {
        action: "feed_unpause_refused",
        userId,
        resourceType: "feed",
        resourceId: feedName,
        details: { feed_name: feedName, ...prior, force, reason: "no_feed_module" },
        outcome: "denied",
        request,
      });
      return json({ success: false, error: NO_MODULE_ERROR(feedName) }, 409, origin);
    }

    if (isManualDecisionPause(existing.paused_reason) && !force) {
      await audit(env, {
        action: "feed_unpause_refused",
        userId,
        resourceType: "feed",
        resourceId: feedName,
        details: { feed_name: feedName, ...prior, force, reason: "manual_pause_needs_force" },
        outcome: "denied",
        request,
      });
      return json({
        success: false,
        error: `Feed "${feedName}" was paused by a recorded decision (${existing.paused_reason}). Resolve that first, then unpause with ?force=1.`,
      }, 409, origin);
    }

    // Pinned to the state read above: a concurrent pause / auto-pause
    // between the read and this write matches 0 rows instead of being
    // silently overwritten. feed_status is reset only if the config is
    // now enabled and clear (the EXISTS checks the row's current state,
    // after statement 1). next_retry_at is cleared too, so a resumed feed
    // doesn't wait out its old breaker backoff.
    const results = await feedsDb.batch([
      feedsDb.prepare(
        `UPDATE feed_configs
           SET enabled = 1,
               paused_reason = NULL,
               updated_at = datetime('now')
           WHERE feed_name = ? AND enabled = ? AND paused_reason IS ?`
      ).bind(feedName, existing.enabled, existing.paused_reason),
      feedsDb.prepare(
        `UPDATE feed_status
           SET consecutive_failures = 0,
               health_status = 'healthy',
               last_error = NULL,
               next_retry_at = NULL
           WHERE feed_name = ?
             AND EXISTS (SELECT 1 FROM feed_configs
                          WHERE feed_name = ? AND enabled = 1 AND paused_reason IS NULL)`
      ).bind(feedName, feedName),
    ]);

    if ((results[0]?.meta?.changes ?? 0) === 0) {
      await audit(env, {
        action: "feed_unpause",
        userId,
        resourceType: "feed",
        resourceId: feedName,
        details: { feed_name: feedName, ...prior, force, reason: "concurrent_change" },
        outcome: "failure",
        request,
      });
      return json({ success: false, error: "Feed state changed while unpausing — reload and retry" }, 409, origin);
    }

    await audit(env, {
      action: "feed_unpause",
      userId,
      resourceType: "feed",
      resourceId: feedName,
      details: { feed_name: feedName, ...prior, force },
      request,
    });

    await bustFeedsCache(env);

    return json({ success: true, data: { feed_name: feedName } }, 200, origin);
  } catch (err) {
    console.error(`[unpauseFeed] "${feedName}" threw:`, err);
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Manually pause a feed ──────────────────────────────────────
//
// Counterpart to handleUnpauseFeed. Sets enabled=0 +
// paused_reason='manual' (an existing `manual:<reason>` decision is
// kept, so pause + unpause can't skip the force check). Does NOT touch feed_status — preserves
// the failure history so an operator's manual pause doesn't
// pretend the feed was healthy.
//
// The feed runner skips disabled feeds, so this is the kill-switch
// for noisy or known-broken sources without retiring the config row.
export async function handlePauseFeed(request: Request, env: Env, feedName: string, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const feedsDb = await familyStore(env, "feeds");
    const existing = await feedsDb.prepare(
      "SELECT enabled, paused_reason FROM feed_configs WHERE feed_name = ?"
    ).bind(feedName).first<{ enabled: number; paused_reason: string | null }>();
    if (!existing) return json({ success: false, error: "Feed not found" }, 404, origin);
    const details = { feed_name: feedName, prior_enabled: existing.enabled, prior_paused_reason: existing.paused_reason };

    // Pinned to the state read above, like unpause / PATCH.
    const res = await feedsDb.prepare(
      `UPDATE feed_configs
         SET enabled = 0,
             paused_reason = ${KEEP_MANUAL_DECISION_ELSE_MANUAL_SQL},
             updated_at = datetime('now')
         WHERE feed_name = ? AND enabled = ? AND paused_reason IS ?`
    ).bind(feedName, existing.enabled, existing.paused_reason).run();
    if ((res.meta?.changes ?? 0) === 0) {
      await audit(env, {
        action: "feed_pause", userId, resourceType: "feed", resourceId: feedName,
        details: { ...details, reason: "concurrent_change" }, outcome: "failure", request,
      });
      return json({ success: false, error: "Feed state changed while pausing — reload and retry" }, 409, origin);
    }
    await audit(env, { action: "feed_pause", userId, resourceType: "feed", resourceId: feedName, details, request });

    // Bust the feeds_overview cache so the UI reflects the new state
    // without a stale-cache window.
    await bustFeedsCache(env);

    return json({ success: true, data: { feed_name: feedName } }, 200, origin);
  } catch (err) {
    console.error(`[pauseFeed] "${feedName}" threw:`, err);
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Feed pull history for a specific feed ────────────────────
export async function handleFeedPullHistory(request: Request, env: Env, feedName: string): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const url = new URL(request.url);
    const limit = Math.min(50, parseInt(url.searchParams.get("limit") ?? "20", 10));

    const parts = await historyParts(env, "feed_pull_history");
    const rows = await unionRows<{ id: string; started_at: string }>(parts, (p) => ({
      sql: `
      SELECT id, feed_name, started_at, completed_at, duration_ms,
             records_ingested, records_rejected, status, error_message
      FROM feed_pull_history
      WHERE feed_name = ?/*split*/
      ORDER BY started_at DESC
      LIMIT ?
    `,
      binds: [feedName, p.limit],
    }), { key: byId, sort: byDesc("started_at"), limit });

    return json({ success: true, data: rows.map((r) => withSanitizedError(r as Record<string, unknown>, "error_message")) }, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}

// ─── Aggregated feed stats ────────────────────────────────────
//
// KV cache: single query — cache for 15 minutes. v1 prefix is the
// first cached version; bump if the response shape changes. Warmed by
// Navigator Phase B every 15 min (see cron/navigator.ts); the 900s TTL
// outlives that cadence so real page loads hit warm cache (a 300s TTL
// would leave the cache cold for ~2/3 of each warm cycle). Busted
// alongside feeds_overview:v2 on every feed mutation below.
export async function handleFeedsAggregateStats(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const cacheKey = 'feeds_aggregate_stats:v1';
  try {
    const cached = await env.CACHE.get(cacheKey);
    if (cached) return json(JSON.parse(cached), 200, origin);

    // total_ingested reads the pre-aggregated per-feed counter
    // feed_status.records_ingested_today (~44 rows) instead of an
    // unbounded SUM over feed_pull_history (44.6K rows and growing
    // forever — EXPLAIN was a full SCAN feed_pull_history). Bounded by
    // feed count, not history depth; EXPLAIN no longer touches
    // feed_pull_history. Both tables: the routed feeds store.
    const feedsDb = await familyStore(env, "feeds");
    const stats = await feedsDb.prepare(`
      SELECT
        COUNT(CASE WHEN enabled=1 THEN 1 END) as active,
        COUNT(CASE WHEN enabled=0 THEN 1 END) as disabled,
        COALESCE((
          SELECT SUM(records_ingested_today) FROM feed_status
        ), 0) as total_ingested
      FROM feed_configs
    `).first();

    const responseData = { success: true, data: stats };
    await env.CACHE.put(cacheKey, JSON.stringify(responseData), { expirationTtl: 900 });
    return json(responseData, 200, origin);
  } catch (err) {
    return json({ success: false, error: "An internal error occurred" }, 500, origin);
  }
}
