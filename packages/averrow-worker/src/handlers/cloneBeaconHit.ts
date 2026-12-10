/**
 * GET /r/<token>.gif — the clone beacon hit route (the detection library is
 * lib/clone-beacon.ts, migrations 0351 + 0352).
 *
 * Response contract (security review, mandatory): EVERY request — a live
 * token, an unknown, revoked or malformed one, a rate-limited client —
 * gets the same 43-byte transparent GIF with the same status and headers,
 * synchronously. Nothing about the token's state can be read from the
 * response or its timing: all work runs in ctx.waitUntil after the response
 * is built. No Set-Cookie, no CORS / credential headers;
 * `Cross-Origin-Resource-Policy: cross-origin` so a page served with COEP
 * can still load it as an image.
 *
 * THE TOKEN IS PUBLIC (it sits in the customer's page source), so every
 * request field is attacker-controllable: the Referer / Origin, the IP, the
 * User-Agent. Work order (processCloneBeaconHit):
 *   1. per-IP-bucket limiter (in-isolate) — BEFORE any KV / D1 work;
 *   2. path → token shape; isLikelyBrowserImageFetch (a noise filter: a
 *      non-browser hit is not counted at all);
 *   3. the token's MAC, in memory (verifyBeaconToken) — a forged or random
 *      token is `unknown_token` with no KV / D1 lookup;
 *   4. token → beacon (lookupCloneBeacon; org_id / brand_id / label come only
 *      from the clone_beacons row, never from the request);
 *   5. host from Referer / Origin → preclassify; only when needed the
 *      brand-scoped official-domain read + classifyBeaconHit (`unknown` =
 *      the read failed → counted, never claimed);
 *   6. coalesced daily counters; EVERY due key of the isolate is flushed
 *      (bounded per call and by the work deadline) through the hits upsert
 *      on the PRIMARY (never a read session), overload-only retry. Past
 *      200 distinct hosts per beacon per UTC day a host is folded into
 *      `(other)`;
 *   7. kind `clone` only: static SSRF host block → the beacon's brand must be
 *      in org_brands for its org (else `brand_not_owned`, nothing claimed) →
 *      per-beacon daily new-host cap (20; a host corroborated by ≥ 2
 *      distinct visitor buckets today may use 20 more; the first time a
 *      beacon hits its cap in a UTC day one staff diagnostic is written to
 *      agent_outputs) → atomic claim; the claim winner records the first
 *      sighting (recordFirstCloneSighting). The alert fires on the FIRST
 *      visit of a clone host (owner decision): no second visitor is needed.
 *      If no alert is created (no member, createAlert null or a throw) the
 *      claim is RELEASED so a later hit retries; dedupeBySource stays the
 *      double-alert guard. A claim whose own response is lost is left in
 *      place (alert_id NULL, no alert) — a lost claim response is
 *      indistinguishable from a lost race, and retrying it could
 *      double-alert;
 *   8. re-alert once: for every CLONE key the flush wrote, when that host is
 *      already claimed, its alert was closed by the customer
 *      (resolved / false_positive), and today (a later UTC day than its
 *      first sighting) ≥ 2 distinct visitor buckets reached it, ONE new alert
 *      ("the host you closed is being visited again") and a fresh capture
 *      (maybeRealertCloneHost; at most once per host via
 *      clone_beacon_hosts.realerted_at).
 * Visitor buckets are HMAC digests of the /24 or /48, counted per isolate and
 * summed across isolates — an UPPER bound (one visitor seen by two isolates
 * counts twice), so "≥ 2 buckets" is a heuristic, not proof of two people.
 *
 * First sighting — deliberately NO threats row. A beacon hit is a lead, not
 * a verdict: the Referer is forgeable, so anyone who copies the snippet can
 * name any host. threats.status is CHECK-limited to
 * ('active','down','remediated') (migrations 0001 / 0013), so there is no
 * non-active "unverified" state to park a row in without a table rebuild,
 * and an ACTIVE row would feed Sparrow (takedown drafting / auto-submit),
 * NEXUS lanes, the cubes and brands.threat_count on the strength of a
 * forgeable header. Instead:
 *   - an ORG-PRIVATE `phishing_detected` alert (high) whose wording says the
 *     host was reported by a visitor's browser and is unverified. The beacon
 *     is the org's explicit opt-in, so the tier gate is bypassed (a
 *     `tracked`-tier brand the org owns still alerts); the AI judge never
 *     auto-dismisses it (lib/alert-ai-judge.ts NEVER_AUTO_DISMISS_SOURCE_TYPES);
 *   - a TARGET-ONLY page capture (page_captures.threat_id NULL) of
 *     https://<host as sent>/, so staff get a screenshot to verify against
 *     (its id — or, when the enqueue was deduped, the id of the existing
 *     capture of that page — is written to the alert's staff-only
 *     staff_notes). A target-only capture is never takedown evidence and
 *     never suppresses a feed threat's own capture (lib/page-capture.ts).
 * Promotion of a verified clone into a threat is a follow-up.
 */

import type { Env } from "../types";
import {
  BeaconRequestLimiter,
  CLONE_BEACON_OTHER_HOST,
  CLONE_HOST_CORROBORATED_EXTRA,
  CLONE_HOST_DAILY_CAP,
  CORROBORATION_MIN_BUCKETS,
  CloneBeaconHitCoalescer,
  type BeaconHitKind,
  type CloneBeaconHitsDelta,
  type CloneBeaconRecord,
  classifyBeaconHit,
  cloneBeaconHitsUpsertStmt,
  cloneBeaconHostClaimStmt,
  cloneHostCorroborated,
  cloneHostDailyCapReached,
  extractRequestHosts,
  isIgnoredHost,
  isLikelyBrowserImageFetch,
  loadBrandOfficialRows,
  lookupCloneBeacon,
  parseBeaconPath,
  preclassifyBeaconHit,
  verifyBeaconToken,
  visitorBucketHash,
  type BrandOfficialRow,
} from "../lib/clone-beacon";
import { sqliteUtc } from "../lib/contact-rate";
import { D1_OVERLOAD_RETRY_BASE_MS, isD1OverloadError, withD1Retry } from "../lib/d1-retry";
import { getReadSession, getWriteDb } from "../lib/db";
import { pageFetchHostStaticBlockReason } from "../lib/url-guard";
import { captureTargetUrl, enqueueAutoCaptureStmt, newCaptureId, recentCaptureIdForTarget } from "../lib/page-capture";
import { createAlert } from "../lib/alerts";
import { resolveAlertUserForOrg } from "../lib/alert-recipient";
import { agentOutputsStore } from "../db/agent-outputs";

// ─── Constant response ────────────────────────────────────────────────

/** 1×1 transparent GIF89a (43 bytes). */
export const BEACON_GIF_BYTES: Uint8Array = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);

/** Headers of every beacon response (no Set-Cookie, no CORS). */
export const BEACON_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "image/gif",
  "Cache-Control": "no-store, max-age=0",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Robots-Tag": "noindex, nofollow",
});

/** The one response every beacon request gets. */
export function beaconGifResponse(): Response {
  return new Response(BEACON_GIF_BYTES.slice(), { status: 200, headers: BEACON_RESPONSE_HEADERS });
}

/** Hostnames the route answers on: production averrow.com, plus staging. */
export const CLONE_BEACON_SERVE_HOSTS: ReadonlySet<string> = new Set(["averrow.com", "staging.averrow.com"]);

// ─── In-isolate state ─────────────────────────────────────────────────

const defaultState = { limiter: new BeaconRequestLimiter(), coalescer: new CloneBeaconHitCoalescer() };

/** (org|brand|host) keys whose claim already ran in this isolate (either
 *  outcome), so a busy clone costs no cap read / claim per hit. Cleared for
 *  a key whose claim was released (no alert created). */
const claimMemo = new Map<string, number>();
const CLAIM_MEMO_TTL_MS = 60 * 60_000;

/** (beacon|host|day) → time a capped host was found NOT corroborated: it is
 *  re-checked at most once per flush interval, not on every hit. */
const notCorroboratedMemo = new Map<string, number>();
const NOT_CORROBORATED_MEMO_MS = 60_000;

/** (org|brand) → { owned, at }: org_brands ownership, cached 10 min. */
const ownershipMemo = new Map<string, { owned: boolean; at: number }>();
const OWNERSHIP_MEMO_TTL_MS = 10 * 60_000;

/** (org|brand|host) whose re-alert is settled (done, or the host can never
 *  re-alert again): never re-evaluated in this isolate. */
const realertSettled = new Set<string>();

/** (beacon|day) whose daily-cap diagnostic was handled in this isolate. */
const capDiagMemo = new Set<string>();

const MEMO_MAX = 5000;

function boundedPut<K, V>(m: Map<K, V>, k: K, v: V): void {
  if (m.size >= MEMO_MAX) m.clear();
  m.set(k, v);
}
function boundedAdd<K>(s: Set<K>, k: K): void {
  if (s.size >= MEMO_MAX) s.clear();
  s.add(k);
}

/** Test hook: reset the limiter / coalescer / memos. */
export function resetCloneBeaconHitState(): void {
  claimMemo.clear();
  notCorroboratedMemo.clear();
  ownershipMemo.clear();
  realertSettled.clear();
  capDiagMemo.clear();
  defaultState.limiter = new BeaconRequestLimiter();
  defaultState.coalescer = new CloneBeaconHitCoalescer();
}

// ─── Processing ───────────────────────────────────────────────────────

/** Overload-only retry: D1 rejects an overloaded statement before running
 *  it, so a retry can't double-apply the (non-idempotent) hits upsert or
 *  lose a claim whose response was lost. Bounded to the waitUntil budget. */
function overloadOnly<T>(fn: () => Promise<T>, deadline: number): Promise<T> {
  return withD1Retry(fn, {
    retries: 2,
    overloadBaseMs: D1_OVERLOAD_RETRY_BASE_MS,
    shouldRetry: (err) => isD1OverloadError(err instanceof Error ? err.message : String(err)),
    deadline,
  });
}

/** Wall-clock budget for one hit's background work (waitUntil ≈ 30 s). */
export const CLONE_BEACON_WORK_BUDGET_MS = 20_000;
/** Deltas written per flush (one D1 batch); the rest stay due for the next hit. */
export const CLONE_BEACON_FLUSH_MAX_DELTAS = 50;
/** Flushed clone keys evaluated for a re-alert per call. */
export const REALERT_EVAL_MAX_PER_FLUSH = 5;
/** The re-alert's capture ignores captures of the page older than this. */
export const REALERT_CAPTURE_DEDUP_HOURS = 12;
/** Alert statuses that mean the customer closed the alert. */
export const CLOSED_ALERT_STATUSES: readonly string[] = ["resolved", "false_positive"];

export type CloneBeaconHitOutcome =
  | "rate_limited"
  | "malformed"
  | "lookup_failed"
  | "unknown_token"
  | "not_browser"
  | "dropped"
  | "counted"
  | "claim_blocked_host"
  | "brand_not_owned"
  | "claim_cap_reached"
  | "claim_not_won"
  | "claim_released"
  | "claimed"
  | "error";

export interface CloneBeaconHitResult {
  outcome: CloneBeaconHitOutcome;
  kind?: BeaconHitKind;
  host?: string;
  /** Deltas written by this call's flush. */
  flushed?: number;
  flushError?: string;
  /** The claim used the corroborated budget (the beacon was at its cap). */
  corroborated?: boolean;
  firstSighting?: FirstSightingResult;
  realerts?: RealertResult[];
}

export interface CloneBeaconHitDeps {
  /** Primary DB for writes (default getWriteDb). */
  writeDb?: D1Database;
  /** Read DB / session for lookups (default a read-replica session). */
  readDb?: Pick<D1Database, "prepare">;
  nowMs?: () => number;
  limiter?: BeaconRequestLimiter;
  coalescer?: CloneBeaconHitCoalescer;
  waitUntil?: (p: Promise<unknown>) => void;
}

/** Stored host for a kind: '' without a host; IP literals and other
 *  non-public names are never stored verbatim (a Referer's private IP or
 *  dev-box name is not ours to keep). */
function storedHost(kind: BeaconHitKind, host: string): string {
  if (kind === "no_referrer" || !host) return "";
  if (kind === "ignored" && isIgnoredHost(host)) return "(non-public)";
  return host;
}

/** Flush every due key of the isolate (bounded), unless the deadline passed.
 *  Returns the deltas actually written. Never throws. */
async function flushDue(
  writeDb: D1Database,
  c: CloneBeaconHitCoalescer,
  now: number,
  clock: () => number,
  deadline: number,
): Promise<{ written: CloneBeaconHitsDelta[]; error?: string }> {
  if (clock() >= deadline) return { written: [] };
  const deltas: CloneBeaconHitsDelta[] = c.drain(now, { max: CLONE_BEACON_FLUSH_MAX_DELTAS });
  if (deltas.length === 0) return { written: [] };
  try {
    await overloadOnly(() => writeDb.batch(deltas.map((d) => cloneBeaconHitsUpsertStmt(writeDb, d))), deadline);
    return { written: deltas };
  } catch (err) {
    // Lost counts are acceptable (counters, not evidence).
    return { written: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** Is `brandId` in org_brands for `orgId`? Cached per isolate (10 min).
 *  Throws on a D1 error (the caller then claims nothing). */
async function brandOwnedByOrg(db: Pick<D1Database, "prepare">, orgId: number, brandId: string, now: number): Promise<boolean> {
  const key = `${orgId}|${brandId}`;
  const m = ownershipMemo.get(key);
  if (m && now - m.at < OWNERSHIP_MEMO_TTL_MS) return m.owned;
  const row = await db.prepare(`SELECT 1 AS ok FROM org_brands WHERE org_id = ? AND brand_id = ? LIMIT 1`)
    .bind(orgId, brandId).first<{ ok: number }>();
  const owned = !!row;
  boundedPut(ownershipMemo, key, { owned, at: now });
  return owned;
}

/** Process one beacon request. Never throws. */
export async function processCloneBeaconHit(
  request: Request,
  env: Env,
  deps: CloneBeaconHitDeps = {},
): Promise<CloneBeaconHitResult> {
  try {
    const clock = deps.nowMs ?? Date.now;
    const now = clock();
    const deadline = now + CLONE_BEACON_WORK_BUDGET_MS;
    const lim = deps.limiter ?? defaultState.limiter;
    const coal = deps.coalescer ?? defaultState.coalescer;

    // 1. Limiter first: no KV / D1 for a flooding network.
    const ip = request.headers.get("CF-Connecting-IP") ?? "";
    if (!lim.allow(ip, now)) return { outcome: "rate_limited" };

    // 2. Shape + browser noise filter (both in memory).
    const token = parseBeaconPath(new URL(request.url).pathname);
    if (!token) return { outcome: "malformed" };
    if (!isLikelyBrowserImageFetch(request)) return { outcome: "not_browser" };

    // 3. MAC, in memory: a forged / random token never reaches KV or D1.
    if (!(await verifyBeaconToken(env, token))) return { outcome: "unknown_token" };

    const readDb = deps.readDb ?? getReadSession(env, { bookmark: null });
    const writeDb = deps.writeDb ?? getWriteDb(env, { bookmark: null });

    // 4. Token → beacon. org_id / brand_id come only from this row. Primary,
    //    not the replica: a lagging replica could re-cache a revoked beacon
    //    (KV-cached, so this read is rare).
    let beacon: CloneBeaconRecord | null;
    try {
      beacon = await lookupCloneBeacon({ kv: env.CACHE, db: writeDb, nowMs: clock }, token);
    } catch {
      return { outcome: "lookup_failed" };
    }
    if (!beacon) return { outcome: "unknown_token" };

    // 5. Classify.
    const { host, displayHost } = extractRequestHosts(request);
    let kind = preclassifyBeaconHit(host, beacon.allowed_hosts);
    if (kind === null) {
      let rows: BrandOfficialRow[] | null;
      try {
        rows = await loadBrandOfficialRows(readDb, beacon.brand_id, host);
      } catch {
        rows = null;
      }
      kind = classifyBeaconHit({ host, brandId: beacon.brand_id, officialRows: rows, allowedHosts: beacon.allowed_hosts });
    }

    // 6. Count (coalesced) and flush every due key on the primary.
    const day = sqliteUtc(now).slice(0, 10);
    let bucket: string | null = null;
    try {
      bucket = await visitorBucketHash(env, ip, day);
    } catch {
      bucket = null;
    }
    const stored = storedHost(kind, host);
    const added = coal.add({
      beaconId: beacon.id, host: stored, day, kind, bucket,
      owner: { orgId: beacon.org_id, brandId: beacon.brand_id, label: beacon.label },
    }, now);
    const result: CloneBeaconHitResult = { outcome: added.accepted ? "counted" : "dropped", kind, host: stored };
    const f = await flushDue(writeDb, coal, now, clock, deadline);
    if (f.written.length > 0 || f.error) result.flushed = f.written.length;
    if (f.error) result.flushError = f.error;

    // 7. First clone sighting.
    let claimedKey: string | null = null;
    if (kind === "clone") {
      const claim = await claimCloneHost(env, writeDb, readDb, beacon, host, displayHost || host, day, now, deadline, deps.waitUntil);
      result.outcome = claim.outcome ?? result.outcome;
      if (claim.corroborated) result.corroborated = true;
      if (claim.firstSighting) result.firstSighting = claim.firstSighting;
      if (claim.outcome === "claimed") claimedKey = `${beacon.org_id}|${beacon.brand_id}|${host}`;
    }

    // 8. Re-alert once for closed hosts visited again (flushed clone keys only).
    const realerts: RealertResult[] = [];
    let evaluated = 0;
    for (const d of f.written) {
      if (evaluated >= REALERT_EVAL_MAX_PER_FLUSH || clock() >= deadline) break;
      if (d.kind !== "clone" || !d.owner || d.host === CLONE_BEACON_OTHER_HOST || !d.host) continue;
      const key = `${d.owner.orgId}|${d.owner.brandId}|${d.host}`;
      if (key === claimedKey || realertSettled.has(key)) continue;
      evaluated++;
      const r = await maybeRealertCloneHost(env, writeDb, d, now, deadline, deps.waitUntil);
      if (r) realerts.push(r);
    }
    if (realerts.length > 0) result.realerts = realerts;
    return result;
  } catch {
    return { outcome: "error" };
  }
}

// ─── Claim ────────────────────────────────────────────────────────────

interface ClaimOutcome {
  /** undefined = nothing decided (a read failed): the hit stays `counted`. */
  outcome?: CloneBeaconHitOutcome;
  corroborated?: boolean;
  firstSighting?: FirstSightingResult;
}

/** Steps 7a-7f for a `clone` hit. Never throws. */
async function claimCloneHost(
  env: Env,
  writeDb: D1Database,
  readDb: Pick<D1Database, "prepare">,
  beacon: CloneBeaconRecord,
  host: string,
  displayHost: string,
  day: string,
  now: number,
  deadline: number,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
): Promise<ClaimOutcome> {
  try {
    if (pageFetchHostStaticBlockReason(host) !== null) return { outcome: "claim_blocked_host" };

    const memoKey = `${beacon.org_id}|${beacon.brand_id}|${host}`;
    const memoAt = claimMemo.get(memoKey);
    if (memoAt !== undefined && now - memoAt < CLAIM_MEMO_TTL_MS) return { outcome: "claim_not_won" };

    // The beacon is the ORG's opt-in for ITS brand: a beacon row pointing at
    // a brand the org does not hold raises nothing.
    try {
      if (!(await brandOwnedByOrg(readDb, beacon.org_id, beacon.brand_id, now))) return { outcome: "brand_not_owned" };
    } catch {
      return {}; // can't check ownership → don't claim
    }

    let corroborated = false;
    try {
      if (await cloneHostDailyCapReached(readDb, beacon.id, day)) {
        await noteCloneBeaconCapReached(env, beacon, day);
        // Anti-blinding: a host corroborated by ≥ 2 visitor buckets today may
        // still claim, from a separate bounded budget.
        const nk = `${beacon.id}|${host}|${day}`;
        const nAt = notCorroboratedMemo.get(nk);
        if (nAt !== undefined && now - nAt < NOT_CORROBORATED_MEMO_MS) return { outcome: "claim_cap_reached" };
        if (await cloneHostDailyCapReached(readDb, beacon.id, day, CLONE_HOST_DAILY_CAP + CLONE_HOST_CORROBORATED_EXTRA)) {
          return { outcome: "claim_cap_reached" };
        }
        // Primary: the flush that may have just written the second bucket.
        if (!(await cloneHostCorroborated(writeDb, beacon.id, host, day))) {
          boundedPut(notCorroboratedMemo, nk, now);
          return { outcome: "claim_cap_reached" };
        }
        corroborated = true;
      }
    } catch {
      return {}; // can't check the cap → don't claim
    }

    let changes = 0;
    try {
      const firstSeen = sqliteUtc(now);
      const r = await overloadOnly(
        () => cloneBeaconHostClaimStmt(writeDb, {
          orgId: beacon.org_id, brandId: beacon.brand_id, host, beaconId: beacon.id, firstSeen,
          displayHost, corroborated,
        }).run(),
        deadline,
      );
      changes = Number(r.meta?.changes ?? 0);
    } catch {
      // Nothing claimed, or the claim's response was lost (the row then stays
      // with alert_id NULL and no alert — see the module doc). A later hit retries.
      return {};
    }
    boundedPut(claimMemo, memoKey, now);
    if (changes !== 1) return { outcome: corroborated ? "claim_cap_reached" : "claim_not_won" };

    const firstSighting = await recordFirstCloneSighting(env, writeDb, beacon, host, displayHost, sqliteUtc(now), {
      now: new Date(now), deadline, waitUntil,
    });
    if (!firstSighting.alertId) {
      // No alert → release the claim so a later hit retries (createAlert's
      // dedupeBySource still prevents a double alert).
      claimMemo.delete(memoKey);
      try {
        await overloadOnly(
          () => writeDb.prepare(
            `DELETE FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ? AND alert_id IS NULL`,
          ).bind(beacon.org_id, beacon.brand_id, host).run(),
          deadline,
        );
        firstSighting.released = true;
      } catch (err) {
        firstSighting.errors.push(`release: ${msg(err)}`);
      }
      return { outcome: "claim_released", corroborated, firstSighting };
    }
    return { outcome: "claimed", corroborated, firstSighting };
  } catch {
    return {};
  }
}

// ─── Daily-cap diagnostic ─────────────────────────────────────────────

export function cloneBeaconCapDiagKvKey(beaconId: string, day: string): string {
  return `clone_beacon:capdiag:v1:${beaconId}:${day}`;
}

/**
 * The first time a beacon reaches its daily new-host cap in a UTC day, write
 * ONE staff-visible diagnostic (agent_outputs, agents telemetry family via
 * agentOutputsStore). At most once per beacon per day: an in-isolate memo,
 * then a KV stamp (2-day TTL), then a deterministic row id with INSERT OR
 * IGNORE. Best effort; never throws. Names the beacon by label + org + brand
 * and only the first 8 token characters.
 */
export async function noteCloneBeaconCapReached(env: Env, beacon: CloneBeaconRecord, day: string): Promise<boolean> {
  const memo = `${beacon.id}|${day}`;
  if (capDiagMemo.has(memo)) return false;
  boundedAdd(capDiagMemo, memo);
  try {
    const kvKey = cloneBeaconCapDiagKvKey(beacon.id, day);
    if ((await env.CACHE.get(kvKey)) !== null) return false;
    await env.CACHE.put(kvKey, "1", { expirationTtl: 2 * 86_400 });
    const tokenPrefix = beacon.id.slice(0, 8);
    const label = beacon.label ? `"${beacon.label}"` : "(no label)";
    const summary =
      `Clone beacon ${label} (org ${beacon.org_id}, brand ${beacon.brand_id}, token ${tokenPrefix}…) reached its daily cap of ` +
      `${CLONE_HOST_DAILY_CAP} new clone hosts on ${day}. Further new hosts today are counted but raise no alert unless ` +
      `${CORROBORATION_MIN_BUCKETS}+ distinct visitors reach them (up to ${CLONE_HOST_CORROBORATED_EXTRA} more). ` +
      `A flood of forged Referers can cause this.`;
    const details = JSON.stringify({
      org_id: beacon.org_id, brand_id: beacon.brand_id, token_prefix: tokenPrefix, label: beacon.label, day,
      daily_cap: CLONE_HOST_DAILY_CAP, corroborated_extra: CLONE_HOST_CORROBORATED_EXTRA,
    });
    const db = await agentOutputsStore(env);
    await db.prepare(
      `INSERT OR IGNORE INTO agent_outputs (id, agent_id, type, summary, severity, details, related_brand_ids, created_at)
       VALUES (?, 'clone_beacon', 'diagnostic', ?, 'medium', ?, ?, datetime('now'))`,
    ).bind(`diag_clone_beacon_cap_${day}_${beacon.org_id}_${tokenPrefix}`, summary, details, JSON.stringify([beacon.brand_id])).run();
    return true;
  } catch {
    return false;
  }
}

// ─── First sighting ───────────────────────────────────────────────────

export const CLONE_BEACON_SOURCE_TYPE = "clone_beacon";

export interface FirstSightingResult {
  alertId: string | null;
  /** The capture queued by this sighting. */
  captureId: string | null;
  /** The existing capture of the page when the enqueue was deduped. */
  existingCaptureId?: string | null;
  /** The claim was released because no alert was created. */
  released?: boolean;
  errors: string[];
}

export interface CloneBeaconAlertDetails {
  host: string;
  first_seen: string;
  beacon_label: string | null;
  verification: "unverified";
  /** Present on the one-time re-alert only. */
  visited_again?: true;
  previous_alert_id?: string;
}

/** Customer-visible alert text. Names the host (as visitors' browsers sent
 *  it) and that it is unverified; never the token or how the signal is
 *  produced. */
export function buildCloneBeaconAlertContent(host: string, firstSeen: string, label: string | null): {
  title: string;
  summary: string;
  details: CloneBeaconAlertDetails;
} {
  return {
    title: `Possible copy of your login page on ${host}`,
    summary:
      `A visitor's browser reported that your login page was served from ${host}, a host that is not one of your verified domains. ` +
      `The host was reported by the visitor's browser and has not been verified: treat this as a lead to verify, not a confirmed phishing site.`,
    details: { host, first_seen: firstSeen, beacon_label: label, verification: "unverified" },
  };
}

/** The one-time re-alert's text: the host the customer closed is being
 *  visited again. */
export function buildCloneBeaconRealertContent(host: string, firstSeen: string, label: string | null, previousAlertId: string): {
  title: string;
  summary: string;
  details: CloneBeaconAlertDetails;
} {
  return {
    title: `Possible copy of your login page on ${host} is being visited again`,
    summary:
      `You closed an earlier alert for ${host}, but visitors' browsers are again reporting your login page served from that host, ` +
      `which is not one of your verified domains. The host was reported by visitors' browsers and has not been verified: ` +
      `treat this as a lead to verify, not a confirmed phishing site.`,
    details: {
      host, first_seen: firstSeen, beacon_label: label, verification: "unverified",
      visited_again: true, previous_alert_id: previousAlertId,
    },
  };
}

function msg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/** Queue a target-only capture of https://<displayHost>/; on a dedup (0
 *  changes) report the existing capture of the page instead. Never throws. */
async function queueTargetCapture(
  writeDb: D1Database,
  displayHost: string,
  now: Date,
  deadline: number,
  out: { captureId: string | null; existingCaptureId?: string | null; errors: string[] },
  dedupHours?: number,
): Promise<string | null> {
  const url = captureTargetUrl(null, displayHost);
  if (!url) return null;
  try {
    const id = newCaptureId();
    const r = await overloadOnly(() => enqueueAutoCaptureStmt(writeDb, null, url, now, id, dedupHours).run(), deadline);
    if (Number(r.meta?.changes ?? 0) === 1) {
      out.captureId = id;
    } else {
      out.existingCaptureId = await recentCaptureIdForTarget(writeDb, url, now, dedupHours);
    }
  } catch (err) {
    out.errors.push(`capture: ${msg(err)}`);
  }
  return url;
}

function captureNote(prefix: string, url: string | null, captureId: string | null, existingId: string | null | undefined): string | null {
  if (captureId) {
    return `${prefix} Page capture ${captureId} queued for ${url}; screenshot at /api/intel/captures/${captureId}/screenshot once captured.`;
  }
  if (existingId) {
    return `${prefix} Existing page capture ${existingId} covers ${url} (no new capture queued); ` +
      `screenshot at /api/intel/captures/${existingId}/screenshot.`;
  }
  return null;
}

/**
 * The claim winner's work: alert, target-only capture, stamps. Never throws.
 * The alert comes first: when it is not created (no active member, a
 * duplicate per dedupeBySource, a write error) nothing else is done and the
 * caller releases the claim. The capture and stamps are best effort.
 */
export async function recordFirstCloneSighting(
  env: Env,
  writeDb: D1Database,
  beacon: CloneBeaconRecord,
  host: string,
  displayHost: string,
  firstSeen: string,
  opts: { now: Date; deadline: number; waitUntil?: (p: Promise<unknown>) => void },
): Promise<FirstSightingResult> {
  const out: FirstSightingResult = { alertId: null, captureId: null, errors: [] };

  try {
    const userId = await resolveAlertUserForOrg(env, beacon.org_id);
    if (!userId) {
      out.errors.push("alert: org has no active member");
    } else {
      const content = buildCloneBeaconAlertContent(displayHost, firstSeen, beacon.label);
      out.alertId = await overloadOnly(
        () => createAlert(writeDb, {
          brandId: beacon.brand_id,
          userId,
          orgId: beacon.org_id,
          alertType: "phishing_detected",
          severity: "high",
          title: content.title,
          summary: content.summary,
          details: content.details,
          sourceType: CLONE_BEACON_SOURCE_TYPE,
          sourceId: host,
          // The beacon is the org's explicit opt-in (brand ownership checked
          // by the caller): a tracked-tier brand still alerts.
          bypassTierGate: true,
          dedupeBySource: { excludeStatuses: [], matchOrgAndBrand: true },
          eventData: { host: displayHost, verification: "unverified" },
        }, { env, waitUntil: opts.waitUntil }),
        opts.deadline,
      );
      if (!out.alertId) out.errors.push("alert: not created (an alert for this host already exists)");
    }
  } catch (err) {
    out.errors.push(`alert: ${msg(err)}`);
  }
  if (!out.alertId) return out;

  // Target-only page capture (no threats row — see the module doc).
  const url = await queueTargetCapture(writeDb, displayHost, opts.now, opts.deadline, out);

  // Stamps: the host row's alert id; the capture id in the STAFF-ONLY note.
  try {
    const stmts: D1PreparedStatement[] = [
      writeDb.prepare(
        `UPDATE clone_beacon_hosts SET alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(out.alertId, beacon.org_id, beacon.brand_id, host),
    ];
    const note = captureNote("Clone beacon lead (unverified Referer).", url, out.captureId, out.existingCaptureId);
    if (note) {
      stmts.push(writeDb.prepare(
        `UPDATE alerts SET staff_notes = ? WHERE id = ? AND staff_notes IS NULL`,
      ).bind(note, out.alertId));
    }
    await overloadOnly(() => writeDb.batch(stmts), opts.deadline);
  } catch (err) {
    out.errors.push(`stamp: ${msg(err)}`);
  }
  return out;
}

// ─── Re-alert once ────────────────────────────────────────────────────

export interface RealertResult {
  host: string;
  outcome: "not_eligible" | "not_won" | "realerted" | "failed";
  alertId?: string | null;
  captureId?: string | null;
  existingCaptureId?: string | null;
  errors?: string[];
}

interface RealertRow {
  first_seen: string;
  alert_id: string | null;
  realerted_at: string | null;
  display_host: string;
  alert_status: string | null;
  buckets: number | null;
}

/** One PK read: the claimed host's state, its first alert's status (only
 *  evaluated when the host row exists) and today's clone visitor buckets. */
export const REALERT_STATE_SQL =
  `SELECT h.first_seen, h.alert_id, h.realerted_at, COALESCE(h.display_host, h.host) AS display_host,
          (SELECT a.status FROM alerts a WHERE a.id = h.alert_id) AS alert_status,
          (SELECT x.visitor_buckets FROM clone_beacon_hits x
            WHERE x.beacon_id = ? AND x.host = ? AND x.day = ? AND x.kind = 'clone') AS buckets
     FROM clone_beacon_hosts h
    WHERE h.org_id = ? AND h.brand_id = ? AND h.host = ?`;

/**
 * Re-alert once (anti-blinding): a host whose first alert the customer closed
 * (resolved / false_positive) and that ≥ CORROBORATION_MIN_BUCKETS distinct
 * visitor buckets reach again on a LATER UTC day than its first sighting gets
 * ONE new alert and a fresh capture. Called only for clone keys a flush just
 * wrote; claims via `UPDATE … SET realerted_at WHERE realerted_at IS NULL`
 * (at most once per host, across isolates). When the alert is not created the
 * stamp is cleared so a later flush retries. Returns null when the host is
 * not claimed. Never throws.
 */
export async function maybeRealertCloneHost(
  env: Env,
  writeDb: D1Database,
  d: CloneBeaconHitsDelta,
  now: number,
  deadline: number,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<RealertResult | null> {
  const owner = d.owner;
  if (!owner) return null;
  const key = `${owner.orgId}|${owner.brandId}|${d.host}`;
  try {
    const row = await writeDb.prepare(REALERT_STATE_SQL)
      .bind(d.beaconId, d.host, d.day, owner.orgId, owner.brandId, d.host).first<RealertRow>();
    if (!row) return null;
    if (row.realerted_at) {
      boundedAdd(realertSettled, key);
      return { host: d.host, outcome: "not_eligible" };
    }
    const eligible =
      !!row.alert_id &&
      row.alert_status !== null && CLOSED_ALERT_STATUSES.includes(row.alert_status) &&
      String(row.first_seen).slice(0, 10) < d.day &&
      Number(row.buckets ?? 0) >= CORROBORATION_MIN_BUCKETS;
    if (!eligible || !row.alert_id) return { host: d.host, outcome: "not_eligible" };
    const previousAlertId = row.alert_id;

    const stampedAt = sqliteUtc(now);
    const claim = await overloadOnly(
      () => writeDb.prepare(
        `UPDATE clone_beacon_hosts SET realerted_at = ?
          WHERE org_id = ? AND brand_id = ? AND host = ? AND realerted_at IS NULL`,
      ).bind(stampedAt, owner.orgId, owner.brandId, d.host).run(),
      deadline,
    );
    if (Number(claim.meta?.changes ?? 0) !== 1) {
      boundedAdd(realertSettled, key);
      return { host: d.host, outcome: "not_won" };
    }

    const out: RealertResult & { captureId: string | null; errors: string[] } = {
      host: d.host, outcome: "failed", alertId: null, captureId: null, errors: [],
    };
    try {
      const owned = await brandOwnedByOrg(writeDb, owner.orgId, owner.brandId, now);
      const userId = owned ? await resolveAlertUserForOrg(env, owner.orgId) : null;
      if (!owned) out.errors.push("alert: brand not owned by the org");
      else if (!userId) out.errors.push("alert: org has no active member");
      else {
        const content = buildCloneBeaconRealertContent(row.display_host, stampedAt, owner.label, previousAlertId);
        out.alertId = await overloadOnly(
          () => createAlert(writeDb, {
            brandId: owner.brandId,
            userId,
            orgId: owner.orgId,
            alertType: "phishing_detected",
            severity: "high",
            title: content.title,
            summary: content.summary,
            details: content.details,
            sourceType: CLONE_BEACON_SOURCE_TYPE,
            sourceId: d.host,
            bypassTierGate: true,
            // Only an OPEN alert for the host blocks it (the closed one is the point).
            dedupeBySource: { excludeStatuses: [...CLOSED_ALERT_STATUSES], matchOrgAndBrand: true },
            eventData: { host: row.display_host, verification: "unverified", visited_again: true },
          }, { env, waitUntil }),
          deadline,
        );
        if (!out.alertId) out.errors.push("alert: not created (an open alert for this host exists)");
      }
    } catch (err) {
      out.errors.push(`alert: ${msg(err)}`);
    }

    if (!out.alertId) {
      // Un-claim so a later flush retries.
      try {
        await overloadOnly(
          () => writeDb.prepare(
            `UPDATE clone_beacon_hosts SET realerted_at = NULL
              WHERE org_id = ? AND brand_id = ? AND host = ? AND realerted_at = ? AND realert_alert_id IS NULL`,
          ).bind(owner.orgId, owner.brandId, d.host, stampedAt).run(),
          deadline,
        );
      } catch (err) {
        out.errors.push(`release: ${msg(err)}`);
      }
      return out;
    }

    out.outcome = "realerted";
    boundedAdd(realertSettled, key);
    const url = await queueTargetCapture(writeDb, row.display_host, new Date(now), deadline, out, REALERT_CAPTURE_DEDUP_HOURS);
    try {
      const stmts: D1PreparedStatement[] = [
        writeDb.prepare(
          `UPDATE clone_beacon_hosts SET realert_alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
        ).bind(out.alertId, owner.orgId, owner.brandId, d.host),
      ];
      const note = captureNote(
        `Clone beacon lead (unverified Referer), visited again after alert ${previousAlertId} was closed.`,
        url, out.captureId, out.existingCaptureId,
      );
      if (note) {
        stmts.push(writeDb.prepare(
          `UPDATE alerts SET staff_notes = ? WHERE id = ? AND staff_notes IS NULL`,
        ).bind(note, out.alertId));
      }
      await overloadOnly(() => writeDb.batch(stmts), deadline);
    } catch (err) {
      out.errors.push(`stamp: ${msg(err)}`);
    }
    return out;
  } catch (err) {
    return { host: d.host, outcome: "failed", errors: [msg(err)] };
  }
}

// ─── Route handler ────────────────────────────────────────────────────

/**
 * The route handler: returns the constant GIF at once and hands every bit of
 * work to waitUntil. Returns undefined (itty falls through to the catch-all)
 * on a host the beacon is not served from.
 */
export function handleCloneBeaconHit(request: Request, env: Env, ctx: ExecutionContext): Response | undefined {
  const url = new URL(request.url);
  if (!CLONE_BEACON_SERVE_HOSTS.has(url.hostname)) return undefined;
  const response = beaconGifResponse();
  try {
    const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
    // Deferred a microtask so not even the limiter runs before the
    // response is returned. processCloneBeaconHit never throws; the catch is
    // belt-and-braces so nothing rejects out of waitUntil.
    ctx.waitUntil(Promise.resolve().then(() => processCloneBeaconHit(request, env, { waitUntil })).catch(() => undefined));
  } catch {
    // Scheduling failure: the hit is lost, the response is unchanged.
  }
  return response;
}
