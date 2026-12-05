/**
 * CertStream — real-time Certificate Transparency monitor (Durable Object
 * `CERTSTREAM_MONITOR`, id `certstream-primary`).
 *
 * Tails the public CT logs directly over the C2SP static-ct-api (tiled
 * logs), driven by this DO's 30 s alarm. Each alarm reads every active log's
 * checkpoint, fetches the new full tiles past its cursor (Sunlight "names
 * tiles" where the log serves them, full data tiles otherwise), matches each
 * certificate's names against monitored brand keywords and phishing
 * patterns, and batches the hits into `threats` (`source_feed='certstream'`).
 *
 * History: until 2026-12 this held a WebSocket to certstream.calidog.io. That
 * service froze on 2025-10-31 — the socket still opened, so the DO reported
 * `connected` and wrote `feed_status` healthy every 30 s while processing
 * nothing for 13 months. Health is therefore defined by work done: the
 * monitor is healthy only if it processed CT tiles in the last 5 minutes
 * (CT_HEALTHY_WINDOW_MS), and `feed_status` says degraded/down otherwise.
 *
 * Pure parts: lib/ct-tiles.ts (tile paths, TileLeaf + DER parsing, log list
 * selection, cursor planning) and lib/ct-brand-matcher.ts (matcher).
 */

import type { Env } from '../types';
import { familyStore } from '../lib/db-route';
import { computeSanHash } from '../lib/ssl-cert-identity';
import { isIdpFamilyTag } from '../lib/idp-tagging';
import { enqueueAutoCaptures } from '../lib/page-capture';
import {
  CT_TIER_QUOTAS, allocateCtCaptures, ctCaptureTier, idpRollover, isUncapturableCtHost, tierAllowance, usedFromRecord,
  type CtCaptureTier, type CtTierCounts,
} from '../lib/ct-capture-priority';
import { enqueueIdpDns } from '../lib/dns-queue-priority';
import { cachedValue, seedValue } from '../lib/cached-value';
import { threatId64 } from '../feeds/types';
import {
  CT_TILE_WIDTH,
  FALLBACK_LOG_LIST,
  activeTiledLogs,
  allocateTileBudget,
  checkpointUrl,
  dataTileUrl,
  extractCertFields,
  namesTileUrl,
  parseCheckpointSize,
  parseDataTile,
  parseNamesTile,
  parseTiledLogs,
  planCursor,
  type CtTiledLog,
} from '../lib/ct-tiles';
import { CtBrandMatcher, ctIdpQualifies, ctIdpTag, normalizeOwnDomain, scorePhishingPatterns, type CtBrandRow, type CtCandidate } from '../lib/ct-brand-matcher';
import { MONITORED_BRAND_PREDICATE_SQL } from '../lib/monitored-brands';
import { TRUSTED_BRAND_CANONICAL_SQL, TRUSTED_SAFE_DOMAIN_SQL, TRUSTED_TRANCO_RANK_MAX } from '../lib/safeDomains';
import { bumpBrandThreatCountStmt } from '../db/brands';

/** KV key (cachedValue namespace) for the CertStream brand sets. Versioned:
 *  `.v3` adds the per-brand `trusted` flag (2026-12-02). */
export const CERTSTREAM_BRAND_SETS_CACHE_KEY = 'certstream.brand_sets.v3';
/**
 * 1h. Combined with the DO's own hourly in-memory reload, a brand change
 * can take up to ~2h to reach the matcher (a reload may read a ~1h-old
 * entry). `/reload-brands` reads D1 and re-seeds this key immediately.
 */
export const CERTSTREAM_BRAND_SETS_TTL_S = 3600;

export interface CertStreamBrandSets {
  /** The typosquat scope: tier monitored/customer (MONITORED_BRAND_PREDICATE_SQL). */
  brands: CtBrandRow[];
  /** Trusted official domains never matched (TRUSTED_BRAND_CANONICAL_SQL + trusted safe domains). */
  ownDomains: string[];
}

/**
 * Brand sets for the CT matcher (lib/ct-brand-matcher.ts). Throws on D1
 * error so a failed load is never cached.
 *
 * - Brands: MONITORED_BRAND_PREDICATE_SQL — every monitored brand gets
 *   typosquat coverage (CLAUDE.md §8 owner decision; `monitoring_status`
 *   is vestigial and not filtered on). ~1,900 rows via idx_brands_tier.
 * - Own / trusted domains: trusted canonicals (TRUSTED_BRAND_CANONICAL_SQL)
 *   read through the Tranco-rank index (the `rank <= 20000` arm; ~38K index
 *   rows instead of a ~140K-row catalog scan — a manual/curated-source
 *   brand outside that rank and the monitored tiers is not exempted, which
 *   can only add matches, never hide one), plus trusted safe domains. A
 *   monitored brand's canonical is exempted platform-wide only when trusted
 *   (`trusted`); an untrusted one (e.g. source 'ai_attributed', whose
 *   canonical may be the phishing domain) only stops that brand matching it.
 */
export async function loadCertStreamBrandSets(db: D1Database): Promise<CertStreamBrandSets> {
  const brands = await db.prepare(`
    SELECT b.id, b.name, b.canonical_domain, (${TRUSTED_BRAND_CANONICAL_SQL}) AS trusted
    FROM brands b INDEXED BY idx_brands_tier
    WHERE ${MONITORED_BRAND_PREDICATE_SQL}
  `).all<CtBrandRow>();
  const trusted = await db.prepare(`
    SELECT b.canonical_domain AS d
    FROM brands b INDEXED BY idx_brands_tranco
    WHERE b.tranco_rank <= ${TRUSTED_TRANCO_RANK_MAX}
      AND b.canonical_domain IS NOT NULL
      AND (${TRUSTED_BRAND_CANONICAL_SQL}) = 1
  `).all<{ d: string }>();
  const safe = await db.prepare(`
    SELECT s.domain AS d FROM brand_safe_domains s WHERE (${TRUSTED_SAFE_DOMAIN_SQL}) = 1
  `).all<{ d: string }>();
  const own = new Set<string>();
  for (const r of [...(trusted.results ?? []), ...(safe.results ?? [])]) {
    const n = normalizeOwnDomain(r.d);
    if (n) own.add(n);
  }
  return { brands: brands.results ?? [], ownDomains: [...own] };
}

// ─── Tuning (measured 2026-12-01, see docs/THREAT_FEEDS.md "CertStream") ──
//
// Active logs together grow ~2,500 entries/s (≈ 290 full tiles per 30 s);
// each certificate is logged in 2-3 logs, as precert and often final cert.
// Names tiles are ~6 KB gzip and data tiles ~150 KB, so names-capable logs
// are tailed in full and data-only logs are sampled within a byte budget:
// a data-only log that falls more than CT_MAX_LAG_TILES behind jumps to its
// head and the jump is counted in `skippedEntries` (never silent).

export const CT_ALARM_INTERVAL_MS = 30_000;
/** Names tiles (cheap) fetched per alarm across all logs. */
export const CT_NAMES_TILES_PER_ALARM = 200;
/** Data tiles fetched per alarm for logs without names tiles. */
export const CT_DATA_TILES_PER_ALARM = 48;
/** Data tiles fetched per alarm to fill serial/issuer of names-tile matches. */
export const CT_ENRICH_TILES_PER_ALARM = 16;
/** Max tiles per log per alarm (8,192 entries ≈ 270/s — above the busiest log). */
export const CT_PER_LOG_TILES_PER_ALARM = 32;
/** Max NAMES tiles per log per alarm (~6 KB each): 12,288 entries ≈ 400/s, above the busiest log (~250/s). */
export const CT_PER_LOG_NAMES_TILES_PER_ALARM = 48;
/** Body size caps (bytes): a hostile / broken endpoint can't exhaust DO memory. */
export const CT_MAX_CHECKPOINT_BYTES = 8 * 1024;
export const CT_MAX_NAMES_TILE_BYTES = 64 * 1024;
export const CT_MAX_DATA_TILE_BYTES = 2 * 1024 * 1024;
export const CT_MAX_LOG_LIST_BYTES = 2 * 1024 * 1024;
/** The next alarm is scheduled from the cycle START, but never sooner than this. */
const CT_MIN_ALARM_GAP_MS = 5_000;
/** Save cursors despite a pending backlog after this long (bounded loss on eviction). */
const CT_MAX_UNSAVED_MS = 10 * 60_000;
/** A log further behind than this skips forward to its head. */
export const CT_MAX_LAG_TILES = 96;
export const CT_FETCH_CONCURRENCY = 8;
export const CT_FETCH_TIMEOUT_MS = 10_000;
/** No new fetch starts after this much of an alarm has elapsed. */
export const CT_WORK_BUDGET_MS = 20_000;
/** Healthy = CT tiles processed within this window. */
export const CT_HEALTHY_WINDOW_MS = 5 * 60_000;
export const CT_LOG_LIST_URL = 'https://www.gstatic.com/ct/log_list/v3/log_list.json';
export const CT_LOG_LIST_TTL_MS = 24 * 3600_000;
const CT_LOG_LIST_RETRY_MS = 3600_000;
/** Re-probe a log that answered 404 for names tiles after this long. */
const CT_NAMES_REPROBE_MS = 24 * 3600_000;
/** pendingMatches cap; overflow is dropped and counted (matchesDropped). */
export const CT_MAX_PENDING_MATCHES = 1_000;
/** Rolling sample size of score-only (unwritten) domains exposed in /stats. */
export const CT_SCORE_ONLY_SAMPLE = 20;
/**
 * CertStream-sourced page-capture enqueues per UTC day (DO-storage record
 * `ct:captures` = {day, count, tiers}) — lib/ct-capture-priority.ts: 400/day
 * as per-tier quotas (idp 250 unpaced; tenant 100 / lure 40 / other 10 paced
 * over the UTC day). Protects the shared page_capture queue (8 captures per
 * 10-min tick); threat writes continue past the cap, only the capture
 * enqueue is skipped (`capturesCapped`).
 */
export { CT_CAPTURES_PER_DAY, CT_TIER_QUOTAS } from '../lib/ct-capture-priority';
const CAPTURE_COUNTER_KEY = 'ct:captures';
/** Candidate-key dedupe window: two generations of this many registrable-domain / tenant keys. */
const CT_DEDUPE_GENERATION = 50_000;
/** Generic client name (no operator contact details are sent). */
const CT_USER_AGENT = 'ct-tiles-monitor/1.0';

const STATE_KEY = 'ct:state';
const LOG_LIST_KEY = 'ct:loglist';

interface PendingMatch {
  /** The certificate name that matched. */
  domain: string;
  /** Registrable domain (or `<tenant>.<shared suffix>`): dedupe, threat id, malicious_domain. */
  key: string;
  brandId: string | null;
  sanDomains: string[];
  serialNumber: string;
  issuer: string;
  source: string;
  brandMatch: string | null;
  phishScore: number;
  /** Shared-hosting / SaaS tenant suffix of the name, or null (capture priority). */
  sharedSuffix?: string | null;
}

/** A certificate normalized from either a data-tile or a names-tile entry. */
export interface CtCertRecord {
  names: string[];
  serialHex: string;
  issuer: string;
  notBefore: number;
  notAfter: number;
  source: string;
}

type NamesSupport = 'yes' | 'no' | 'unknown';

interface LogState {
  description: string;
  operator: string;
  /** Next full tile to read; null until the first checkpoint. */
  cursor: number | null;
  treeSize: number;
  names: NamesSupport;
  namesCheckedAt: number;
  lastCheckpointAt: number;
  lastTileAt: number;
  entriesProcessed: number;
  skippedEntries: number;
  malformedEntries: number;
  fetchErrors: number;
  consecutiveErrors: number;
  backoffUntil: number;
  lastError: string | null;
  lastErrorAt: number;
}

interface MonitorState {
  logs: Record<string, LogState>;
  /** Last time any CT tile was processed (persisted: survives eviction). */
  lastProcessedAt: number;
  stopped: boolean;
  /** Threat rows inserted on `writtenDay` (UTC): feed_status.records_ingested_today. */
  writtenDay?: string;
  writtenToday?: number;
}

interface StoredLogList {
  fetchedAt: number;
  attemptedAt: number;
  logs: CtTiledLog[];
}

interface FetchResult {
  ok: boolean;
  status: number;
  error?: string;
  retryAfterMs?: number;
  /** The whole body (read inside the timeout, size-capped). */
  body?: Uint8Array<ArrayBuffer>;
}

const utf8Decoder = new TextDecoder('utf-8');

class Semaphore {
  private waiters: Array<() => void> = [];
  constructor(private free: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.waiters.push(r));
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    }
  }
}

function newLogState(log: CtTiledLog): LogState {
  return {
    description: log.description,
    operator: log.operator,
    cursor: null,
    treeSize: 0,
    names: 'unknown',
    namesCheckedAt: 0,
    lastCheckpointAt: 0,
    lastTileAt: 0,
    entriesProcessed: 0,
    skippedEntries: 0,
    malformedEntries: 0,
    fetchErrors: 0,
    consecutiveErrors: 0,
    backoffUntil: 0,
    lastError: null,
    lastErrorAt: 0,
  };
}

/** SAN-set identity — used to confirm a names-tile entry and its data-tile entry are the same cert. */
function sanSetKey(names: readonly string[]): string {
  const set = new Set<string>();
  for (const n of names) set.add(n.toLowerCase());
  return [...set].sort().join(',');
}

export class CertStreamMonitor {
  private matcher = new CtBrandMatcher([], []);
  private pendingMatches: PendingMatch[] = [];
  private lastBrandReload = 0;
  private state: MonitorState | null = null;
  private logListSource: 'live' | 'stored' | 'fallback' | 'none' = 'none';
  private logListFetchedAt = 0;
  private activeLogs: CtTiledLog[] = [];
  private seenCurrent = new Set<string>();
  private seenPrevious = new Set<string>();
  private lastAlarmAt = 0;
  private lastAlarmMs = 0;
  private lastAlarmError: string | null = null;
  /** Last CT_SCORE_ONLY_SAMPLE score-only domains, for threshold tuning. */
  private scoreOnlySample: Array<{ domain: string; score: number }> = [];
  private lastFlushOkAt = 0;
  private lastFlushErrorAt = 0;
  private lastFlushError: string | null = null;
  private lastSavedAt = 0;
  /** The last feed_status UPDATE matched no row (the row must be seeded; never created here). */
  private feedStatusWriteMissing = false;
  /** Counters since this instance started (`startedAt`). */
  private stats = {
    certsProcessed: 0,
    /** Certificates with no name left to evaluate (every candidate key already seen). */
    duplicates: 0,
    /** Certificates queued for writing (brand match or IdP-family pattern hit). */
    certsMatched: 0,
    /** Pattern-only hits (score ≥ 70, no brand, not IdP-family): counted, not written. */
    scoreOnlyMatches: 0,
    certsWritten: 0,
    /** Flushed matches whose domain already had a certstream threat row. */
    alreadyKnown: 0,
    /** Page captures enqueued / skipped by the daily cap (CT_CAPTURES_PER_DAY). */
    capturesQueued: 0,
    capturesCapped: 0,
    /** Inserted threats never offered to page capture: the host cannot be
     *  rendered (a bare `<account>.workers.dev` apex — ct-capture-priority
     *  isUncapturableCtHost). Not charged to any tier quota. */
    capturesSkippedUncapturable: 0,
    /** The same two counters split by priority tier (lib/ct-capture-priority.ts). */
    capturesQueuedByTier: { idp: 0, tenant: 0, lure: 0, other: 0 } as CtTierCounts,
    capturesCappedByTier: { idp: 0, tenant: 0, lure: 0, other: 0 } as CtTierCounts,
    matchesDropped: 0,
    unenrichedMatches: 0,
    malformedEntries: 0,
    skippedEntries: 0,
    tilesFetched: 0,
    fetchErrors: 0,
    errors: 0,
    startedAt: Date.now(),
  };

  constructor(
    private ctx: DurableObjectState,
    private env: Env
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/start') {
      await this.ensureRunning();
      return Response.json(await this.statusBody());
    }

    if (url.pathname === '/stop') {
      const state = await this.loadState();
      state.stopped = true;
      await this.saveState();
      try { await this.ctx.storage.deleteAlarm(); } catch { /* ignore */ }
      await this.writeFeedStatus();
      return Response.json({ status: 'stopped' });
    }

    if (url.pathname === '/stats') {
      return Response.json(await this.statusBody());
    }

    if (url.pathname === '/reload-brands') {
      // Explicit operator reload reads D1 directly and re-seeds the KV cache.
      await this.loadBrandKeywords({ bypassCache: true });
      return Response.json({
        brandsLoaded: this.matcher.brandCount,
        domainsLoaded: this.matcher.ownCount,
      });
    }

    return Response.json({ error: 'unknown endpoint' }, { status: 404 });
  }

  /** Clear a /stop and make sure the alarm chain is scheduled. Never polls inline. */
  private async ensureRunning() {
    const state = await this.loadState();
    if (state.stopped) {
      state.stopped = false;
      await this.saveState();
    }
    const existingAlarm = await this.ctx.storage.getAlarm();
    if (!existingAlarm) {
      await this.ctx.storage.setAlarm(Date.now() + 1_000);
      console.log('[certstream] Alarm chain (re)started');
    }
    if (this.lastBrandReload === 0) await this.loadBrandKeywords();
  }

  /** Health: processed CT tiles recently — not "an object exists". */
  private health(now = Date.now()): { status: 'running' | 'stale' | 'stopped'; healthy: boolean; reason: string | null } {
    const st = this.state;
    if (st?.stopped) return { status: 'stopped', healthy: false, reason: 'stopped via /stop' };
    const last = st?.lastProcessedAt ?? 0;
    const processing = last > 0 && now - last <= CT_HEALTHY_WINDOW_MS;
    if (processing && this.lastAlarmError) {
      return { status: 'running', healthy: false, reason: `last alarm failed: ${this.lastAlarmError}` };
    }
    if (processing && this.matcher.brandCount === 0) {
      return { status: 'running', healthy: false, reason: 'brand set not loaded' };
    }
    const writesFailing = this.lastFlushErrorAt > this.lastFlushOkAt && now - this.lastFlushErrorAt <= CT_HEALTHY_WINDOW_MS;
    if (last > 0 && now - last <= CT_HEALTHY_WINDOW_MS) {
      if (writesFailing) return { status: 'running', healthy: false, reason: `threat writes failing: ${this.lastFlushError}` };
      return { status: 'running', healthy: true, reason: null };
    }
    const logs = Object.values(st?.logs ?? {});
    const failing = logs.filter((l) => l.consecutiveErrors > 0).length;
    const base = last === 0
      ? 'no CT tiles processed yet'
      : `no CT tiles processed for ${Math.round((now - last) / 60_000)} min`;
    const detail = this.activeLogs.length === 0 && this.logListSource !== 'none'
      ? '; no active CT logs selected'
      : failing > 0 ? `; ${failing}/${logs.length} logs failing` : '';
    return { status: 'stale', healthy: false, reason: base + detail + (this.lastAlarmError ? `; last alarm error: ${this.lastAlarmError}` : '') };
  }

  private async statusBody() {
    const state = await this.loadState();
    const now = Date.now();
    const h = this.health(now);
    return {
      status: h.status,
      healthy: h.healthy,
      reason: h.reason,
      feedStatusWriteMissing: this.feedStatusWriteMissing,
      stats: {
        ...this.stats,
        writtenToday: state.writtenDay === new Date().toISOString().slice(0, 10) ? (state.writtenToday ?? 0) : 0,
        // `connected` keeps its old key for readers but now means
        // "processed certificates within CT_HEALTHY_WINDOW_MS".
        connected: h.healthy,
        lastCertAt: state.lastProcessedAt,
        lastAlarmAt: this.lastAlarmAt,
        lastAlarmMs: this.lastAlarmMs,
        lastFlushOkAt: this.lastFlushOkAt,
        lastFlushErrorAt: this.lastFlushErrorAt,
        lastFlushError: this.lastFlushError,
      },
      logs: Object.entries(state.logs).map(([url, l]) => ({
        url,
        description: l.description,
        operator: l.operator,
        tiles: l.names === 'yes' ? 'names' : l.names === 'no' ? 'data' : 'probing',
        cursorEntry: l.cursor === null ? null : l.cursor * CT_TILE_WIDTH,
        treeSize: l.treeSize,
        lagEntries: l.cursor === null ? null : Math.max(0, l.treeSize - l.cursor * CT_TILE_WIDTH),
        lastTileAt: l.lastTileAt,
        lastCheckpointAt: l.lastCheckpointAt,
        entriesProcessed: l.entriesProcessed,
        skippedEntries: l.skippedEntries,
        malformedEntries: l.malformedEntries,
        fetchErrors: l.fetchErrors,
        consecutiveErrors: l.consecutiveErrors,
        backoffUntil: l.backoffUntil,
        lastError: l.lastError,
        lastErrorAt: l.lastErrorAt,
      })),
      logList: { source: this.logListSource, fetchedAt: this.logListFetchedAt, active: this.activeLogs.length },
      scoreOnlySample: this.scoreOnlySample,
      captureBudget: await this.captureBudgetView(),
      pendingBatch: this.pendingMatches.length,
      brands: this.matcher.brandCount,
      ownDomains: this.matcher.ownCount,
    };
  }

  // ─── State ──────────────────────────────────────────────────────

  private async loadState(): Promise<MonitorState> {
    if (this.state) return this.state;
    let stored: MonitorState | undefined;
    try {
      stored = await this.ctx.storage.get<MonitorState>(STATE_KEY);
    } catch {
      stored = undefined;
    }
    this.state = stored && typeof stored === 'object' && stored.logs
      ? stored
      : { logs: {}, lastProcessedAt: 0, stopped: false };
    return this.state;
  }

  private async saveState() {
    if (!this.state) return;
    try {
      await this.ctx.storage.put(STATE_KEY, this.state);
      this.lastSavedAt = Date.now();
    } catch (err) {
      this.stats.errors++;
      console.error('[certstream] state save failed:', err);
    }
  }

  /** Active logs from the Chrome list (refreshed daily), stored copy, or the fallback. */
  private async loadActiveLogs(now: number): Promise<CtTiledLog[]> {
    let stored: StoredLogList | undefined;
    try {
      stored = await this.ctx.storage.get<StoredLogList>(LOG_LIST_KEY);
    } catch {
      stored = undefined;
    }
    let logs = stored?.logs ?? [];
    this.logListSource = logs.length > 0 ? 'stored' : 'none';
    this.logListFetchedAt = stored?.fetchedAt ?? 0;
    const stale = !stored || now - stored.fetchedAt > CT_LOG_LIST_TTL_MS;
    const mayRetry = !stored || now - (stored.attemptedAt ?? 0) > CT_LOG_LIST_RETRY_MS;
    if (stale && mayRetry) {
      const r = await this.fetchWithTimeout(CT_LOG_LIST_URL, CT_MAX_LOG_LIST_BYTES);
      let fresh: CtTiledLog[] = [];
      if (r.ok && r.body) {
        try {
          fresh = parseTiledLogs(JSON.parse(utf8Decoder.decode(r.body)));
        } catch {
          fresh = [];
        }
      }
      if (fresh.length > 0) {
        logs = fresh;
        this.logListSource = 'live';
        this.logListFetchedAt = now;
        await this.ctx.storage.put(LOG_LIST_KEY, { fetchedAt: now, attemptedAt: now, logs: fresh } satisfies StoredLogList);
      } else {
        console.error(`[certstream] log list fetch failed: ${r.error ?? `HTTP ${r.status}`}`);
        await this.ctx.storage.put(LOG_LIST_KEY, {
          fetchedAt: stored?.fetchedAt ?? 0,
          attemptedAt: now,
          logs: stored?.logs ?? [],
        } satisfies StoredLogList);
      }
    }
    if (logs.length === 0) {
      logs = parseTiledLogs(FALLBACK_LOG_LIST);
      this.logListSource = 'fallback';
    }
    return activeTiledLogs(logs, now);
  }

  // ─── Fetch ──────────────────────────────────────────────────────

  /**
   * GET `url` and read the WHOLE body inside the timeout, capped at
   * `maxBytes` (content-length checked up front, then counted while
   * streaming). Never throws: a timeout or abort mid-body, an oversize body
   * or a network error all come back as `ok: false`.
   */
  private async fetchWithTimeout(url: string, maxBytes: number): Promise<FetchResult> {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': CT_USER_AGENT },
        signal: AbortSignal.timeout(CT_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        const ra = Number(res.headers.get('retry-after'));
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return {
          ok: false,
          status: res.status,
          error: `HTTP ${res.status}`,
          retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
        };
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return { ok: false, status: res.status, error: `body too large (${declared} > ${maxBytes} bytes)` };
      }
      const body = await readCapped(res, maxBytes);
      if (!body) return { ok: false, status: res.status, error: `body too large (> ${maxBytes} bytes)` };
      return { ok: true, status: res.status, body };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
    }
  }

  private recordLogError(log: LogState, r: FetchResult, what: string, now: number) {
    log.fetchErrors++;
    log.consecutiveErrors++;
    log.lastError = `${what}: ${r.error ?? `HTTP ${r.status}`}`;
    log.lastErrorAt = now;
    this.stats.fetchErrors++;
    if (r.status === 429) {
      log.backoffUntil = now + Math.min(Math.max(r.retryAfterMs ?? 60_000, 30_000), 30 * 60_000);
    } else if (log.consecutiveErrors >= 3) {
      log.backoffUntil = now + Math.min(30_000 * 2 ** (log.consecutiveErrors - 3), 30 * 60_000);
    }
  }

  // ─── Polling ────────────────────────────────────────────────────

  /** One bounded pass over every active log. Exposed for tests. */
  async pollOnce(now = Date.now()): Promise<void> {
    const state = await this.loadState();
    const logs = await this.loadActiveLogs(now);
    this.activeLogs = logs;

    // Drop logs that left the active set (expired shards) so stats stay truthful.
    const active = new Set(logs.map((l) => l.url));
    for (const url of Object.keys(state.logs)) if (!active.has(url)) delete state.logs[url];
    for (const l of logs) {
      state.logs[l.url] ??= newLogState(l);
      const ls = state.logs[l.url]!;
      ls.description = l.description;
      ls.operator = l.operator;
      if (ls.names === 'no' && now - ls.namesCheckedAt > CT_NAMES_REPROBE_MS) ls.names = 'unknown';
    }

    const deadline = Date.now() + CT_WORK_BUDGET_MS;
    const sem = new Semaphore(CT_FETCH_CONCURRENCY);
    const ready = logs.filter((l) => state.logs[l.url]!.backoffUntil <= now);

    // 1. Checkpoints. Each task is self-contained (allSettled + its own
    // catch): one log's failure never aborts the pass.
    const sizes = new Map<string, number>();
    await Promise.allSettled(ready.map((l) => sem.run(async () => {
      const ls = state.logs[l.url]!;
      try {
        const r = await this.fetchWithTimeout(checkpointUrl(l.url), CT_MAX_CHECKPOINT_BYTES);
        if (!r.ok || !r.body) return this.recordLogError(ls, r, 'checkpoint', now);
        const size = parseCheckpointSize(utf8Decoder.decode(r.body));
        if (size === null) return this.recordLogError(ls, { ok: false, status: r.status, error: 'unparseable checkpoint' }, 'checkpoint', now);
        ls.treeSize = size;
        ls.lastCheckpointAt = now;
        sizes.set(l.url, size);
      } catch (err) {
        this.recordLogError(ls, { ok: false, status: 0, error: errText(err) }, 'checkpoint', now);
      }
    })));

    // 2. Plan + split the budgets (names tiles and data tiles separately).
    const plans = ready.filter((l) => sizes.has(l.url)).map((l) => {
      const ls = state.logs[l.url]!;
      const perLog = ls.names === 'yes' ? CT_PER_LOG_NAMES_TILES_PER_ALARM : CT_PER_LOG_TILES_PER_ALARM;
      const plan = planCursor(ls.cursor, sizes.get(l.url)!, perLog, CT_MAX_LAG_TILES);
      ls.cursor = plan.startTile;
      if (plan.skippedEntries > 0) {
        ls.skippedEntries += plan.skippedEntries;
        this.stats.skippedEntries += plan.skippedEntries;
      }
      const useNames = ls.names !== 'no';
      // An unprobed log gets one tile until we know whether it serves names.
      const want = ls.names === 'unknown' ? Math.min(plan.count, 1) : plan.count;
      return { log: l, ls, startTile: plan.startTile, want, useNames, grant: 0 };
    });
    const namesPlans = plans.filter((p) => p.useNames);
    const dataPlans = plans.filter((p) => !p.useNames);
    allocateTileBudget(namesPlans.map((p) => p.want), CT_NAMES_TILES_PER_ALARM).forEach((g, i) => { namesPlans[i]!.grant = g; });
    allocateTileBudget(dataPlans.map((p) => p.want), CT_DATA_TILES_PER_ALARM).forEach((g, i) => { dataPlans[i]!.grant = g; });

    // 3. Tiles: sequential within a log (the cursor only advances over a
    // contiguous run of processed tiles), parallel across logs.
    let enrichLeft = CT_ENRICH_TILES_PER_ALARM;
    const takeEnrich = () => (enrichLeft > 0 ? (enrichLeft--, true) : false);
    await Promise.allSettled(plans.map(async (p) => {
      for (let i = 0; i < p.grant; i++) {
        if (Date.now() > deadline) return;
        const tile = p.startTile + i;
        let done: boolean;
        try {
          done = await sem.run(() => (p.ls.names !== 'no'
            ? this.processNamesTile(p.log, p.ls, tile, now, takeEnrich)
            : this.processDataTile(p.log, p.ls, tile, now)));
        } catch (err) {
          this.recordLogError(p.ls, { ok: false, status: 0, error: errText(err) }, `tile ${tile}`, now);
          done = false;
        }
        if (!done) return;
        p.ls.cursor = tile + 1;
        p.ls.lastTileAt = Date.now();
        p.ls.consecutiveErrors = 0;
        state.lastProcessedAt = p.ls.lastTileAt;
      }
    }));

    // Cursors are saved only when no pending match could be lost with them
    // (the alarm flushes first, then saves — see saveStateAfterFlush).
    await this.saveStateAfterFlush();
  }

  /**
   * Persist cursors only when nothing pending would be lost if the DO were
   * evicted right after (matches live in memory). With a backlog or a
   * failing flush the old cursors stay on disk, so an evicted instance
   * re-reads those tiles and re-derives the matches; past
   * CT_MAX_UNSAVED_MS the cursors are saved anyway (bounded re-read).
   */
  private async saveStateAfterFlush() {
    if (this.pendingMatches.length === 0 || Date.now() - this.lastSavedAt > CT_MAX_UNSAVED_MS) {
      await this.saveState();
    }
  }

  /** Fetch + process one data tile. Returns false if it was not processed. */
  private async processDataTile(log: CtTiledLog, ls: LogState, tile: number, now: number): Promise<boolean> {
    const r = await this.fetchWithTimeout(dataTileUrl(log.url, tile), CT_MAX_DATA_TILE_BYTES);
    if (!r.ok || !r.body) {
      this.recordLogError(ls, r, `data tile ${tile}`, now);
      return false;
    }
    const buf = r.body;
    this.stats.tilesFetched++;
    const parsed = parseDataTile(buf);
    let malformed = parsed.malformed;
    for (const e of parsed.entries) {
      const f = extractCertFields(e.tbsDer);
      if (!f) { malformed++; continue; }
      this.handleCert({
        names: f.names,
        serialHex: f.serialHex,
        issuer: f.issuerO || f.issuerCn || 'unknown',
        notBefore: f.notBefore ?? 0,
        notAfter: f.notAfter ?? 0,
        source: log.description,
      });
    }
    ls.entriesProcessed += parsed.entries.length;
    ls.malformedEntries += malformed;
    this.stats.malformedEntries += malformed;
    return true;
  }

  /**
   * Fetch + process one names tile. A 404 marks the log as data-only. Matches
   * are enriched (serial / issuer / validity) from the data
   * tile while the per-alarm enrichment budget lasts; beyond it they are
   * written without those fields and counted in `unenrichedMatches`.
   */
  private async processNamesTile(
    log: CtTiledLog, ls: LogState, tile: number, now: number, takeEnrich: () => boolean,
  ): Promise<boolean> {
    const r = await this.fetchWithTimeout(namesTileUrl(log.url, tile), CT_MAX_NAMES_TILE_BYTES);
    if (r.status === 404 && ls.names === 'unknown') {
      // Probe answer: this log serves no names tiles. A 404 on a log
      // already known to serve them is an ordinary error, below.
      ls.names = 'no';
      ls.namesCheckedAt = now;
      return false;
    }
    if (!r.ok || !r.body) {
      this.recordLogError(ls, r, `names tile ${tile}`, now);
      return false;
    }
    const text = utf8Decoder.decode(r.body);
    if (ls.names === 'unknown') { ls.names = 'yes'; ls.namesCheckedAt = now; }
    this.stats.tilesFetched++;
    const parsed = parseNamesTile(text);
    const malformed = parsed.malformed + Math.max(0, CT_TILE_WIDTH - parsed.entries.length);
    const matched: Array<{ position: number; key: string; m: PendingMatch }> = [];
    for (const e of parsed.entries) {
      if (e.names.length === 0) continue;
      const m = this.handleCert({
        names: e.names, serialHex: '', issuer: '', notBefore: 0, notAfter: 0, source: log.description,
      });
      if (m) matched.push({ position: e.position, key: sanSetKey(e.names), m });
    }
    if (matched.length > 0) {
      let enriched = 0;
      if (takeEnrich()) {
        const dr = await this.fetchWithTimeout(dataTileUrl(log.url, tile), CT_MAX_DATA_TILE_BYTES);
        if (dr.ok && dr.body) {
          this.stats.tilesFetched++;
          const data = parseDataTile(dr.body);
          for (const { position, key, m } of matched) {
            const e = data.entries[position];
            const f = e ? extractCertFields(e.tbsDer) : null;
            if (!e || !f || sanSetKey(f.names) !== key) continue;
            m.serialNumber = f.serialHex;
            m.issuer = f.issuerO || f.issuerCn || 'unknown';
            enriched++;
          }
        }
      }
      this.stats.unenrichedMatches += matched.length - enriched;
    }
    ls.entriesProcessed += parsed.entries.length;
    ls.malformedEntries += malformed;
    this.stats.malformedEntries += malformed;
    return true;
  }

  /**
   * Match one certificate (the former WebSocket `handleMessage` body; rules
   * in lib/ct-brand-matcher.ts). Each name becomes a candidate key
   * (registrable domain / shared-hosting tenant); keys already evaluated in
   * the dedupe window are skipped, so subdomains, SANs, precert + cert and
   * log copies of one domain are evaluated once. Queues at most one match
   * per certificate: a monitored-brand keyword match, or an IdP-family host. Returns the queued match so the
   * caller can fill fields it learns later (names-tile enrichment).
   */
  handleCert(rec: CtCertRecord): PendingMatch | null {
    this.stats.certsProcessed++;
    const domains = rec.names;
    if (domains.length === 0) return null;

    let scoreOnly: { domain: string; score: number } | null = null;
    // Candidates = registrable domain, or the tenant under a shared-hosting
    // suffix (null for trusted domains and hosting suffixes). EVERY fresh
    // key of the cert is marked seen before any is evaluated, so another
    // copy of this cert (precert / final cert / another log) can never match
    // on a different SAN and double-insert.
    const fresh: CtCandidate[] = [];
    for (const domain of domains) {
      const cand = this.matcher.candidate(domain);
      if (!cand) continue;
      if (this.seenCurrent.has(cand.key) || this.seenPrevious.has(cand.key)) continue;
      if (fresh.some((c) => c.key === cand.key)) continue;
      fresh.push(cand);
    }
    for (const cand of fresh) {
      this.seenCurrent.add(cand.key);
      if (this.seenCurrent.size >= CT_DEDUPE_GENERATION) {
        this.seenPrevious = this.seenCurrent;
        this.seenCurrent = new Set();
      }
    }
    for (const cand of fresh) {
      const brand = this.matcher.match(cand);
      // IdP-family, CT-tightened: ctIdpTag (tagThreat minus vpn-only) must say IdP-family AND the
      // label must carry a lure, off the IdP vendors' own platforms
      // (lib/ct-brand-matcher.ts ctIdpQualifies).
      const idp = !brand && isIdpFamilyTag(ctIdpTag(cand, null)) && ctIdpQualifies(cand);
      const phishScore = scorePhishingPatterns(cand.host);

      // Write gate: a brand match or an IdP-family host. Pattern-only hits
      // are counted + sampled, never queued.
      if (!brand && !idp) {
        if (phishScore >= 70) scoreOnly ??= { domain: cand.host, score: phishScore };
        continue; // another SAN on the cert may still qualify
      }

      this.stats.certsMatched++;
      if (this.pendingMatches.length >= CT_MAX_PENDING_MATCHES) {
        this.stats.matchesDropped++;
        return null;
      }
      const m: PendingMatch = {
        domain: cand.host,
        key: cand.key,
        brandId: brand?.brandId ?? null,
        // Raw SAN set for the Lane C hash — keep the array so
        // computeSanHash() derives identically to the crt.sh source.
        sanDomains: domains,
        serialNumber: rec.serialHex,
        issuer: rec.issuer,
        source: rec.source,
        brandMatch: brand?.keyword ?? null,
        phishScore,
        sharedSuffix: cand.sharedSuffix,
      };
      this.pendingMatches.push(m);
      return m; // one match per certificate is enough
    }
    if (fresh.length === 0) this.stats.duplicates++;
    if (scoreOnly) {
      this.stats.scoreOnlyMatches++;
      this.scoreOnlySample.push(scoreOnly);
      if (this.scoreOnlySample.length > CT_SCORE_ONLY_SAMPLE) this.scoreOnlySample.shift();
    }
    return null;
  }

  // Alarm handler — one cycle every ~30 s (scheduled from the cycle start)
  async alarm() {
    const started = Date.now();
    this.lastAlarmAt = started;
    let stopped = false;
    try {
      const state = await this.loadState();
      stopped = state.stopped;
      if (!stopped) {
        try {
          // Reload brand keywords every hour
          if (Date.now() - this.lastBrandReload > 3600_000) {
            await this.loadBrandKeywords();
          }
          await this.pollOnce(started);
          this.lastAlarmError = null;
        } catch (err) {
          this.stats.errors++;
          this.lastAlarmError = errText(err);
          console.error('[certstream] alarm poll failed:', err);
        }
        // Flush whatever was matched — even after a failed poll — THEN save
        // the cursors (only if nothing pending could be lost with them).
        if (this.pendingMatches.length > 0) await this.flushMatches();
        await this.saveStateAfterFlush();
      }
    } catch (err) {
      this.stats.errors++;
      this.lastAlarmError = errText(err);
      console.error('[certstream] alarm failed:', err);
    } finally {
      this.lastAlarmMs = Date.now() - started;
      await this.writeFeedStatus();
      // A stopped monitor is never re-armed here; /start re-arms it.
      if (!stopped) {
        await this.ctx.storage.setAlarm(Math.max(started + CT_ALARM_INTERVAL_MS, Date.now() + CT_MIN_ALARM_GAP_MS));
      }
    }
  }

  /**
   * feed_status for the dashboard (the routed feeds store, Track B1d — one
   * KV read per isolate per minute; a single absolute-value UPDATE, so it
   * needs no carried route). Healthy only when CT tiles were processed
   * recently; otherwise 'degraded' with the reason in last_error (the daily
   * briefing's degraded-feeds list reads exactly that pair).
   */
  private async writeFeedStatus() {
    const now = Date.now();
    const h = this.health(now);
    const health = h.healthy ? 'healthy' : 'degraded';
    const st = this.state;
    const today = new Date(now).toISOString().slice(0, 10);
    // records_ingested_today = threat rows this monitor inserted on the
    // current UTC day (persisted in DO state; resets at UTC midnight).
    const writtenToday = st?.writtenDay === today ? (st.writtenToday ?? 0) : 0;
    try {
      const feedsDb = await familyStore(this.env, 'feeds');
      const res = await feedsDb.prepare(`
        UPDATE feed_status
        SET health_status = ?,
            records_ingested_today = ?,
            last_successful_pull = CASE WHEN ? = 'healthy' THEN datetime('now') ELSE last_successful_pull END,
            last_failure = CASE WHEN ? = 'healthy' THEN last_failure ELSE datetime('now') END,
            last_error = ?
        WHERE feed_name = 'certstream'
      `).bind(
        health,
        writtenToday,
        health,
        health,
        h.healthy ? null : h.reason,
      ).run();
      // The row is seeded by migration (FK to feed_configs) and never
      // created here; a missing row is surfaced, not hidden.
      this.feedStatusWriteMissing = (res.meta?.changes ?? 0) === 0;
    } catch {
      // Non-fatal — the next alarm retries.
    }
  }

  /**
   * Write up to 100 pending matches to `threats` (one D1 batch per alarm).
   *
   * Column set matches PROD's threats table (verified 2026-12-01 via
   * PRAGMA table_info): it has no `title` / `tags` columns and its
   * threat_type CHECK has no 'suspicious_certificate', so the calidog-era
   * INSERT could never have landed a row. `ON CONFLICT(id) DO NOTHING` (not
   * INSERT OR IGNORE) so a CHECK / NOT NULL violation throws and marks the
   * writes failing instead of vanishing. IdP-family hits with no brand are 'phishing'
   * (as the crt.sh `ct_logs` feed files them). The id is deterministic per
   * key (threatId64), so a domain seen again on a later certificate is a
   * no-op instead of a new threat row; only rows actually inserted are
   * counted and fed to page capture / the IdP DNS lane. malicious_domain and
   * the id use the candidate key (registrable domain, or the tenant host on
   * shared hosting); malicious_url keeps the certificate name that matched;
   * target_brand_id is the matched monitored brand.
   */
  private async flushMatches() {
    const matches = this.pendingMatches.splice(0, 100); // batch of 100 max
    if (matches.length === 0) return;

    try {
      const db = this.env.DB;
      // Pre-compute Lane C SAN hashes (async Web Crypto) before building
      // the statement batch, index-aligned with `matches`. Same shared
      // helper the crt.sh source uses so a cert seen via either path
      // hashes identically.
      const sanHashes = await Promise.all(
        matches.map((m) => computeSanHash(m.sanDomains)),
      );
      // IdP-impersonation tagging, CT-local (lib/ct-brand-matcher.ts
      // ctIdpTag: tagThreat, minus "vpn"-only lures). The matched brand
      // keyword doubles as the brand token for weak lures (acme-helpdesk).
      const idpTags = matches.map((m) => ctIdpTag(
        { host: m.domain, key: m.key, sharedSuffix: m.sharedSuffix ?? null },
        m.brandMatch,
      ));
      const threatIds = await Promise.all(matches.map((m) => threatId64('certstream', 'domain', m.key)));
      const stmts = matches.map((m, i) =>
        db.prepare(`
          INSERT INTO threats (
            id, malicious_domain, malicious_url, ioc_value, target_brand_id, threat_type, severity,
            confidence_score, source_feed, first_seen,
            ssl_cert_serial, ssl_cert_issuer, ssl_san_hash,
            technique, impersonated_idp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'certstream', datetime('now'), ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `).bind(
          threatIds[i],
          m.key,
          `https://${m.domain}`,
          m.key,
          m.brandId,
          m.brandMatch ? 'typosquatting' : 'phishing',
          m.brandMatch ? 'high' : (m.phishScore >= 85 ? 'high' : 'medium'),
          Math.min(m.phishScore + (m.brandMatch ? 30 : 0), 100),
          m.serialNumber || null,
          m.issuer || null,
          sanHashes[i] ?? null,
          idpTags[i]?.technique ?? null,
          idpTags[i]?.impersonated_idp ?? null,
        )
      );

      const results = await db.batch(stmts);
      const inserted = matches.map((_, i) => (results[i]?.meta?.changes ?? 0) > 0);
      const insertedCount = inserted.filter(Boolean).length;
      this.stats.certsWritten += insertedCount;
      this.stats.alreadyKnown += matches.length - insertedCount;
      this.lastFlushOkAt = Date.now();
      const st = await this.loadState();
      const today = new Date().toISOString().slice(0, 10);
      st.writtenToday = (st.writtenDay === today ? (st.writtenToday ?? 0) : 0) + insertedCount;
      st.writtenDay = today;
      // brands.threat_count / last_threat_seen move with the link at the
      // write site (as feedRunner.insertThreat does) — only for rows that
      // actually landed. Best-effort: the cube_healer reconciler is the
      // backstop, so a bump failure never fails the flush.
      const bumps = new Map<string, number>();
      matches.forEach((m, i) => { if (inserted[i] && m.brandId) bumps.set(m.brandId, (bumps.get(m.brandId) ?? 0) + 1); });
      if (bumps.size > 0) {
        try {
          await db.batch([...bumps].map(([brandId, n]) => bumpBrandThreatCountStmt(this.env, brandId, n)));
        } catch (err) {
          console.error('[certstream] brand threat_count bump failed:', err);
        }
      }
      // Every inserted CT threat is a page-capture candidate
      // (lib/page-capture.ts), spent from per-tier daily quotas
      // (lib/ct-capture-priority.ts: idp 250 unpaced, tenant 100 / lure 40 /
      // other 10 paced over the UTC day). Best-effort, never throws, never
      // awaits the browser.
      const captureItems = matches.flatMap((m, i) => {
        if (!inserted[i]) return [];
        // A bare `<account>.workers.dev` apex (wildcard cert) never serves a
        // page: the threat is written, no capture is offered or charged.
        if (isUncapturableCtHost(m.domain)) {
          this.stats.capturesSkippedUncapturable++;
          return [];
        }
        const idpFamily = !!idpTags[i] && isIdpFamilyTag(idpTags[i]);
        return [{
          threatId: threatIds[i]!, maliciousDomain: m.key, maliciousUrl: `https://${m.domain}`, idpFamily,
          tier: ctCaptureTier({ host: m.domain, key: m.key, sharedSuffix: m.sharedSuffix ?? null, idpFamily, brandKeyword: m.brandMatch }),
        }];
      });
      if (captureItems.length > 0) {
        const allowed = await this.takeCaptureBudget(captureItems.map((c) => c.tier));
        if (allowed.length > 0) await enqueueAutoCaptures(db, allowed.map((i) => captureItems[i]!));
        this.stats.capturesQueued += allowed.length;
        this.stats.capturesCapped += captureItems.length - allowed.length;
        const taken = new Set(allowed);
        captureItems.forEach((c, i) => {
          if (taken.has(i)) this.stats.capturesQueuedByTier[c.tier]++;
          else this.stats.capturesCappedByTier[c.tier]++;
        });
        // IdP-family names → the DNS priority lane (lib/dns-queue-priority.ts)
        // so they resolve ahead of the backlog without waiting for the
        // 5-min reconciler. No-op without DNS_QUEUE_DB; never throws. Not
        // capped: a DNS lookup is cheap, a browser capture is not.
        const idpItems = captureItems.filter((c) => c.idpFamily);
        if (idpItems.length > 0) {
          await enqueueIdpDns(this.env.DNS_QUEUE_DB, idpItems.map((c) => ({
            malicious_domain: c.maliciousDomain, source_feed: 'certstream',
          })));
        }
      }
    } catch (err) {
      console.error('[certstream] D1 write error:', err);
      // Put matches back for retry, within the pending cap.
      this.pendingMatches.unshift(...matches);
      if (this.pendingMatches.length > CT_MAX_PENDING_MATCHES) {
        this.stats.matchesDropped += this.pendingMatches.length - CT_MAX_PENDING_MATCHES;
        this.pendingMatches.length = CT_MAX_PENDING_MATCHES;
      }
      this.stats.errors++;
      this.lastFlushErrorAt = Date.now();
      this.lastFlushError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Today's per-tier capture spend vs. quota and current paced allowance (/stats). */
  private async captureBudgetView(): Promise<{
    day: string; used: CtTierCounts; quotas: CtTierCounts; allowanceNow: CtTierCounts;
  } | null> {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    try {
      const used = usedFromRecord(await this.ctx.storage.get<unknown>(CAPTURE_COUNTER_KEY), day);
      return {
        day,
        used,
        quotas: { ...CT_TIER_QUOTAS },
        allowanceNow: {
          idp: tierAllowance('idp', now),
          tenant: tierAllowance('tenant', now) + idpRollover(used.idp, now),
          lure: tierAllowance('lure', now),
          other: tierAllowance('other', now),
        },
      };
    } catch {
      return null;
    }
  }

  /**
   * Reserve page captures from today's per-tier quotas (UTC day, DO storage
   * record {day, count, tiers}; a new UTC day starts at zero) for candidates
   * of the given tiers (allocateCtCaptures). Returns the allowed candidate
   * indexes in enqueue order. A storage failure allows none (fail closed:
   * the queue is shared). `count` keeps the day total for older readers.
   */
  private async takeCaptureBudget(tiers: CtCaptureTier[]): Promise<number[]> {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    try {
      const cur = await this.ctx.storage.get<unknown>(CAPTURE_COUNTER_KEY);
      const alloc = allocateCtCaptures(tiers, usedFromRecord(cur, day), now);
      if (alloc.allowed.length > 0) {
        const u = alloc.usedAfter;
        await this.ctx.storage.put(CAPTURE_COUNTER_KEY, { day, count: u.idp + u.tenant + u.lure + u.other, tiers: u });
      }
      return alloc.allowed;
    } catch {
      return [];
    }
  }

  private async loadBrandKeywords(opts: { bypassCache?: boolean } = {}) {
    try {
      // KV-cached (1h): the underlying reads scan the brand catalog
      // (~114K rows, OR across a join) and this runs on every DO wakeup /
      // ensureConnected, not just the hourly reload. cachedValue falls
      // through to D1 on any KV failure and never caches a thrown compute,
      // so a D1 error leaves the previously-loaded sets in place (as before).
      let sets: CertStreamBrandSets;
      if (opts.bypassCache) {
        // Operator reload: read D1, then re-seed KV so the fresh sets
        // survive a DO restart instead of reverting to the old entry.
        sets = await loadCertStreamBrandSets(this.env.DB);
        await seedValue(this.env, CERTSTREAM_BRAND_SETS_CACHE_KEY, sets, CERTSTREAM_BRAND_SETS_TTL_S);
      } else {
        sets = await cachedValue<CertStreamBrandSets>(
          this.env,
          CERTSTREAM_BRAND_SETS_CACHE_KEY,
          CERTSTREAM_BRAND_SETS_TTL_S,
          () => loadCertStreamBrandSets(this.env.DB),
        );
      }
      this.matcher = new CtBrandMatcher(sets.brands, sets.ownDomains);
      this.lastBrandReload = Date.now();

      console.log(`[certstream] Loaded ${this.matcher.brandCount} brands, ${this.matcher.ownCount} own/trusted domains`);
    } catch (err) {
      console.error('[certstream] Failed to load brands:', err);
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** Read a response body, aborting once it exceeds `maxBytes` (returns null). */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}
