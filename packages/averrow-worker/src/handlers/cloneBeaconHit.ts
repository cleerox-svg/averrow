/**
 * GET /r/<token>.gif — the clone beacon hit route (the detection library is
 * lib/clone-beacon.ts, the capture-state alerts lib/clone-beacon-alerts.ts,
 * the overflow reservoir + Navigator sweeps lib/clone-beacon-sweeps.ts,
 * migrations 0351 – 0354).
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
 *      diagnostic is written to agent_outputs; every further new host of the
 *      day is offered ONCE per isolate to the beacon-day's reservoir sample —
 *      sampleCloneOverflowHost, 10 slots, crypto-random, so an attacker who
 *      burns the cap can't pick which later hosts are kept; Navigator's
 *      overflow sweep captures up to 5 of them after the day ends and a
 *      live_login / password_field capture claims the host past the cap and
 *      alerts, 1 – 2 days late; a flood of forged hosts dilutes a real
 *      host's chance to ~5 / n) → atomic
 *      claim. A claim that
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
 *   8. hits never re-check a host. Claimed hosts whose alert the customer
 *      closed are re-checked by Navigator's re-check sweep
 *      (lib/clone-beacon-sweeps.ts: per-beacon round-robin, ≤ 10 per beacon
 *      per UTC day, ≥ 72 h apart), and whether a host alerts again is decided
 *      by what that capture SHOWS (live_login / password_field), not by how
 *      many hits arrive. Every capture-based path sees only what the page
 *      serves our crawler: a kit that cloaks crawlers defeats them (the
 *      first-visit alert needs no capture).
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
 *     staff_notes). An existing capture is reused only when its verdict has
 *     this brand in context (an in-flight target-only capture, or a feed
 *     capture of a threat on the brand — TARGET_ONLY_REUSABLE_SQL); a
 *     finished target-only one is replaced by a fresh capture
 *     (followDedupedCapture). A target-only capture is never takedown evidence and
 *     never suppresses a feed threat's own capture (lib/page-capture.ts).
 * Promotion of a verified clone into a threat is a follow-up.
 */

import type { Env } from "../types";
import {
  BeaconRequestLimiter,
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
  verifyBeaconToken,
  visitorBucketHash,
  type BrandOfficialRow,
} from "../lib/clone-beacon";
import {
  CLONE_BEACON_ALERT_TYPE,
  CLONE_BEACON_SOURCE_TYPE,
  buildCloneBeaconAlertContent,
  cloneBeaconEventData,
  cloneCaptureNote,
  errMsg,
  followDedupedCapture,
  findExistingCloneAlert,
  overloadOnly,
  queueCloneTargetCapture,
  type CloneCaptureLoginResult,
} from "../lib/clone-beacon-alerts";
import { resetCloneOverflowSampleState, sampleCloneOverflowHost, writeCloneBeaconCapDiag, type OverflowSampleResult } from "../lib/clone-beacon-sweeps";
import { sqliteUtc } from "../lib/contact-rate";
import { getReadSession, getWriteDb } from "../lib/db";
import { pageFetchHostStaticBlockReason } from "../lib/url-guard";
import { createAlert } from "../lib/alerts";
import { resolveAlertUserForOrg } from "../lib/alert-recipient";

export {
  CLONE_BEACON_SOURCE_TYPE,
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

/** (beacon|day|host) already offered to the overflow reservoir in this isolate. */
const overflowMemo = new Set<string>();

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
  overflowMemo.clear();
  resetCloneOverflowSampleState();
  capDiagMemo.clear();
  defaultState.limiter = new BeaconRequestLimiter();
  defaultState.coalescer = new CloneBeaconHitCoalescer();
}

// ─── Processing ───────────────────────────────────────────────────────

/** Wall-clock budget for one hit's background work (waitUntil ≈ 30 s). */
export const CLONE_BEACON_WORK_BUDGET_MS = 20_000;
/** Deltas written per flush (one D1 batch); the rest stay due for the next hit. */
export const CLONE_BEACON_FLUSH_MAX_DELTAS = 50;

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
  /** A past-the-cap new host offered to the overflow reservoir. */
  overflow?: OverflowSampleResult;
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

    // 7. First clone sighting (or, past the daily cap, the overflow reservoir).
    if (kind === "clone") {
      const claim = await claimCloneHost(env, writeDb, readDb, beacon, host, displayHost || host, day, now, deadline, deps.waitUntil);
      result.outcome = claim.outcome ?? result.outcome;
      if (claim.firstSighting) result.firstSighting = claim.firstSighting;
      if (claim.overflow) result.overflow = claim.overflow;
    }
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
  overflow?: OverflowSampleResult;
}

/** Past the daily cap: note the cap (once per beacon-day) and offer the host
 *  to the reservoir once per isolate. Never throws. */
async function capReached(
  env: Env,
  writeDb: D1Database,
  beacon: CloneBeaconRecord,
  host: string,
  displayHost: string,
  day: string,
  now: number,
  deadline: number,
): Promise<ClaimOutcome> {
  await noteCloneBeaconCapReached(env, beacon, day);
  const key = `${beacon.id}|${day}|${host}`;
  if (overflowMemo.has(key)) return { outcome: "claim_cap_reached" };
  boundedAdd(overflowMemo, key);
  const overflow = await sampleCloneOverflowHost(writeDb, {
    beaconId: beacon.id, orgId: beacon.org_id, brandId: beacon.brand_id, host, displayHost, day, now, deadline,
  });
  return { outcome: "claim_cap_reached", overflow };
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
        return await capReached(env, writeDb, beacon, host, displayHost, day, now, deadline);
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
      return await capReached(env, writeDb, beacon, host, displayHost, day, now, deadline);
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
 * agentOutputsStore; row built by lib/clone-beacon-sweeps.ts
 * cloneBeaconCapDiagRow — Navigator's overflow sweep later rewrites it with
 * up to 10 sampled overflow hosts). At most once per beacon per day: an
 * in-isolate memo, then a KV stamp (2-day TTL), then a deterministic row id
 * with ON CONFLICT DO NOTHING. Best effort; never throws. Names the beacon by
 * label + org + brand and only the first 8 token characters.
 */
export async function noteCloneBeaconCapReached(env: Env, beacon: CloneBeaconRecord, day: string): Promise<boolean> {
  const memo = `${beacon.id}|${day}`;
  if (capDiagMemo.has(memo)) return false;
  boundedAdd(capDiagMemo, memo);
  try {
    const kvKey = cloneBeaconCapDiagKvKey(beacon.id, day);
    if ((await env.CACHE.get(kvKey)) !== null) return false;
    await env.CACHE.put(kvKey, "1", { expirationTtl: 2 * 86_400 });
    await writeCloneBeaconCapDiag(env, {
      beaconId: beacon.id, orgId: beacon.org_id, brandId: beacon.brand_id, label: beacon.label, day,
    }, "insert");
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
  /** A fresh capture queued because the deduped one finished without this brand in context. */
  refreshedCaptureId?: string;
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
  const url = await queueCloneTargetCapture(writeDb, displayHost, beacon.brand_id, opts.now, opts.deadline, out);
  const captureRef = out.captureId ?? out.existingCaptureId ?? null;

  // Stamps: the host row's alert id + capture id; then (once a deduped
  // capture is resolved, so the note names the capture that will actually
  // judge the page) the capture id in the STAFF-ONLY note.
  try {
    await overloadOnly(() => writeDb.prepare(
      `UPDATE clone_beacon_hosts SET alert_id = ?, capture_id = COALESCE(?, capture_id)
        WHERE org_id = ? AND brand_id = ? AND host = ?`,
    ).bind(out.alertId, captureRef, beacon.org_id, beacon.brand_id, host).run(), opts.deadline);
  } catch (err) {
    out.errors.push(`stamp: ${errMsg(err)}`);
    return out;
  }
  // An already-finished existing capture never runs its finalize hook
  // again: a feed capture of this brand is evaluated now; a target-only
  // one judged without this brand is replaced by a fresh capture.
  if (!out.captureId && out.existingCaptureId) {
    const f = await followDedupedCapture(env, writeDb, out.existingCaptureId, {
      displayHost, brandId: beacon.brand_id, now: opts.now.getTime(), deadline: opts.deadline,
      restamp: (id) => writeDb.prepare(
        `UPDATE clone_beacon_hosts SET capture_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(id, beacon.org_id, beacon.brand_id, host),
    });
    if (f.checks && f.checks.length > 0) out.loginChecks = f.checks;
    if (f.freshCaptureId) out.refreshedCaptureId = f.freshCaptureId;
    if (f.errors) out.errors.push(...f.errors);
  }
  const note = out.refreshedCaptureId
    ? cloneCaptureNote(CLONE_LEAD_NOTE_PREFIX, url, out.refreshedCaptureId, null)
    : cloneCaptureNote(CLONE_LEAD_NOTE_PREFIX, url, out.captureId, out.existingCaptureId);
  if (note) {
    try {
      // The lead note goes FIRST: the evaluation above may already have
      // appended a "shows a login form" note. Written once per alert.
      await overloadOnly(() => writeDb.prepare(CLONE_LEAD_NOTE_SQL).bind(note, note, out.alertId, CLONE_LEAD_NOTE_PREFIX).run(), opts.deadline);
    } catch (err) {
      out.errors.push(`note: ${errMsg(err)}`);
    }
  }
  return out;
}

/** Prefix of the first-sighting staff note. */
const CLONE_LEAD_NOTE_PREFIX = "Clone beacon lead (unverified Referer).";
/** Put the lead note at the head of staff_notes, once per alert. 4 binds:
 *  note ×2, alert id, prefix. */
export const CLONE_LEAD_NOTE_SQL =
  `UPDATE alerts SET staff_notes = CASE WHEN staff_notes IS NULL OR staff_notes = '' THEN ?
                                       ELSE ? || char(10) || staff_notes END
    WHERE id = ? AND (staff_notes IS NULL OR instr(staff_notes, ?) = 0)`;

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
