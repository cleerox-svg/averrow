// Google Cloud Web Risk — Lookup API (uris.search) client with call quotas.
//
// Replaces the Safe Browsing v4 Lookup API (safebrowsing.googleapis.com),
// whose terms allow non-commercial use only. Averrow is a paid product, so
// every URL-reputation lookup goes through Web Risk instead. Callers:
//   - feeds/googleSafeBrowsing.ts — the `google_safe_browsing` enrichment feed
//   - lib/contact-link-scan.ts    — contact-form link scan (via
//                                   checkGoogleSafeBrowsing, purpose 'contact')
//
// ┌───────────────────────────────────────────────────────────────────────┐
// │ NEVER call threatLists.computeDiff or hashes.search (the Update API)  │
// │ from this project. computeDiff is itself free, but once it is used in │
// │ the same GCP project Google bills uris.search at $50 per 1,000 calls  │
// │ instead of the Lookup API's free tier ($0 for 1–100,000 calls/month,  │
// │ then $0.50 per 1,000). Only uris.search is allowed here.              │
// └───────────────────────────────────────────────────────────────────────┘
//
// API: GET https://webrisk.googleapis.com/v1/uris:search
//        ?uri=<url-encoded>&threatTypes=MALWARE&threatTypes=SOCIAL_ENGINEERING
//        &threatTypes=UNWANTED_SOFTWARE
// One URI per call (no batching). Response `{}` = not listed, or
// `{ "threat": { "threatTypes": [...], "expireTime": "..." } }`.
// Auth: OAuth2 bearer from the shared service account
// (GOOGLE_SERVICE_ACCOUNT_JSON, lib/google-service-account.ts — the same
// credential the Web Risk takedown submitter uses). No token → nothing is
// looked up and every URL comes back checked=false. A 401/403 drops the
// cached token (invalidateGoogleAccessToken) so the next run re-mints it.
//
// ── Quotas (D1 core table api_quota_counters, migration 0338) ───────────
//   web_risk_lookup:month        per UTC month, every caller.
//                                Default 90,000 (10,000 below the free
//                                100,000); WEB_RISK_LOOKUP_MONTHLY_CAP
//                                overrides it, clamped to ≤ 100,000 so it can
//                                never be configured past the free tier.
//   web_risk_lookup:contact_day  per UTC day, contact-form path only, reserved
//                                BEFORE the monthly bucket. Default 200;
//                                WEB_RISK_LOOKUP_CONTACT_DAILY_CAP overrides,
//                                clamped to ≤ 1,000. It exists because the
//                                contact form's 50/day notify slot is refunded
//                                when the email send fails, but lookups are
//                                not: without it a visitor could drain the
//                                monthly quota through failed sends.
// Overrides: a non-negative integer; 0 = no lookups for that bucket; an
// invalid value is logged (once per isolate) and ignored.
//
// A reservation is ONE D1 statement (RESERVE_SQL): an UPSERT whose SET grants
// min(want, cap − n) — SQLite evaluates every SET expression against the OLD
// row, so `last_grant` and `n` see the same `n` — and RETURNING reads the
// grant back. Concurrent callers therefore can never be granted more than the
// cap between them. Every HTTP call made to uris.search is reserved first,
// whatever its outcome; a reservation is never refunded (a run cut short by a
// deadline or a 401/403 only over-counts). The feed reserves its whole run in
// one statement. Fails CLOSED: any D1 error → no calls.
//
// Expected volume (2026-12, from code): the feed runs in the hourly `:07`
// enrichment loop (feed_configs `*/30` interval, but the loop only runs once
// an hour) and PACES itself against this month's allowance
// (feeds/googleSafeBrowsing.ts `gsbRunTarget`): each run takes
//   ceil((remaining − contact reserve) / hours left in the UTC month)
// threats, clamped to GSB_RUN_TARGET_MAX (250), where the contact reserve is
// min(remaining, days left incl. today × the contact daily cap). A run that
// under-spends (URL de-dupe, KV cache hits, deadline) leaves more for later
// runs, so the month's free allowance is spent roughly evenly and the target
// resets automatically each month (~90,000 / 720 h ≈ 125 per run). There is
// no backlog to drain: eligible threats arrive at ~1,300/h, far above what
// the free tier can check, and rows simply age out of the feed's 7-day
// window. Worst case: the feed can never take more than cap − contact
// reserve, and the contact form is held to its own 200/day bucket, so the
// two together stay within the monthly cap — and reserveLookups() is the
// hard gate whatever the pacing math says. If the cap is ever hit, the feed
// simply waits (rows stay gsb_checked = 0) until the next month.
//
// Flight Control reads the same counter (webRiskAllowancePace) to tell
// whether the feed is spending its allowance — never as a backlog.

import type { Env } from "../types";
import { store } from "./db-registry";
import { familyStore } from "./db-route";
import { getGoogleAccessToken, hasServiceAccount, invalidateGoogleAccessToken } from "./google-service-account";
import { logger } from "./logger";

export const WEB_RISK_LOOKUP_MONTHLY_CAP_DEFAULT = 90_000;
/** Google's free tier; the monthly override can never exceed it. */
export const WEB_RISK_LOOKUP_MONTHLY_CAP_MAX = 100_000;
export const WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_DEFAULT = 200;
export const WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_MAX = 1_000;
/** Parallel uris.search requests in flight (Google quota: 6,000/min/project). */
export const LOOKUP_CONCURRENCY = 4;
/** Per-request timeout. */
export const LOOKUP_CALL_TIMEOUT_MS = 10_000;
/** A run whose every call (≥ this many) was a 400 is a request bug, not
 *  bad URLs: nothing is stamped terminal. */
export const SYSTEMIC_REJECT_MIN_CALLS = 5;

export const MONTH_BUCKET = "web_risk_lookup:month";
export const CONTACT_DAY_BUCKET = "web_risk_lookup:contact_day";

const ENDPOINT = "https://webrisk.googleapis.com/v1/uris:search";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const THREAT_TYPES = ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"] as const;
/** Most severe first — the reported threatType when several are listed. */
const THREAT_PRIORITY: readonly string[] = THREAT_TYPES;

/**
 * Atomic reservation. Binds: bucket, period, then (want, cap) four times.
 * Insert: grant min(want, cap). Conflict: grant max(0, min(want, cap − n)),
 * computed twice against the same old n.
 */
export const RESERVE_SQL = `INSERT INTO api_quota_counters (bucket, period, n, last_grant)
  VALUES (?, ?, min(?, ?), min(?, ?))
  ON CONFLICT(bucket, period) DO UPDATE SET
    last_grant = max(0, min(?, ? - n)),
    n = n + max(0, min(?, ? - n))
  RETURNING n, last_grant`;

export const READ_USED_SQL = `SELECT n FROM api_quota_counters WHERE bucket = ? AND period = ?`;

export type LookupPurpose = "feed" | "contact";

export interface LookupVerdict {
  flagged: boolean;
  threatType: string | null;
  checked: boolean;
  /** Google answered 400 for this URI: it will never be answerable. */
  rejected?: boolean;
}

export interface LookupRunStats {
  /** uris.search HTTP calls made (each one reserved against the caps). */
  calls: number;
  /** A cap stopped the run (some URLs left unchecked). */
  capped: boolean;
  /** The counter could not be read/written; no calls were made. */
  quotaUnavailable: boolean;
  /** No access token (no service account, or token exchange failed). */
  noToken: boolean;
  /** Google answered 401/403: credential problem, run stopped. */
  authFailed: boolean;
  /** Every call (≥ SYSTEMIC_REJECT_MIN_CALLS) was a 400. */
  systemicReject: boolean;
  /** Google answered 429: the run stopped early. */
  rateLimited: boolean;
  /** Every call failed (any non-2xx / network / bad body) and the run was
   *  big enough to mean it — ≥ SYSTEMIC_REJECT_MIN_CALLS calls, or stopped
   *  by a 429 — without being an auth failure or an all-400 run (those have
   *  their own flags). Reservations are never refunded, so without this the
   *  counter would keep rising on a dead API and pacing would read ON PACE. */
  systemicError: boolean;
  /** Calls that failed (any non-2xx, network, bad body). */
  errors: number;
  /** URIs answered 400 (terminal; see LookupVerdict.rejected). */
  rejected: number;
  /** Reserved URIs not attempted because the deadline passed. */
  deadlineSkipped: number;
}

// ── caps ──────────────────────────────────────────────────────────────

const warnedOverrides = new Set<string>();
function warnOnce(name: string, raw: string, why: string): void {
  const k = `${name}=${raw}`;
  if (warnedOverrides.has(k)) return;
  warnedOverrides.add(k);
  logger.warn("web_risk_lookup_cap_override", { var: name, value: raw, problem: why });
}

function parseCap(name: string, raw: string | undefined, dflt: number, max: number): number {
  const v = raw?.trim();
  if (!v) return dflt;
  if (!/^\d+$/.test(v)) {
    warnOnce(name, v, `not a non-negative integer — using default ${dflt}`);
    return dflt;
  }
  const n = Number(v);
  if (n > max) {
    warnOnce(name, v, `above ${max} — clamped to ${max}`);
    return max;
  }
  return n;
}

/** WEB_RISK_LOOKUP_MONTHLY_CAP (0..100,000), else 90,000. */
export function webRiskLookupMonthlyCap(env: Env): number {
  return parseCap("WEB_RISK_LOOKUP_MONTHLY_CAP", env.WEB_RISK_LOOKUP_MONTHLY_CAP,
    WEB_RISK_LOOKUP_MONTHLY_CAP_DEFAULT, WEB_RISK_LOOKUP_MONTHLY_CAP_MAX);
}

/** WEB_RISK_LOOKUP_CONTACT_DAILY_CAP (0..1,000), else 200. */
export function webRiskLookupContactDailyCap(env: Env): number {
  return parseCap("WEB_RISK_LOOKUP_CONTACT_DAILY_CAP", env.WEB_RISK_LOOKUP_CONTACT_DAILY_CAP,
    WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_DEFAULT, WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_MAX);
}

export const monthPeriod = (now: Date): string => now.toISOString().slice(0, 7);
export const dayPeriod = (now: Date): string => now.toISOString().slice(0, 10);

// ── counter ───────────────────────────────────────────────────────────

/** Atomically reserve up to `want` from one bucket. Throws on a D1 error. */
async function reserveBucket(env: Env, bucket: string, period: string, want: number, cap: number): Promise<number> {
  if (want <= 0 || cap <= 0) return 0;
  const row = await store(env, "core").prepare(RESERVE_SQL)
    .bind(bucket, period, want, cap, want, cap, want, cap, want, cap)
    .first<{ n: number; last_grant: number }>();
  if (!row || typeof row.last_grant !== "number") throw new Error("api_quota_counters reserve returned no row");
  return Math.max(0, Math.min(want, row.last_grant));
}

/**
 * Reserve up to `want` lookups. Returns the number granted (0 at a cap), or
 * null when the counter can't be read or written (fail closed: no calls).
 * The contact path reserves its daily bucket first, then the monthly one.
 */
export async function reserveLookups(
  env: Env,
  want: number,
  purpose: LookupPurpose = "feed",
  now: Date = new Date(),
): Promise<number | null> {
  if (want <= 0) return 0;
  try {
    let wanted = want;
    if (purpose === "contact") {
      wanted = await reserveBucket(env, CONTACT_DAY_BUCKET, dayPeriod(now), wanted, webRiskLookupContactDailyCap(env));
      if (wanted === 0) return 0;
    }
    return await reserveBucket(env, MONTH_BUCKET, monthPeriod(now), wanted, webRiskLookupMonthlyCap(env));
  } catch (err) {
    logger.warn("web_risk_lookup_counter_error", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * Monthly calls left: a number, or null when the counter is unreadable.
 * Read-only — use it to skip work up front; reserveLookups() is the gate.
 */
export async function webRiskLookupsRemaining(env: Env, now: Date = new Date()): Promise<number | null> {
  const cap = webRiskLookupMonthlyCap(env);
  if (cap === 0) return 0;
  try {
    const row = await store(env, "core").prepare(READ_USED_SQL)
      .bind(MONTH_BUCKET, monthPeriod(now)).first<{ n: number }>();
    const used = row?.n ?? 0;
    if (typeof used !== "number" || !Number.isFinite(used)) return null;
    return Math.max(0, cap - used);
  } catch {
    return null;
  }
}

// ── monthly allowance pacing ──────────────────────────────────────────

const HOUR_MS = 3_600_000;

/** Start of the UTC month after `now`'s. */
function nextUtcMonthStart(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/** Hours in `now`'s UTC month (672..744). */
export function hoursInUtcMonth(now: Date): number {
  return Math.round((nextUtcMonthStart(now) - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) / HOUR_MS);
}

/** Hourly runs left in `now`'s UTC month, this one included (≥ 1):
 *  13:07 on the 11th of a 31-day month → 491; 23:07 on the last day → 1. */
export function hoursLeftInUtcMonth(now: Date): number {
  return Math.max(1, Math.ceil((nextUtcMonthStart(now) - now.getTime()) / HOUR_MS));
}

/** UTC days left in `now`'s month, today included (≥ 1). */
export function daysLeftInUtcMonth(now: Date): number {
  const daysInMonth = new Date(nextUtcMonthStart(now) - 1).getUTCDate();
  return Math.max(1, daysInMonth - now.getUTCDate() + 1);
}

/** Before this many hours into the month, the allowance pace never warns
 *  (a small sample, and the month's first runs may land late). */
export const WEB_RISK_PACE_GRACE_HOURS = 48;
/** Warn when the month's use is below this fraction of the expected use. */
export const WEB_RISK_PACE_MIN_FRACTION = 0.5;

export interface WebRiskAllowancePace {
  /** UTC month, YYYY-MM. */
  period: string;
  /** Lookups reserved this month (feed + contact form). */
  used: number;
  /** Monthly cap in force. */
  cap: number;
  /** What the feed paces itself against over the month: cap minus the
   *  contact form's reserve for the whole month (min(cap, days in month ×
   *  contact daily cap)) — gsbRunTarget's spendable at the month's start. */
  spendable_allowance: number;
  /** spendable_allowance × the elapsed fraction of the month (rounded). A
   *  lower bound on an on-pace feed's use: `used` also counts contact-form
   *  lookups, and contact reserve released day by day is spent on top. */
  expected_by_now: number;
  /** used / expected_by_now × 100, or null before any is expected. */
  pct_of_expected: number | null;
  hours_elapsed: number;
  hours_in_month: number;
  /** Past the grace period and below WEB_RISK_PACE_MIN_FRACTION of the
   *  expected use: the feed is not spending its allowance (broken / stalled). */
  behind: boolean;
}

/**
 * Pure: how this month's use compares with an even spend of the allowance
 * the feed actually targets (cap − the month's contact reserve, as
 * gsbRunTarget computes it). A cap at or below the contact reserve leaves
 * the feed nothing to spend, so nothing is expected and it never warns.
 */
export function webRiskAllowancePace(used: number, cap: number, contactDailyCap: number, now: Date): WebRiskAllowancePace {
  const hoursInMonth = hoursInUtcMonth(now);
  const hoursElapsed = Math.max(0, (now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) / HOUR_MS);
  const daysInMonth = hoursInMonth / 24;
  const capN = Math.max(0, cap);
  const spendable = capN - Math.min(capN, daysInMonth * Math.max(0, contactDailyCap));
  const expected = Math.round(spendable * Math.min(1, hoursElapsed / hoursInMonth));
  return {
    period: monthPeriod(now),
    used,
    cap,
    spendable_allowance: spendable,
    expected_by_now: expected,
    pct_of_expected: expected > 0 ? Math.round((used / expected) * 1000) / 10 : null,
    hours_elapsed: Math.round(hoursElapsed * 10) / 10,
    hours_in_month: hoursInMonth,
    behind: spendable > 0 && hoursElapsed >= WEB_RISK_PACE_GRACE_HOURS && expected > 0
      && used < expected * WEB_RISK_PACE_MIN_FRACTION,
  };
}

/** This month's allowance pace from ONE primary-key read of
 *  api_quota_counters. THROWS on a D1 error or a non-numeric counter — for
 *  callers that report the error themselves (diagnostics' soft()). */
export async function readWebRiskAllowancePaceOrThrow(env: Env, now: Date = new Date()): Promise<WebRiskAllowancePace> {
  const row = await store(env, "core").prepare(READ_USED_SQL)
    .bind(MONTH_BUCKET, monthPeriod(now)).first<{ n: number }>();
  const used = row?.n ?? 0;
  if (typeof used !== "number" || !Number.isFinite(used)) {
    throw new Error(`api_quota_counters ${MONTH_BUCKET} is not a finite number`);
  }
  return webRiskAllowancePace(used, webRiskLookupMonthlyCap(env), webRiskLookupContactDailyCap(env), now);
}

/** readWebRiskAllowancePaceOrThrow, or null when the counter is unreadable. */
export async function readWebRiskAllowancePace(env: Env, now: Date = new Date()): Promise<WebRiskAllowancePace | null> {
  try {
    return await readWebRiskAllowancePaceOrThrow(env, now);
  } catch {
    return null;
  }
}

// ── allowance status (the one gate every surface uses) ────────────────

/** The feed whose pace this is. */
export const WEB_RISK_FEED_NAME = "google_safe_browsing";

/** Why the pace is not measured: the feed is deliberately off. */
export type WebRiskDisabledReason = "feed_manually_disabled" | "no_service_account";

export interface WebRiskAllowanceStatus {
  /** Non-null = the feed is deliberately off; `pace` is then null and no
   *  surface may read it as behind pace. */
  disabled_reason: WebRiskDisabledReason | null;
  /** null when disabled (not read) or the counter is unreadable. */
  pace: WebRiskAllowancePace | null;
}

/** Pure gate shared by Flight Control, diagnostics and the pipeline card:
 *  a feed paused with a `manual:` reason, or no service account, is off on
 *  purpose — no pace, no warning. */
export function webRiskDisabledReason(env: Env, feedManuallyDisabled: boolean): WebRiskDisabledReason | null {
  if (feedManuallyDisabled) return "feed_manually_disabled";
  if (!hasServiceAccount(env)) return "no_service_account";
  return null;
}

/** One PK read of feed_configs (feeds family store): is the feed disabled
 *  with a `manual:` paused_reason (the same test as Flight Control's
 *  loadManuallyDisabledFeeds)? Throws on a D1 error. */
async function webRiskFeedManuallyDisabled(env: Env): Promise<boolean> {
  const db = await familyStore(env, "feeds");
  const row = await db.prepare(
    `SELECT 1 AS off FROM feed_configs WHERE feed_name = ? AND enabled = 0 AND paused_reason LIKE 'manual:%'`,
  ).bind(WEB_RISK_FEED_NAME).first<{ off: number }>();
  return row !== null;
}

interface StatusOpts {
  /** Already known (Flight Control loads every manual pause once); when
   *  absent it is read from feed_configs. */
  feedManuallyDisabled?: boolean;
  now?: Date;
}

/** Allowance status; THROWS on a D1 error (diagnostics' soft() reports it). */
export async function readWebRiskAllowanceStatusOrThrow(env: Env, opts: StatusOpts = {}): Promise<WebRiskAllowanceStatus> {
  const manual = opts.feedManuallyDisabled ?? await webRiskFeedManuallyDisabled(env);
  const disabled = webRiskDisabledReason(env, manual);
  if (disabled) return { disabled_reason: disabled, pace: null };
  return { disabled_reason: null, pace: await readWebRiskAllowancePaceOrThrow(env, opts.now) };
}

/** Allowance status that never throws: an unreadable feed_configs row counts
 *  as not disabled (as loadManuallyDisabledFeeds does); an unreadable counter
 *  gives pace null. */
export async function readWebRiskAllowanceStatus(env: Env, opts: StatusOpts = {}): Promise<WebRiskAllowanceStatus> {
  let manual = opts.feedManuallyDisabled;
  if (manual === undefined) {
    try { manual = await webRiskFeedManuallyDisabled(env); } catch { manual = false; }
  }
  const disabled = webRiskDisabledReason(env, manual);
  if (disabled) return { disabled_reason: disabled, pace: null };
  return { disabled_reason: null, pace: await readWebRiskAllowancePace(env, opts.now) };
}

// ── request / response ────────────────────────────────────────────────

interface SearchResponse {
  threat?: { threatTypes?: unknown; expireTime?: string };
}

/** Map a uris.search body to a verdict. Exported for tests. */
export function mapSearchResponse(body: unknown): LookupVerdict {
  const types = (body as SearchResponse | null)?.threat?.threatTypes;
  const list = Array.isArray(types) ? types.filter((t): t is string => typeof t === "string") : [];
  if (list.length === 0) return { flagged: false, threatType: null, checked: true };
  const ranked = [...list].sort((a, b) => rank(a) - rank(b));
  return { flagged: true, threatType: ranked[0] ?? null, checked: true };
}

function rank(t: string): number {
  const i = THREAT_PRIORITY.indexOf(t);
  return i === -1 ? THREAT_PRIORITY.length : i;
}

export function searchUrl(uri: string): string {
  const qs = new URLSearchParams({ uri });
  for (const t of THREAT_TYPES) qs.append("threatTypes", t);
  return `${ENDPOINT}?${qs.toString()}`;
}

const UNCHECKED: LookupVerdict = { flagged: false, threatType: null, checked: false };

/**
 * Look up unique URIs through uris.search, within the caps. Returns one
 * verdict per input (same order); anything Google did not answer is
 * `checked: false`. Never throws.
 *
 * `deadline` (epoch ms): no new call is started after it.
 */
export async function webRiskLookup(
  env: Env,
  uris: string[],
  opts: { deadline?: number; purpose?: LookupPurpose } = {},
): Promise<{ verdicts: LookupVerdict[]; stats: LookupRunStats }> {
  const purpose = opts.purpose ?? "feed";
  const verdicts: LookupVerdict[] = uris.map(() => UNCHECKED);
  const stats: LookupRunStats = {
    calls: 0, capped: false, quotaUnavailable: false, noToken: false, authFailed: false,
    systemicReject: false, rateLimited: false, systemicError: false, errors: 0, rejected: 0, deadlineSkipped: 0,
  };
  if (uris.length === 0) return { verdicts, stats };

  const logStop = (reason: string): void => {
    logger.warn("web_risk_lookup_quota_stop", {
      reason, purpose, calls: stats.calls, unchecked: verdicts.filter((v) => !v.checked).length,
    });
  };

  if (webRiskLookupMonthlyCap(env) === 0 || (purpose === "contact" && webRiskLookupContactDailyCap(env) === 0)) {
    stats.capped = true;
    logStop("cap_zero");
    return { verdicts, stats };
  }

  const token = await getGoogleAccessToken(env, SCOPE).catch(() => null);
  if (!token) {
    stats.noToken = true;
    return { verdicts, stats };
  }

  // One atomic reservation for the whole run.
  const granted = await reserveLookups(env, uris.length, purpose);
  if (granted === null) {
    stats.quotaUnavailable = true;
    logStop("counter_unavailable");
    return { verdicts, stats };
  }
  if (granted < uris.length) stats.capped = true;

  const pastDeadline = (): boolean => opts.deadline !== undefined && Date.now() >= opts.deadline;
  let stop = false;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < granted && !stop) {
      if (pastDeadline()) return;
      const idx = cursor++;
      stats.calls++;
      try {
        const res = await fetch(searchUrl(uris[idx]!), {
          method: "GET",
          headers: { Authorization: `Bearer ${token.access_token}` },
          signal: AbortSignal.timeout(LOOKUP_CALL_TIMEOUT_MS),
        });
        if (!res.ok) {
          stats.errors++;
          if (res.status === 400) {
            // Per-URI rejection (INVALID_ARGUMENT): retrying won't help.
            stats.rejected++;
            verdicts[idx] = { ...UNCHECKED, rejected: true };
          } else if (res.status === 401 || res.status === 403 || res.status === 404) {
            // Credential problem, or (404) a wrong endpoint / project: not
            // about this URI, and every further call would fail the same way.
            stats.authFailed = true;
            stop = true;
          } else if (res.status === 429) {
            stats.rateLimited = true;
            stop = true;
          }
          logger.warn("web_risk_lookup_http_error", { status: res.status, purpose });
          continue;
        }
        verdicts[idx] = mapSearchResponse(await res.json());
      } catch (err) {
        stats.errors++;
        logger.warn("web_risk_lookup_error", { error: err instanceof Error ? err.message : String(err), purpose });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, granted) }, worker));

  // Deadline skips only: reserved URIs never attempted, and not stopped by
  // an auth / rate-limit error.
  if (!stop && stats.calls < granted) stats.deadlineSkipped = granted - stats.calls;

  if (stats.authFailed) await invalidateGoogleAccessToken(env, SCOPE);

  if (stats.rejected > 0 && stats.rejected === stats.calls && stats.calls >= SYSTEMIC_REJECT_MIN_CALLS) {
    // Every call rejected: our request is wrong, not the URLs. Don't let the
    // caller stamp anything terminal.
    stats.systemicReject = true;
    for (let i = 0; i < verdicts.length; i++) {
      if (verdicts[i]!.rejected) verdicts[i] = UNCHECKED;
    }
    logger.error("web_risk_lookup_systemic_reject", { calls: stats.calls, purpose });
  } else if (!stats.authFailed && stats.calls > 0 && stats.errors === stats.calls
    && (stats.calls >= SYSTEMIC_REJECT_MIN_CALLS || stats.rateLimited)) {
    // Every call failed (5xx / 429 / network): Web Risk is down for us. The
    // reservation is spent either way; the caller must surface it.
    stats.systemicError = true;
    logger.error("web_risk_lookup_systemic_error", { calls: stats.calls, rate_limited: stats.rateLimited, purpose });
  }

  if (stats.capped) logStop("cap");
  return { verdicts, stats };
}

/**
 * API rows: `gsb_checked` as 1 only when Google actually answered (1), else 0.
 * The column also holds 2 (Google rejected the URI: unanswerable, NOT clean),
 * which a client treating any non-zero value as "checked" would misread.
 * Use on every response that returns a raw `threats` row (SELECT *).
 */
export function withGsbVerdict<T>(row: T): T {
  if (row === null || typeof row !== "object" || !("gsb_checked" in (row as object))) return row;
  const out = { ...(row as Record<string, unknown>) };
  out.gsb_checked = out.gsb_checked === 1 ? 1 : 0;
  return out as T;
}
