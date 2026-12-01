/**
 * Claim-time alert backfill — synthesize the last N days of brand-signal
 * alerts from source tables (threats, lookalike_domains, ct_certificates,
 * social_profiles, app_store_listings, dark_web_mentions, spam_trap_captures)
 * for a brand that was just claimed by an organization.
 *
 * Why this exists: NX2 added a tier gate to createAlert so we don't
 * materialize alert rows for the ~76K passively-tracked brands (D1
 * row growth was unbounded). When a tenant claims a brand, the tier
 * flips to 'customer' but historical signals never produced alert
 * rows — without backfill the tenant's signals page would be empty
 * until the next scanner tick.
 *
 * Idempotency: every insert checks (brand_id, source_type, source_id,
 * alert_type) before INSERTing. Safe to re-run for the same brand any
 * number of times — duplicates are skipped.
 *
 * The helper bypasses the tier gate via `bypassTierGate: true`. This is
 * the only sanctioned bypass in the codebase; do not set the flag elsewhere.
 */

import type { Env } from "../types";
import { createAlert } from "./alerts";
import { store } from "./db-registry";
import type { CreateAlertParams } from "./alerts";
import { clearsLookalikeAlertFloor } from "./lookalike-alert-policy";
import type { PageThreatLevel } from "./page-phishing-scorer";
import { decideAppStoreImpersonationTriage, loadBrandAllowlists, type BrandAllowlist } from "./alert-triage";
import { RANSOMLOOK_ATTRIBUTION, RANSOMLOOK_LICENSE, RANSOMLOOK_SOURCE_NAME } from "./dark-web-ransomware-ingest";

export interface BackfillSummary {
  brand_id: string;
  since_days: number;
  scanned: number;        // total rows considered across all sources
  created: number;        // alerts inserted
  /** Rows whose alert already exists (the dedup read saw it). */
  skipped_duplicate: number;
  /** Rows considered and deliberately not filed by policy: a lookalike
   *  below the alert floor, or an app-store listing of the brand's own
   *  official app / developer. Not duplicates. */
  skipped_policy: number;
  errors: number;
  by_source: Record<string, { scanned: number; created: number; skipped: number; errors: number }>;
  duration_ms: number;
  /** Set when the run did nothing on purpose. `no_org_owner`: no org claiming
   *  the brand has an ACTIVE owner/admin/analyst member to own the alerts yet
   *  — the backfill is re-queued when such an invite is accepted
   *  (`scheduleOrgAlertBackfill`, handlers/auth.ts). */
  skipped_reason?: 'no_org_owner';
  /** True when the run stopped at its budget (`maxCreates` / `deadlineMs`)
   *  with rows left to file; re-running continues (already-filed alerts are
   *  skipped by the dedup read). */
  incomplete?: boolean;
  /** Errors that a later run may not hit (D1 overload, network, timeouts) —
   *  every error that is not a schema / constraint error. A queued brand
   *  with any of these stays queued. Subset of `errors`. */
  transient_errors?: number;
  /** Row keys (`source|source_id|alert_type`) whose createAlert threw this
   *  run — the drain counts them so a row that always fails is skipped. */
  failed_row_keys?: string[];
}

/** Bounds for one backfill run. Unset = unbounded (the admin/manual path). */
export interface BackfillBudget {
  /** Max createAlert attempts this run (each is a handful of D1 statements). */
  maxCreates?: number;
  /** Epoch ms after which no further alert is attempted. */
  deadlineMs?: number;
  /** Row keys (`source|source_id|alert_type`) not to attempt this run. */
  skipRowKeys?: ReadonlySet<string>;
}

/** Per-run mutable state: the budget and the per-source dedup sets. */
interface RunCtl {
  budget: BackfillBudget;
  attempts: number;
  /** `${source_id}|${alert_type}` already present per source_type, primed
   *  per source from that source's own rows (primeDedup). */
  seen: Map<string, Set<string>>;
}

/** Schema / constraint failures repeat on every run; anything else
 *  (overload, network, timeout) may succeed later. */
const PERMANENT_ERROR_RE = /no such (column|table)|syntax error|constraint failed|datatype mismatch|has no column/i;
function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return !PERMANENT_ERROR_RE.test(msg);
}

function noteError(summary: BackfillSummary, source: SourceType, err: unknown): void {
  summary.errors++;
  summary.by_source[source]!.errors++;
  if (isTransientError(err)) summary.transient_errors = (summary.transient_errors ?? 0) + 1;
}

/** D1 caps a statement at 100 binds; one is the source_type. */
const DEDUP_CHUNK = 90;

/**
 * `alerts.source_type` each source files under. Equal to what the LIVE
 * producer writes, so a backfilled alert is indistinguishable from a live
 * one. The dedup read (primeDedup) sees a live alert for the same source row
 * only when the live writer's `sourceId` IS the stored row id. That holds
 * for lookalikes (`row.id`), for CT (the monitor skips certificates it
 * already has, so its sourceId is always the stored id) and for a row the
 * live writer inserted fresh, and for app-store (the upsert's RETURNING id,
 * since 2026-12-01; older app-store alerts carry an orphan UUID), but the
 * social / dark-web writers pass a freshly minted UUID as `sourceId`, and
 * where their upsert kept an EXISTING row that UUID is not the stored id —
 * so live-alert dedup is partial, not guaranteed.
 * The SOURCES names stay the summary / KV row-key labels.
 */
const ALERT_SOURCE_TYPE = {
  threat:            'threat',
  lookalike_scanner: 'lookalike_scanner',  // scanners/lookalike-domains.ts
  ct_certificate:    'ct_certificate',     // scanners/ct-monitor.ts
  social_profile:    'social_monitor',     // scanners/social-monitor.ts, handlers/socialMonitor.ts
  app_store_listing: 'app_store_monitor',  // scanners/app-store-monitor.ts
  dark_web_mention:  'dark_web_monitor',   // scanners/dark-web-monitor.ts, lib/dark-web-ransomware-ingest.ts
  spam_trap:         'spam_trap',
} as const satisfies Record<SourceType, string>;

/**
 * Every source SELECT, exported so test/alert-backfill-source-schema.test.ts
 * can run each against the migration-built schema (a phantom column — five of
 * these once read columns prod never had and failed silently — fails CI).
 * Binds: (brand_id, '-N days').
 */
export const BACKFILL_SOURCE_SQL = {
  // No live per-threat alert writer exists; the indicator is the first
  // non-null of the threat's IOC columns (there is no `indicator` column).
  // HIGH/CRITICAL only (prod stores threats.severity lowercase): a large
  // brand has thousands of medium/low feed hits in 90 days, and a claim-time
  // burst of those would bury the tenant's new signals page.
  // Every ORDER BY ends in `id DESC` so equal timestamps (bulk inserts share
  // a second) cut deterministically at the LIMIT across re-runs.
  threat: `
      SELECT id, threat_type, severity, source_feed,
             COALESCE(malicious_domain, malicious_url, ioc_value, ip_address) AS indicator,
             created_at
        FROM threats
       WHERE target_brand_id = ?
         AND created_at >= datetime('now', ?)
         AND status = 'active'
         AND severity IN ('high', 'critical')
       ORDER BY created_at DESC, id DESC
       LIMIT 200`,
  lookalike_scanner: `
      SELECT id, domain, permutation_type, threat_level, created_at
        FROM lookalike_domains
       WHERE brand_id = ?
         AND registered = 1
         AND created_at >= datetime('now', ?)
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
  // Live (ct-monitor.ts) alerts only certificates it judged suspicious.
  // Windowed on created_at (when we observed it — when the live alert would
  // have fired); not_before is crt.sh ISO text ('…T…'). A cert staff marked
  // 'benign' (PATCH /api/ct/certificates/:id; statuses new / reviewed /
  // benign / malicious, default 'new') is never filed.
  ct_certificate: `
      SELECT id, domain, subject_cn, san_domains, issuer, not_before, not_after, fingerprint, created_at
        FROM ct_certificates
       WHERE brand_id = ?
         AND suspicious = 1
         AND (status IS NULL OR status <> 'benign')
         AND created_at >= datetime('now', ?)
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
  // Live (social-monitor.ts) alerts HIGH/CRITICAL results. Only
  // impersonation/suspicious rows with REAL profile evidence: ~53K rows are
  // unverified handle permutations with no followers / bio / account_created
  // (owner decision 2026-11-30 — do not backfill those).
  social_profile: `
      SELECT id, platform, handle, profile_url, classification, impersonation_score,
             impersonation_signals, severity, created_at
        FROM social_profiles
       WHERE brand_id = ?
         AND classification IN ('impersonation', 'suspicious')
         AND UPPER(severity) IN ('HIGH', 'CRITICAL')
         AND status = 'active'
         AND NOT (followers_count IS NULL AND account_created IS NULL AND (bio IS NULL OR bio = ''))
         AND created_at >= datetime('now', ?)
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
  // Live (app-store-monitor.ts) alerts HIGH/CRITICAL 'impersonation'
  // verdicts only ('suspicious' is stored, never alerted). Also only
  // listings re-checked in the last 14 days (`last_checked` is stored as
  // 'YYYY-MM-DD HH:MM:SS', comparable with datetime()): App Store search
  // stopped refreshing in June 2026, and a months-old listing may be gone,
  // so stale rows are never filed. Matches nothing in prod until the
  // monitor runs again — intended.
  // Listings of the brand's own official_apps are skipped in code.
  app_store_listing: `
      SELECT id, store, app_id, bundle_id, app_name, developer_name, developer_id, app_url,
             classification, classification_reason, impersonation_score, impersonation_signals,
             severity, first_seen
        FROM app_store_listings
       WHERE brand_id = ?
         AND classification = 'impersonation'
         AND UPPER(severity) IN ('HIGH', 'CRITICAL')
         AND status = 'active'
         AND last_checked >= datetime('now', '-14 days')
         AND first_seen >= datetime('now', ?)
       ORDER BY first_seen DESC, id DESC
       LIMIT 50`,
  // Live (dark-web-monitor.ts, dark-web-ransomware-ingest.ts) alerts only
  // HIGH/CRITICAL mentions classified 'confirmed'.
  dark_web_mention: `
      SELECT id, source, source_url, source_channel, source_author, posted_at,
             content_snippet, matched_terms, match_type, classification_reason, severity, first_seen
        FROM dark_web_mentions
       WHERE brand_id = ?
         AND classification = 'confirmed'
         AND UPPER(severity) IN ('HIGH', 'CRITICAL')
         AND status = 'active'
         AND first_seen >= datetime('now', ?)
       ORDER BY first_seen DESC, id DESC
       LIMIT 50`,
  spam_trap: `
      SELECT id, from_address, spoofed_domain, severity, captured_at
        FROM spam_trap_captures
       WHERE spoofed_brand_id = ?
         AND captured_at >= datetime('now', ?)
       ORDER BY captured_at DESC, id DESC
       LIMIT 100`,
} as const satisfies Record<SourceType, string>;

const SOURCES = [
  'threat',                  // threats table
  'lookalike_scanner',       // lookalike_domains table
  'ct_certificate',          // ct_certificates table
  'social_profile',          // social_profiles table (classification != 'official'/'legitimate')
  'app_store_listing',       // app_store_listings table
  'dark_web_mention',        // dark_web_mentions table
  'spam_trap',               // spam_trap_captures table
] as const;

type SourceType = typeof SOURCES[number];

// ─── Pending queue (KV) ────────────────────────────────────────────
//
// A full backfill can be ~700 source rows × (dedup + createAlert's 3-5
// statements) — far past one invocation's D1 statement budget and the
// post-response waitUntil window, so it is never run inline any more. Claim
// paths (org create, assign brand, lead conversion) and invite acceptance
// enqueue the brand; Navigator drains ONE brand per tick under a small
// budget (`drainAlertBackfillQueue`, cron/navigator.ts) and keeps the key
// until a run finishes. No migration: one KV key per pending brand.

export const ALERT_BACKFILL_PENDING_PREFIX = 'alert_backfill:pending:';
/** A pending brand that never finishes is dropped after this long. */
const PENDING_TTL_S = 7 * 24 * 3600;
/** …or after this many drain runs that made NO progress (created nothing). */
export const ALERT_BACKFILL_MAX_ATTEMPTS = 200;
/** createAlert attempts per Navigator tick (~5 D1 statements each). */
export const ALERT_BACKFILL_DRAIN_MAX_CREATES = 40;
/** Wall-clock cap for one drain run, inside Navigator's own soft cap. */
export const ALERT_BACKFILL_DRAIN_MAX_MS = 10_000;
/** A row whose createAlert threw this many times is skipped for the entry. */
export const ALERT_BACKFILL_ROW_MAX_FAILURES = 3;
/** Bound on tracked failing rows per entry (KV value size). */
const MAX_TRACKED_FAILED_ROWS = 300;
/** Pending keys looked at per tick; the least recently tried one is run. */
const DRAIN_LIST_LIMIT = 100;

interface PendingEntry {
  reason: string;
  enqueued_at: string;
  /** Drain runs that made no progress. */
  attempts: number;
  /** Per-enqueue id: the drain deletes / rewrites only the entry it read. */
  nonce?: string;
  /** Row key → createAlert failures so far. */
  failed?: Record<string, number>;
}

/** KV list metadata: lets the drain pick the least recently tried brand
 *  without a get per key. */
interface PendingMeta {
  last_tried_at: number;
}

async function putPending(env: Env, key: string, entry: PendingEntry, lastTriedAt: number): Promise<void> {
  const metadata: PendingMeta = { last_tried_at: lastTriedAt };
  await env.CACHE.put(key, JSON.stringify(entry), { expirationTtl: PENDING_TTL_S, metadata });
}

function parseEntry(raw: string | null): PendingEntry | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PendingEntry>;
    return {
      reason: typeof v.reason === 'string' ? v.reason : 'unknown',
      enqueued_at: typeof v.enqueued_at === 'string' ? v.enqueued_at : '',
      attempts: Number(v.attempts) || 0,
      nonce: typeof v.nonce === 'string' ? v.nonce : undefined,
      failed: v.failed && typeof v.failed === 'object' ? v.failed : {},
    };
  } catch {
    return null;
  }
}

/** Queue `brandId` for a backfill (replacing any pending entry, which resets
 *  its counters). Best-effort: never throws. */
export async function enqueueBrandAlertBackfill(env: Env, brandId: string, reason: string): Promise<boolean> {
  try {
    const entry: PendingEntry = {
      reason, enqueued_at: new Date().toISOString(), attempts: 0, nonce: crypto.randomUUID(), failed: {},
    };
    // last_tried_at 0: a fresh entry is picked before ones already tried.
    await putPending(env, ALERT_BACKFILL_PENDING_PREFIX + brandId, entry, 0);
    return true;
  } catch (err) {
    console.error(`[alert-backfill] enqueue ${reason}: brand=${brandId} failed:`, err);
    return false;
  }
}

/**
 * Claim-time hook (org create / assign brand / lead conversion): queue the
 * brand for Navigator. Deferred via waitUntil when a ctx is given, else
 * awaited (one KV write). Never throws.
 */
export async function scheduleBrandAlertBackfill(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  brandId: string,
  reason: string,
): Promise<void> {
  const p = enqueueBrandAlertBackfill(env, brandId, reason).then(() => undefined);
  if (ctx) ctx.waitUntil(p);
  else await p;
}

/**
 * Queue every brand of `orgId` (invite acceptance: the org just gained its
 * first member able to own alerts, so the claim-time runs that returned
 * `no_org_owner` must happen now). One D1 read + one KV write per brand,
 * deferred via waitUntil when a ctx is given. Never throws.
 */
export async function scheduleOrgAlertBackfill(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  orgId: number | string,
  reason: string,
): Promise<void> {
  const p = (async () => {
    try {
      const { results } = await store(env, 'core').prepare(
        `SELECT brand_id FROM org_brands WHERE org_id = ?`,
      ).bind(orgId).all<{ brand_id: string }>();
      for (const { brand_id } of results ?? []) {
        await enqueueBrandAlertBackfill(env, brand_id, reason);
      }
    } catch (err) {
      console.error(`[alert-backfill] ${reason}: org=${orgId} brand list failed:`, err);
    }
  })();
  if (ctx) ctx.waitUntil(p);
  else await p;
}

export interface AlertBackfillDrainResult {
  /** Brand processed this tick, or null when the queue was empty. */
  brand_id: string | null;
  created: number;
  errors: number;
  /** Errors a later run may not hit — the entry is kept for them. */
  transient_errors: number;
  incomplete: boolean;
  /** Key removed: finished, no owner yet, or no progress for too long. */
  removed: boolean;
  /** Entry left alone: a newer enqueue replaced it while this run went. */
  superseded?: boolean;
  /** Set when the drain itself failed (KV / D1). */
  error?: string;
}

/**
 * Navigator stage: run ONE pending brand under a small budget — the least
 * recently tried of up to DRAIN_LIST_LIMIT keys (KV list metadata), so one
 * stuck brand never blocks the rest. The entry is removed when the run
 * finished with no transient error, or the org has no owner yet (invite
 * acceptance re-queues), or ALERT_BACKFILL_MAX_ATTEMPTS runs in a row made
 * no progress. Otherwise it is kept with its last-tried time; rows whose
 * createAlert keeps throwing are skipped after ALERT_BACKFILL_ROW_MAX_FAILURES.
 * Every write is conditional on the entry's nonce (re-read first) so a
 * concurrent re-enqueue is never clobbered. Never throws.
 */
export async function drainAlertBackfillQueue(
  env: Env,
  opts: { softCapMs: number; now?: () => number },
): Promise<AlertBackfillDrainResult> {
  const now = opts.now ?? Date.now;
  const out: AlertBackfillDrainResult = {
    brand_id: null, created: 0, errors: 0, transient_errors: 0, incomplete: false, removed: false,
  };
  try {
    const listed = await env.CACHE.list<PendingMeta>({ prefix: ALERT_BACKFILL_PENDING_PREFIX, limit: DRAIN_LIST_LIMIT });
    let pick: { name: string; at: number } | null = null;
    for (const k of listed.keys) {
      const at = Number(k.metadata?.last_tried_at) || 0;
      if (!pick || at < pick.at) pick = { name: k.name, at };
    }
    if (!pick) return out;
    const key = pick.name;
    const brandId = key.slice(ALERT_BACKFILL_PENDING_PREFIX.length);
    out.brand_id = brandId;

    const entry: PendingEntry = parseEntry(await env.CACHE.get(key))
      ?? { reason: 'unknown', enqueued_at: '', attempts: 0, failed: {} };
    const failed = { ...(entry.failed ?? {}) };
    const skipRowKeys = new Set(
      Object.entries(failed).filter(([, n]) => n >= ALERT_BACKFILL_ROW_MAX_FAILURES).map(([k]) => k),
    );

    const runMs = Math.max(0, Math.min(opts.softCapMs, ALERT_BACKFILL_DRAIN_MAX_MS));
    const summary = await backfillAlertsForBrand(env, brandId, 90, {
      maxCreates: ALERT_BACKFILL_DRAIN_MAX_CREATES,
      deadlineMs: now() + runMs,
      skipRowKeys,
    });
    out.created = summary.created;
    out.errors = summary.errors;
    out.transient_errors = summary.transient_errors ?? 0;
    out.incomplete = summary.incomplete === true;

    // Conditional on the entry we read: a re-enqueue since then wins.
    // (Gone = deleted meanwhile: never resurrect it.)
    const current = parseEntry(await env.CACHE.get(key));
    if (!current || current.nonce !== entry.nonce) {
      out.superseded = true;
      return out;
    }

    const attempts = out.created > 0 ? 0 : entry.attempts + 1;
    const finished = !out.incomplete && out.transient_errors === 0;
    if (finished || summary.skipped_reason === 'no_org_owner' || attempts >= ALERT_BACKFILL_MAX_ATTEMPTS) {
      if (!finished && summary.skipped_reason !== 'no_org_owner') {
        console.warn(`[alert-backfill] drain: brand=${brandId} dropped after ${attempts} runs without progress`);
      }
      await env.CACHE.delete(key);
      out.removed = true;
    } else {
      for (const k of summary.failed_row_keys ?? []) {
        if (k in failed || Object.keys(failed).length < MAX_TRACKED_FAILED_ROWS) failed[k] = (failed[k] ?? 0) + 1;
      }
      await putPending(env, key, { ...entry, attempts, failed }, now());
    }
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
    console.error('[alert-backfill] drain failed:', out.error);
  }
  return out;
}

function emptyBucket() {
  return { scanned: 0, created: 0, skipped: 0, errors: 0 };
}

export async function backfillAlertsForBrand(
  env: Env,
  brandId: string,
  sinceDays: number = 90,
  budget: BackfillBudget = {},
): Promise<BackfillSummary> {
  const ctl: RunCtl = { budget, attempts: 0, seen: new Map() };
  const start = Date.now();
  const summary: BackfillSummary = {
    brand_id: brandId,
    since_days: sinceDays,
    scanned: 0,
    created: 0,
    skipped_duplicate: 0,
    skipped_policy: 0,
    errors: 0,
    by_source: Object.fromEntries(SOURCES.map(s => [s, emptyBucket()])) as BackfillSummary['by_source'],
    duration_ms: 0,
  };

  const sinceWindow = `-${sinceDays} days`;

  // Resolve a userId for the alert ownership. Alerts have a user_id NOT NULL
  // column — we use the first staff member of any org claiming this brand.
  // Falls back to the platform's owner user. Without a sensible userId the
  // alerts page filter (WHERE user_id = ?) would hide the backfill output.
  const owner = await env.DB.prepare(`
    SELECT om.user_id
      FROM org_brands ob
      JOIN org_members om ON om.org_id = ob.org_id
     WHERE ob.brand_id = ?
       AND om.role IN ('owner', 'admin', 'analyst')
       AND om.status = 'active'
     ORDER BY om.role = 'owner' DESC, om.role = 'admin' DESC, om.created_at ASC
     LIMIT 1
  `).bind(brandId).first<{ user_id: string }>();
  if (!owner?.user_id) {
    // No org owner resolvable; nothing to backfill to. Normal for an org
    // staff created before its customer admin accepted the invite — invite
    // acceptance re-runs the backfill (scheduleOrgAlertBackfill).
    summary.skipped_reason = 'no_org_owner';
    summary.duration_ms = Date.now() - start;
    console.warn(`[alert-backfill] skipped brand=${brandId}: no owner/admin/analyst org member yet`);
    return summary;
  }
  const userId = owner.user_id;

  // Brand name + official apps, read once (lazily, so a failure is charged
  // to the source that needed it): live titles/summaries name the brand.
  let brandP: Promise<BrandAllowlist> | null = null;
  const brandInfo = (): Promise<BrandAllowlist> => (brandP ??= loadBrandAllowlists(env.DB, [brandId])
    .then((m) => m.get(brandId) ?? { name: null, official_handles: null, official_apps: null }));

  // ─── threats → threat_feed_match / phishing_detected ─────────────────
  await runSource(ctl, summary, 'threat', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.threat).bind(brandId, sinceWindow).all<{
      id: string; threat_type: string; severity: string;
      source_feed: string; indicator: string | null; created_at: string;
    }>();
    summary.by_source.threat!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'threat', rows.results.map((r) => String(r.id)));
    for (const r of rows.results) {
      const indicator = r.indicator ?? 'unknown indicator';
      const alertType = r.threat_type === 'phishing' ? 'phishing_detected' : 'threat_feed_match';
      await insertOnce(env, userId, {
        brandId,
        alertType,
        severity: normalizeSeverity(r.severity),
        title: `${alertType === 'phishing_detected' ? 'Phishing' : 'Threat feed match'}: ${indicator}`,
        summary: `${r.source_feed} reported ${r.threat_type} indicator ${indicator}`,
        sourceType: ALERT_SOURCE_TYPE.threat,
        sourceId: r.id,
        details: { feed: r.source_feed, threat_type: r.threat_type, indicator: r.indicator, observed_at: r.created_at },
      }, summary, 'threat', ctl);
    }
  });

  // ─── lookalike_domains → lookalike_domain_active ─────────────────────
  //
  // THE THIRD PRODUCER of this alert type, and until now the only one
  // that did not go through `lib/lookalike-alert-policy.ts`. It filed at
  // a hardcoded `medium` with no `registered` filter, so claiming a
  // brand the widened seeder had touched could file up to 100 MEDIUM
  // alerts — for domains that were not even registered — straight past
  // the HIGH floor both scanner paths respect, and with
  // `bypassTierGate: true` so `createAlert`'s own gate could not stop
  // them either. The policy module's docstring claimed "ONE definition,
  // imported by BOTH producers"; this is the import that makes it true.
  //
  // WHAT SEVERITY DOES A BACKFILLED ROW DESERVE? Not a fresh judgement,
  // and not a constant. `lookalike_domains.threat_level` is the level
  // the scanner ALREADY composited for this row — Haiku's read plus the
  // mail+web and BIMI boosts, plus any monotonic page escalation
  // `applyEscalation` wrote later. Reusing it makes the backfill file
  // exactly what the live producers would have filed, which is the whole
  // premise of claim-time backfill: these alerts are missing only
  // because the NX2 tier gate declined them while the brand was
  // `tracked`. Composing a NEW severity here would be a second opinion
  // nobody asked for, and a constant is how the floor got bypassed.
  //
  // NO EXEMPTION from the floor. The floor's argument is queue
  // arithmetic (see its docstring), and a claim-time burst of up to 100
  // rows into a tenant's brand-new signals page is the single worst
  // place to spend it: the backfill lands in one batch, the alerts can
  // never be auto-cleared, and a MEDIUM lookalike is precisely the
  // finding the floor decided does not earn permanent manual work. Rows
  // below the floor still arrive on the tenant's domains surface with
  // their persisted verdict — the data is the deliverable, the alert is
  // the notification.
  await runSource(ctl, summary, 'lookalike_scanner', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.lookalike_scanner).bind(brandId, sinceWindow).all<{
      id: string; domain: string; permutation_type: string | null;
      threat_level: string | null; created_at: string;
    }>();
    summary.by_source.lookalike_scanner!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'lookalike_scanner', rows.results.map((r) => String(r.id)));
    for (const r of rows.results) {
      const level = normalizeThreatLevel(r.threat_level);
      if (!clearsLookalikeAlertFloor(level)) {
        // Withheld, not dropped: the row keeps its verdict and stays
        // reachable by the page-analysis producer, which can raise the
        // alert later if the page turns out to be phishing. Counted in
        // the source's `skipped` bucket ("considered, no row written") and
        // in `skipped_policy`, not `skipped_duplicate`.
        summary.skipped_policy++;
        summary.by_source.lookalike_scanner!.skipped++;
        continue;
      }
      await insertOnce(env, userId, {
        brandId,
        alertType: 'lookalike_domain_active',
        severity: normalizeSeverity(level),
        title: `Lookalike domain registered: ${r.domain}`,
        summary: `Lookalike ${r.permutation_type ?? 'variant'} of your brand domain detected.`,
        sourceType: ALERT_SOURCE_TYPE.lookalike_scanner,
        sourceId: r.id,
        details: {
          lookalike_domain: r.domain,
          permutation_type: r.permutation_type,
          threat_level: level,
          observed_at: r.created_at,
          // Distinguishes this producer from the other two inside the
          // same alert type, the same way the page pass marks its own.
          discovered_by: 'claim_backfill',
        },
      }, summary, 'lookalike_scanner', ctl);
    }
  });

  // ─── ct_certificates → ct_certificate_issued ─────────────────────────
  // Mirrors scanners/ct-monitor.ts (suspicious certs only, HIGH).
  await runSource(ctl, summary, 'ct_certificate', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.ct_certificate).bind(brandId, sinceWindow).all<{
      id: string; domain: string | null; subject_cn: string | null; san_domains: string | null;
      issuer: string | null; not_before: string | null; not_after: string | null;
      fingerprint: string | null; created_at: string;
    }>();
    summary.by_source.ct_certificate!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'ct_certificate', rows.results.map((r) => String(r.id)));
    // ct-monitor's official domain is the brand's canonical domain.
    const officialDomain = rows.results.length > 0
      ? (await env.DB.prepare(`SELECT canonical_domain FROM brands WHERE id = ?`)
          .bind(brandId).first<{ canonical_domain: string | null }>())?.canonical_domain ?? null
      : null;
    for (const r of rows.results) {
      const commonName = r.subject_cn ?? r.domain ?? '';
      await insertOnce(env, userId, {
        brandId,
        alertType: 'ct_certificate_issued',
        severity: 'high',
        title: `Suspicious certificate issued for: ${commonName}`,
        summary: `A certificate was issued for "${commonName}" by ${r.issuer ?? 'unknown CA'}. ` +
          `This domain does not match your official domain (${officialDomain ?? 'unknown'}) and may indicate ` +
          `phishing or brand impersonation.`,
        sourceType: ALERT_SOURCE_TYPE.ct_certificate,
        sourceId: r.id,
        details: {
          domain: commonName,
          san_domains: parseJsonArray(r.san_domains),
          issuer: r.issuer,
          not_before: r.not_before,
          not_after: r.not_after,
          fingerprint: r.fingerprint,
          official_domain: officialDomain,
          discovered_by: 'claim_backfill',
        },
      }, summary, 'ct_certificate', ctl, async (alertId) => {
        // Same back-link the live writer stamps (ct-monitor.ts); never
        // overwrites a link a live alert already set.
        await store(env, 'core').prepare(
          'UPDATE ct_certificates SET alert_id = ? WHERE id = ? AND alert_id IS NULL',
        ).bind(alertId, r.id).run();
      });
    }
  });

  // ─── social_profiles (impersonation/suspicious) → social_impersonation ──
  // Mirrors scanners/social-monitor.ts (HIGH/CRITICAL); createAlert's social
  // triage reads details.platform / handle / score exactly as for live ones.
  await runSource(ctl, summary, 'social_profile', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.social_profile).bind(brandId, sinceWindow).all<{
      id: string; platform: string; handle: string; profile_url: string | null;
      classification: string; impersonation_score: number | null;
      impersonation_signals: string | null; severity: string; created_at: string;
    }>();
    summary.by_source.social_profile!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'social_profile', rows.results.map((r) => String(r.id)));
    const brandName = rows.results.length > 0 ? (await brandInfo()).name ?? brandId : brandId;
    for (const r of rows.results) {
      const severity = normalizeSeverity(r.severity);
      const score = r.impersonation_score ?? 0;
      await insertOnce(env, userId, {
        brandId,
        alertType: 'social_impersonation',
        severity,
        title: `${severity === 'critical' ? 'Likely' : 'Possible'} impersonation on ${r.platform}: @${r.handle}`,
        summary: `A ${r.platform} account "${r.handle}" was detected that may be impersonating ${brandName}. Impersonation score: ${(score * 100).toFixed(0)}%.`,
        sourceType: ALERT_SOURCE_TYPE.social_profile,
        sourceId: r.id,
        details: {
          platform: r.platform,
          handle: r.handle,
          url: r.profile_url,
          score: r.impersonation_score,
          signals: parseJsonArray(r.impersonation_signals),
          classification: r.classification,
          discovered_by: 'claim_backfill',
        },
      }, summary, 'social_profile', ctl);
    }
  });

  // ─── app_store_listings → app_store_impersonation ────────────────────
  // Mirrors scanners/app-store-monitor.ts (HIGH/CRITICAL verdicts).
  await runSource(ctl, summary, 'app_store_listing', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.app_store_listing).bind(brandId, sinceWindow).all<{
      id: string; store: string; app_id: string | null; bundle_id: string | null; app_name: string;
      developer_name: string | null; developer_id: string | null; app_url: string | null;
      classification: string; classification_reason: string | null;
      impersonation_score: number | null; impersonation_signals: string | null;
      severity: string; first_seen: string;
    }>();
    summary.by_source.app_store_listing!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'app_store_listing', rows.results.map((r) => String(r.id)));
    const allow = rows.results.length > 0 ? await brandInfo() : null;
    const brandName = allow?.name ?? brandId;
    for (const r of rows.results) {
      const severity = normalizeSeverity(r.severity);
      const details = {
        store: r.store,
        app_id: r.app_id,
        bundle_id: r.bundle_id,
        app_name: r.app_name,
        developer_name: r.developer_name,
        developer_id: r.developer_id,
        app_url: r.app_url,
        impersonation_score: r.impersonation_score,
        signals: parseJsonArray(r.impersonation_signals),
        reason: r.classification_reason,
        discovered_by: 'claim_backfill',
      };
      // The brand's own official app (or its own developer): never filed.
      // Threshold 0 turns off the low-score rule, so a 'dismiss' here can
      // only be an official-app / brand-developer match. Low scores still go
      // through createAlert's triage, exactly as live alerts do.
      if (allow && decideAppStoreImpersonationTriage({
        ...details,
        app_id: r.app_id ?? undefined, bundle_id: r.bundle_id ?? undefined,
        developer_name: r.developer_name ?? undefined, developer_id: r.developer_id ?? undefined,
        impersonation_score: r.impersonation_score ?? undefined,
        app_url: r.app_url ?? undefined,
      }, allow, 0).action === 'dismiss') {
        summary.skipped_policy++;
        summary.by_source.app_store_listing!.skipped++;
        continue;
      }
      await insertOnce(env, userId, {
        brandId,
        alertType: 'app_store_impersonation',
        severity,
        title: `${severity === 'critical' ? 'Likely' : 'Possible'} impersonation app on ${storeLabel(r.store)}: "${r.app_name}"`,
        summary: `App "${r.app_name}" by "${r.developer_name ?? 'unknown developer'}" on ${storeLabel(r.store)} appears to impersonate ${brandName}. Impersonation score: ${((r.impersonation_score ?? 0) * 100).toFixed(0)}%.`,
        sourceType: ALERT_SOURCE_TYPE.app_store_listing,
        sourceId: r.id,
        details,
      }, summary, 'app_store_listing', ctl);
    }
  });

  // ─── dark_web_mentions → dark_web_mention ────────────────────────────
  // Mirrors scanners/dark-web-monitor.ts (pastes) and
  // lib/dark-web-ransomware-ingest.ts (source 'ransomware_leak'). Only rows
  // that ingest wrote from RansomLook (source_author 'ransomlook') are worded
  // and licensed as RansomLook, exactly as the live alert; rows from the
  // retired sources (ransomwatch / ransomware_live) get neutral wording and
  // no RansomLook attribution.
  await runSource(ctl, summary, 'dark_web_mention', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.dark_web_mention).bind(brandId, sinceWindow).all<{
      id: string; source: string; source_url: string | null; source_channel: string | null;
      source_author: string | null; posted_at: string | null; content_snippet: string | null;
      matched_terms: string | null; match_type: string | null; classification_reason: string | null;
      severity: string; first_seen: string;
    }>();
    summary.by_source.dark_web_mention!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'dark_web_mention', rows.results.map((r) => String(r.id)));
    const brandName = rows.results.length > 0 ? (await brandInfo()).name ?? brandId : brandId;
    for (const r of rows.results) {
      const severity = normalizeSeverity(r.severity);
      const ransomware = r.source === 'ransomware_leak';
      const ransomLook = ransomware && r.source_author === RANSOMLOOK_SOURCE_NAME;
      await insertOnce(env, userId, {
        brandId,
        alertType: 'dark_web_mention',
        severity,
        title: ransomware
          ? `Ransomware leak: ${brandName} listed by ${r.source_channel ?? 'unknown group'}`
          : `${severity === 'critical' ? 'Critical' : 'High-risk'} dark-web mention on ${r.source}`,
        summary: ransomLook
          ? `RansomLook reports ${brandName} on the ${r.source_channel ?? 'unknown'} leak site.`
          : ransomware
            ? `${brandName} was listed on the ${r.source_channel ?? 'unknown'} leak site.`
            : `A ${r.source} post appears to reference ${brandName}.`,
        sourceType: ALERT_SOURCE_TYPE.dark_web_mention,
        sourceId: r.id,
        details: ransomware
          ? {
              source: r.source,
              source_name: r.source_author,
              group_name: r.source_channel,
              post_url: r.source_url,
              posted_at: r.posted_at,
              ...(ransomLook ? { attribution: RANSOMLOOK_ATTRIBUTION, license: RANSOMLOOK_LICENSE } : {}),
              discovered_by: 'claim_backfill',
            }
          : {
              source: r.source,
              paste_url: r.source_url,
              posted_at: r.posted_at,
              match_type: r.match_type,
              matched_terms: parseJsonArray(r.matched_terms),
              reason: r.classification_reason,
              discovered_by: 'claim_backfill',
            },
      }, summary, 'dark_web_mention', ctl);
    }
  });

  // ─── spam_trap_captures → brand_threat (impersonation email) ────────
  // The spam-trap producer fires only a notification today (see NX1),
  // not an alert. Backfill DOES create alert rows here so the tenant
  // sees the impersonation history in the Signals tab.
  await runSource(ctl, summary, 'spam_trap', async () => {
    const rows = await env.DB.prepare(BACKFILL_SOURCE_SQL.spam_trap).bind(brandId, sinceWindow).all<{
      id: string; from_address: string | null; spoofed_domain: string | null;
      severity: string; captured_at: string;
    }>();
    summary.by_source.spam_trap!.scanned = rows.results.length;
    summary.scanned += rows.results.length;
    await primeDedup(env, ctl, brandId, 'spam_trap', rows.results.map((r) => String(r.id)));
    for (const r of rows.results) {
      await insertOnce(env, userId, {
        brandId,
        alertType: 'phishing_detected',
        severity: normalizeSeverity(r.severity),
        title: `Spam trap: ${r.spoofed_domain ?? 'brand'} spoofed`,
        summary: `Spoofed email from ${r.from_address ?? 'unknown'} captured in honeypot.`,
        sourceType: ALERT_SOURCE_TYPE.spam_trap,
        sourceId: String(r.id),
        details: { from: r.from_address, spoofed_domain: r.spoofed_domain, captured_at: r.captured_at },
      }, summary, 'spam_trap', ctl);
    }
  });

  summary.duration_ms = Date.now() - start;
  return summary;
}

// ─── Helpers ───────────────────────────────────────────────────────

async function runSource(
  ctl: RunCtl,
  summary: BackfillSummary,
  source: SourceType,
  fn: () => Promise<void>,
): Promise<void> {
  // Budget spent: later sources are not even read; the next run resumes.
  if (budgetSpent(ctl)) {
    summary.incomplete = true;
    return;
  }
  try {
    await fn();
  } catch (err) {
    // Per-source failure shouldn't kill the whole backfill — log and
    // increment the source's error counter so the diagnostics endpoint
    // surfaces it. Most likely cause: a source table doesn't exist in
    // this environment yet (e.g. dark_web_mentions on a fresh DB).
    noteError(summary, source, err);
    console.error(`[alert-backfill] source=${source} error:`, err);
  }
}

function budgetSpent(ctl: RunCtl): boolean {
  const { maxCreates, deadlineMs } = ctl.budget;
  if (maxCreates !== undefined && ctl.attempts >= maxCreates) return true;
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return true;
  return false;
}

/**
 * Load which of `sourceIds` already have an alert, for the old per-row
 * idempotency predicate (brand_id, source_type, source_id, alert_type). Reads
 * only this source's own rows through idx_alerts_source (source_type,
 * source_id), ≤ DEDUP_CHUNK ids per statement; brand_id is checked in code.
 * Throws on a read error, so runSource records it once and stops the source.
 */
async function primeDedup(
  env: Env,
  ctl: RunCtl,
  brandId: string,
  sourceType: SourceType,
  sourceIds: string[],
): Promise<void> {
  const seen = new Set<string>();
  ctl.seen.set(sourceType, seen);
  const ids = [...new Set(sourceIds)];
  for (let i = 0; i < ids.length; i += DEDUP_CHUNK) {
    if (budgetSpent(ctl)) return; // rows past here are not attempted anyway
    const chunk = ids.slice(i, i + DEDUP_CHUNK);
    const { results } = await env.DB.prepare(
      `SELECT source_id, brand_id, alert_type FROM alerts
        WHERE source_type = ? AND source_id IN (${chunk.map(() => '?').join(', ')})`,
    ).bind(ALERT_SOURCE_TYPE[sourceType], ...chunk).all<{ source_id: string | null; brand_id: string | null; alert_type: string }>();
    for (const r of results ?? []) {
      if (r.brand_id === brandId) seen.add(`${r.source_id ?? ''}|${r.alert_type}`);
    }
  }
}

async function insertOnce(
  env: Env,
  userId: string,
  params: Omit<CreateAlertParams, 'userId' | 'bypassTierGate'>,
  summary: BackfillSummary,
  source: SourceType,
  ctl: RunCtl,
  /** Runs after an alert was created (not for a tier-gate null). A throw is
   *  logged, not counted: the alert itself was filed. */
  onCreated?: (alertId: string) => Promise<void>,
): Promise<void> {
  // Idempotency: NX2 doesn't add a UNIQUE constraint on (brand_id,
  // source_type, source_id, alert_type) because the table has historical
  // rows we can't guarantee are clean. Code-side dedup keeps backfill safe
  // to re-run for the same brand without a migration; the set was primed
  // for this source's rows (primeDedup), so a budgeted re-run spends its
  // budget on NEW alerts only and always makes progress.
  const seen = ctl.seen.get(source);
  if (!seen) throw new Error(`alert-backfill: dedup not primed for ${source}`);
  const key = `${params.sourceId ?? ''}|${params.alertType}`;
  if (seen.has(key)) {
    summary.skipped_duplicate++;
    summary.by_source[source]!.skipped++;
    return;
  }
  const rowKey = `${source}|${key}`;
  if (ctl.budget.skipRowKeys?.has(rowKey)) {
    // createAlert kept throwing for this row on earlier runs; skip it so
    // the rest of the brand (and later sources) still get filed.
    summary.by_source[source]!.skipped++;
    return;
  }
  if (budgetSpent(ctl)) {
    summary.incomplete = true;
    return;
  }
  ctl.attempts++;
  try {
    const id = await createAlert(env.DB, { ...params, userId, bypassTierGate: true });
    seen.add(key);
    if (id) {
      summary.created++;
      summary.by_source[source]!.created++;
      if (onCreated) {
        try {
          await onCreated(id);
        } catch (err) {
          console.error(`[alert-backfill] post-create source=${source} error:`, err);
        }
      }
    }
  } catch (err) {
    noteError(summary, source, err);
    (summary.failed_row_keys ??= []).push(rowKey);
    console.error(`[alert-backfill] insertOnce source=${source} error:`, err);
  }
}

// AlertSeverity is 'critical' | 'high' | 'medium' | 'low' — no 'info'
// tier exists for alerts (intentional; alerts are higher-stakes than
// notifications). Source-table severities that say 'info' map to 'low'
// rather than failing the type check.
/**
 * `lookalike_domains.threat_level` as a `PageThreatLevel`.
 *
 * The column is free TEXT with a `'LOW'` DEFAULT, so an unrecognised or
 * NULL value must land somewhere. LOW is the right floor-side default:
 * an unassessed row has produced no finding, and defaulting UP would
 * file an alert on the strength of a missing value.
 */
function normalizeThreatLevel(raw: string | null | undefined): PageThreatLevel {
  const v = (raw ?? '').toUpperCase();
  return v === 'CRITICAL' || v === 'HIGH' || v === 'MEDIUM' ? v : 'LOW';
}

/** A JSON-array TEXT column as an array (live alerts carry the parsed
 *  array); anything else → []. */
function parseJsonArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Store label as the live app-store producer words it. */
function storeLabel(store: string): string {
  return store === 'ios' ? 'iOS App Store' : store;
}

function normalizeSeverity(s: string | null | undefined): 'critical' | 'high' | 'medium' | 'low' {
  const v = (s ?? '').toLowerCase();
  if (v === 'critical' || v === 'high' || v === 'medium' || v === 'low') return v;
  if (v === 'info') return 'low';
  // Default for unknown severity strings: medium. Conservative — won't
  // page the operator (high+critical) but stays visible in the inbox.
  return 'medium';
}
