/**
 * Clone beacon — alert text, alert lookups and the CAPTURE-STATE-driven
 * alerts (the hit route is handlers/cloneBeaconHit.ts, the detection helpers
 * lib/clone-beacon.ts, the Navigator sweeps lib/clone-beacon-sweeps.ts,
 * migrations 0351 – 0355).
 *
 * Why capture state, not visitor counts: a beacon hit's Referer, IP and
 * User-Agent are all attacker-controlled, and visitor buckets are per-isolate
 * sums that one attacker can mint. A signal an attacker can burn cheaply
 * (forged hits) must never decide whether a host alerts beyond its first
 * sighting. What an attacker can't fake without actually serving a phishing
 * page is what Averrow's own browser sees when it renders https://<host>/:
 *
 *   - the only capture verdict that counts is `live_login / password_field`
 *     (isCloneLoginEvidence): a password field on a page that names the
 *     beacon's brand — a target-only capture is judged against the beacon's
 *     brand (page-capture-impersonation loadImpersonationContext). A kit
 *     match alone (live_login / kit_match) does NOT count — IOK rules don't
 *     say which brand a kit targets — and a bare password field (other /
 *     login_page) never counts. When a host points at a FEED capture (an
 *     enqueue that deduped to it), that capture counts only if its threat
 *     targets the host row's brand;
 *   - a beacon enqueue reuses an existing capture only when that capture's
 *     verdict has the beacon's brand in context (page-capture
 *     TARGET_ONLY_REUSABLE_SQL: an in-flight target-only capture, or a feed
 *     capture of this brand); a target-only capture that finished before the
 *     row pointed at it is replaced by a fresh one (followDedupedCapture);
 *   - every clone host's latest TARGET-ONLY page capture id is stored on its
 *     clone_beacon_hosts row (capture_id, migration 0353): at the first
 *     sighting, and at every re-check (Navigator's re-check sweep — closed
 *     hosts that keep receiving clone hits; lib/clone-beacon-sweeps.ts);
 *   - every overflow slot (a new host past the daily cap, reservoir-sampled;
 *     clone_beacon_overflow, migration 0354) that the overflow sweep picked
 *     stores its capture id the same way;
 *   - when such a capture finalizes (lib/page-capture.ts runPageCapture
 *     → onCloneBeaconCaptureFinalized), the host rows and overflow slots
 *     pointing at it are found by two partial-index seeks and, at most once
 *     per capture (login_notified_capture_id / handled_capture_id):
 *       * host alert still OPEN → a staff note is appended to it (severity
 *         is not changed: these alerts are already `high`);
 *       * host alert CLOSED by the customer (resolved / false_positive) →
 *         ONE new alert "the host you closed now serves a login form". A
 *         later capture can alert again; there is no lifetime one-shot;
 *       * host alert MISSING (no alert row) → ONE alert with first-sighting
 *         wording ("copy of your login page found on …");
 *       * overflow slot → the host is claimed (bypassing the daily cap; the
 *         claim's first_seen is the slot's sampled_at, so it never uses a
 *         slot of today's cap) and the same first-sighting alert is raised.
 *         A failed rescue (no active member, a write error) resets the slot
 *         to `rescue_pending` so a later sweep tick retries it; after
 *         CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS (3) it is settled `failed`.
 *     When createAlert dedupes (an open alert for the host already exists,
 *     e.g. one whose insert response was lost) the existing alert is
 *     resolved by a bounded idx_alerts_source read and noted instead.
 *
 * Residuals: when one target-only capture is shared by host rows of several
 * brands (two orgs claimed the same host), a page naming ANY of those brands
 * is live_login for all of them; a page that never names the brand in its
 * title / body / form host (a logo-only clone) is never a login capture; and
 * crawler cloaking (a kit that shows Averrow's browser a benign page) defeats
 * every capture-based path — only the unverified first-sighting alert stays.
 *
 * Customer-facing text defangs the host (`evil[.]com`): title, summary and
 * the event data createAlert hands to webhooks / integrations. The raw host
 * stays in alerts.details.host and in the staff-only staff_notes.
 */

import type { Env } from "../types";
import { createAlert } from "./alerts";
import { resolveAlertUserForOrg } from "./alert-recipient";
import { sqliteUtc } from "./contact-rate";
import { D1_OVERLOAD_RETRY_BASE_MS, isD1OverloadError, withD1Retry } from "./d1-retry";
import { captureTargetUrl, enqueueAutoCaptureStmt, isCloneLoginCapture, newCaptureId, recentCaptureIdForTarget } from "./page-capture";

export const CLONE_BEACON_SOURCE_TYPE = "clone_beacon";
/** createAlert alert_type of every clone-beacon alert. */
export const CLONE_BEACON_ALERT_TYPE = "phishing_detected";
/** Alert statuses that mean the customer closed the alert. */
export const CLOSED_ALERT_STATUSES: readonly string[] = ["resolved", "false_positive"];

/** Overload-only retry: D1 rejects an overloaded statement before running
 *  it, so a retry can't double-apply a write or lose a claim whose response
 *  was lost. Bounded by `deadline`. */
export function overloadOnly<T>(fn: () => Promise<T>, deadline: number): Promise<T> {
  return withD1Retry(fn, {
    retries: 2,
    overloadBaseMs: D1_OVERLOAD_RETRY_BASE_MS,
    shouldRetry: (err) => isD1OverloadError(err instanceof Error ? err.message : String(err)),
    deadline,
  });
}

export function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

// ─── Customer-facing text ─────────────────────────────────────────────

/** `evil.com` → `evil[.]com`: never a clickable / auto-linked host in
 *  customer-facing text (alert title / summary, notification, email,
 *  webhook). */
export function defangHost(host: string): string {
  return host.replace(/\./g, "[.]");
}

export interface CloneBeaconAlertDetails {
  /** RAW host (as the visitor's browser sent it). */
  host: string;
  first_seen: string;
  beacon_label: string | null;
  verification: "unverified" | "login_form_captured";
  /** Present on a capture-state re-alert. */
  previous_alert_id?: string;
}

/** First-sighting alert text. Names the host (defanged) and that it is
 *  unverified; never the token or how the signal is produced. */
export function buildCloneBeaconAlertContent(host: string, firstSeen: string, label: string | null): {
  title: string;
  summary: string;
  details: CloneBeaconAlertDetails;
} {
  const shown = defangHost(host);
  return {
    title: `Possible copy of your login page on ${shown}`,
    summary:
      `A visitor's browser reported that your login page was served from ${shown}, a host that is not one of your verified domains. ` +
      `The host was reported by the visitor's browser and has not been verified: treat this as a lead to verify, not a confirmed phishing site.`,
    details: { host, first_seen: firstSeen, beacon_label: label, verification: "unverified" },
  };
}

/** Capture-state re-alert text: the host the customer closed now serves a
 *  login form (seen by Averrow's own page capture). */
export function buildCloneBeaconLoginAlertContent(
  host: string,
  firstSeen: string,
  label: string | null,
  previousAlertId: string | null,
): { title: string; summary: string; details: CloneBeaconAlertDetails } {
  const shown = defangHost(host);
  const details: CloneBeaconAlertDetails = {
    host, first_seen: firstSeen, beacon_label: label, verification: "login_form_captured",
  };
  if (previousAlertId) details.previous_alert_id = previousAlertId;
  return {
    title: `The host you closed now serves a login form: ${shown}`,
    summary:
      `You closed an earlier alert for ${shown}. Visitors' browsers keep reporting your login page there, and Averrow's own ` +
      `capture of the page now shows a login form. ${shown} is not one of your verified domains: review it as a likely copy of your login page.`,
    details,
  };
}

/** First-sighting text backed by Averrow's own capture: a host whose alert
 *  row is missing, and an overflow host rescued past the daily cap. The page
 *  capture showed a live login form for the brand. */
export function buildCloneBeaconCapturedLoginContent(
  host: string,
  firstSeen: string,
  label: string | null,
): { title: string; summary: string; details: CloneBeaconAlertDetails } {
  const shown = defangHost(host);
  return {
    title: `Copy of your login page found on ${shown}`,
    summary:
      `A visitor's browser reported that your login page was served from ${shown}, and Averrow's own capture of the page shows ` +
      `a login form for your brand. ${shown} is not one of your verified domains: review it as a likely copy of your login page.`,
    details: { host, first_seen: firstSeen, beacon_label: label, verification: "login_form_captured" },
  };
}

/** The event data createAlert sends to webhooks / integrations (defanged). */
export function cloneBeaconEventData(host: string, verification: CloneBeaconAlertDetails["verification"]): Record<string, unknown> {
  return { host: defangHost(host), verification };
}

// ─── Alert lookups ────────────────────────────────────────────────────

/**
 * The newest clone-beacon alert of (org, brand, host) whose status is not in
 * `excludeStatuses` — the row createAlert's dedupeBySource found when it
 * returned null. Seeks idx_alerts_source (source_type, source_id); the
 * unary `+` keeps the narrowing columns off other indexes (the same shape as
 * the dedupe probe). Bounded: one host's alerts.
 */
export async function findExistingCloneAlert(
  db: Pick<D1Database, "prepare">,
  orgId: number,
  brandId: string,
  host: string,
  excludeStatuses: readonly string[],
): Promise<string | null> {
  const statusFilter = excludeStatuses.length > 0
    ? ` AND COALESCE(a.status, '') NOT IN (${excludeStatuses.map(() => "?").join(", ")})`
    : "";
  const row = await db.prepare(
    `SELECT a.id FROM alerts a
      WHERE a.source_type = ? AND a.source_id = ? AND a.alert_type = ?
        AND +a.brand_id = ? AND +a.org_id = ?${statusFilter}
      ORDER BY a.created_at DESC, a.id DESC LIMIT 1`,
  ).bind(CLONE_BEACON_SOURCE_TYPE, host, CLONE_BEACON_ALERT_TYPE, brandId, orgId, ...excludeStatuses).first<{ id: string }>();
  return row?.id ?? null;
}

/** Append a line to an alert's staff-only note. */
export function appendStaffNoteStmt(db: Pick<D1Database, "prepare">, alertId: string, note: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE alerts SET staff_notes = CASE WHEN staff_notes IS NULL OR staff_notes = '' THEN ?
                                          ELSE staff_notes || char(10) || ? END
      WHERE id = ?`,
  ).bind(note, note, alertId);
}

// ─── Target-only capture ──────────────────────────────────────────────

export interface CaptureQueueOut {
  captureId: string | null;
  existingCaptureId?: string | null;
  errors: string[];
}

/** Queue a target-only capture of https://<displayHost>/ for a beacon row of
 *  `brandId`; on a dedup (0 changes) report the existing capture it may
 *  reuse instead (page-capture TARGET_ONLY_REUSABLE_SQL: an in-flight
 *  target-only capture, or a feed capture of this brand — never a finished
 *  capture judged without this brand). Never throws. */
export async function queueCloneTargetCapture(
  writeDb: D1Database,
  displayHost: string,
  brandId: string,
  now: Date,
  deadline: number,
  out: CaptureQueueOut,
  dedupHours?: number,
): Promise<string | null> {
  const url = captureTargetUrl(null, displayHost);
  if (!url) return null;
  try {
    const id = newCaptureId();
    const r = await overloadOnly(() => enqueueAutoCaptureStmt(writeDb, null, url, now, id, dedupHours, brandId).run(), deadline);
    if (Number(r.meta?.changes ?? 0) === 1) {
      out.captureId = id;
    } else {
      out.existingCaptureId = await recentCaptureIdForTarget(writeDb, url, now, dedupHours, brandId);
    }
  } catch (err) {
    out.errors.push(`capture: ${errMsg(err)}`);
  }
  return url;
}

export interface DedupedCaptureFollowUp {
  /** in_flight: nothing to do yet (the finalize hook will see the row);
   *  evaluated: a finished feed capture of this brand — its stored verdict
   *  was acted on; refreshed: a target-only capture finished before the row
   *  pointed at it (judged without this brand) — a fresh capture was queued
   *  and `restamp` pointed the row at it. */
  state: "in_flight" | "evaluated" | "refreshed" | "missing" | "failed";
  checks?: CloneCaptureLoginResult[];
  freshCaptureId?: string;
  errors?: string[];
}

/**
 * A beacon row now points at `existingId` (an enqueue dedup). If that
 * capture already finished, its finalize hook ran before the row pointed at
 * it: a feed capture (whose threat targets this brand, by the dedup filter)
 * is evaluated now; a finished TARGET-ONLY capture was judged without this
 * brand in context, so its verdict is NOT reused — a fresh capture is queued
 * (no target dedup) and `restamp(freshId)` points the row at it. Never throws.
 */
export async function followDedupedCapture(
  env: Env,
  db: D1Database,
  existingId: string,
  c: { displayHost: string; brandId: string; now: number; deadline: number; restamp: (captureId: string) => D1PreparedStatement },
): Promise<DedupedCaptureFollowUp> {
  try {
    const row = await db.prepare(
      `SELECT status, page_state, page_state_reason, threat_id FROM page_captures WHERE id = ?`,
    ).bind(existingId).first<{ status: string; page_state: string | null; page_state_reason: string | null; threat_id: string | null }>();
    if (!row) return { state: "missing" };
    if (row.status === "queued" || row.status === "capturing") return { state: "in_flight" };
    if (row.threat_id !== null) {
      const checks = row.status === "captured" || row.status === "blocked"
        ? await onCloneBeaconCaptureFinalized(env, db, existingId, row.page_state, row.page_state_reason, {
          now: c.now, deadline: c.deadline, threatId: row.threat_id,
        })
        : [];
      return { state: "evaluated", checks };
    }
    const out: CaptureQueueOut = { captureId: null, errors: [] };
    await queueCloneTargetCapture(db, c.displayHost, c.brandId, new Date(c.now), c.deadline, out, 0);
    if (!out.captureId) return { state: "failed", errors: out.errors.length ? out.errors : ["capture: not queued"] };
    const fresh = out.captureId;
    await overloadOnly(() => c.restamp(fresh).run(), c.deadline);
    return { state: "refreshed", freshCaptureId: fresh };
  } catch (err) {
    return { state: "failed", errors: [errMsg(err)] };
  }
}

export function cloneCaptureNote(prefix: string, url: string | null, captureId: string | null, existingId: string | null | undefined): string | null {
  if (captureId) {
    return `${prefix} Page capture ${captureId} queued for ${url}; screenshot at /api/intel/captures/${captureId}/screenshot once captured.`;
  }
  if (existingId) {
    return `${prefix} Existing page capture ${existingId} covers ${url} (no new capture queued); ` +
      `screenshot at /api/intel/captures/${existingId}/screenshot.`;
  }
  return null;
}

// ─── Capture-state alerts ─────────────────────────────────────────────

/** Does a finalized capture count as a clone login page? live_login /
 *  password_field only (a password field on a page naming the brand; a kit
 *  match alone doesn't say which brand the kit targets). One
 *  definition, in page-capture.ts, so the finalize loop's gate and this
 *  module agree. */
export const isCloneLoginEvidence = isCloneLoginCapture;

/** A FEED capture (threat_id set) counts for a beacon row only when its
 *  threat targets that row's brand; a target-only capture (threat NULL) was
 *  already judged against the beacon's brand. 2 binds: threat id ×2. */
function threatBrandMatchSql(alias: string): string {
  return `(? IS NULL OR EXISTS (SELECT 1 FROM threats t WHERE t.id = ? AND t.target_brand_id = ${alias}.brand_id))`;
}

/** Host rows whose latest capture is `capture_id` (partial index
 *  idx_clone_beacon_hosts_capture), with their alert's status. 4 binds:
 *  capture id, threat id ×2, limit. */
export const CLONE_HOSTS_BY_CAPTURE_SQL =
  `SELECT h.org_id, h.brand_id, h.host, COALESCE(h.display_host, h.host) AS display_host, h.first_seen,
          h.alert_id, h.login_notified_capture_id,
          (SELECT b.label FROM clone_beacons b WHERE b.id = h.beacon_id) AS label,
          (SELECT a.status FROM alerts a WHERE a.id = h.alert_id) AS alert_status
     FROM clone_beacon_hosts h
    WHERE h.capture_id = ? AND ${threatBrandMatchSql("h")}
    LIMIT ?`;
/** Host rows acted on per capture (one URL can be claimed by a few orgs). */
export const CLONE_HOSTS_BY_CAPTURE_MAX = 10;

/** Overflow slots whose capture is `capture_id` (partial index
 *  idx_clone_beacon_overflow_capture), with the beacon's label and whether
 *  it is still live. 4 binds: capture id, threat id ×2, limit. */
export const CLONE_OVERFLOW_BY_CAPTURE_SQL =
  `SELECT o.beacon_id, o.day, o.slot, o.org_id, o.brand_id, o.host, o.display_host, o.sampled_at,
          o.handled_capture_id,
          (SELECT b.label FROM clone_beacons b WHERE b.id = o.beacon_id) AS label,
          (SELECT 1 FROM clone_beacons b WHERE b.id = o.beacon_id AND b.revoked_at IS NULL) AS beacon_live
     FROM clone_beacon_overflow o
    WHERE o.capture_id = ? AND ${threatBrandMatchSql("o")}
    LIMIT ?`;

/** Claim "act on this capture" for one host row: at most once per capture. */
export const CLONE_HOST_LOGIN_GUARD_SQL =
  `UPDATE clone_beacon_hosts SET login_notified_capture_id = ?
    WHERE org_id = ? AND brand_id = ? AND host = ? AND capture_id = ?
      AND (login_notified_capture_id IS NULL OR login_notified_capture_id <> ?)`;

/** Claim "act on this capture" for one overflow slot: at most once per capture. */
export const CLONE_OVERFLOW_GUARD_SQL =
  `UPDATE clone_beacon_overflow SET handled_capture_id = ?
    WHERE beacon_id = ? AND day = ? AND slot = ? AND capture_id = ?
      AND (handled_capture_id IS NULL OR handled_capture_id <> ?)`;

/** Rescue attempts per overflow slot before it is settled `failed`. */
export const CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS = 3;

/** A failed rescue: count the attempt and mark the slot `rescue_pending`
 *  (the per-capture guard is released, so a sweep retry can run) or, on the
 *  last attempt, settle it `failed` and KEEP the guard (a late re-finalize of
 *  the same capture can't start a fourth attempt). SET expressions read the
 *  pre-update row. rescue_last_attempt_at spaces the sweeps' retries
 *  (CLONE_OVERFLOW_RESCUE_RETRY_GAP_HOURS). 8 binds: attempt stamp, max
 *  attempts, previous guard, max attempts, beacon, day, slot, capture id. */
export const CLONE_OVERFLOW_RESCUE_FAILED_SQL =
  `UPDATE clone_beacon_overflow
      SET rescue_last_attempt_at = ?,
          handled_capture_id = CASE WHEN rescue_attempts + 1 >= ? THEN handled_capture_id ELSE ? END,
          rescue_attempts = rescue_attempts + 1,
          outcome = CASE WHEN rescue_attempts + 1 >= ? THEN 'failed' ELSE 'rescue_pending' END
    WHERE beacon_id = ? AND day = ? AND slot = ? AND handled_capture_id = ?`;

/** Rescue claim of an overflow host: no daily cap (the cap is what the
 *  reservoir works around). first_seen = the slot's sampled_at, so it never
 *  takes a slot of the day the rescue runs on. */
export const CLONE_OVERFLOW_RESCUE_CLAIM_SQL =
  `INSERT INTO clone_beacon_hosts (org_id, brand_id, host, beacon_id, first_seen, display_host, capture_id, login_notified_capture_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(org_id, brand_id, host) DO NOTHING`;

export interface CloneCaptureLoginResult {
  host: string;
  orgId: number;
  /** "host" = a claimed host's row; "overflow" = an overflow slot. */
  source?: "host" | "overflow";
  outcome:
    | "noted" | "alerted" | "existing_noted" | "rescued" | "already_claimed"
    | "already_handled" | "not_owned" | "beacon_revoked" | "failed";
  alertId?: string | null;
  errors?: string[];
}

interface HostByCaptureRow {
  org_id: number;
  brand_id: string;
  host: string;
  display_host: string;
  first_seen: string;
  alert_id: string | null;
  login_notified_capture_id: string | null;
  label: string | null;
  alert_status: string | null;
}

interface OverflowByCaptureRow {
  beacon_id: string;
  day: string;
  slot: number;
  org_id: number;
  brand_id: string;
  host: string;
  display_host: string;
  sampled_at: string;
  handled_capture_id: string | null;
  label: string | null;
  beacon_live: number | null;
}

export interface CloneCaptureHookOptions {
  now?: number;
  /** Retry deadline (runPageCapture clips it to its run budget). */
  deadline?: number;
  waitUntil?: (p: Promise<unknown>) => void;
  /** The capture's threat (null = target-only). */
  threatId?: string | null;
}

/**
 * A capture finalized (runPageCapture, or an already-finished capture a
 * beacon row just pointed at). Returns at once (no D1) unless it is
 * live_login / password_field; then one partial-index seek each for the
 * host rows and the overflow slots that point at it, and per row the at-most-once guard and
 * the action (see the module doc). A failed action releases its guard.
 * Never throws.
 */
export async function onCloneBeaconCaptureFinalized(
  env: Env,
  db: D1Database,
  captureId: string,
  pageState: string | null | undefined,
  reason: string | null | undefined,
  opts: CloneCaptureHookOptions = {},
): Promise<CloneCaptureLoginResult[]> {
  if (!isCloneLoginEvidence(pageState, reason)) return [];
  const results: CloneCaptureLoginResult[] = [];
  const now = opts.now ?? Date.now();
  const deadline = opts.deadline ?? now + 20_000;
  const threatId = opts.threatId ?? null;
  const verdict = reason ? `${pageState} / ${reason}` : String(pageState);
  try {
    const res = await db.prepare(CLONE_HOSTS_BY_CAPTURE_SQL)
      .bind(captureId, threatId, threatId, CLONE_HOSTS_BY_CAPTURE_MAX).all<HostByCaptureRow>();
    for (const row of res.results ?? []) {
      results.push(await actOnLoginCapture(env, db, row, captureId, verdict, now, deadline, opts.waitUntil));
    }
  } catch {
    // Best effort: the capture itself is already stored.
  }
  try {
    const res = await db.prepare(CLONE_OVERFLOW_BY_CAPTURE_SQL)
      .bind(captureId, threatId, threatId, CLONE_HOSTS_BY_CAPTURE_MAX).all<OverflowByCaptureRow>();
    for (const row of res.results ?? []) {
      results.push(await rescueOverflowHost(env, db, row, captureId, verdict, now, deadline, opts.waitUntil));
    }
  } catch {
    // Best effort.
  }
  return results;
}

/** createAlert for a capture-backed clone alert: only an OPEN alert for the
 *  host blocks it (a closed one is the point). Deduped → the open alert is
 *  resolved instead. Returns null + an error when no alert can be used. */
async function createCaptureBackedAlert(
  env: Env,
  db: D1Database,
  t: { orgId: number; brandId: string; host: string; displayHost: string },
  content: { title: string; summary: string; details: CloneBeaconAlertDetails },
  deadline: number,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  errors: string[],
): Promise<{ alertId: string | null; existing: boolean }> {
  try {
    const userId = await resolveAlertUserForOrg(env, t.orgId);
    if (!userId) {
      errors.push("alert: org has no active member");
      return { alertId: null, existing: false };
    }
    const alertId = await overloadOnly(
      () => createAlert(db, {
        brandId: t.brandId,
        userId,
        orgId: t.orgId,
        alertType: CLONE_BEACON_ALERT_TYPE,
        severity: "high",
        title: content.title,
        summary: content.summary,
        details: content.details,
        sourceType: CLONE_BEACON_SOURCE_TYPE,
        sourceId: t.host,
        bypassTierGate: true,
        dedupeBySource: { excludeStatuses: [...CLOSED_ALERT_STATUSES], matchOrgAndBrand: true },
        eventData: cloneBeaconEventData(t.displayHost, "login_form_captured"),
      }, { env, waitUntil }),
      deadline,
    );
    if (alertId) return { alertId, existing: false };
    // Deduped: an open alert for the host exists (e.g. a lost insert
    // response) — resolve it instead of looping.
    const found = await findExistingCloneAlert(db, t.orgId, t.brandId, t.host, CLOSED_ALERT_STATUSES);
    if (!found) errors.push("alert: not created and no open alert found");
    return { alertId: found, existing: !!found };
  } catch (err) {
    errors.push(`alert: ${errMsg(err)}`);
    return { alertId: null, existing: false };
  }
}

async function orgOwnsBrand(db: Pick<D1Database, "prepare">, orgId: number, brandId: string): Promise<boolean> {
  const owned = await db.prepare(`SELECT 1 AS ok FROM org_brands WHERE org_id = ? AND brand_id = ? LIMIT 1`)
    .bind(orgId, brandId).first<{ ok: number }>();
  return !!owned;
}

async function actOnLoginCapture(
  env: Env,
  db: D1Database,
  row: HostByCaptureRow,
  captureId: string,
  verdict: string,
  now: number,
  deadline: number,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
): Promise<CloneCaptureLoginResult> {
  const base = { host: row.host, orgId: Number(row.org_id), source: "host" as const };
  const errors: string[] = [];
  if (row.login_notified_capture_id === captureId) return { ...base, outcome: "already_handled" };
  try {
    const g = await overloadOnly(
      () => db.prepare(CLONE_HOST_LOGIN_GUARD_SQL)
        .bind(captureId, row.org_id, row.brand_id, row.host, captureId, captureId).run(),
      deadline,
    );
    if (Number(g.meta?.changes ?? 0) !== 1) return { ...base, outcome: "already_handled" };
  } catch (err) {
    return { ...base, outcome: "failed", errors: [`guard: ${errMsg(err)}`] };
  }

  const shot = `/api/intel/captures/${captureId}/screenshot`;
  const isOpen = !!row.alert_id && row.alert_status !== null && !CLOSED_ALERT_STATUSES.includes(row.alert_status);

  if (isOpen && row.alert_id) {
    try {
      await overloadOnly(() => appendStaffNoteStmt(db, row.alert_id!,
        `Clone beacon: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}); screenshot at ${shot}.`).run(), deadline);
      return { ...base, outcome: "noted", alertId: row.alert_id };
    } catch (err) {
      errors.push(`note: ${errMsg(err)}`);
      await releaseLoginGuard(db, row, captureId, deadline, errors);
      return { ...base, outcome: "failed", alertId: row.alert_id, errors };
    }
  }

  // Closed, or the alert row is missing: ONE new alert for this capture.
  const closed = row.alert_status !== null; // a status row exists → the customer closed it
  try {
    if (!(await orgOwnsBrand(db, Number(row.org_id), row.brand_id))) return { ...base, outcome: "not_owned" }; // settled: guard kept
  } catch (err) {
    errors.push(`owner: ${errMsg(err)}`);
    await releaseLoginGuard(db, row, captureId, deadline, errors);
    return { ...base, outcome: "failed", errors };
  }
  const content = closed
    ? buildCloneBeaconLoginAlertContent(row.display_host, sqliteUtc(now), row.label, row.alert_id)
    : buildCloneBeaconCapturedLoginContent(row.display_host, row.first_seen, row.label);
  const { alertId, existing } = await createCaptureBackedAlert(env, db, {
    orgId: Number(row.org_id), brandId: row.brand_id, host: row.host, displayHost: row.display_host,
  }, content, deadline, waitUntil, errors);
  if (!alertId) {
    await releaseLoginGuard(db, row, captureId, deadline, errors);
    return { ...base, outcome: "failed", errors };
  }

  const note = existing
    ? `Clone beacon: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}); screenshot at ${shot}.`
    : closed
      ? `Clone beacon re-alert: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}) after ` +
        `alert ${row.alert_id} was closed; screenshot at ${shot}.`
      : `Clone beacon: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}); the host's earlier ` +
        `alert was missing; screenshot at ${shot}.`;
  try {
    await overloadOnly(() => db.batch([
      db.prepare(`UPDATE clone_beacon_hosts SET alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`)
        .bind(alertId, row.org_id, row.brand_id, row.host),
      appendStaffNoteStmt(db, alertId, note),
    ]), deadline);
  } catch (err) {
    errors.push(`stamp: ${errMsg(err)}`);
  }
  return { ...base, outcome: existing ? "existing_noted" : "alerted", alertId, ...(errors.length ? { errors } : {}) };
}

async function releaseLoginGuard(db: D1Database, row: HostByCaptureRow, captureId: string, deadline: number, errors: string[]): Promise<void> {
  try {
    await overloadOnly(
      () => db.prepare(
        `UPDATE clone_beacon_hosts SET login_notified_capture_id = ?
          WHERE org_id = ? AND brand_id = ? AND host = ? AND login_notified_capture_id = ?`,
      ).bind(row.login_notified_capture_id, row.org_id, row.brand_id, row.host, captureId).run(),
      deadline,
    );
  } catch (err) {
    errors.push(`release: ${errMsg(err)}`);
  }
}

/**
 * An overflow slot's capture is live_login: claim the host for the beacon's
 * org + brand (no daily cap) and raise the first-sighting alert. Guarded at
 * most once per capture; a failure deletes the claim (only while it has no
 * alert) and releases the guard. A host claimed meanwhile by the hit route
 * is left to its own row (`already_claimed`).
 */
async function rescueOverflowHost(
  env: Env,
  db: D1Database,
  row: OverflowByCaptureRow,
  captureId: string,
  verdict: string,
  now: number,
  deadline: number,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
): Promise<CloneCaptureLoginResult> {
  const base = { host: row.host, orgId: Number(row.org_id), source: "overflow" as const };
  const errors: string[] = [];
  if (row.handled_capture_id === captureId) return { ...base, outcome: "already_handled" };
  try {
    const g = await overloadOnly(
      () => db.prepare(CLONE_OVERFLOW_GUARD_SQL)
        .bind(captureId, row.beacon_id, row.day, row.slot, captureId, captureId).run(),
      deadline,
    );
    if (Number(g.meta?.changes ?? 0) !== 1) return { ...base, outcome: "already_handled" };
  } catch (err) {
    return { ...base, outcome: "failed", errors: [`guard: ${errMsg(err)}`] };
  }
  const settle = async (outcome: string): Promise<void> => {
    try {
      await overloadOnly(() => db.prepare(
        `UPDATE clone_beacon_overflow SET outcome = ? WHERE beacon_id = ? AND day = ? AND slot = ?`,
      ).bind(outcome, row.beacon_id, row.day, row.slot).run(), deadline);
    } catch (err) {
      errors.push(`outcome: ${errMsg(err)}`);
    }
  };
  // A failed rescue: release the guard and mark the slot for a retry by a
  // later sweep tick, or settle it `failed` after the last attempt.
  const release = async (): Promise<void> => {
    try {
      await overloadOnly(() => db.prepare(CLONE_OVERFLOW_RESCUE_FAILED_SQL)
        .bind(sqliteUtc(now), CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS, row.handled_capture_id, CLONE_OVERFLOW_RESCUE_MAX_ATTEMPTS, row.beacon_id, row.day, row.slot, captureId).run(), deadline);
    } catch (err) {
      errors.push(`release: ${errMsg(err)}`);
    }
  };

  if (row.beacon_live !== 1) {
    await settle("beacon_revoked");
    return { ...base, outcome: "beacon_revoked" };
  }
  try {
    if (!(await orgOwnsBrand(db, Number(row.org_id), row.brand_id))) {
      await settle("not_owned");
      return { ...base, outcome: "not_owned" };
    }
  } catch (err) {
    errors.push(`owner: ${errMsg(err)}`);
    await release();
    return { ...base, outcome: "failed", errors };
  }

  let changes = 0;
  try {
    const r = await overloadOnly(() => db.prepare(CLONE_OVERFLOW_RESCUE_CLAIM_SQL).bind(
      row.org_id, row.brand_id, row.host, row.beacon_id, row.sampled_at, row.display_host, captureId, captureId,
    ).run(), deadline);
    changes = Number(r.meta?.changes ?? 0);
  } catch (err) {
    errors.push(`claim: ${errMsg(err)}`);
    await release();
    return { ...base, outcome: "failed", errors };
  }
  if (changes !== 1) {
    await settle("already_claimed");
    return { ...base, outcome: "already_claimed", ...(errors.length ? { errors } : {}) };
  }

  const content = buildCloneBeaconCapturedLoginContent(row.display_host, row.sampled_at, row.label);
  const { alertId, existing } = await createCaptureBackedAlert(env, db, {
    orgId: Number(row.org_id), brandId: row.brand_id, host: row.host, displayHost: row.display_host,
  }, content, deadline, waitUntil, errors);
  if (!alertId) {
    try {
      await overloadOnly(() => db.prepare(
        `DELETE FROM clone_beacon_hosts WHERE org_id = ? AND brand_id = ? AND host = ? AND alert_id IS NULL`,
      ).bind(row.org_id, row.brand_id, row.host).run(), deadline);
    } catch (err) {
      errors.push(`unclaim: ${errMsg(err)}`);
    }
    await release();
    return { ...base, outcome: "failed", errors };
  }
  const note =
    `Clone beacon overflow host (past the beacon's daily new-host cap on ${row.day}, reservoir-sampled): page capture ` +
    `${captureId} of ${row.display_host} shows a login form (${verdict}); screenshot at /api/intel/captures/${captureId}/screenshot.`;
  try {
    await overloadOnly(() => db.batch([
      db.prepare(`UPDATE clone_beacon_hosts SET alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`)
        .bind(alertId, row.org_id, row.brand_id, row.host),
      db.prepare(`UPDATE clone_beacon_overflow SET outcome = 'rescued' WHERE beacon_id = ? AND day = ? AND slot = ?`)
        .bind(row.beacon_id, row.day, row.slot),
      appendStaffNoteStmt(db, alertId, note),
    ]), deadline);
  } catch (err) {
    errors.push(`stamp: ${errMsg(err)}`);
  }
  return { ...base, outcome: existing ? "existing_noted" : "rescued", alertId, ...(errors.length ? { errors } : {}) };
}
