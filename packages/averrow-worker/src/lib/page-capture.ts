// Averrow — Phishing page capture pipeline
// (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md).
//
// Renders suspected fake login pages in Cloudflare Browser Rendering and
// stores a desktop + mobile screenshot, the rendered HTML and a meta.json in
// the private R2 bucket `averrow-phish-captures` (binding PHISH_CAPTURES),
// with the SHA-256 of every object in D1 (`page_captures`, migration 0290).
//
// Pieces (all SQL lives here — agents/pageCapture.ts is a thin wrapper):
//   * enqueue  — `enqueueAutoCaptures` (IdP tagging call sites; cheap,
//                best-effort, never touches the browser) and
//                `enqueueManualCapture` (POST …/capture).
//   * claim    — `claimCaptures`: queued → capturing, attempts+1.
//   * reaper   — `reapStuckCaptures`: capturing > 15 min → queued, or
//                failed at the attempt cap; stale queued (> 7 d) → failed.
//   * capture  — `capturePage` through an injectable `CaptureDriver`
//                (lib/page-capture-browser.ts is the puppeteer one), behind
//                the SSRF guard (`assertResolvedHostSafe`).
//   * store    — `storeCapture`: R2 objects + hashes + meta.json.
//   * sweep    — `sweepExpiredCaptures`: once per UTC day, rows past
//                `expires_at` → expired, keys nulled, objects deleted.
//   * evidence — `linkCaptureEvidence`: takedown_evidence + screenshot_url.
//
// Besides the screenshots and the rendered DOM, a capture also stores ONE
// network evidence object (`<prefix>/network.json`, lib/page-capture-network.ts:
// main response body as served + headers, the request log, own-origin
// cookies) so the IOK kit rules read exact `html` / `headers` / `requests` /
// `cookies`. Staff-only by construction: no reader route exists for it.
//
// Security contract: navigation only (the driver never clicks, types or
// submits), non-http(s) navigations and private/loopback targets refused at
// every hop, downloads denied, a hard per-page timeout, HTML capped at 2 MB.
// Objects are only ever served back through the staff API
// (handlers/pageCaptures.ts) — never a public URL.

import { assertResolvedHostSafe, CHALLENGE_PHRASES, defaultResolve, type FetchDeps } from "./page-fetch";
import type { Env } from "../types";
import {
  serializeNetworkEvidence,
  summarizeNetworkEvidence,
  toIokNetworkInput,
  type NetworkEvidence,
} from "./page-capture-network";
// The vendored ruleset itself (lib/iok-ruleset.ts) is loaded lazily in
// matchKitRules, keeping the JSON off every other importer's path.
import { deleteKitMatchesStmt, recordKitMatches, toKitMatchingView, type KitMatchView, type KitMatchingView } from "./iok-kit-matches";
import { telemetryStore } from "./db-route";
import {
  effectivePageState,
  isStrongLive,
  primaryRank,
  primaryRankSql,
  strongLiveSql,
  chainTerminalSql,
  evidenceEligibleSql,
  isNonEvidence,
  endsRecaptureChain,
  classifyCaptureFailure,
  classifyCapturePage,
  nextRecaptureAt,
  type ImpersonationContext,
  type PageState,
  type PageStateInput,
} from "./page-capture-state";

// ─── Tunables ────────────────────────────────────────────────────────

// Rows claimed per cron run (≈1,150/day max on the every-10-minutes cron;
// was 5 ≈ 720/day until 2026-12-03). Fits the run budget: the loop starts a
// page only while ≥ CAPTURE_PAGE_TIMEOUT_MS of CAPTURE_RUN_BUDGET_MS is left
// (8 × 20 s = 160 s worst case < 220 s), so a run ends by ~240 s + one
// page's store / kit-match tail, leaving Site Script Watch its ≥ 50 s of the
// tick's 7-min window (lib/site-script-scan.ts) with minutes to spare.
// Tune down if Browser Rendering spend rises (spec "Risks").
export const CAPTURE_BATCH = 8;
/** Hard per-page wall-clock limit (navigation + both screenshots + HTML). */
export const CAPTURE_PAGE_TIMEOUT_MS = 20_000;
/** Total run budget; rows not started by then are released back to queued. */
export const CAPTURE_RUN_BUDGET_MS = 240_000;
/** Attempts before a row is parked as failed. */
export const CAPTURE_MAX_ATTEMPTS = 3;
/** A `capturing` row older than this is presumed orphaned (worker killed). */
export const CAPTURE_STUCK_MINUTES = 15;
/** A `queued` row never claimed within this window is parked as failed —
 *  the claim order is newest-first, and most phishing pages are dead by then. */
export const CAPTURE_STALE_QUEUE_DAYS = 7;
/** Evidence retention (owner decision 2026-10-12); R2 lifecycle matches. */
export const CAPTURE_RETENTION_DAYS = 180;
/** Rendered-HTML cap. */
export const CAPTURE_HTML_MAX_BYTES = 2 * 1024 * 1024;
/** Auto-enqueue skips a target_key captured within this window. */
export const CAPTURE_TARGET_DEDUP_DAYS = 7;
/** Captures per run for any NON-cron dispatch (internal /run endpoint,
 *  Flight Control recovery) — those run inside ctx.waitUntil, so they must
 *  finish well within its budget. The cron path uses CAPTURE_BATCH. */
export const CAPTURE_NON_CRON_LIMIT = 1;
/** Unique hosts a single page may contact (navigations + sub-resources).
 *  Beyond this every request to a NEW host is aborted (fail closed) so one
 *  page can't burn the Worker's subrequest budget on DoH lookups. */
export const CAPTURE_MAX_HOSTS_PER_PAGE = 40;
/** page_capture_targets aliases older than this are purged by the sweep
 *  (> the 7-day dedup window + the 7-day stale-queue window). */
const TARGET_ALIAS_RETENTION_DAYS = 14;
/** Max alias threats whose takedowns one capture is linked to. */
const MAX_LINKED_THREATS = 200;
/** Detail endpoint: newest N captures per threat (the earliest live_login
 *  capture is always one of them — see orderCaptureDetail). */
export const CAPTURE_DETAIL_LIMIT = 5;
/** Due re-captures turned into queued rows per run (start-of-run sweep). */
export const RECAPTURE_PROMOTE_LIMIT = 5;
/** Of each CAPTURE_BATCH, slots reserved for queued automatic re-captures
 *  (2026-12-05: with first captures claimed first, ~500 re-captures sat
 *  queued and +6h re-checks ran ~2 days late). Scaled down for a smaller
 *  limit (a non-cron run of 1 reserves none). Unused reserved slots go to
 *  first captures and vice versa; manual captures still come first. */
export const RECAPTURE_RESERVED_SLOTS = 3;
/** Sweep: rows per round / rounds per run. */
const SWEEP_PAGE = 90;
const SWEEP_MAX_ROUNDS = 10;
const MAX_TARGET_URL_LENGTH = 2048;
const MAX_CHAIN = 20;
const MAX_FORM_HOSTS = 20;
const MAX_TITLE = 512;
const MAX_ERROR = 500;
/** D1 caps a statement at 100 bound parameters. */
const ENQUEUE_CHUNK = 50;

/** Note stored in page_captures.error on a successful capture that hit the
 *  per-page host cap (status stays captured/blocked). */
export const HOST_CAP_NOTE = `host cap reached: page contacted more than ${CAPTURE_MAX_HOSTS_PER_PAGE} hosts; further new-host requests were blocked`;

export const CAPTURE_PIPELINE_VERSION = "page-capture/1";
export const SWEEP_STAMP_PREFIX = "page_capture:sweep:";

export const DESKTOP_VIEWPORT = { width: 1366, height: 900 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
export const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";

export const CAPTURE_STATUSES = ["queued", "capturing", "captured", "failed", "blocked", "expired"] as const;
export type CaptureStatus = (typeof CAPTURE_STATUSES)[number];

/** Opaque capture id: `pc_` + UUID. Validated on every route. */
export const CAPTURE_ID_PATTERN = /^pc_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function newCaptureId(): string {
  return `pc_${crypto.randomUUID()}`;
}

/** D1 / SQLite `datetime('now')` shape for a JS Date. */
export function d1Ts(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

function clip(s: string | null | undefined, n: number): string | null {
  if (s === null || s === undefined) return null;
  return s.length > n ? s.slice(0, n) : s;
}

// ─── Target URL ──────────────────────────────────────────────────────

/** The URL to render for a threat: its http(s) `malicious_url`, else
 *  `https://<malicious_domain>/`. Null when neither is usable. */
export function captureTargetUrl(maliciousUrl: string | null | undefined, maliciousDomain: string | null | undefined): string | null {
  if (maliciousUrl) {
    try {
      const u = new URL(maliciousUrl);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname && maliciousUrl.length <= MAX_TARGET_URL_LENGTH) {
        return u.toString();
      }
    } catch { /* fall through to the domain */ }
  }
  const d = (maliciousDomain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!d || /[\s/\\?#@]/.test(d)) return null;
  try {
    const u = new URL(`https://${d}/`);
    return u.hostname ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Normalized dedup key for a target URL: lowercased host + path (no
 *  scheme, port, query or fragment — per-victim tokens in the query string
 *  don't make a different page). Null when unparseable. */
export function captureTargetKey(targetUrl: string): string | null {
  try {
    const u = new URL(targetUrl);
    if (!u.hostname) return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${host}${path}`.slice(0, MAX_TARGET_URL_LENGTH);
  } catch {
    return null;
  }
}

// ─── Enqueue ─────────────────────────────────────────────────────────

/**
 * Feeds whose threats are never AUTOMATICALLY queued for page capture
 * (a manual "Capture now" still works). `urlscanio`: urlscan.io already
 * rendered and screenshotted the page, its tags are set by anonymous
 * submitters, and a Browser Rendering slot spent on it is one taken from a
 * feed whose page we have not seen. Enforced inside
 * `enqueueAutoCaptureStmt` so no caller can bypass it; feedRunner also
 * checks it up front to spare the statements. Keep it small: each entry is
 * one bind on every auto-enqueue statement.
 */
export const NO_AUTO_CAPTURE_FEEDS: ReadonlySet<string> = new Set(["urlscanio"]);
const NO_AUTO_CAPTURE_FEED_LIST: readonly string[] = [...NO_AUTO_CAPTURE_FEEDS];

export interface AutoCaptureItem {
  threatId: string;
  maliciousUrl?: string | null;
  maliciousDomain?: string | null;
  /** The threat's source_feed when the caller has it: an item from a
   *  NO_AUTO_CAPTURE_FEEDS feed is dropped before the in-call target dedup,
   *  so it can never mask another feed's threat on the same target. Absent →
   *  the SQL guard in enqueueAutoCaptureStmt still refuses it. */
  sourceFeed?: string | null;
}

/**
 * Automatic enqueue for one threat — ONE statement, two indexed probes:
 *   - the threat has NEVER had a capture row (idx_page_captures_threat_created).
 *     Feed writers re-see the same threats on every pull, so an "only if no
 *     OPEN row" guard would re-capture every re-pulled threat; re-capturing
 *     an already-captured page is a manual action;
 *   - no row for the same normalized target (`target_key`) was created in
 *     the last CAPTURE_TARGET_DEDUP_DAYS (idx_page_captures_target_created),
 *     so one page reported under several threat ids (CertStream duplicates
 *     across CT logs, multi-feed hits) is rendered once.
 *   - the threat's source_feed is not in NO_AUTO_CAPTURE_FEEDS (PK probe on
 *     threats), so EVERY automatic path — feed insert, post-brand-match IdP
 *     tagging, the IdP and capture backfills, CertStream — respects it. A
 *     threat id with no threats row yet is not refused by this guard.
 * The partial unique index (one open row per threat) still backstops races —
 * hence INSERT OR IGNORE. 10 + NO_AUTO_CAPTURE_FEEDS.size binds.
 *
 * `threatId` null = a TARGET-ONLY capture (the clone beacon's unverified
 * first sighting, handlers/cloneBeaconHit.ts, and lib/clone-beacon-sweeps.ts'
 * re-checks / overflow captures): the two threat probes match nothing
 * (`= NULL`), so only the target dedup applies — against a recent capture
 * whose verdict has `brandId` in context (TARGET_ONLY_REUSABLE_SQL). The row
 * has no re-capture chain and is never takedown evidence: a target-only row
 * neither suppresses a threat's enqueue (the threat path's target dedup
 * ignores `threat_id IS NULL` rows) nor links to takedowns
 * (linkCaptureEvidence / CATCHUP_SQL skip it). `id` lets a caller know the
 * new row's id. `targetDedupHours` overrides the target dedup window
 * (default CAPTURE_TARGET_DEDUP_DAYS) — the beacon's re-check asks for a
 * fresh capture of a page last rendered days ago.
 */
export function enqueueAutoCaptureStmt(
  db: D1Database,
  threatId: string | null,
  targetUrl: string,
  now: Date = new Date(),
  id: string = newCaptureId(),
  targetDedupHours: number = CAPTURE_TARGET_DEDUP_DAYS * 24,
  brandId: string | null = null,
): D1PreparedStatement {
  const ts = d1Ts(now);
  const key = captureTargetKey(targetUrl) ?? targetUrl;
  const dedupSince = d1Ts(new Date(now.getTime() - targetDedupHours * 3_600_000));
  // Threat path: only threat-backed captures dedup the target (a residual
  // filter on the idx_page_captures_target_created walk). Target-only path:
  // TARGET_ONLY_REUSABLE_SQL (1 bind: the beacon's brand).
  const targetFilter = threatId === null ? ` AND ${TARGET_ONLY_REUSABLE_SQL}` : " AND pc.threat_id IS NOT NULL";
  const targetBinds: unknown[] = threatId === null ? [key, dedupSince, brandId] : [key, dedupSince];
  return db.prepare(
    `INSERT OR IGNORE INTO page_captures (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at)
     SELECT ?, ?, ?, ?, 'queued', 0, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM page_captures WHERE threat_id = ?)
        AND NOT EXISTS (SELECT 1 FROM page_captures pc WHERE pc.target_key = ? AND pc.created_at >= ?${targetFilter})
        AND NOT EXISTS (SELECT 1 FROM threats WHERE id = ? AND source_feed IN (${NO_AUTO_CAPTURE_FEED_LIST.map(() => "?").join(",")}))`,
  ).bind(id, threatId, targetUrl, key, ts, ts, threatId, ...targetBinds, threatId, ...NO_AUTO_CAPTURE_FEED_LIST);
}

/**
 * Which existing capture `pc` of a target a TARGET-ONLY (clone-beacon)
 * enqueue may reuse instead of queueing its own: never a failed one, and
 * only one whose verdict will be (or was) computed with the beacon's brand
 * in context —
 *   - a target-only capture still QUEUED / CAPTURING: its impersonation
 *     context is read at finalize from every beacon row pointing at it
 *     (page-capture-impersonation BEACON_IMPERSONATION_SQL), the caller's
 *     included once it points there;
 *   - a feed capture (any non-failed status) whose threat targets the
 *     beacon's brand.
 * A FINISHED target-only capture (judged against other beacons' brands) or a
 * feed capture of another brand is never reused. 1 bind: the brand id (NULL
 * → only in-flight target-only captures).
 */
export const TARGET_ONLY_REUSABLE_SQL =
  `pc.status <> 'failed'
   AND ((pc.threat_id IS NULL AND pc.status IN ('queued', 'capturing'))
        OR (pc.threat_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM threats t WHERE t.id = pc.threat_id AND t.target_brand_id = ?)))`;

/**
 * The newest capture of `targetUrl`'s target created within the last
 * `withinHours` that a target-only enqueue for `brandId` may reuse (the row
 * a deduped enqueue lost to — the same TARGET_ONLY_REUSABLE_SQL filter), or
 * null. One seek on idx_page_captures_target_created.
 */
export async function recentCaptureIdForTarget(
  db: Pick<D1Database, "prepare">,
  targetUrl: string,
  now: Date = new Date(),
  withinHours: number = CAPTURE_TARGET_DEDUP_DAYS * 24,
  brandId: string | null = null,
): Promise<string | null> {
  const key = captureTargetKey(targetUrl) ?? targetUrl;
  const since = d1Ts(new Date(now.getTime() - withinHours * 3_600_000));
  const row = await db.prepare(
    `SELECT pc.id FROM page_captures pc WHERE pc.target_key = ? AND pc.created_at >= ? AND ${TARGET_ONLY_REUSABLE_SQL}
      ORDER BY pc.created_at DESC LIMIT 1`,
  ).bind(key, since, brandId).first<{ id: string }>();
  return row?.id ?? null;
}

/** Record that `threatId` was reported for `targetKey` — whether or not the
 *  dedup let it enqueue — so the capture's evidence reaches its takedowns. */
export function targetAliasStmt(db: D1Database, targetKey: string, threatId: string, now: Date = new Date()): D1PreparedStatement {
  return db.prepare(
    `INSERT OR IGNORE INTO page_capture_targets (target_key, threat_id, created_at) VALUES (?, ?, ?)`,
  ).bind(targetKey, threatId, d1Ts(now));
}

/**
 * Best-effort batch enqueue from the IdP tagging call sites. One INSERT per
 * tagged threat (rare — IdP-family hits only), chunked into `db.batch`.
 * Never throws and never awaits the browser: a failure here must not break
 * ingestion (the internal backfill route re-covers the last 7 days).
 * Returns the number of rows actually queued.
 */
export async function enqueueAutoCaptures(
  db: D1Database,
  items: AutoCaptureItem[],
  now: Date = new Date(),
): Promise<number> {
  // Pairs of [alias, enqueue|null] so the queued count reads only enqueues.
  const stmts: D1PreparedStatement[] = [];
  const isEnqueue: boolean[] = [];
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  for (const it of items) {
    if (!it.threatId || seen.has(it.threatId)) continue;
    const url = captureTargetUrl(it.maliciousUrl, it.maliciousDomain);
    if (!url) continue;
    const key = captureTargetKey(url) ?? url;
    seen.add(it.threatId);
    // Alias always (PK insert) — a deduped threat still gets the evidence.
    stmts.push(targetAliasStmt(db, key, it.threatId, now));
    isEnqueue.push(false);
    // A refused feed's item must not claim the target for this call.
    if (it.sourceFeed && NO_AUTO_CAPTURE_FEEDS.has(it.sourceFeed)) continue;
    // In-call dedup mirrors the SQL guards (and spares the statement).
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    stmts.push(enqueueAutoCaptureStmt(db, it.threatId, url, now));
    isEnqueue.push(true);
  }
  let queued = 0;
  for (let i = 0; i < stmts.length; i += ENQUEUE_CHUNK) {
    try {
      const res = await db.batch(stmts.slice(i, i + ENQUEUE_CHUNK));
      res.forEach((r, k) => { if (isEnqueue[i + k]) queued += r.meta?.changes ?? 0; });
    } catch (err) {
      console.warn(`[page-capture] auto-enqueue chunk failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return queued;
}

/**
 * Manual "Capture now". Inserts only when the threat has no OPEN
 * (queued|capturing) row. Returns the new id, or null when one is already
 * open (→ 409).
 */
export async function enqueueManualCapture(
  db: D1Database,
  threatId: string,
  targetUrl: string,
  requestedBy: string,
  now: Date = new Date(),
): Promise<string | null> {
  const id = newCaptureId();
  const ts = d1Ts(now);
  const res = await db.prepare(
    `INSERT OR IGNORE INTO page_captures (id, threat_id, target_url, target_key, status, attempts, requested_by, queued_at, created_at)
     SELECT ?, ?, ?, ?, 'queued', 0, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM page_captures
                         WHERE threat_id = ? AND status IN ('queued', 'capturing'))`,
  ).bind(id, threatId, targetUrl, captureTargetKey(targetUrl) ?? targetUrl, requestedBy, ts, ts, threatId).run();
  return (res.meta?.changes ?? 0) > 0 ? id : null;
}

// ─── Claim / reap / release ──────────────────────────────────────────

export interface ClaimedCapture {
  id: string;
  threat_id: string | null;
  target_url: string;
  attempts: number;
  requested_by: string | null;
  queued_at: string;
  target_key: string | null;
  /** 0 = first capture, 1..3 = automatic re-capture (migration 0342).
   *  Optional so hand-built rows (tests, older callers) still type-check. */
  recapture_seq?: number | null;
  /** created_at of the chain's first capture (NULL on the first capture). */
  recapture_base_at?: string | null;
  created_at?: string | null;
}

/** Re-capture slots reserved within a claim of `limit` rows. */
export function recaptureReservedSlots(limit: number): number {
  const l = Math.max(0, Math.floor(limit));
  return Math.min(RECAPTURE_RESERVED_SLOTS, Math.floor((l * RECAPTURE_RESERVED_SLOTS) / CAPTURE_BATCH));
}

/**
 * The claim: every queued row ranked into one order, the first `limit` taken.
 *   tier 0  manual requests, newest first;
 *   tier 1  the oldest-queued `reserved` automatic re-captures (promoted
 *           oldest-due first, so this is oldest-due first);
 *   tier 2  first captures, newest first (a fresh kit is the evidence most
 *           likely to vanish);
 *   tier 3  the remaining re-captures, oldest first;
 *   tier 4  automatic TARGET-ONLY captures (threat_id NULL — the clone
 *           beacon's leads), OLDEST first (FIFO, so a flood of newer leads
 *           can't keep an older one waiting forever): behind every feed
 *           first capture and re-capture, so a flood of beacon leads can't
 *           starve them.
 * So up to `reserved` slots go to re-captures whenever any are queued, a
 * slot they don't need goes to first captures, and re-captures fill any slot
 * first captures leave. 3 binds: claimed_at, reserved, limit.
 */
export const CLAIM_SQL =
  `UPDATE page_captures
      SET status = 'capturing', attempts = attempts + 1, claimed_at = ?
    WHERE status = 'queued'
      AND id IN (
        SELECT id FROM (
          SELECT id, queued_at,
                 CASE WHEN requested_by IS NOT NULL THEN 0
                      WHEN threat_id IS NULL THEN 4
                      WHEN IFNULL(recapture_seq, 0) > 0 THEN 1
                      ELSE 2 END AS cls,
                 ROW_NUMBER() OVER (
                   PARTITION BY (requested_by IS NULL AND IFNULL(recapture_seq, 0) > 0)
                   ORDER BY queued_at, id) AS rn
            FROM page_captures
           WHERE status = 'queued') q
         ORDER BY CASE WHEN q.cls = 1 AND q.rn > ? THEN 3 ELSE q.cls END,
                  CASE WHEN q.cls IN (1, 4) THEN q.queued_at END ASC,
                  q.queued_at DESC, q.id
         LIMIT ?)
    RETURNING id, threat_id, target_url, attempts, requested_by, queued_at, target_key,
              recapture_seq, recapture_base_at, created_at`;

/**
 * Atomically move up to `limit` queued rows to `capturing` (attempts+1), in
 * CLAIM_SQL's order: manual first, then up to recaptureReservedSlots(limit)
 * automatic re-captures (oldest first), then first captures (newest first),
 * then any remaining re-captures. One statement, so two concurrent runs
 * never claim the same row.
 */
export async function claimCaptures(db: D1Database, limit: number, now: Date = new Date()): Promise<ClaimedCapture[]> {
  const res = await db.prepare(CLAIM_SQL).bind(d1Ts(now), recaptureReservedSlots(limit), limit).all<ClaimedCapture>();
  return res.results ?? [];
}

export interface ReapResult {
  requeued: number;
  failed: number;
  stale: number;
  /** Re-captures scheduled for rows the reaper failed (worker killed / never
   *  claimed) — the chain must not end because a worker died. */
  recaptures_scheduled?: number;
}

/** Reaped rows given a re-capture per run (the rest are simply failed). */
const REAP_RECAPTURE_MAX = 50;

type ReapedRow = Pick<ClaimedCapture, "id" | "threat_id" | "requested_by" | "queued_at" | "recapture_seq" | "recapture_base_at" | "created_at">;
const REAPED_RETURNING = `RETURNING id, threat_id, requested_by, queued_at, recapture_seq, recapture_base_at, created_at`;

/** Orphaned `capturing` rows → queued (or failed at the attempt cap);
 *  never-claimed `queued` rows older than CAPTURE_STALE_QUEUE_DAYS → failed.
 *  Every row failed here gets its next automatic re-capture scheduled by the
 *  same rule as any other failure (nextRecaptureAt; offsets already past are
 *  skipped, so a week-stale row usually has none left). */
export async function reapStuckCaptures(db: D1Database, now: Date = new Date()): Promise<ReapResult> {
  const stuckBefore = d1Ts(new Date(now.getTime() - CAPTURE_STUCK_MINUTES * 60_000));
  const staleBefore = d1Ts(addDays(now, -CAPTURE_STALE_QUEUE_DAYS));
  const [capped, requeued, stale] = await db.batch([
    db.prepare(
      `UPDATE page_captures
          SET status = 'failed', claimed_at = NULL,
              error = 'capture did not finish (attempt cap reached)'
        WHERE status = 'capturing' AND claimed_at < ? AND attempts >= ?
        ${REAPED_RETURNING}`,
    ).bind(stuckBefore, CAPTURE_MAX_ATTEMPTS),
    db.prepare(
      `UPDATE page_captures
          SET status = 'queued', claimed_at = NULL,
              error = 'capture did not finish; re-queued'
        WHERE status = 'capturing' AND claimed_at < ? AND attempts < ?`,
    ).bind(stuckBefore, CAPTURE_MAX_ATTEMPTS),
    db.prepare(
      `UPDATE page_captures
          SET status = 'failed', error = ?
        WHERE status = 'queued' AND queued_at < ?
        ${REAPED_RETURNING}`,
    ).bind(`not captured within ${CAPTURE_STALE_QUEUE_DAYS} days of queueing`, staleBefore),
  ]);
  const failedRows = [
    ...((capped?.results ?? []) as ReapedRow[]),
    ...((stale?.results ?? []) as ReapedRow[]),
  ];
  let scheduled = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const r of failedRows.slice(0, REAP_RECAPTURE_MAX)) {
    if (!r.threat_id) continue;
    const baseAt = parseD1Ts(r.recapture_base_at) ?? parseD1Ts(r.created_at) ?? parseD1Ts(r.queued_at) ?? now;
    const due = nextRecaptureAt({ requestedBy: r.requested_by, seq: r.recapture_seq ?? 0, state: null, reason: null, baseAt, now });
    if (due) stmts.push(scheduleRecaptureStmt(db, r.id, due));
  }
  if (stmts.length > 0) {
    const out = await db.batch(stmts);
    for (const o of out) scheduled += o?.meta?.changes ?? 0;
  }
  return {
    failed: (capped?.results ?? []).length,
    requeued: requeued?.meta?.changes ?? 0,
    stale: (stale?.results ?? []).length,
    recaptures_scheduled: scheduled,
  };
}

/** Put a claimed-but-never-started row back (run budget exhausted, or the
 *  browser session could not be opened) without spending an attempt. */
export async function releaseCaptures(db: D1Database, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.batch(ids.map((id) => db.prepare(
    `UPDATE page_captures
        SET status = 'queued', claimed_at = NULL, attempts = MAX(attempts - 1, 0)
      WHERE id = ? AND status = 'capturing'`,
  ).bind(id)));
}

/** A capture attempt failed. Retryable errors go back to the queue until the
 *  attempt cap; policy refusals (SSRF guard) fail immediately. A final
 *  failure of a dead target (DNS gone, connection reset / refused) is stamped
 *  page_state `unreachable` (classifyCaptureFailure); anything else stays NULL.
 *  Returns the status written, the classification, and whether the row was
 *  actually updated (false = it was reaped meanwhile — no follow-up). */
export interface FailCaptureResult {
  status: CaptureStatus;
  pageState: PageState | null;
  pageStateReason: string | null;
  changed: boolean;
}
export async function failCapture(
  db: D1Database,
  row: Pick<ClaimedCapture, "id" | "attempts">,
  error: string,
  retryable: boolean,
): Promise<FailCaptureResult> {
  const next: CaptureStatus = retryable && row.attempts < CAPTURE_MAX_ATTEMPTS ? "queued" : "failed";
  const pageState = next === "failed" ? classifyCaptureFailure(error, !retryable) : null;
  const pageStateReason = pageState ? "dead_target" : null;
  const res = await db.prepare(
    `UPDATE page_captures SET status = ?, error = ?, claimed_at = NULL, page_state = ?, page_state_reason = ?
      WHERE id = ? AND status = 'capturing'`,
  ).bind(next, clip(error, MAX_ERROR), pageState, pageStateReason, row.id).run();
  return { status: next, pageState, pageStateReason, changed: (res.meta?.changes ?? 0) > 0 };
}

// ─── Capture driver (injectable — puppeteer in prod, fake in tests) ──

/** `retryable` = transient (unresolvable / DNS miss) — the row goes back to
 *  the queue and spends an attempt; false = a real policy hit (private /
 *  loopback / blocked host, disallowed scheme) — failed, never retried. */
export type GuardVerdict = { ok: true } | { ok: false; reason: string; retryable: boolean };
/** Called by the driver for EVERY intercepted http(s) request (navigations
 *  incl. redirects + frames, and sub-resources) before it may continue.
 *  Accepted gap: WebSocket connections are not visible to request
 *  interception and are not guarded (the browser runs on Cloudflare's
 *  network, not ours, so this is not an internal-SSRF path). */
export type NavigationGuard = (url: string) => Promise<GuardVerdict>;

export interface CaptureRequest {
  targetUrl: string;
  timeoutMs: number;
  guard: NavigationGuard;
  /** Aborted when the hard per-page timeout fires — the driver must close
   *  the page so nothing keeps running into the next capture. */
  signal: AbortSignal;
}

export interface RawCapture {
  finalUrl: string | null;
  httpStatus: number | null;
  /** Main-frame navigation URLs in order (initial request first). */
  redirectChain: string[];
  title: string;
  /** Raw `<form action>` attribute values ('' for a missing action). */
  formActions: string[];
  /** Bounded visible-text sample (anti-bot / blank-page detection). */
  bodyText: string;
  html: string;
  desktopPng: Uint8Array | null;
  mobilePng: Uint8Array | null;
  /** Set when the guard refused a main-frame navigation hop. */
  blockedNavigation: string | null;
  /** The refusal above was transient (DNS miss), not a policy hit. */
  blockedRetryable?: boolean;
  /** The page hit CAPTURE_MAX_HOSTS_PER_PAGE; later new-host requests were
   *  aborted (recorded as a note in page_captures.error). */
  hostCapHit?: boolean;
  /** Network evidence collected during the capture (sanitised + capped by the
   *  collector). Absent = the driver collected none (fake drivers, older
   *  drivers): the capture is stored exactly as before. */
  network?: NetworkEvidence;
  /** Visible `input[type=password]` count on the desktop render (absent = the
   *  driver did not report; has_password_field / credential_inputs NULL). */
  passwordFields?: number;
  /** Visible email / username-like inputs on the desktop render. */
  identityInputs?: number;
  /** An identity input sits inside a <form> or beside a submit control. */
  identityNearForm?: boolean;
  /** Visible iframes of at least ~200×150 px on the desktop render. */
  largeIframes?: number;
}

export interface CaptureSession {
  capture(req: CaptureRequest): Promise<RawCapture>;
  close(): Promise<void>;
}

export interface CaptureDriver {
  open(): Promise<CaptureSession>;
}

/** The row left `capturing` while we worked (reaped) — nothing to update. */
export class CaptureSupersededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureSupersededError";
  }
}

/** Thrown for policy refusals — never retried. */
export class CaptureRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureRefusedError";
  }
}

/** Scheme allow-list + static block-list + DoH-resolved IP check, shared
 *  with the page-fetch SSRF contract (lib/page-fetch.ts). */
export function makeNavigationGuard(resolve: FetchDeps["resolve"] = defaultResolve): NavigationGuard {
  const deps: FetchDeps = { resolve, fetchImpl: (url, init) => globalThis.fetch(url, init) };
  // Per-run caches (one guard per run). `verdicts` memoizes the outcome per
  // host — positive AND negative — so a page hammering an unresolvable or
  // blocked host costs one DoH lookup per run, not one per request. A DNS
  // miss is still retryable ACROSS runs (each run builds a fresh guard).
  const cache = new Map<string, string[]>();
  const verdicts = new Map<string, GuardVerdict>();
  return async (raw: string): Promise<GuardVerdict> => {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return { ok: false, reason: "unparseable url", retryable: false };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, reason: `disallowed scheme ${u.protocol}`, retryable: false };
    }
    const host = u.hostname;
    const memo = verdicts.get(host);
    if (memo) return memo;
    const check = await assertResolvedHostSafe(host, deps, cache);
    // assertResolvedHostSafe: blocked=true is a real policy hit (static
    // block-list / private / loopback resolved IP); blocked=false is a miss.
    const verdict: GuardVerdict = check.ok ? { ok: true } : { ok: false, reason: check.reason, retryable: !check.blocked };
    verdicts.set(host, verdict);
    return verdict;
  };
}

/** Per-page unique-host budget (fail closed past the cap). */
export interface PageHostBudget {
  /** True when `host` may be contacted (already seen, or under the cap). */
  admit(host: string): boolean;
  readonly capped: boolean;
  readonly hosts: number;
}

export function makePageHostBudget(max: number = CAPTURE_MAX_HOSTS_PER_PAGE): PageHostBudget {
  const seen = new Set<string>();
  let capped = false;
  return {
    admit(host: string): boolean {
      const h = host.toLowerCase();
      if (seen.has(h)) return true;
      if (seen.size >= max) {
        capped = true;
        return false;
      }
      seen.add(h);
      return true;
    },
    get capped() { return capped; },
    get hosts() { return seen.size; },
  };
}

// ─── Pure extraction ─────────────────────────────────────────────────

/** Hosts that `<form action>` values post to, resolved against the final
 *  URL (an empty action posts to the page itself). http(s) only. */
export function formActionHosts(actions: string[], baseUrl: string | null): string[] {
  const out: string[] = [];
  for (const a of actions) {
    if (out.length >= MAX_FORM_HOSTS) break;
    let host: string | null = null;
    try {
      const u = baseUrl ? new URL(a ?? "", baseUrl) : new URL(a);
      if (u.protocol === "http:" || u.protocol === "https:") host = u.hostname.toLowerCase();
    } catch {
      host = null;
    }
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** `anti_bot_wall` value for a kit that bounced the browser to a known
 *  benign decoy site (scanner cloaking). Stored as `blocked`; never linked as
 *  takedown evidence — the screenshot is the decoy's page, not the kit's. */
export const OFFSITE_REDIRECT_WALL = "offsite_redirect";

/*
 * Decoy destinations phishing kits bounce scanners / headless browsers to. A
 * deliberate list, NOT "any off-site redirect": a target that is a redirector
 * or shortener legitimately lands on the kit on another domain, and that
 * capture IS evidence.
 *
 * Matched on the FINAL HOST, never the registrable domain: only the listed
 * apex or its `www.` / `m.` front door counts (`DECOY_FRONT_DOOR_LABELS`; plus
 * Wikipedia language editions and login.microsoftonline.com, below). Every
 * other subdomain is a product or tenant surface where the attack itself
 * lives — an attacker's own IdP tenant (acme-sso.okta.com), kits hosted on the
 * platform (sites.google.com, docs.google.com/forms, forms.office.com,
 * onedrive.live.com, express.adobe.com). Those captures are evidence.
 *
 * Three path tiers, by how much of the front door can carry attacker content:
 *   - CONTENT_DECOY_HOSTS — any path (a video, a search, an article), except
 *     google.com's AMP viewer / redirector paths (GOOGLE_PASSTHROUGH_PATH),
 *     which can render attacker content;
 *   - BRAND_FRONT_DOOR_DECOY_HOSTS — any path: vendor marketing sites with no
 *     user content on apex / www / m (www.microsoft.com/en-us/microsoft-365,
 *     www.apple.com/lae/, www.okta.com/pricing);
 *   - HOMEPAGE_DECOY_HOSTS — `/` or a locale (`/en-us`, `/en_GB/`) only:
 *     these serve user content on www (www.dropbox.com/s/…,
 *     www.paypal.com/invoice/…, github.com/<user>, x.com/<handle>).
 *
 * gTLD hosts only — ccTLD variants (google.co.uk, amazon.de …) are left out on
 * purpose: under some ccTLDs a look-alike second level is registrable by
 * anyone, and the bare host match here has no PSL check to tell them apart.
 */
export const CONTENT_DECOY_HOSTS: ReadonlySet<string> = new Set([
  "youtube.com", "youtu.be", "wikipedia.org", "bing.com", "google.com", "msn.com", "duckduckgo.com", "yahoo.com",
]);
export const BRAND_FRONT_DOOR_DECOY_HOSTS: ReadonlySet<string> = new Set([
  "microsoft.com", "office.com", "office365.com", "apple.com", "amazon.com", "netflix.com", "cloudflare.com", "okta.com",
]);
export const HOMEPAGE_DECOY_HOSTS: ReadonlySet<string> = new Set([
  "dropbox.com", "paypal.com", "github.com", "docusign.com", "docusign.net", "adobe.com", "facebook.com",
  "instagram.com", "x.com", "twitter.com", "linkedin.com", "whatsapp.com", "icloud.com", "live.com", "outlook.com",
  "microsoftonline.com",
]);
/** Every decoy front-door base host (union of the three tiers). */
export const DECOY_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  ...CONTENT_DECOY_HOSTS, ...BRAND_FRONT_DOOR_DECOY_HOSTS, ...HOMEPAGE_DECOY_HOSTS,
]);

/**
 * Microsoft's real sign-in page is a classic bounce target — a decoy on any
 * path UNLESS the URL carries `client_id`: that is an OAuth authorize/consent
 * request, i.e. where an oauth_consent_phishing lure deliberately lands
 * (evidence). Deliberately this one host only — other login hosts host
 * tenants (acme-sso.okta.com) and are never decoys.
 */
const MS_LOGIN_HOST = "login.microsoftonline.com";

/** The only subdomain labels that are a decoy host's front door. */
const DECOY_FRONT_DOOR_LABELS = ["www.", "m."] as const;
/** Wikipedia language editions (en., pt-br., simple., optionally .m) — no
 *  user-hosted content, so they are the wikipedia.org front door. */
const WIKIPEDIA_EDITION = /^(?:[a-z]{2,3}(?:-[a-z]+)?|simple)(?:\.m)?\.wikipedia\.org$/;
/** `/`, or a real locale shape `/xx-yy` / `/xx_yy` (optional trailing slash).
 *  A bare two-letter segment is NOT a locale here: github.com/tj, x.com/ev,
 *  paypal.com/me, dropbox.com/sh are user content / share links. */
const HOMEPAGE_PATH = /^\/(?:[a-z]{2}[-_][a-z]{2,4}\/?)?$/i;
/** google.com paths that can render attacker-chosen content: the AMP viewer
 *  and the /url redirector. Not decoys. */
const GOOGLE_PASSTHROUGH_PATH = /^\/(?:amp|url)(?:\/|$)/i;

interface ParsedUrl { host: string; path: string; params: URLSearchParams }

/** Lowercased host (no trailing dot), path and query of an http(s) URL. */
function parseHttpUrl(url: string | null | undefined): ParsedUrl | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return host ? { host, path: u.pathname, params: u.searchParams } : null;
}

/** `www.youtube.com` / `m.youtube.com` / `youtube.com` → `youtube.com`;
 *  `en.wikipedia.org` → `wikipedia.org`; anything else unchanged. */
function frontDoorBase(host: string): string {
  if (WIKIPEDIA_EDITION.test(host)) return "wikipedia.org";
  for (const p of DECOY_FRONT_DOOR_LABELS) {
    if (host.startsWith(p)) return host.slice(p.length);
  }
  return host;
}

/** Does `fin` land on a decoy page? Returns the decoy's base host, or null. */
function decoyBase(fin: ParsedUrl): string | null {
  if (fin.host === MS_LOGIN_HOST) return fin.params.has("client_id") ? null : MS_LOGIN_HOST;
  const base = frontDoorBase(fin.host);
  if (CONTENT_DECOY_HOSTS.has(base)) {
    return base === "google.com" && GOOGLE_PASSTHROUGH_PATH.test(fin.path) ? null : base;
  }
  if (BRAND_FRONT_DOOR_DECOY_HOSTS.has(base)) return base;
  if (HOMEPAGE_DECOY_HOSTS.has(base)) return HOMEPAGE_PATH.test(fin.path) ? base : null;
  return null;
}

/**
 * True when the capture ended on a known decoy page (decoyBase) and the
 * target was NOT that same front door. Comparing hosts (not registrable
 * domains) means a same-site bounce from a product surface to the front page —
 * docs.google.com/forms/… → www.google.com/ — IS a decoy, while a target that
 * already was the decoy page (youtube.com/watch → www.youtube.com/watch) is
 * not. Pure.
 */
export function isDecoyRedirect(targetUrl: string | null | undefined, finalUrl: string | null | undefined): boolean {
  const fin = parseHttpUrl(finalUrl);
  const base = fin ? decoyBase(fin) : null;
  if (!base) return false;
  const tgt = parseHttpUrl(targetUrl);
  return !tgt || frontDoorBase(tgt.host) !== base;
}

/** Anti-bot wall / cloaking, in precedence order:
 *   1. `offsite_redirect` — the kit bounced us to a known decoy site
 *      (isDecoyRedirect). First, because whatever renders there (even a
 *      challenge or a blank page) is the decoy's page, not the kit's.
 *   2. `cf_challenge` — the shared CHALLENGE_PHRASES (bounded `.includes`,
 *      no regex over attacker text).
 *   3. `blank_page` — an empty decoy page.
 *  `targetUrl` / `finalUrl` are optional so text-only callers keep working. */
export function detectAntiBotWall(
  raw: Pick<RawCapture, "title" | "bodyText" | "formActions"> & { targetUrl?: string | null; finalUrl?: string | null },
): string | null {
  if (isDecoyRedirect(raw.targetUrl, raw.finalUrl)) return OFFSITE_REDIRECT_WALL;
  const t = raw.title.toLowerCase().slice(0, 1024);
  const b = raw.bodyText.toLowerCase().slice(0, 8192);
  for (const phrase of CHALLENGE_PHRASES) {
    if (t.includes(phrase) || b.includes(phrase)) return "cf_challenge";
  }
  if (b.trim() === "" && t.trim() === "" && raw.formActions.length === 0) return "blank_page";
  return null;
}

/** UTF-8 encode, capped at CAPTURE_HTML_MAX_BYTES. */
export function capHtml(html: string): { bytes: Uint8Array; truncated: boolean } {
  const all = new TextEncoder().encode(html);
  if (all.byteLength <= CAPTURE_HTML_MAX_BYTES) return { bytes: all, truncated: false };
  return { bytes: all.slice(0, CAPTURE_HTML_MAX_BYTES), truncated: true };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function captureKeyPrefix(captureId: string, capturedAt: Date): string {
  const yyyy = String(capturedAt.getUTCFullYear());
  const mm = String(capturedAt.getUTCMonth() + 1).padStart(2, "0");
  return `captures/${yyyy}/${mm}/${captureId}`;
}

/** Staff API paths (never public URLs). */
export function screenshotApiPath(captureId: string, variant: "desktop" | "mobile"): string {
  return `/api/intel/captures/${captureId}/screenshot?variant=${variant}`;
}
export function htmlApiPath(captureId: string): string {
  return `/api/intel/captures/${captureId}/html`;
}

// ─── Capture with hard timeout ───────────────────────────────────────

/** After a timeout, how long to wait for the driver to close the page. */
const CAPTURE_ABORT_GRACE_MS = 3_000;

/** Run one capture under a hard wall-clock limit. The driver's own timeouts
 *  are best-effort; this one always fires. */
export async function capturePage(
  session: CaptureSession,
  targetUrl: string,
  guard: NavigationGuard,
  timeoutMs: number = CAPTURE_PAGE_TIMEOUT_MS,
): Promise<RawCapture> {
  const pre = await guard(targetUrl);
  if (!pre.ok) {
    // A DNS miss is transient (re-queued, spends an attempt); a policy hit
    // is a refusal (failed, never retried).
    if (pre.retryable) throw new Error(`target unresolvable: ${pre.reason}`);
    throw new CaptureRefusedError(`refused target: ${pre.reason}`);
  }
  return runWithHardTimeout(
    (signal) => session.capture({ targetUrl, timeoutMs, guard, signal }),
    timeoutMs,
    "capture",
  );
}

/**
 * Run browser work under a hard wall-clock limit (shared by page capture and
 * Site Script Watch). On timeout or failure the work's signal is aborted (the
 * driver closes its page) and the close gets a bounded grace period before
 * the error is re-thrown, so nothing keeps running into the next page.
 */
export async function runWithHardTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = run(controller.signal);
  // Swallow a late rejection after the timeout wins the race.
  const settled = work.then(() => undefined, () => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    if (!controller.signal.aborted) {
      // Timeout (or failure): tell the driver to close the page, and give the
      // close a bounded moment to land before the next capture starts.
      controller.abort();
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([settled, new Promise<void>((r) => { grace = setTimeout(r, CAPTURE_ABORT_GRACE_MS); })]);
      if (grace !== undefined) clearTimeout(grace);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ─── Store ───────────────────────────────────────────────────────────

export interface StoredCapture {
  status: "captured" | "blocked";
  finalUrl: string | null;
  httpStatus: number | null;
  title: string | null;
  redirectChain: string[];
  formHosts: string[];
  antiBotWall: string | null;
  desktopKey: string | null;
  mobileKey: string | null;
  htmlKey: string | null;
  metaKey: string;
  metaSha: string;
  desktopSha: string | null;
  mobileSha: string | null;
  htmlSha: string | null;
  htmlBytes: number;
  /** Network evidence as STORED in R2 (null = none stored: not collected, or
   *  collection / the R2 write failed). The IOK evaluation uses only this. */
  network: NetworkEvidence | null;
  /** D1 flag: null = no evidence attempted (legacy); 'failed' = attempted, none stored. */
  netStatus: "complete" | "partial" | "failed" | null;
  netSha: string | null;
  /** page_state at store time (kit-less; see upgradeStateOnKitMatch). */
  pageState: PageState;
  pageStateReason: string;
  /** The classifier input, kept so a kit match can re-classify the capture. */
  stateInput: PageStateInput;
  capturedAt: Date;
  expiresAt: Date;
}

/** Classifier input from what the driver returned. */
function pageStateInputOf(
  raw: RawCapture,
  antiBotWall: string | null,
  targetUrl: string,
  impersonation: ImpersonationContext | null,
): PageStateInput {
  return {
    targetUrl,
    impersonation,
    httpStatus: raw.httpStatus,
    title: raw.title,
    bodyText: raw.bodyText,
    formActions: raw.formActions,
    finalUrl: raw.finalUrl,
    antiBotWall,
    passwordFields: raw.passwordFields ?? null,
    identityInputs: raw.identityInputs ?? null,
    identityNearForm: raw.identityNearForm === true,
    largeIframes: raw.largeIframes ?? null,
    kitMatched: false,
  };
}

/** Write the objects + meta.json to R2 and finalize the D1 row. */
export async function storeCapture(
  env: Pick<Env, "DB"> & { PHISH_CAPTURES: R2Bucket },
  row: ClaimedCapture,
  raw: RawCapture,
  now: Date = new Date(),
  /** Who the threat says is impersonated (lib/page-capture-impersonation.ts);
   *  null = none known → a password page is live only on a kit match. */
  impersonation: ImpersonationContext | null = null,
): Promise<StoredCapture> {
  const prefix = captureKeyPrefix(row.id, now);
  const finalUrl = clip(raw.finalUrl, MAX_TARGET_URL_LENGTH);
  const formHosts = formActionHosts(raw.formActions, raw.finalUrl ?? row.target_url);
  const textWall = detectAntiBotWall({ ...raw, targetUrl: row.target_url, finalUrl: raw.finalUrl });
  // A page with no text of its own but a sizeable iframe is not blank — the
  // kit's login form often lives in that frame.
  const detectedWall = textWall === "blank_page" && (raw.largeIframes ?? 0) > 0 ? null : textWall;
  // Page state (lib/page-capture-state.ts). Kit matching runs after the row
  // is stored, so this verdict is kit-less; runPageCapture upgrades it to
  // live_login when a kit rule matched (upgradeStateOnKitMatch).
  const stateInput = pageStateInputOf(raw, detectedWall, row.target_url, impersonation);
  const verdict = classifyCapturePage(stateInput);
  // A takedown notice (Cloudflare phishing interstitial, suspension page, a
  // 404 with no form) is proof of takedown, never an anti-bot wall: stored
  // `captured` with no wall. An off-site decoy stays blocked.
  const antiBotWall = verdict.state === "takedown" ? null : detectedWall;
  const credentialInputs = raw.passwordFields === undefined && raw.identityInputs === undefined
    ? null
    : Math.max(0, raw.passwordFields ?? 0) + Math.max(0, raw.identityInputs ?? 0);
  const hasPasswordField = raw.passwordFields === undefined ? null : raw.passwordFields > 0 ? 1 : 0;
  const chain = raw.redirectChain.slice(0, MAX_CHAIN).map((u) => u.slice(0, MAX_TARGET_URL_LENGTH));
  const title = clip(raw.title.trim(), MAX_TITLE);
  const html = capHtml(raw.html);
  const custom = { threat_id: row.threat_id ?? "", capture_id: row.id };

  const objects: Array<{ name: "desktop" | "mobile" | "html"; key: string; bytes: Uint8Array; contentType: string }> = [];
  if (raw.desktopPng && raw.desktopPng.byteLength > 0) {
    objects.push({ name: "desktop", key: `${prefix}/desktop.png`, bytes: raw.desktopPng, contentType: "image/png" });
  }
  if (raw.mobilePng && raw.mobilePng.byteLength > 0) {
    objects.push({ name: "mobile", key: `${prefix}/mobile.png`, bytes: raw.mobilePng, contentType: "image/png" });
  }
  // Stored as octet-stream: the bucket is never served directly, and the
  // staff download route forces an attachment regardless.
  objects.push({ name: "html", key: `${prefix}/page.html`, bytes: html.bytes, contentType: "application/octet-stream" });

  if (!objects.some((o) => o.name !== "html")) {
    throw new Error("browser returned no screenshot");
  }

  const hashes: Record<string, string> = {};
  for (const o of objects) {
    const sha = await sha256Hex(o.bytes);
    hashes[o.name] = sha;
    await env.PHISH_CAPTURES.put(o.key, o.bytes, {
      httpMetadata: { contentType: o.contentType },
      customMetadata: { ...custom, sha256: sha },
    });
  }

  // Network evidence: its own try/catch — a failure here is a flag, never a
  // failed capture. No object is written for a 'failed' collection.
  let network: NetworkEvidence | null = null;
  let netStatus: StoredCapture["netStatus"] = null;
  let netSha: string | null = null;
  let netObject: { key: string; bytes: number } | null = null;
  if (raw.network) {
    netStatus = "failed";
    if (raw.network.status !== "failed") {
      try {
        const ser = serializeNetworkEvidence(raw.network, { capture_id: row.id, captured_at: now.toISOString() });
        const key = `${prefix}/network.json`;
        const sha = await sha256Hex(ser.bytes);
        await env.PHISH_CAPTURES.put(key, ser.bytes, {
          httpMetadata: { contentType: "application/json" },
          customMetadata: { ...custom, sha256: sha },
        });
        network = ser.evidence;
        netStatus = ser.evidence.status;
        netSha = sha;
        netObject = { key, bytes: ser.bytes.byteLength };
      } catch (err) {
        // Reason only — never the evidence or the page's content.
        console.warn(`[page-capture] network evidence not stored for ${row.id}: ${err instanceof Error ? err.name : "error"}`);
        network = null;
        netStatus = "failed";
        netSha = null;
        netObject = null;
      }
    }
  }
  const netSummary = network ? summarizeNetworkEvidence(network) : null;

  const status: StoredCapture["status"] = antiBotWall ? "blocked" : "captured";
  const expiresAt = addDays(now, CAPTURE_RETENTION_DAYS);
  const key = (n: string): string | null => objects.find((o) => o.name === n)?.key ?? null;
  const meta = {
    capture_id: row.id,
    threat_id: row.threat_id,
    target_url: row.target_url,
    final_url: finalUrl,
    http_status: raw.httpStatus,
    redirect_chain: chain,
    form_action_hosts: formHosts,
    page_title: title,
    anti_bot_wall: antiBotWall,
    status,
    // page_state is deliberately NOT here: it is a derived verdict that a
    // later kit match can upgrade in D1, and this hashed file must never
    // disagree with the row. It holds only what the browser observed.
    html_truncated: html.truncated,
    objects: {
      ...Object.fromEntries(objects.map((o) => [o.name, { key: o.key, sha256: hashes[o.name], bytes: o.bytes.byteLength }])),
      ...(netObject && netSha ? { network: { key: netObject.key, sha256: netSha, bytes: netObject.bytes } } : {}),
    },
    // Counters and flags only; the evidence itself is in network.json.
    network: raw.network ? { status: netStatus, ...(netSummary ?? {}) } : null,
    user_agents: { desktop: DESKTOP_UA, mobile: MOBILE_UA },
    viewports: { desktop: DESKTOP_VIEWPORT, mobile: MOBILE_VIEWPORT },
    queued_at: row.queued_at,
    captured_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    attempt: row.attempts,
    engine: "cloudflare-browser-rendering",
    worker: "averrow",
    pipeline_version: CAPTURE_PIPELINE_VERSION,
  };
  const metaKey = `${prefix}/meta.json`;
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta, null, 2));
  const metaSha = await sha256Hex(metaBytes);
  await env.PHISH_CAPTURES.put(metaKey, metaBytes, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { ...custom, sha256: metaSha },
  });

  const stored: StoredCapture = {
    status,
    finalUrl,
    httpStatus: raw.httpStatus,
    title,
    redirectChain: chain,
    formHosts,
    antiBotWall,
    desktopKey: key("desktop"),
    mobileKey: key("mobile"),
    htmlKey: key("html"),
    metaKey,
    metaSha,
    desktopSha: hashes["desktop"] ?? null,
    mobileSha: hashes["mobile"] ?? null,
    htmlSha: hashes["html"] ?? null,
    htmlBytes: html.bytes.byteLength,
    network,
    netStatus,
    netSha,
    pageState: verdict.state,
    pageStateReason: verdict.reason,
    stateInput,
    capturedAt: now,
    expiresAt,
  };

  const upd = await env.DB.prepare(
    `UPDATE page_captures
        SET status = ?, final_url = ?, http_status = ?, page_title = ?,
            redirect_chain_json = ?, form_action_hosts_json = ?,
            desktop_key = ?, mobile_key = ?, html_key = ?,
            desktop_sha256 = ?, mobile_sha256 = ?, html_sha256 = ?, meta_sha256 = ?,
            html_bytes = ?, anti_bot_wall = ?, error = ?, claimed_at = NULL,
            captured_at = ?, expires_at = ?,
            net_evidence_status = ?, net_evidence_sha256 = ?, net_requests = ?, net_headers = ?, net_cookies = ?,
            page_state = ?, page_state_reason = ?, has_password_field = ?, credential_inputs = ?
      WHERE id = ? AND status = 'capturing'`,
  ).bind(
    stored.status, stored.finalUrl, stored.httpStatus, stored.title,
    JSON.stringify(stored.redirectChain), JSON.stringify(stored.formHosts),
    stored.desktopKey, stored.mobileKey, stored.htmlKey,
    stored.desktopSha, stored.mobileSha, stored.htmlSha, metaSha,
    stored.htmlBytes, stored.antiBotWall,
    raw.hostCapHit ? HOST_CAP_NOTE : null,
    d1Ts(now), d1Ts(expiresAt),
    netStatus, netSha, netSummary ? netSummary.requests : null, netSummary ? netSummary.headers : null, netSummary ? netSummary.cookies : null,
    verdict.state, verdict.reason, hasPasswordField, credentialInputs,
    row.id,
  ).run();
  if ((upd.meta?.changes ?? 0) === 0) {
    // The reaper took the row back mid-capture (it will be re-captured);
    // the objects written above are orphans the lifecycle rule deletes.
    throw new CaptureSupersededError(`capture ${row.id} was reaped while capturing`);
  }

  return stored;
}

// ─── Evidence linking ────────────────────────────────────────────────

type EvidenceSource = Pick<StoredCapture, "status" | "desktopKey" | "mobileKey" | "desktopSha" | "mobileSha" | "finalUrl" | "antiBotWall" | "htmlSha">
  & { pageState?: string | null; pageStateReason?: string | null };

/** The takedown_evidence payload for a stored capture (null when no
 *  screenshot was stored, when the capture is an off-site decoy — that
 *  screenshot shows a benign third-party site, not the kit — or when its
 *  page_state shows no kit: takedown / unreachable / a parking or lander page
 *  (isNonEvidence; an `empty_page` stays eligible).
 *  Shared by the success-time linker and catch-up. */
function evidencePayload(captureId: string, stored: EvidenceSource):
  { apiPath: string; storageKey: string | null; metaJson: string; title: string } | null {
  if (stored.antiBotWall === OFFSITE_REDIRECT_WALL) return null;
  if (isNonEvidence(stored.pageState, stored.pageStateReason)) return null;
  const variant: "desktop" | "mobile" | null = stored.desktopKey ? "desktop" : stored.mobileKey ? "mobile" : null;
  if (!variant) return null;
  return {
    apiPath: screenshotApiPath(captureId, variant),
    storageKey: variant === "desktop" ? stored.desktopKey : stored.mobileKey,
    metaJson: JSON.stringify({
      capture_id: captureId,
      status: stored.status,
      final_url: stored.finalUrl,
      anti_bot_wall: stored.antiBotWall,
      sha256: { desktop: stored.desktopSha, mobile: stored.mobileSha, html: stored.htmlSha },
      html_url: htmlApiPath(captureId),
    }),
    title: stored.status === "blocked" ? "Page capture (anti-bot wall shown)" : "Page capture (rendered screenshot)",
  };
}

/**
 * Attach a stored capture to every takedown drafted from its threat — AND
 * from every other threat recorded for the same `target_key` in
 * page_capture_targets (threats the 7-day target dedup skipped; capped at
 * MAX_LINKED_THREATS) — `source_type='threat'`, partial index
 * idx_takedown_requests_threat_source:
 * one `takedown_evidence` row each (deterministic id → re-runs are no-ops)
 * and `takedown_requests.screenshot_url` when still NULL — or, when THIS
 * capture is a STRONG live_login (password field / kit match), also when the
 * current screenshot is another capture's that is not a strong live_login (a
 * wall / other / identity-only screenshot linked first is
 * upgraded to the live fake login page; the current capture is found by the
 * id inside its API path, a PK lookup; a non-capture URL is never touched).
 * The URL is the staff API path, never a public URL. Returns evidence rows
 * inserted.
 *
 * Takedowns drafted LATER (Sparrow), and threats deduped onto the target
 * after the capture finished, are linked by `catchUpCaptureEvidence`, which
 * every page_capture run executes before claiming.
 */
export async function linkCaptureEvidence(
  db: D1Database,
  captureId: string,
  threatId: string | null,
  stored: EvidenceSource,
  now: Date = new Date(),
  targetKey: string | null = null,
): Promise<number> {
  // A target-only capture (threat_id NULL — the clone beacon's unverified
  // lead) is never takedown evidence, not even through target aliases.
  if (!threatId) return 0;
  const ev = evidencePayload(captureId, stored);
  if (!ev) return 0;
  const { apiPath, storageKey, metaJson, title } = ev;
  // The capturing threat + every alias threat for the target (PK range).
  const threatSet =
    `SELECT ? AS threat_id
      UNION
     SELECT threat_id FROM (SELECT threat_id FROM page_capture_targets WHERE target_key = ? LIMIT ?)`;
  const [ins] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO takedown_evidence
         (id, takedown_id, evidence_type, title, storage_key, storage_url, metadata_json, created_at)
       SELECT 'tde_' || ? || '_' || tr.id, tr.id, 'screenshot', ?, ?, ?, ?, ?
         FROM takedown_requests tr
        WHERE tr.source_type = 'threat' AND tr.source_id IN (${threatSet})`,
    ).bind(captureId, title, storageKey, apiPath, metaJson, d1Ts(now), threatId, targetKey, MAX_LINKED_THREATS),
    db.prepare(
      `UPDATE takedown_requests SET screenshot_url = ?
        WHERE source_type = 'threat' AND source_id IN (${threatSet})
          AND (screenshot_url IS NULL
               OR (? = 1 AND ${UPGRADABLE_SCREENSHOT_SQL}))`,
    ).bind(apiPath, threatId, targetKey, MAX_LINKED_THREATS, isStrongLive(stored.pageState, stored.pageStateReason) ? 1 : 0),
  ]);
  return ins?.meta?.changes ?? 0;
}

const CAPTURE_PATH_PREFIX = "/api/intel/captures/";
/** `takedown_requests.screenshot_url` points at a capture (its staff API
 *  path) that is NOT a strong live_login — upgradable to a strong live one
 *  (a legacy identity-only `live_login` row is upgradable too). The capture
 *  id is the path segment after the prefix (PK lookup). */
const UPGRADABLE_SCREENSHOT_SQL =
  `substr(takedown_requests.screenshot_url, 1, ${CAPTURE_PATH_PREFIX.length}) = '${CAPTURE_PATH_PREFIX}'
   AND NOT EXISTS (SELECT 1 FROM page_captures c
                    WHERE c.id = substr(takedown_requests.screenshot_url, ${CAPTURE_PATH_PREFIX.length + 1},
                                        instr(substr(takedown_requests.screenshot_url, ${CAPTURE_PATH_PREFIX.length + 1}), '/') - 1)
                      AND ${strongLiveSql("c.")})`;

// ─── Evidence catch-up ───────────────────────────────────────────────

/** Takedowns examined per catch-up pass (bounds the D1 reads per run). */
export const CATCHUP_SCAN = 200;
/** Takedowns linked per catch-up pass. */
export const CATCHUP_LINK = 50;
/** Only takedowns drafted in this window are considered. */
export const CATCHUP_WINDOW_DAYS = 14;
export const CATCHUP_CURSOR_KEY = "page_capture:catchup:cursor";

/**
 * Candidate takedowns: threat-sourced, no screenshot yet, drafted in the
 * window, keyset-walked newest → oldest from a KV cursor (wraps when the
 * window is exhausted) so every candidate is revisited without rescanning
 * the whole window each run. Range on the partial index
 * idx_takedown_requests_catchup (migration 0290). Per candidate, the EARLIEST
 * live_login capture, else the newest evidence-eligible one
 * (CATCHUP_ORDER_SQL; a threat holds a handful of captures, so the sort is
 * over the index walk's few rows), stored (captured|blocked — expired never), of its threat, directly
 * (idx_page_captures_threat_created) or via a target alias
 * (idx_page_capture_targets_threat → idx_page_captures_target_created).
 * `CROSS JOIN` pins the alias → capture join order and `+pc.status` keeps
 * the planner off the low-selectivity status indexes (which would walk every
 * stored capture per candidate).
 * Off-site decoy captures (`anti_bot_wall = OFFSITE_REDIRECT_WALL`) are
 * skipped IN the probe — not just dropped by evidencePayload afterwards — so
 * a takedown whose newest capture is a decoy falls back to an older real one
 * instead of being "matched" to the decoy forever. The filter is residual on
 * the same index walk (anti_bot_wall is unindexed), so the plan is unchanged.
 */
const NOT_DECOY_SQL = `IFNULL(pc.anti_bot_wall, '') <> '${OFFSITE_REDIRECT_WALL}'
                AND ${evidenceEligibleSql("pc.")}`;
/** The same preference as the detail's primary capture (primaryRank /
 *  selectPrimaryCapture): a strong live fake login screen first (earliest),
 *  then the newest capture of the best rank. Rank 5
 *  (redirected_to_official_idp) never reaches here — evidenceEligibleSql
 *  excludes it. */
const CATCHUP_ORDER_SQL =
  `${primaryRankSql("pc.")} ASC,
   CASE WHEN ${strongLiveSql("pc.")} THEN pc.created_at END ASC,
   pc.created_at DESC`;
export const CATCHUP_SQL =
  `SELECT tr.id AS takedown_id, tr.created_at,
          COALESCE(
            (SELECT pc.id FROM page_captures pc
              WHERE pc.threat_id = tr.source_id AND +pc.status IN ('captured', 'blocked')
                AND ${NOT_DECOY_SQL}
              ORDER BY ${CATCHUP_ORDER_SQL} LIMIT 1),
            (SELECT pc.id FROM page_capture_targets pt
               CROSS JOIN page_captures pc ON pc.target_key = pt.target_key
              WHERE pt.threat_id = tr.source_id AND +pc.status IN ('captured', 'blocked')
                AND +pc.threat_id IS NOT NULL
                AND ${NOT_DECOY_SQL}
              ORDER BY ${CATCHUP_ORDER_SQL} LIMIT 1)
          ) AS capture_id
     FROM takedown_requests tr
    WHERE tr.source_type = 'threat' AND tr.screenshot_url IS NULL
      AND tr.created_at >= ?
      AND (tr.created_at < ? OR (tr.created_at = ? AND tr.id < ?))
    ORDER BY tr.created_at DESC, tr.id DESC
    LIMIT ?`;

export interface CatchUpResult {
  scanned: number;
  linked: number;
  wrapped: boolean;
}

export async function catchUpCaptureEvidence(
  env: Pick<Env, "DB" | "CACHE">,
  now: Date = new Date(),
): Promise<CatchUpResult> {
  const db = env.DB;
  const since = d1Ts(addDays(now, -CATCHUP_WINDOW_DAYS));
  // Cursor = "<created_at>|<id>" of the last takedown examined; "~" sorts
  // above every timestamp/id, i.e. "start from the newest".
  let curTs = "~";
  let curId = "~";
  try {
    const raw = await env.CACHE.get(CATCHUP_CURSOR_KEY);
    const sep = raw ? raw.indexOf("|") : -1;
    if (raw && sep > 0) { curTs = raw.slice(0, sep); curId = raw.slice(sep + 1); }
  } catch { /* start from the newest */ }

  const res = await db.prepare(CATCHUP_SQL)
    .bind(since, curTs, curTs, curId, CATCHUP_SCAN)
    .all<{ takedown_id: string; created_at: string; capture_id: string | null }>();
  const rows = res.results ?? [];
  const wrapped = rows.length < CATCHUP_SCAN;
  const last = rows[rows.length - 1];
  try {
    if (wrapped) await env.CACHE.delete(CATCHUP_CURSOR_KEY);
    else if (last) await env.CACHE.put(CATCHUP_CURSOR_KEY, `${last.created_at}|${last.takedown_id}`, { expirationTtl: CATCHUP_WINDOW_DAYS * 86_400 });
  } catch { /* best-effort */ }

  const matches = rows.filter((r): r is typeof r & { capture_id: string } => !!r.capture_id).slice(0, CATCHUP_LINK);
  if (matches.length === 0) return { scanned: rows.length, linked: 0, wrapped };

  const captureIds = [...new Set(matches.map((m) => m.capture_id))];
  const caps = await db.prepare(
    `SELECT id, status, desktop_key, mobile_key, desktop_sha256, mobile_sha256, html_sha256, final_url, anti_bot_wall, page_state, page_state_reason
       FROM page_captures WHERE id IN (${captureIds.map(() => "?").join(", ")})`,
  ).bind(...captureIds).all<{
    id: string; status: "captured" | "blocked"; desktop_key: string | null; mobile_key: string | null;
    desktop_sha256: string | null; mobile_sha256: string | null; html_sha256: string | null;
    final_url: string | null; anti_bot_wall: string | null; page_state: string | null;
    page_state_reason: string | null;
  }>();
  const byId = new Map((caps.results ?? []).map((c) => [c.id, c]));

  const ts = d1Ts(now);
  const stmts: D1PreparedStatement[] = [];
  for (const m of matches) {
    const c = byId.get(m.capture_id);
    const ev = c ? evidencePayload(c.id, {
      status: c.status, desktopKey: c.desktop_key, mobileKey: c.mobile_key,
      desktopSha: c.desktop_sha256, mobileSha: c.mobile_sha256, htmlSha: c.html_sha256,
      finalUrl: c.final_url, antiBotWall: c.anti_bot_wall, pageState: c.page_state,
      pageStateReason: c.page_state_reason,
    }) : null;
    if (!c || !ev) continue;
    stmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO takedown_evidence
           (id, takedown_id, evidence_type, title, storage_key, storage_url, metadata_json, created_at)
         VALUES (?, ?, 'screenshot', ?, ?, ?, ?, ?)`,
      ).bind(`tde_${c.id}_${m.takedown_id}`, m.takedown_id, ev.title, ev.storageKey, ev.apiPath, ev.metaJson, ts),
      db.prepare(
        `UPDATE takedown_requests SET screenshot_url = ? WHERE id = ? AND screenshot_url IS NULL`,
      ).bind(ev.apiPath, m.takedown_id),
    );
  }
  let linked = 0;
  if (stmts.length > 0) {
    const out = await db.batch(stmts);
    for (let i = 1; i < out.length; i += 2) linked += out[i]?.meta?.changes ?? 0;
  }
  return { scanned: rows.length, linked, wrapped };
}

// ─── Retention sweep ─────────────────────────────────────────────────

export interface SweepResult {
  expired: number;
  objectsDeleted: number;
  ran: boolean;
}

function siblingKeyFor(keys: Array<string | null>, name: string): string | null {
  const k = keys.find((x): x is string => !!x);
  if (!k) return null;
  const slash = k.lastIndexOf("/");
  return slash > 0 ? `${k.slice(0, slash)}/${name}` : null;
}
function metaKeyFor(keys: Array<string | null>): string | null {
  return siblingKeyFor(keys, "meta.json");
}

/**
 * Rows past `expires_at` → `expired`, R2 keys nulled (hashes kept as the
 * evidence trail), objects deleted (belt-and-braces over the bucket's 180-day
 * lifecycle rule). Bounded: SWEEP_MAX_ROUNDS × SWEEP_PAGE rows per run.
 */
export async function sweepExpiredCaptures(
  db: D1Database,
  bucket: R2Bucket | undefined,
  now: Date = new Date(),
): Promise<SweepResult> {
  const cutoff = d1Ts(now);
  let expired = 0;
  let objectsDeleted = 0;
  for (let round = 0; round < SWEEP_MAX_ROUNDS; round++) {
    const res = await db.prepare(
      `SELECT id, desktop_key, mobile_key, html_key FROM page_captures
        WHERE status IN ('captured', 'blocked') AND expires_at < ?
        LIMIT ?`,
    ).bind(cutoff, SWEEP_PAGE).all<{ id: string; desktop_key: string | null; mobile_key: string | null; html_key: string | null }>();
    const rows = res.results ?? [];
    if (rows.length === 0) break;

    if (bucket) {
      const keys: string[] = [];
      for (const r of rows) {
        const own = [r.desktop_key, r.mobile_key, r.html_key];
        // network.json has no D1 key column: it lives beside the others. It is
        // deleted for EVERY expired capture whatever its recorded status (a put
        // that committed and then threw leaves an object with no status;
        // deleting a missing key is a no-op).
        const net = siblingKeyFor(own, "network.json");
        for (const k of [...own, metaKeyFor(own), net]) {
          if (k) keys.push(k);
        }
      }
      if (keys.length > 0) {
        try {
          await bucket.delete(keys);
          objectsDeleted += keys.length;
        } catch (err) {
          // The lifecycle rule still deletes them; D1 is marked regardless
          // so the API stops pointing at objects that are going away.
          console.warn(`[page-capture] sweep R2 delete failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const ids = rows.map((r) => r.id);
    // Retention covers the captured page's content too: URL, chain, title
    // and form hosts can carry victim identifiers. Hashes stay (evidence
    // trail without content).
    const upd = await db.prepare(
      `UPDATE page_captures
          SET status = 'expired', desktop_key = NULL, mobile_key = NULL, html_key = NULL,
              final_url = NULL, redirect_chain_json = NULL, page_title = NULL,
              form_action_hosts_json = NULL
        WHERE status IN ('captured', 'blocked') AND id IN (${ids.map(() => "?").join(", ")})`,
    ).bind(...ids).run();
    expired += upd.meta?.changes ?? 0;

    // Kit matches are derived from the evidence that just expired: delete
    // them with it (the kit_* stamp columns stay — they hold no content).
    // Own try/catch so a failure here never stops the sweep.
    try {
      await deleteKitMatchesStmt(db, ids).run();
    } catch (err) {
      console.warn(`[page-capture] sweep kit-match delete failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Every takedown this capture was linked to — the capturing threat's,
    // alias threats', catch-up links — has a takedown_evidence row with the
    // deterministic id 'tde_<capture_id>_<takedown_id>' (PK range per
    // capture). Per capture, in order: (1) clear screenshot_url on exactly
    // those takedowns when it still points at THIS capture (PK lookups, 4
    // binds); (2) tombstone the evidence rows (metadata carried final_url /
    // API paths) and null their links.
    await db.batch(ids.flatMap((cid) => [
      db.prepare(
        `UPDATE takedown_requests SET screenshot_url = NULL
          WHERE id IN (SELECT takedown_id FROM takedown_evidence WHERE id > ? AND id < ?)
            AND screenshot_url IN (?, ?)`,
      ).bind(`tde_${cid}_`, `tde_${cid}\``, screenshotApiPath(cid, "desktop"), screenshotApiPath(cid, "mobile")),
      db.prepare(
        `UPDATE takedown_evidence
            SET storage_key = NULL, storage_url = NULL, metadata_json = '{"expired":true}'
          WHERE id > ? AND id < ?`,
      ).bind(`tde_${cid}_`, `tde_${cid}\``),
    ]));
    if (rows.length < SWEEP_PAGE) break;
  }
  // Dedup aliases are only needed while their capture can still run.
  try {
    await db.prepare(`DELETE FROM page_capture_targets WHERE created_at < ?`)
      .bind(d1Ts(addDays(now, -TARGET_ALIAS_RETENTION_DAYS))).run();
  } catch (err) {
    console.warn(`[page-capture] alias purge failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { expired, objectsDeleted, ran: true };
}

/** Once per UTC day, on the first capture run in hour 0 (hour-only gate —
 *  cron-audit-safe: no minute check; a KV day stamp dedups the other five
 *  hour-0 ticks). KV unavailable → run anyway (the sweep is idempotent). */
export async function maybeDailySweep(
  env: Pick<Env, "DB" | "CACHE"> & { PHISH_CAPTURES?: R2Bucket },
  scheduledTime: Date,
): Promise<SweepResult> {
  if (scheduledTime.getUTCHours() !== 0) return { expired: 0, objectsDeleted: 0, ran: false };
  const stampKey = `${SWEEP_STAMP_PREFIX}${scheduledTime.toISOString().slice(0, 10)}`;
  try {
    if (await env.CACHE.get(stampKey)) return { expired: 0, objectsDeleted: 0, ran: false };
  } catch { /* fall through */ }
  const result = await sweepExpiredCaptures(env.DB, env.PHISH_CAPTURES, scheduledTime);
  try {
    await env.CACHE.put(stampKey, "1", { expirationTtl: 2 * 86_400 });
  } catch { /* best-effort */ }
  return result;
}

// ─── Re-captures (migration 0342) ────────────────────────────────────
//
// An automatic capture that did not show the kit (blocked, parked_or_empty,
// other, failed / unreachable) is retried at +6h, +24h and +72h from the
// threat's FIRST capture (RECAPTURE_OFFSETS_HOURS, lib/page-capture-state.ts):
// kits registered at certificate issuance often go live hours later, and
// cloaked kits sometimes let a later visit through. A dead first capture
// (`unreachable`) gets ONE re-check at +24h instead, and a re-capture that
// finds the target dead ends the chain (DEAD_TARGET_RECHECK_HOURS). Queued
// re-captures get up to RECAPTURE_RESERVED_SLOTS of every claim. The chain stops as soon as
// ANY capture of the threat is live_login (we have the kit) or a DEFINITIVE
// takedown (Cloudflare phishing interstitial / suspension notice —
// endsRecaptureChain). An HTTP 404/410/451 "takedown" does NOT stop it:
// cloaking kits answer scanners with a 404. Manual captures never start a
// chain. The auto-enqueue "never captured" guard and the 7-day target_key
// dedup are untouched: a re-capture is a new row created ONLY by
// promoteDueRecaptures.

const CHAIN_TERMINAL_SQL = chainTerminalSql("o.");

/** SQLite `datetime` text → Date (ISO strings pass through). */
function parseD1Ts(v: string | null | undefined): Date | null {
  if (!v) return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? `${v.replace(" ", "T")}Z` : v);
  return Number.isFinite(t) ? new Date(t) : null;
}

/**
 * Stamp `next_recapture_at` on a finished automatic capture — unless the
 * threat already has a live_login / definitive-takedown capture (checked in
 * the same statement, idx_page_captures_threat_created). 2 binds.
 */
export function scheduleRecaptureStmt(db: D1Database, captureId: string, dueAt: Date): D1PreparedStatement {
  return db.prepare(
    `UPDATE page_captures SET next_recapture_at = ?
      WHERE id = ? AND threat_id IS NOT NULL AND requested_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM page_captures o
                         WHERE o.threat_id = page_captures.threat_id
                           AND ${CHAIN_TERMINAL_SQL})`,
  ).bind(d1Ts(dueAt), captureId);
}

/** Clear every pending re-capture of a threat (a terminal state landed). */
export function stopRecaptureChainStmt(db: D1Database, threatId: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE page_captures SET next_recapture_at = NULL
      WHERE threat_id = ? AND next_recapture_at IS NOT NULL`,
  ).bind(threatId);
}

/**
 * After a capture finished in `state` / `reason` (state null = failed, not a
 * dead target): stop the threat's chain on live_login or a definitive
 * takedown (endsRecaptureChain), else schedule the next re-capture when one
 * is left — an http_<status> takedown keeps the schedule. Returns
 * "scheduled" | "stopped" | "none".
 */
export async function scheduleNextRecapture(
  db: D1Database,
  row: Pick<ClaimedCapture, "id" | "threat_id" | "requested_by" | "queued_at" | "recapture_seq" | "recapture_base_at" | "created_at">,
  state: PageState | null,
  reason: string | null,
  now: Date,
): Promise<"scheduled" | "stopped" | "none"> {
  if (!row.threat_id) return "none";
  if (endsRecaptureChain(state, reason)) {
    await stopRecaptureChainStmt(db, row.threat_id).run();
    return "stopped";
  }
  const baseAt = parseD1Ts(row.recapture_base_at) ?? parseD1Ts(row.created_at) ?? parseD1Ts(row.queued_at) ?? now;
  const due = nextRecaptureAt({ requestedBy: row.requested_by, seq: row.recapture_seq ?? 0, state, reason, baseAt, now });
  if (!due) return "none";
  const res = await scheduleRecaptureStmt(db, row.id, due).run();
  return (res.meta?.changes ?? 0) > 0 ? "scheduled" : "none";
}

/** Due rows, oldest due first, on the partial index (migration 0342). */
export const RECAPTURE_DUE_SQL =
  `SELECT id FROM page_captures INDEXED BY idx_page_captures_recapture_due
    WHERE next_recapture_at IS NOT NULL AND next_recapture_at <= ?
    ORDER BY next_recapture_at
    LIMIT ?`;

/**
 * Turn up to `limit` due re-captures into new `queued` rows. Per due row, one
 * atomic batch:
 *   1. INSERT the re-capture (recapture_of = the due row, seq + 1, the chain's
 *      base time carried over, requested_by NULL) only while the due row is
 *      still marked, the threat has no live_login / definitive-takedown
 *      capture (an http_<status> takedown does not count) and no
 *      OPEN row (the one-open-row-per-threat partial unique index backstops
 *      it — INSERT OR IGNORE);
 *   2. clear the marker — unless an OTHER open row (e.g. a manual capture in
 *      flight) blocked the insert, in which case it stays due and a later run
 *      retries.
 * Concurrent runs: D1 runs each batch as one transaction, so the second run
 * finds the marker gone and inserts nothing. Returns rows queued.
 */
export async function promoteDueRecaptures(
  db: D1Database,
  now: Date = new Date(),
  limit: number = RECAPTURE_PROMOTE_LIMIT,
): Promise<number> {
  const ts = d1Ts(now);
  const due = await db.prepare(RECAPTURE_DUE_SQL).bind(ts, limit).all<{ id: string }>();
  let queued = 0;
  for (const { id } of due.results ?? []) {
    const newId = newCaptureId();
    const [ins] = await db.batch([
      db.prepare(
        `INSERT OR IGNORE INTO page_captures
           (id, threat_id, target_url, target_key, status, attempts, queued_at, created_at,
            recapture_of, recapture_seq, recapture_base_at)
         SELECT ?, p.threat_id, p.target_url, p.target_key, 'queued', 0, ?, ?,
                p.id, IFNULL(p.recapture_seq, 0) + 1, COALESCE(p.recapture_base_at, p.created_at)
           FROM page_captures p
          WHERE p.id = ? AND p.next_recapture_at IS NOT NULL AND p.next_recapture_at <= ?
            AND p.threat_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM page_captures o
                             WHERE o.threat_id = p.threat_id AND ${CHAIN_TERMINAL_SQL})
            AND NOT EXISTS (SELECT 1 FROM page_captures o
                             WHERE o.threat_id = p.threat_id AND o.status IN ('queued', 'capturing'))`,
      ).bind(newId, ts, ts, id, ts),
      db.prepare(
        `UPDATE page_captures SET next_recapture_at = NULL
          WHERE id = ? AND next_recapture_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM page_captures o
                             WHERE o.threat_id = page_captures.threat_id
                               AND o.status IN ('queued', 'capturing') AND o.id <> ?)`,
      ).bind(id, newId),
    ]);
    queued += ins?.meta?.changes ?? 0;
  }
  return queued;
}

/** A kit rule matched: re-classify with that signal and persist an upgrade to
 *  live_login. Returns the (possibly unchanged) state. */
async function upgradeStateOnKitMatch(
  db: D1Database,
  captureId: string,
  stored: StoredCapture,
): Promise<{ state: PageState; reason: string }> {
  const re = classifyCapturePage({ ...stored.stateInput, kitMatched: true });
  if (re.state !== "live_login" || stored.pageState === "live_login") {
    return { state: stored.pageState, reason: stored.pageStateReason };
  }
  await db.prepare(
    `UPDATE page_captures SET page_state = ?, page_state_reason = ? WHERE id = ?`,
  ).bind(re.state, re.reason, captureId).run();
  return re;
}

// ─── The run (AgentModule body) ──────────────────────────────────────

export interface PageCaptureRunStats {
  skipped: string | null;
  claimed: number;
  captured: number;
  blocked: number;
  failed: number;
  requeued: number;
  released: number;
  evidence_linked: number;
  /** Captures the IOK kit rules were evaluated on / matches recorded /
   *  evaluations cut short by the work budget / failures / largest work
   *  units of one evaluation (lib/iok-kit-matches.ts). Context only. */
  kit_evaluated: number;
  kit_matches: number;
  kit_budget_exhausted: number;
  kit_truncated: number;
  kit_errors: number;
  kit_work_max: number;
  /** Due re-captures turned into queued rows / re-capture rows claimed /
   *  re-captures scheduled by this run (migration 0342). */
  recaptures_queued: number;
  recaptures_claimed: number;
  recaptures_scheduled: number;
  /** Impersonation-context reads that failed (the capture was classified
   *  with no targets, i.e. it can only be live through a kit match). */
  impersonation_errors: number;
  /** Finished captures by page_state (failures only when classified). */
  page_states: Partial<Record<PageState, number>>;
  reaped: ReapResult;
  sweep: SweepResult;
  [key: string]: unknown;
}

export interface PageCaptureRunOptions {
  /** Max rows to claim (default CAPTURE_BATCH). Non-cron dispatches pass
   *  CAPTURE_NON_CRON_LIMIT. */
  limit?: number;
  /** Defaults to the puppeteer driver over env.BROWSER. */
  driver?: CaptureDriver;
  /** Cron fire time (hour-gate for the sweep). Defaults to now. */
  scheduledTime?: Date;
  /** Clock for timestamps + the run budget (tests). */
  now?: () => Date;
  /** DoH resolver for the SSRF guard (tests). */
  resolve?: FetchDeps["resolve"];
}

function isRefusal(err: unknown): boolean {
  return err instanceof CaptureRefusedError;
}

/**
 * Phishing-kit rule matching (IOK, lib/iok-kit-matches.ts) over the evidence
 * this capture just stored — the rendered HTML still in memory (the same
 * bytes written to R2, capped), title, final URL, redirect chain. No new
 * fetching. CONTEXT ONLY: matches are written to page_capture_kit_matches
 * and never create alerts or touch triage. Skipped for off-site decoys (the
 * HTML is the decoy's page, not the kit's). Never fails the capture.
 */
async function matchKitRules(
  db: D1Database,
  row: ClaimedCapture,
  raw: RawCapture,
  stored: StoredCapture,
  now: Date,
  stats: PageCaptureRunStats,
): Promise<number> {
  if (stored.antiBotWall === OFFSITE_REDIRECT_WALL) return 0;
  try {
    const { IOK_RULESET } = await import("./iok-ruleset");
    // raw.html is already capped by the driver; the evaluator applies its
    // own cap (IOK_TEXT_MAX, in characters) and reports when it clipped.
    const res = await recordKitMatches(db, row.id, {
      html: raw.html,
      title: stored.title,
      finalUrl: stored.finalUrl,
      targetUrl: row.target_url,
      redirectChain: stored.redirectChain,
      // Only evidence that was actually stored backs an "exact" field.
      network: stored.network ? toIokNetworkInput(stored.network) : null,
    }, IOK_RULESET, now);
    stats.kit_evaluated++;
    stats.kit_matches += res.matched;
    if (res.status === "partial") stats.kit_budget_exhausted++;
    if (res.status === "truncated") stats.kit_truncated++;
    stats.kit_work_max = Math.max(stats.kit_work_max, res.work);
    return res.matched;
  } catch (err) {
    stats.kit_errors++;
    console.warn(`[page-capture] kit matching failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Re-capture bookkeeping after a capture finished; never fails the run. */
async function afterCapture(
  db: D1Database,
  row: ClaimedCapture,
  state: PageState | null,
  reason: string | null,
  now: Date,
  stats: PageCaptureRunStats,
): Promise<void> {
  if (state) stats.page_states[state] = (stats.page_states[state] ?? 0) + 1;
  try {
    if ((await scheduleNextRecapture(db, row, state, reason, now)) === "scheduled") stats.recaptures_scheduled++;
  } catch (err) {
    stats.recapture_errors = (typeof stats.recapture_errors === "number" ? stats.recapture_errors : 0) + 1;
    console.warn(`[page-capture] re-capture scheduling failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runPageCapture(env: Env, opts: PageCaptureRunOptions = {}): Promise<PageCaptureRunStats> {
  const clock = opts.now ?? (() => new Date());
  const startedAt = clock();
  const stats: PageCaptureRunStats = {
    skipped: null, claimed: 0, captured: 0, blocked: 0, failed: 0, requeued: 0,
    released: 0, evidence_linked: 0,
    kit_evaluated: 0, kit_matches: 0, kit_budget_exhausted: 0, kit_truncated: 0, kit_errors: 0, kit_work_max: 0,
    recaptures_queued: 0, recaptures_claimed: 0, recaptures_scheduled: 0, impersonation_errors: 0, page_states: {},
    reaped: { requeued: 0, failed: 0, stale: 0, recaptures_scheduled: 0 },
    sweep: { expired: 0, objectsDeleted: 0, ran: false },
  };

  // Clean no-op when either binding is absent (staging / dev / tests).
  const bucket = env.PHISH_CAPTURES;
  if (!env.BROWSER || !bucket) {
    stats.skipped = !env.BROWSER && !bucket ? "bindings_absent:BROWSER,PHISH_CAPTURES"
      : !env.BROWSER ? "bindings_absent:BROWSER" : "bindings_absent:PHISH_CAPTURES";
    return stats;
  }

  const db = env.DB;

  // Housekeeping failures must never block claims.
  try {
    stats.reaped = await reapStuckCaptures(db, startedAt);
  } catch (err) {
    stats.reap_error = err instanceof Error ? err.message : String(err);
  }
  try {
    stats.sweep = await maybeDailySweep(env, opts.scheduledTime ?? startedAt);
  } catch (err) {
    stats.sweep_error = err instanceof Error ? err.message : String(err);
  }
  // Late links: takedowns drafted after their capture, threats deduped onto
  // an already-captured target. Bounded; never blocks claims.
  try {
    const cu = await catchUpCaptureEvidence(env, startedAt);
    stats.evidence_linked += cu.linked;
    stats.catchup_scanned = cu.scanned;
  } catch (err) {
    stats.catchup_error = err instanceof Error ? err.message : String(err);
  }
  // Due re-captures → queued rows (bounded). The claim below reserves up to
  // RECAPTURE_RESERVED_SLOTS of the batch for them (claimCaptures).
  try {
    stats.recaptures_queued = await promoteDueRecaptures(db, startedAt);
  } catch (err) {
    stats.recapture_promote_error = err instanceof Error ? err.message : String(err);
  }

  const limit = Math.max(1, Math.min(opts.limit ?? CAPTURE_BATCH, CAPTURE_BATCH));
  const claimed = await claimCaptures(db, limit, startedAt);
  stats.claimed = claimed.length;
  stats.recaptures_claimed = claimed.filter((r) => (r.recapture_seq ?? 0) > 0).length;
  if (claimed.length === 0) return stats;

  let driver = opts.driver;
  if (!driver) {
    const { puppeteerCaptureDriver } = await import("./page-capture-browser");
    driver = puppeteerCaptureDriver(env.BROWSER);
  }

  let session: CaptureSession;
  try {
    session = await driver.open();
  } catch (err) {
    await releaseCaptures(db, claimed.map((r) => r.id));
    stats.released = claimed.length;
    throw new Error(`browser session unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }

  const guard = makeNavigationGuard(opts.resolve);
  const store = { DB: db, PHISH_CAPTURES: bucket };
  try {
    for (let i = 0; i < claimed.length; i++) {
      const row = claimed[i]!;
      // Leave room for one more full page inside the run budget.
      if (clock().getTime() - startedAt.getTime() > CAPTURE_RUN_BUDGET_MS - CAPTURE_PAGE_TIMEOUT_MS) {
        const rest = claimed.slice(i).map((r) => r.id);
        await releaseCaptures(db, rest);
        stats.released += rest.length;
        break;
      }
      try {
        const raw = await capturePage(session, row.target_url, guard);
        // A refused hop with nothing rendered is a policy refusal (never
        // retried). A page that rendered before a later hop was refused is
        // still evidence — stored, with the refused hop absent from the chain.
        if (raw.blockedNavigation && !raw.desktopPng && !raw.mobilePng) {
          if (raw.blockedRetryable) throw new Error(`navigation unresolvable: ${raw.blockedNavigation}`);
          throw new CaptureRefusedError(`refused navigation: ${raw.blockedNavigation}`);
        }
        // Impersonation targets for the page-state verdict (one indexed read;
        // a failure means "none known", never a failed capture). Only a page
        // with a visible password field consults them — a kit match alone
        // (upgradeStateOnKitMatch) is live without targets — so the read is
        // skipped otherwise.
        let impersonation: ImpersonationContext | null = null;
        if ((raw.passwordFields ?? 0) > 0) {
          const { loadImpersonationContext } = await import("./page-capture-impersonation");
          const imp = await loadImpersonationContext(db, row.threat_id, row.id);
          if (imp.error) stats.impersonation_errors++;
          impersonation = imp.context;
        }
        const stored = await storeCapture(store, row, raw, clock(), impersonation);
        if (stored.status === "blocked") stats.blocked++;
        else stats.captured++;
        // Kit matching first: a match can upgrade the page to live_login,
        // which decides evidence linking and the re-capture chain below.
        const kitMatched = await matchKitRules(db, row, raw, stored, clock(), stats);
        let state = stored.pageState;
        let reason = stored.pageStateReason;
        if (kitMatched > 0 && state !== "live_login") {
          try {
            ({ state, reason } = await upgradeStateOnKitMatch(db, row.id, stored));
          } catch (err) {
            console.warn(`[page-capture] state upgrade failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        try {
          stats.evidence_linked += await linkCaptureEvidence(db, row.id, row.threat_id, { ...stored, pageState: state, pageStateReason: reason }, clock(), row.target_key);
        } catch (err) {
          console.warn(`[page-capture] evidence link failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        // A LIVE login page naming the brand (live_login / password_field —
        // for a target-only capture the clone beacon's brand) may be a clone-beacon host's latest capture
        // (usually its own target-only capture; sometimes a feed capture a
        // beacon enqueue was deduped to) or an overflow slot's capture: act
        // on that host's alert (lib/clone-beacon-alerts.ts). Nothing at all
        // for other pages; else two seeks on partial indexes (empty for any
        // capture no beacon host / slot points at). Its retry deadline is
        // clipped to what is left of this run's budget. Never throws.
        if (isCloneLoginCapture(state, reason)) {
          try {
            const nowMs = clock().getTime();
            const { onCloneBeaconCaptureFinalized } = await import("./clone-beacon-alerts");
            await onCloneBeaconCaptureFinalized(env, db, row.id, state, reason, {
              now: nowMs,
              deadline: cloneHookDeadline(nowMs, startedAt.getTime()),
              threatId: row.threat_id,
            });
          } catch { /* best effort: the capture is stored */ }
        }
        await afterCapture(db, row, state, reason, clock(), stats);
      } catch (err) {
        if (err instanceof CaptureSupersededError) {
          stats.requeued++;
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const refused = isRefusal(err);
        const fail = await failCapture(db, row, msg, !refused);
        if (fail.status === "queued") stats.requeued++;
        else {
          stats.failed++;
          // A policy refusal (SSRF guard) is never retried, so it never
          // re-captures either; any other final failure may go live later.
          // Skipped when the row was reaped meanwhile (finalize changed 0
          // rows) — the reaper owns its follow-up.
          if (!refused && fail.changed) {
            await afterCapture(db, row, fail.pageState, fail.pageStateReason, clock(), stats);
          }
        }
      }
    }
  } finally {
    try {
      await session.close();
    } catch { /* already gone */ }
  }
  return stats;
}

/** Does a finalized capture count as a clone-beacon LOGIN page (the gate of
 *  every beacon alert driven by a capture, re-exported as clone-beacon-alerts
 *  isCloneLoginEvidence)? live_login / password_field only: a password field
 *  on a page naming the impersonated brand (for a target-only capture, the
 *  beacon's brand — page-capture-impersonation loadImpersonationContext).
 *  A kit match (live_login / kit_match) is NOT enough: IOK rules don't name
 *  the brand a kit targets, so a generic kit on a page that never names the
 *  beacon's brand proves nothing about it. other / login_page (a password
 *  field on a page naming nobody) never counts. Pure. */
export function isCloneLoginCapture(state: string | null | undefined, reason: string | null | undefined): boolean {
  return state === "live_login" && reason === "password_field";
}

/** The clone-beacon finalize hook's retry deadline: 20 s, clipped to the end
 *  of the capture run's budget (CAPTURE_RUN_BUDGET_MS from `runStartMs`). */
export function cloneHookDeadline(nowMs: number, runStartMs: number): number {
  return Math.min(nowMs + 20_000, runStartMs + CAPTURE_RUN_BUDGET_MS);
}

/** Telemetry-only completion event (target_agent NULL — no dispatch). */
export async function emitPageCaptureEvent(
  env: Env,
  runId: string,
  stats: PageCaptureRunStats | null,
  error: string | null = null,
): Promise<void> {
  try {
    await (await telemetryStore(env)).prepare(
      `INSERT INTO agent_events (id, event_type, source_agent, target_agent, payload_json, priority, status)
       VALUES (?, 'pages_captured', 'page_capture', NULL, ?, 3, 'pending')`,
    ).bind(
      crypto.randomUUID(),
      JSON.stringify(stats
        ? {
            run_id: runId,
            skipped: stats.skipped,
            claimed: stats.claimed,
            captured: stats.captured,
            blocked: stats.blocked,
            failed: stats.failed,
            requeued: stats.requeued,
            released: stats.released,
            evidence_linked: stats.evidence_linked,
            kit_evaluated: stats.kit_evaluated,
            kit_matches: stats.kit_matches,
            recaptures_queued: stats.recaptures_queued,
            recaptures_claimed: stats.recaptures_claimed,
            recaptures_scheduled: stats.recaptures_scheduled,
            page_states: stats.page_states,
            reaped: stats.reaped,
            expired: stats.sweep.expired,
            error,
          }
        : { run_id: runId, error }),
    ).run();
  } catch (err) {
    console.warn(`[page-capture] agent_events emit failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── Read model (detail endpoint) ────────────────────────────────────

export interface CaptureRow {
  id: string;
  status: CaptureStatus;
  queued_at: string;
  captured_at: string | null;
  expires_at: string | null;
  final_url: string | null;
  http_status: number | null;
  page_title: string | null;
  redirect_chain_json: string | null;
  form_action_hosts_json: string | null;
  anti_bot_wall: string | null;
  error: string | null;
  desktop_key: string | null;
  mobile_key: string | null;
  html_key: string | null;
  desktop_sha256: string | null;
  mobile_sha256: string | null;
  html_sha256: string | null;
  kit_ruleset_commit: string | null;
  kit_evaluated_at: string | null;
  kit_eval_status: string | null;
  // Migration 0342 — optional so rows built before it (tests, fixtures)
  // still type-check; CAPTURE_DETAIL_SQL always selects them.
  created_at?: string;
  page_state?: PageState | null;
  page_state_reason?: string | null;
  has_password_field?: number | null;
  credential_inputs?: number | null;
  recapture_seq?: number | null;
  next_recapture_at?: string | null;
  /** NULL = a target-only capture (clone-beacon lead): never selected as a
   *  threat's evidence (selectPrimaryCapture / orderCaptureDetail). Optional
   *  for rows built without it. */
  threat_id?: string | null;
}

export interface CaptureView {
  id: string;
  status: CaptureStatus;
  queued_at: string;
  captured_at: string | null;
  expires_at: string | null;
  final_url: string | null;
  http_status: number | null;
  page_title: string | null;
  redirect_chain: string[];
  form_action_hosts: string[];
  anti_bot_wall: string | null;
  error: string | null;
  screenshot_desktop_url: string | null;
  screenshot_mobile_url: string | null;
  html_download_url: string | null;
  sha256: { desktop: string | null; mobile: string | null; html: string | null };
  /** Phishing-kit (IOK) rule matches — staff-only context
   *  (lib/iok-kit-matches.ts, migration 0333). */
  kit_matching: KitMatchingView;
  /** What the capture shows (migration 0342; null = unclassified: captured
   *  before 0342, or a failure that was not a dead target). */
  page_state: PageState | null;
  /** Short machine reason for page_state (e.g. `password_field`,
   *  `cf_phishing_interstitial`, `http_404`). */
  page_state_reason: string | null;
  /** A visible password input was on the page (null = not recorded). */
  has_password_field: boolean | null;
  /** Visible password + email/username-like inputs (null = not recorded). */
  credential_inputs: number | null;
  /** 0 = first capture of the threat, 1..3 = automatic re-capture. */
  recapture_seq: number;
  /** When this capture's follow-up re-capture is due (null = none pending). */
  next_recapture_at: string | null;
}

/**
 * Detail read: the newest CAPTURE_DETAIL_LIMIT captures of a threat —
 * directly (idx_page_captures_threat_created) OR via its page_capture_targets
 * aliases (idx_page_capture_targets_threat → idx_page_captures_target_created),
 * so a threat the 7-day target dedup put onto another threat's capture shows
 * that capture — PLUS the EARLIEST live_login capture with a stored
 * screenshot on each path (same indexes, page_state residual), so the
 * initial fake login screen is never pushed out by later re-captures or a
 * takedown screen. Each branch is bounded before the UNION (which dedups
 * ids); the outer read is PK lookups and returns at most 2 × limit + 2 rows,
 * newest first; orderCaptureDetail puts the primary capture first and cuts
 * to the limit. Binds: (threatId, limit, threatId, limit, threatId, threatId).
 * Aliases are purged after TARGET_ALIAS_RETENTION_DAYS, after which only the
 * direct branches remain.
 */
const LIVE_WITH_SCREENSHOT_SQL = (alias: string): string =>
  `${strongLiveSql(alias)} AND (${alias}desktop_key IS NOT NULL OR ${alias}mobile_key IS NOT NULL)`;
export const CAPTURE_DETAIL_SQL =
  `SELECT id, status, queued_at, captured_at, expires_at, final_url, http_status, page_title,
          redirect_chain_json, form_action_hosts_json, anti_bot_wall, error,
          desktop_key, mobile_key, html_key, desktop_sha256, mobile_sha256, html_sha256,
          kit_ruleset_commit, kit_evaluated_at, kit_eval_status, created_at,
          page_state, page_state_reason, has_password_field, credential_inputs,
          recapture_seq, next_recapture_at, threat_id
     FROM page_captures
    WHERE id IN (
            SELECT id FROM (SELECT id FROM page_captures
                             WHERE threat_id = ?
                             ORDER BY created_at DESC, id DESC LIMIT ?)
             UNION
            SELECT id FROM (SELECT pc.id FROM page_capture_targets pt
                              CROSS JOIN page_captures pc ON pc.target_key = pt.target_key
                             WHERE pt.threat_id = ? AND +pc.threat_id IS NOT NULL
                             ORDER BY pc.created_at DESC, pc.id DESC LIMIT ?)
             UNION
            SELECT id FROM (SELECT id FROM page_captures
                             WHERE threat_id = ? AND ${LIVE_WITH_SCREENSHOT_SQL("")}
                             ORDER BY created_at ASC, id ASC LIMIT 1)
             UNION
            SELECT id FROM (SELECT pc.id FROM page_capture_targets pt
                              CROSS JOIN page_captures pc ON pc.target_key = pt.target_key
                             WHERE pt.threat_id = ? AND +pc.threat_id IS NOT NULL AND ${LIVE_WITH_SCREENSHOT_SQL("pc.")}
                             ORDER BY pc.created_at ASC, pc.id ASC LIMIT 1)
          )
    ORDER BY created_at DESC, id DESC`;

/** Binds for CAPTURE_DETAIL_SQL. */
export function captureDetailBinds(threatId: string, limit: number = CAPTURE_DETAIL_LIMIT): [string, number, string, number, string, string] {
  return [threatId, limit, threatId, limit, threatId, threatId];
}

function hasScreenshot(r: Pick<CaptureRow, "desktop_key" | "mobile_key">): boolean {
  return !!(r.desktop_key || r.mobile_key);
}

/** Newest-first comparator on (created_at, id) — the SQL's own order. */
function newerFirst(a: Pick<CaptureRow, "created_at" | "id">, b: Pick<CaptureRow, "created_at" | "id">): number {
  const ac = a.created_at ?? "";
  const bc = b.created_at ?? "";
  if (ac !== bc) return ac < bc ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * The capture the UI shows as the main evidence: the stored screenshot with
 * the best primaryRank (lib/page-capture-state.ts — the takedown catch-up
 * uses the same rank in SQL, so the detail and the linked takedown
 * screenshot agree):
 *   0 the EARLIEST strong live_login (password field / kit match) — the
 *     initial fake login screen; later visits may get a decoy or a takedown;
 *   1 else the newest usable `captured` page (unclassified pre-0342, other
 *     reasons such as iframe_content);
 *   2 login_page (a real login form that names no impersonation target);
 *   3 identity_field (incl. legacy live_login / identity_field rows);
 *   4 plain other / rendered;
 *   5 redirected_to_official_idp (the vendor's own page; never evidence);
 *   6 the newest screenshot of any other kind (a wall, a lander or the
 *     takedown notice — still better than nothing);
 * else null.
 */
export function selectPrimaryCapture(rows: CaptureRow[]): CaptureRow | null {
  // A target-only capture (threat_id NULL — a clone-beacon lead) is never a
  // threat's evidence, even if a caller's rows include one.
  const shots = rows.filter((r) => hasScreenshot(r) && r.threat_id !== null);
  const rank = (r: CaptureRow): number => primaryRank(r.status, r.page_state, r.page_state_reason);
  return [...shots].sort((a, b) => {
    const d = rank(a) - rank(b);
    if (d !== 0) return d;
    return rank(a) === 0 ? -newerFirst(a, b) : newerFirst(a, b);
  })[0] ?? null;
}

/**
 * Order CAPTURE_DETAIL_SQL's rows for the detail, cut to `limit`: a
 * strong live_login primary first, then the rest newest first (without a live_login
 * capture the list stays newest first). The primary is always in the list —
 * it takes the last slot when it is older than the newest `limit`. Returns
 * the primary's id too.
 */
export function orderCaptureDetail(rows: CaptureRow[], limit: number = CAPTURE_DETAIL_LIMIT): { rows: CaptureRow[]; primaryId: string | null } {
  const max = Math.max(1, limit);
  rows = rows.filter((r) => r.threat_id !== null);
  const primary = selectPrimaryCapture(rows);
  const rest = rows.filter((r) => r !== primary).sort(newerFirst);
  if (!primary) return { rows: rest.slice(0, max), primaryId: null };
  if (isStrongLive(primary.page_state, primary.page_state_reason)) {
    return { rows: [primary, ...rest].slice(0, max), primaryId: primary.id };
  }
  const newest = [primary, ...rest].sort(newerFirst);
  const cut = newest.slice(0, max);
  if (!cut.includes(primary)) cut[max - 1] = primary;
  return { rows: cut, primaryId: primary.id };
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function iso(v: string | null): string | null {
  if (!v) return null;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? `${v.replace(" ", "T")}Z` : v;
}

export function toCaptureView(r: CaptureRow, kitMatches?: KitMatchView[]): CaptureView {
  return {
    id: r.id,
    status: r.status,
    queued_at: iso(r.queued_at) ?? r.queued_at,
    captured_at: iso(r.captured_at),
    expires_at: iso(r.expires_at),
    final_url: r.final_url,
    http_status: r.http_status,
    page_title: r.page_title,
    redirect_chain: parseStringArray(r.redirect_chain_json),
    form_action_hosts: parseStringArray(r.form_action_hosts_json),
    anti_bot_wall: r.anti_bot_wall,
    error: r.error,
    screenshot_desktop_url: r.desktop_key ? screenshotApiPath(r.id, "desktop") : null,
    screenshot_mobile_url: r.mobile_key ? screenshotApiPath(r.id, "mobile") : null,
    html_download_url: r.html_key ? htmlApiPath(r.id) : null,
    sha256: { desktop: r.desktop_sha256, mobile: r.mobile_sha256, html: r.html_sha256 },
    kit_matching: toKitMatchingView(r, kitMatches),
    // Legacy identity-only rows (stored live_login / identity_field before
    // 2026-12-03) read as `other`, like a new identity-only capture.
    page_state: effectivePageState(r.page_state ?? null, r.page_state_reason),
    page_state_reason: r.page_state_reason ?? null,
    has_password_field: r.has_password_field === null || r.has_password_field === undefined ? null : r.has_password_field === 1,
    credential_inputs: r.credential_inputs ?? null,
    recapture_seq: r.recapture_seq ?? 0,
    next_recapture_at: iso(r.next_recapture_at ?? null),
  };
}
