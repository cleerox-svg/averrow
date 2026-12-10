/**
 * GET /r/<token>.gif — the clone beacon hit route (PR 2 of the feature; the
 * detection library is lib/clone-beacon.ts, migration 0351).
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
 * Work order (processCloneBeaconHit):
 *   1. per-IP-bucket limiter (in-isolate) — BEFORE any KV / D1 work;
 *   2. token → beacon (lookupCloneBeacon; org_id / brand_id come only from
 *      the clone_beacons row, never from the request);
 *   3. isLikelyBrowserImageFetch — a noise filter: a non-browser hit is not
 *      counted at all;
 *   4. host from Referer / Origin → preclassify; only when needed the
 *      brand-scoped official-domain read + classifyBeaconHit (`unknown` =
 *      the read failed → counted, never claimed);
 *   5. coalesced daily counters, flushed through the hits upsert on the
 *      PRIMARY (never a read session), overload-only retry;
 *   6. kind `clone` only: static SSRF host block → per-beacon daily cap →
 *      atomic claim; the claim winner records the first sighting
 *      (recordFirstCloneSighting).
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
 *     host was reported by a visitor's browser and is unverified;
 *   - a TARGET-ONLY page capture (page_captures.threat_id NULL) of
 *     https://<host>/, so staff get a screenshot to verify against (its id
 *     is written to the alert's staff-only staff_notes) and, through
 *     page_capture_targets, any feed threat later reported for the host
 *     picks the evidence up.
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
  extractRequestHost,
  isIgnoredHost,
  isLikelyBrowserImageFetch,
  loadBrandOfficialRows,
  lookupCloneBeacon,
  parseBeaconPath,
  preclassifyBeaconHit,
  visitorBucketHash,
  type BrandOfficialRow,
} from "../lib/clone-beacon";
import { sqliteUtc } from "../lib/contact-rate";
import { D1_OVERLOAD_RETRY_BASE_MS, isD1OverloadError, withD1Retry } from "../lib/d1-retry";
import { getReadSession, getWriteDb } from "../lib/db";
import { pageFetchHostStaticBlockReason } from "../lib/url-guard";
import { captureTargetUrl, enqueueAutoCaptureStmt, newCaptureId } from "../lib/page-capture";
import { createAlert } from "../lib/alerts";
import { resolveAlertUserForOrg } from "../lib/alert-recipient";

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
 *  outcome), so a busy clone costs no cap read / claim per hit. */
const claimMemo = new Map<string, number>();
const CLAIM_MEMO_TTL_MS = 60 * 60_000;
const CLAIM_MEMO_MAX = 5000;

/** Test hook: reset the limiter / coalescer / claim memo. */
export function resetCloneBeaconHitState(): void {
  claimMemo.clear();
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

export type CloneBeaconHitOutcome =
  | "rate_limited"
  | "malformed"
  | "lookup_failed"
  | "unknown_token"
  | "not_browser"
  | "dropped"
  | "counted"
  | "claim_blocked_host"
  | "claim_cap_reached"
  | "claim_not_won"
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

async function flushDue(writeDb: D1Database, c: CloneBeaconHitCoalescer, now: number, deadline: number): Promise<{ n: number; error?: string }> {
  const deltas: CloneBeaconHitsDelta[] = c.drain(now);
  if (deltas.length === 0) return { n: 0 };
  try {
    await overloadOnly(() => writeDb.batch(deltas.map((d) => cloneBeaconHitsUpsertStmt(writeDb, d))), deadline);
    return { n: deltas.length };
  } catch (err) {
    // Lost counts are acceptable (counters, not evidence).
    return { n: 0, error: err instanceof Error ? err.message : String(err) };
  }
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

    const token = parseBeaconPath(new URL(request.url).pathname);
    if (!token) return { outcome: "malformed" };

    const readDb = deps.readDb ?? getReadSession(env, { bookmark: null });
    const writeDb = deps.writeDb ?? getWriteDb(env, { bookmark: null });

    // 2. Token → beacon. org_id / brand_id come only from this row. Primary,
    //    not the replica: a lagging replica could re-cache a revoked beacon
    //    (KV-cached, so this read is rare).
    let beacon: CloneBeaconRecord | null;
    try {
      beacon = await lookupCloneBeacon({ kv: env.CACHE, db: writeDb, nowMs: clock }, token);
    } catch {
      return { outcome: "lookup_failed" };
    }
    if (!beacon) return { outcome: "unknown_token" };

    // 3. Noise filter: non-browser hits are not counted at all.
    if (!isLikelyBrowserImageFetch(request)) return { outcome: "not_browser" };

    // 4. Classify.
    const host = extractRequestHost(request);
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

    // 5. Count (coalesced) and flush due keys on the primary.
    const day = sqliteUtc(now).slice(0, 10);
    let bucket: string | null = null;
    try {
      bucket = await visitorBucketHash(env, ip, day);
    } catch {
      bucket = null;
    }
    const stored = storedHost(kind, host);
    const added = coal.add({ beaconId: beacon.id, host: stored, day, kind, bucket }, now);
    const result: CloneBeaconHitResult = { outcome: added.accepted ? "counted" : "dropped", kind, host: stored };
    if (added.due) {
      const f = await flushDue(writeDb, coal, now, deadline);
      result.flushed = f.n;
      if (f.error) result.flushError = f.error;
    }

    // 6. First clone sighting.
    if (kind !== "clone") return result;
    if (pageFetchHostStaticBlockReason(host) !== null) return { ...result, outcome: "claim_blocked_host" };

    const memoKey = `${beacon.org_id}|${beacon.brand_id}|${host}`;
    const memoAt = claimMemo.get(memoKey);
    if (memoAt !== undefined && now - memoAt < CLAIM_MEMO_TTL_MS) return { ...result, outcome: "claim_not_won" };

    try {
      if (await cloneHostDailyCapReached(readDb, beacon.id, day)) return { ...result, outcome: "claim_cap_reached" };
    } catch {
      return result; // can't check the cap → don't claim
    }

    let changes = 0;
    try {
      const firstSeen = sqliteUtc(now);
      const r = await overloadOnly(
        () => cloneBeaconHostClaimStmt(writeDb, {
          orgId: beacon.org_id, brandId: beacon.brand_id, host, beaconId: beacon.id, firstSeen,
        }).run(),
        deadline,
      );
      changes = Number(r.meta?.changes ?? 0);
    } catch {
      return result; // nothing claimed; a later hit retries
    }
    if (claimMemo.size >= CLAIM_MEMO_MAX) claimMemo.clear();
    claimMemo.set(memoKey, now);
    if (changes !== 1) return { ...result, outcome: "claim_not_won" };

    const firstSighting = await recordFirstCloneSighting(env, writeDb, readDb, beacon, host, sqliteUtc(now), {
      now: new Date(now), deadline, waitUntil: deps.waitUntil,
    });
    return { ...result, outcome: "claimed", firstSighting };
  } catch {
    return { outcome: "error" };
  }
}

// ─── First sighting ───────────────────────────────────────────────────

export const CLONE_BEACON_SOURCE_TYPE = "clone_beacon";

export interface FirstSightingResult {
  alertId: string | null;
  captureId: string | null;
  errors: string[];
}

/** Customer-visible alert text. Names the host and that it is unverified;
 *  never the token or how the signal is produced. */
export function buildCloneBeaconAlertContent(host: string, firstSeen: string, label: string | null): {
  title: string;
  summary: string;
  details: { host: string; first_seen: string; beacon_label: string | null; verification: "unverified" };
} {
  return {
    title: `Possible copy of your login page on ${host}`,
    summary:
      `A visitor's browser reported that your login page was served from ${host}, a host that is not one of your verified domains. ` +
      `The host was reported by the visitor's browser and has not been verified: treat this as a lead to verify, not a confirmed phishing site.`,
    details: { host, first_seen: firstSeen, beacon_label: label, verification: "unverified" },
  };
}

function msg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/**
 * The claim winner's work: alert, target-only capture, stamps. Each step is
 * best effort and never throws; a failure under-emits (the claim is not
 * re-run, so a lost alert stays lost — clone_beacon_hosts.alert_id stays
 * NULL, the marker a repair sweep would key on).
 */
export async function recordFirstCloneSighting(
  env: Env,
  writeDb: D1Database,
  readDb: Pick<D1Database, "prepare">,
  beacon: CloneBeaconRecord,
  host: string,
  firstSeen: string,
  opts: { now: Date; deadline: number; waitUntil?: (p: Promise<unknown>) => void },
): Promise<FirstSightingResult> {
  const out: FirstSightingResult = { alertId: null, captureId: null, errors: [] };

  let label: string | null = null;
  try {
    const row = await readDb.prepare(`SELECT label FROM clone_beacons WHERE id = ?`).bind(beacon.id).first<{ label: string | null }>();
    label = row?.label ? row.label.slice(0, 100) : null;
  } catch (err) {
    out.errors.push(`label: ${msg(err)}`);
  }

  // Alert (org-private; auto-triage has no rule for this source type, so it
  // is never auto-dismissed).
  try {
    const userId = await resolveAlertUserForOrg(env, beacon.org_id);
    if (!userId) {
      out.errors.push("alert: org has no active member");
    } else {
      const content = buildCloneBeaconAlertContent(host, firstSeen, label);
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
          dedupeBySource: { excludeStatuses: [], matchOrgAndBrand: true },
          eventData: { host, verification: "unverified" },
        }, { env, waitUntil: opts.waitUntil }),
        opts.deadline,
      );
    }
  } catch (err) {
    out.errors.push(`alert: ${msg(err)}`);
  }

  // Target-only page capture (no threats row — see the module doc).
  const url = captureTargetUrl(null, host);
  if (url) {
    try {
      const id = newCaptureId();
      const r = await overloadOnly(() => enqueueAutoCaptureStmt(writeDb, null, url, opts.now, id).run(), opts.deadline);
      if (Number(r.meta?.changes ?? 0) === 1) out.captureId = id;
    } catch (err) {
      out.errors.push(`capture: ${msg(err)}`);
    }
  }

  // Stamps: the host row's alert id; the capture id in the STAFF-ONLY note.
  try {
    const stmts: D1PreparedStatement[] = [];
    if (out.alertId) {
      stmts.push(writeDb.prepare(
        `UPDATE clone_beacon_hosts SET alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`,
      ).bind(out.alertId, beacon.org_id, beacon.brand_id, host));
      if (out.captureId) {
        const note = `Clone beacon lead (unverified Referer). Page capture ${out.captureId} queued for ${url}; ` +
          `screenshot at /api/intel/captures/${out.captureId}/screenshot once captured.`;
        stmts.push(writeDb.prepare(
          `UPDATE alerts SET staff_notes = ? WHERE id = ? AND staff_notes IS NULL`,
        ).bind(note, out.alertId));
      }
    }
    if (stmts.length > 0) await overloadOnly(() => writeDb.batch(stmts), opts.deadline);
  } catch (err) {
    out.errors.push(`stamp: ${msg(err)}`);
  }
  return out;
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
    // response is returned.
    ctx.waitUntil(Promise.resolve().then(() => processCloneBeaconHit(request, env, { waitUntil })));
  } catch {
    // Scheduling failure: the hit is lost, the response is unchanged.
  }
  return response;
}
