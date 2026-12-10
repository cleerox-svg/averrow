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
 *      `(other)` — reserved host values don't count, and official /
 *      allowlisted hosts and hosts already claimed for the org + brand never
 *      fold (official / allowlisted up to a 1000-host storage ceiling);
 *   7. kind `clone` only: static SSRF host block → a 10-min in-isolate
 *      back-off after a released claim (`claim_backoff`) → the beacon's
 *      brand must be in org_brands for its org (else `brand_not_owned`,
 *      nothing claimed) → per-beacon daily new-host cap (20, read on the
 *      PRIMARY; the first time a beacon hits its cap in a UTC day one staff
 *      diagnostic is written to agent_outputs) → atomic claim. A claim that
 *      changes 0 rows is told apart by one PK read: the host already claimed
 *      (`claim_not_won`, memoized) vs the cap filled by a concurrent isolate
 *      (`claim_cap_reached`, not memoized). The claim winner records the
 *      first sighting (recordFirstCloneSighting). The alert fires on the
 *      FIRST visit of a clone host (owner decision). When createAlert dedupes
 *      (an alert for the host already exists — e.g. an earlier insert whose
 *      response was lost) that alert is looked up and stamped, and the claim
 *      KEPT. Only a thrown error or an org with no active member RELEASES the
 *      claim (then the host backs off 10 min in the isolate). A claim whose
 *      own response is lost is left in place (alert_id NULL, no alert) — a
 *      lost claim response is indistinguishable from a lost race;
 *   8. re-check closed hosts (bounded): for every CLONE key the flush wrote
 *      whose host is already claimed and whose alert the customer closed
 *      (resolved / false_positive), queue a fresh target-only capture — at
 *      most once per host per 72 h and at most 10 per beacon per UTC day,
 *      both inside one atomic UPDATE (CLONE_HOST_RECHECK_CLAIM_SQL). Whether
 *      the host alerts again is decided by what that capture SHOWS, not by
 *      how many hits arrive: lib/clone-beacon-alerts.ts raises ONE new alert
 *      per capture that finds a login form (an attacker can't burn it
 *      without serving a phishing page).
 * Visitor buckets are HMAC digests of the /24 or /48, counted per isolate and
 * summed across isolates — an UPPER bound that one attacker can inflate, so
 * they are counters only and gate nothing.
 *
 * Rotating JWT_SECRET invalidates every embedded beacon token (they are MAC'd
 * under a JWT_SECRET subkey — lib/clone-beacon.ts): each then reads as an
 * unknown token until the customer re-embeds a new one.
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
  CLONE_HOST_DAILY_CAP,
  CloneBeaconHitCoalescer,
  type BeaconHitKind,
  type CloneBeaconHitsDelta,
  type CloneBeaconRecord,
  classifyBeaconHit,
  cloneBeaconHitsUpsertStmt,
  cloneBeaconHostClaimStmt,
  cloneHostDailyCapReached,
  extractRequestHosts,
  isIgnoredHost,
  isLikelyBrowserImageFetch,
  loadBrandOfficialRows,
  lookupCloneBeacon,
  parseBeaconPath,
  preclassifyBeaconHit,
  utcDayBounds,
  verifyBeaconToken,
  visitorBucketHash,
  type BrandOfficialRow,
} from "../lib/clone-beacon";
import {
  CLONE_BEACON_ALERT_TYPE,
  CLONE_BEACON_SOURCE_TYPE,
  CLOSED_ALERT_STATUSES,
  buildCloneBeaconAlertContent,
  cloneBeaconEventData,
  cloneCaptureNote,
  errMsg,
  evaluateFinishedCloneCapture,
  findExistingCloneAlert,
  overloadOnly,
  queueCloneTargetCapture,
  type CloneCaptureLoginResult,
} from "../lib/clone-beacon-alerts";
import { sqliteUtc } from "../lib/contact-rate";
import { getReadSession, getWriteDb } from "../lib/db";
import { pageFetchHostStaticBlockReason } from "../lib/url-guard";
import { createAlert } from "../lib/alerts";
import { resolveAlertUserForOrg } from "../lib/alert-recipient";
import { agentOutputsStore } from "../db/agent-outputs";

export {
  CLONE_BEACON_SOURCE_TYPE,
  CLOSED_ALERT_STATUSES,
  buildCloneBeaconAlertContent,
  defangHost,
  type CloneBeaconAlertDetails,
} from "../lib/clone-beacon-alerts";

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

/** (org|brand|host) keys whose claim was WON in this isolate or found
 *  already claimed (never a cap-race miss), so a busy clone costs no cap
 *  read / claim per hit. */
const claimMemo = new Map<string, number>();
const CLAIM_MEMO_TTL_MS = 60 * 60_000;

/** (org|brand|host) whose claim was RELEASED (no alert could be created):
 *  backed off in the isolate so retries are bounded. */
const releasedMemo = new Map<string, number>();
export const CLAIM_RELEASE_BACKOFF_MS = 10 * 60_000;

/** (org|brand) → { owned, at }: org_brands ownership, cached 10 min. */
const ownershipMemo = new Map<string, { owned: boolean; at: number }>();
const OWNERSHIP_MEMO_TTL_MS = 10 * 60_000;

/** (org|brand|host) → last re-check evaluation in this isolate. */
const recheckMemo = new Map<string, number>();
const RECHECK_MEMO_TTL_MS = 10 * 60_000;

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
  releasedMemo.clear();
  ownershipMemo.clear();
  recheckMemo.clear();
  capDiagMemo.clear();
  defaultState.limiter = new BeaconRequestLimiter();
  defaultState.coalescer = new CloneBeaconHitCoalescer();
}

// ─── Processing ───────────────────────────────────────────────────────

/** Wall-clock budget for one hit's background work (waitUntil ≈ 30 s). */
export const CLONE_BEACON_WORK_BUDGET_MS = 20_000;
/** Deltas written per flush (one D1 batch); the rest stay due for the next hit. */
export const CLONE_BEACON_FLUSH_MAX_DELTAS = 50;
/** Flushed clone keys evaluated for a re-check per call. */
export const RECHECK_EVAL_MAX_PER_FLUSH = 5;
/** A host is re-checked (re-captured) at most once per this many hours. */
export const RECHECK_HOST_INTERVAL_HOURS = 72;
/** Re-check captures per beacon per UTC day. */
export const RECHECK_DAILY_CAP_PER_BEACON = 10;
/** The re-check's capture ignores captures of the page older than this. */
export const RECHECK_CAPTURE_DEDUP_HOURS = 12;

export type CloneBeaconHitOutcome =
  | "rate_limited"
  | "malformed"
  | "lookup_failed"
  | "unknown_token"
  | "not_browser"
  | "dropped"
  | "counted"
  | "claim_blocked_host"
  | "claim_backoff"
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
  firstSighting?: FirstSightingResult;
  rechecks?: RecheckResult[];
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
      if (claim.firstSighting) result.firstSighting = claim.firstSighting;
      if (claim.outcome === "claimed") claimedKey = `${beacon.org_id}|${beacon.brand_id}|${host}`;
    }

    // 8. Re-check closed hosts that keep receiving clone hits (flushed clone keys only).
    const rechecks: RecheckResult[] = [];
    let evaluated = 0;
    for (const d of f.written) {
      if (evaluated >= RECHECK_EVAL_MAX_PER_FLUSH || clock() >= deadline) break;
      if (d.kind !== "clone" || !d.owner || d.host === CLONE_BEACON_OTHER_HOST || !d.host) continue;
      const key = `${d.owner.orgId}|${d.owner.brandId}|${d.host}`;
      if (key === claimedKey) continue;
      const at = recheckMemo.get(key);
      if (at !== undefined && now - at < RECHECK_MEMO_TTL_MS) continue;
      boundedPut(recheckMemo, key, now);
      evaluated++;
      const r = await maybeRecheckCloneHost(env, writeDb, d, now, deadline);
      if (r) rechecks.push(r);
    }
    if (rechecks.length > 0) result.rechecks = rechecks;
    return result;
  } catch {
    return { outcome: "error" };
  }
}

// ─── Claim ────────────────────────────────────────────────────────────

interface ClaimOutcome {
  /** undefined = nothing decided (a read failed): the hit stays `counted`. */
  outcome?: CloneBeaconHitOutcome;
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
    const relAt = releasedMemo.get(memoKey);
    if (relAt !== undefined && now - relAt < CLAIM_RELEASE_BACKOFF_MS) return { outcome: "claim_backoff" };

    // The beacon is the ORG's opt-in for ITS brand: a beacon row pointing at
    // a brand the org does not hold raises nothing.
    try {
      if (!(await brandOwnedByOrg(readDb, beacon.org_id, beacon.brand_id, now))) return { outcome: "brand_not_owned" };
    } catch {
      return {}; // can't check ownership → don't claim
    }

    // Pre-check on the PRIMARY (a lagging replica could under-count and the
    // "reached" answer is memoized for the day). The claim enforces the cap
    // again atomically.
    try {
      if (await cloneHostDailyCapReached(writeDb, beacon.id, day)) {
        await noteCloneBeaconCapReached(env, beacon, day);
        return { outcome: "claim_cap_reached" };
      }
    } catch {
      return {}; // can't check the cap → don't claim
    }

    let changes = 0;
    try {
      const firstSeen = sqliteUtc(now);
      const r = await overloadOnly(
        () => cloneBeaconHostClaimStmt(writeDb, {
          orgId: beacon.org_id, brandId: beacon.brand_id, host, beaconId: beacon.id, firstSeen, displayHost,
        }).run(),
        deadline,
      );
      changes = Number(r.meta?.changes ?? 0);
    } catch {
      // Nothing claimed, or the claim's response was lost (the row then stays
      // with alert_id NULL and no alert — see the module doc). A later hit retries.
      return {};
    }
    if (changes !== 1) {
      // 0 rows: the host is already claimed (a genuine conflict — memoize)
      // or the cap filled between pre-check and claim (not memoized).
      try {
        const existing = await writeDb.prepare(
          `SELECT 1 AS ok FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ?`,
        ).bind(beacon.org_id, beacon.brand_id, host).first<{ ok: number }>();
        if (existing) {
          boundedPut(claimMemo, memoKey, now);
          return { outcome: "claim_not_won" };
        }
      } catch {
        return {};
      }
      await noteCloneBeaconCapReached(env, beacon, day);
      return { outcome: "claim_cap_reached" };
    }
    boundedPut(claimMemo, memoKey, now);

    const firstSighting = await recordFirstCloneSighting(env, writeDb, beacon, host, displayHost, sqliteUtc(now), {
      now: new Date(now), deadline, waitUntil,
    });
    if (!firstSighting.alertId) {
      // No alert and none to resolve (no active member, or a write error) →
      // release the claim so a later hit retries, after a 10-min back-off.
      claimMemo.delete(memoKey);
      boundedPut(releasedMemo, memoKey, now);
      try {
        await overloadOnly(
          () => writeDb.prepare(
            `DELETE FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ? AND alert_id IS NULL`,
          ).bind(beacon.org_id, beacon.brand_id, host).run(),
          deadline,
        );
        firstSighting.released = true;
      } catch (err) {
        firstSighting.errors.push(`release: ${errMsg(err)}`);
      }
      return { outcome: "claim_released", firstSighting };
    }
    return { outcome: "claimed", firstSighting };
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
      `${CLONE_HOST_DAILY_CAP} new clone hosts on ${day}. Further new hosts today are counted but raise no alert. ` +
      `A flood of forged Referers can cause this; hosts already claimed are still counted and re-checked.`;
    const details = JSON.stringify({
      org_id: beacon.org_id, brand_id: beacon.brand_id, token_prefix: tokenPrefix, label: beacon.label, day,
      daily_cap: CLONE_HOST_DAILY_CAP,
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

export interface FirstSightingResult {
  alertId: string | null;
  /** The alert already existed (createAlert deduped; resolved by lookup). */
  existingAlert?: boolean;
  /** The capture queued by this sighting. */
  captureId: string | null;
  /** The existing capture of the page when the enqueue was deduped. */
  existingCaptureId?: string | null;
  /** The claim was released because no alert was created or found. */
  released?: boolean;
  /** Login-form verdicts acted on at once (an already-finished existing capture). */
  loginChecks?: CloneCaptureLoginResult[];
  errors: string[];
}

/**
 * The claim winner's work: alert, target-only capture, stamps. Never throws.
 * The alert comes first. When createAlert dedupes (an alert for this org /
 * brand / host already exists) that alert is looked up and used. When there
 * is no alert to use (no active member, a write error) nothing else is done
 * and the caller releases the claim. The capture and stamps are best effort.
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
          alertType: CLONE_BEACON_ALERT_TYPE,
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
          eventData: cloneBeaconEventData(displayHost, "unverified"),
        }, { env, waitUntil: opts.waitUntil }),
        opts.deadline,
      );
      if (!out.alertId) {
        // Deduped: resolve the existing alert instead of releasing + looping.
        out.alertId = await findExistingCloneAlert(writeDb, beacon.org_id, beacon.brand_id, host, []);
        if (out.alertId) out.existingAlert = true;
        else out.errors.push("alert: not created and no existing alert found");
      }
    }
  } catch (err) {
    out.errors.push(`alert: ${errMsg(err)}`);
  }
  if (!out.alertId) return out;

  // Target-only page capture (no threats row — see the module doc).
  const url = await queueCloneTargetCapture(writeDb, displayHost, opts.now, opts.deadline, out);
  const captureRef = out.captureId ?? out.existingCaptureId ?? null;

  // Stamps: the host row's alert id + capture id; the capture id in the
  // STAFF-ONLY note.
  try {
    const stmts: D1PreparedStatement[] = [
      writeDb.prepare(
        `UPDATE clone_beacon_hosts SET alert_id = ?, capture_id = COALESCE(?, capture_id)
          WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(out.alertId, captureRef, beacon.org_id, beacon.brand_id, host),
    ];
    const note = cloneCaptureNote("Clone beacon lead (unverified Referer).", url, out.captureId, out.existingCaptureId);
    if (note) {
      stmts.push(writeDb.prepare(
        `UPDATE alerts SET staff_notes = ? WHERE id = ? AND staff_notes IS NULL`,
      ).bind(note, out.alertId));
    }
    await overloadOnly(() => writeDb.batch(stmts), opts.deadline);
    // An already-finished existing capture never runs its finalize hook
    // again: evaluate its stored verdict now.
    if (!out.captureId && out.existingCaptureId) {
      const checks = await evaluateFinishedCloneCapture(env, writeDb, out.existingCaptureId, opts.now.getTime(), opts.deadline);
      if (checks.length > 0) out.loginChecks = checks;
    }
  } catch (err) {
    out.errors.push(`stamp: ${errMsg(err)}`);
  }
  return out;
}

// ─── Re-check closed hosts (bounded) ──────────────────────────────────

export interface RecheckResult {
  host: string;
  outcome: "not_due" | "queued" | "failed";
  captureId?: string | null;
  existingCaptureId?: string | null;
  loginChecks?: CloneCaptureLoginResult[];
  errors?: string[];
}

/**
 * Claim a re-check for one claimed host, atomically: the host's alert is
 * CLOSED by the customer, its last re-check (if any) is ≥ 72 h old, and the
 * host's beacon has queued fewer than RECHECK_DAILY_CAP_PER_BEACON re-checks
 * this UTC day (bounded range seek on idx_clone_beacon_hosts_beacon_recapture,
 * correlated on the row's own beacon_id). One statement, so concurrent
 * isolates can't overshoot either bound. 11 binds: stamp, org, brand, host,
 * the two closed statuses, the 72 h cutoff, day start, day end, cap, cap.
 */
export const CLONE_HOST_RECHECK_CLAIM_SQL =
  `UPDATE clone_beacon_hosts SET last_recapture_at = ?
    WHERE org_id = ? AND brand_id = ? AND host = ?
      AND alert_id IS NOT NULL
      AND (SELECT a.status FROM alerts a WHERE a.id = clone_beacon_hosts.alert_id) IN (?, ?)
      AND (last_recapture_at IS NULL OR last_recapture_at <= ?)
      AND (SELECT COUNT(*) FROM (
             SELECT 1 FROM clone_beacon_hosts x
              WHERE x.beacon_id = clone_beacon_hosts.beacon_id
                AND x.last_recapture_at >= ? AND x.last_recapture_at < ?
              LIMIT ?)) < ?`;

export function cloneHostRecheckClaimStmt(
  db: Pick<D1Database, "prepare">,
  c: { orgId: number; brandId: string; host: string; now: number; dailyCap?: number; intervalHours?: number },
): D1PreparedStatement {
  const cap = c.dailyCap ?? RECHECK_DAILY_CAP_PER_BEACON;
  const stamp = sqliteUtc(c.now);
  const cutoff = sqliteUtc(c.now - (c.intervalHours ?? RECHECK_HOST_INTERVAL_HOURS) * 3_600_000);
  const { start, end } = utcDayBounds(stamp.slice(0, 10));
  const [closedA, closedB] = CLOSED_ALERT_STATUSES;
  return db.prepare(CLONE_HOST_RECHECK_CLAIM_SQL).bind(
    stamp, c.orgId, c.brandId, c.host, closedA, closedB, cutoff, start, end, cap, cap,
  );
}

/**
 * A flush wrote a clone row for `d.host`. If the host is claimed, its alert
 * closed, and the re-check bounds allow (CLONE_HOST_RECHECK_CLAIM_SQL), queue
 * a fresh target-only capture and point the host row at it — whether the
 * host alerts again is decided when THAT capture finalizes
 * (lib/clone-beacon-alerts.ts). Returns null when nothing was due (most
 * calls). When the capture can't be queued the stamp is cleared so a later
 * flush retries. Never throws.
 */
export async function maybeRecheckCloneHost(
  env: Env,
  writeDb: D1Database,
  d: CloneBeaconHitsDelta,
  now: number,
  deadline: number,
): Promise<RecheckResult | null> {
  const owner = d.owner;
  if (!owner) return null;
  let stampedAt: string;
  try {
    const stmt = cloneHostRecheckClaimStmt(writeDb, { orgId: owner.orgId, brandId: owner.brandId, host: d.host, now });
    stampedAt = sqliteUtc(now);
    const r = await overloadOnly(() => stmt.run(), deadline);
    if (Number(r.meta?.changes ?? 0) !== 1) return null;
  } catch (err) {
    return { host: d.host, outcome: "failed", errors: [`claim: ${errMsg(err)}`] };
  }

  const out: RecheckResult & { captureId: string | null; errors: string[] } = {
    host: d.host, outcome: "failed", captureId: null, errors: [],
  };
  let displayHost = d.host;
  try {
    const row = await writeDb.prepare(
      `SELECT COALESCE(display_host, host) AS display_host FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ?`,
    ).bind(owner.orgId, owner.brandId, d.host).first<{ display_host: string }>();
    if (row?.display_host) displayHost = row.display_host;
  } catch { /* fall back to the matching host */ }

  await queueCloneTargetCapture(writeDb, displayHost, new Date(now), deadline, out, RECHECK_CAPTURE_DEDUP_HOURS);
  const captureRef = out.captureId ?? out.existingCaptureId ?? null;
  if (!captureRef) {
    // Nothing to watch: un-stamp so a later flush retries (bounded by the
    // in-isolate re-check memo).
    try {
      await overloadOnly(
        () => writeDb.prepare(
          `UPDATE clone_beacon_hosts SET last_recapture_at = NULL
            WHERE org_id = ? AND brand_id = ? AND host = ? AND last_recapture_at = ?`,
        ).bind(owner.orgId, owner.brandId, d.host, stampedAt).run(),
        deadline,
      );
    } catch (err) {
      out.errors.push(`release: ${errMsg(err)}`);
    }
    return out;
  }
  try {
    await overloadOnly(
      () => writeDb.prepare(
        `UPDATE clone_beacon_hosts SET capture_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(captureRef, owner.orgId, owner.brandId, d.host).run(),
      deadline,
    );
    out.outcome = "queued";
  } catch (err) {
    out.errors.push(`stamp: ${errMsg(err)}`);
    return out;
  }
  if (!out.captureId && out.existingCaptureId) {
    const checks = await evaluateFinishedCloneCapture(env, writeDb, out.existingCaptureId, now, deadline);
    if (checks.length > 0) out.loginChecks = checks;
  }
  const { errors, ...rest } = out;
  return errors.length > 0 ? out : rest;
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
