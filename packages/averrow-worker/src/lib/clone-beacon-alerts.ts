/**
 * Clone beacon — alert text, alert lookups and the CAPTURE-STATE-driven
 * re-alert (the hit route is handlers/cloneBeaconHit.ts, the detection
 * helpers lib/clone-beacon.ts, migrations 0351 / 0352 / 0353).
 *
 * Why capture state, not visitor counts: a beacon hit's Referer, IP and
 * User-Agent are all attacker-controlled, and visitor buckets are per-isolate
 * sums that one attacker can mint. A signal an attacker can burn cheaply
 * (forged hits) must never decide whether a closed host can alert again.
 * What an attacker can't fake without actually serving a phishing page is
 * what Averrow's own browser sees when it renders https://<host>/. So:
 *
 *   - every clone host's TARGET-ONLY page capture id is stored on its
 *     clone_beacon_hosts row (capture_id, migration 0353): at the first
 *     sighting, and at every bounded re-check (the hit route queues one when
 *     a claimed host whose alert the customer closed keeps receiving clone
 *     hits — at most once per host per 72 h, at most 10 per beacon per UTC
 *     day; CLONE_HOST_RECHECK_CLAIM_SQL);
 *   - when such a capture finalizes (lib/page-capture.ts runPageCapture calls
 *     onCloneBeaconCaptureFinalized for any capture whose page shows a login
 *     form — isCloneLoginEvidence; normally the host's own target-only
 *     capture, but a beacon enqueue deduped to an in-flight feed capture
 *     points the host at that one), the host rows
 *     pointing at it are found by one partial-index seek and, at most once per
 *     capture (login_notified_capture_id):
 *       * the host's alert is still OPEN → a staff note is appended to it
 *         (severity is not changed: these alerts are already `high`);
 *       * the customer CLOSED it (resolved / false_positive), or there is
 *         none → ONE new alert "the host you closed now serves a login form".
 *         A later capture can alert again; there is no lifetime one-shot.
 *         When createAlert dedupes (an open alert for the host already
 *         exists, e.g. one whose insert response was lost) the existing alert
 *         is resolved by a bounded idx_alerts_source read and noted instead.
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

/** Queue a target-only capture of https://<displayHost>/; on a dedup (0
 *  changes) report the existing capture of the page instead. Never throws. */
export async function queueCloneTargetCapture(
  writeDb: D1Database,
  displayHost: string,
  now: Date,
  deadline: number,
  out: CaptureQueueOut,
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
    out.errors.push(`capture: ${errMsg(err)}`);
  }
  return url;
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

/**
 * The host row now points at `captureId`, an EXISTING capture (an enqueue
 * dedup). If that capture already finished, its finalize hook ran before
 * the row pointed at it — evaluate its stored state now. One PK read.
 * Never throws.
 */
export async function evaluateFinishedCloneCapture(env: Env, db: D1Database, captureId: string, now: number, deadline: number): Promise<CloneCaptureLoginResult[]> {
  try {
    const row = await db.prepare(
      `SELECT status, page_state, page_state_reason, has_password_field FROM page_captures WHERE id = ?`,
    ).bind(captureId).first<{ status: string; page_state: string | null; page_state_reason: string | null; has_password_field: number | null }>();
    if (!row || (row.status !== "captured" && row.status !== "blocked")) return [];
    return await onCloneBeaconCaptureFinalized(env, db, captureId, row.page_state, row.page_state_reason, Number(row.has_password_field ?? 0), {
      now, deadline,
    });
  } catch {
    return [];
  }
}

// ─── Capture-state re-alert ───────────────────────────────────────────

/** Does a finalized capture show a login form? live_login, or other /
 *  login_page with a password field (other / redirected_to_official_idp —
 *  the vendor's own sign-in page — never counts). One definition, in
 *  page-capture.ts, so the finalize loop's gate and this module agree. */
export const isCloneLoginEvidence = isCloneLoginCapture;

/** Host rows whose latest capture is `capture_id` (partial index
 *  idx_clone_beacon_hosts_capture), with their alert's status. */
export const CLONE_HOSTS_BY_CAPTURE_SQL =
  `SELECT h.org_id, h.brand_id, h.host, COALESCE(h.display_host, h.host) AS display_host, h.first_seen,
          h.alert_id, h.login_notified_capture_id,
          (SELECT b.label FROM clone_beacons b WHERE b.id = h.beacon_id) AS label,
          (SELECT a.status FROM alerts a WHERE a.id = h.alert_id) AS alert_status
     FROM clone_beacon_hosts h
    WHERE h.capture_id = ?
    LIMIT ?`;
/** Host rows acted on per capture (one URL can be claimed by a few orgs). */
export const CLONE_HOSTS_BY_CAPTURE_MAX = 10;

/** Claim "act on this capture" for one host row: at most once per capture. */
export const CLONE_HOST_LOGIN_GUARD_SQL =
  `UPDATE clone_beacon_hosts SET login_notified_capture_id = ?
    WHERE org_id = ? AND brand_id = ? AND host = ? AND capture_id = ?
      AND (login_notified_capture_id IS NULL OR login_notified_capture_id <> ?)`;

export interface CloneCaptureLoginResult {
  host: string;
  orgId: number;
  outcome: "noted" | "realerted" | "existing_noted" | "already_handled" | "not_owned" | "failed";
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

/**
 * A capture finalized (runPageCapture). Returns
 * at once (no D1) unless the page shows a login form; then one partial-index
 * seek for the host rows that point at it, and per row the at-most-once
 * guard, then the staff note or the new alert (see the module doc). When the
 * new alert can't be created or resolved (no active member, a write error)
 * the guard is released. Never throws.
 */
export async function onCloneBeaconCaptureFinalized(
  env: Env,
  db: D1Database,
  captureId: string,
  pageState: string | null | undefined,
  reason: string | null | undefined,
  passwordFields: number,
  opts: { now?: number; deadline?: number; waitUntil?: (p: Promise<unknown>) => void } = {},
): Promise<CloneCaptureLoginResult[]> {
  if (!isCloneLoginEvidence(pageState, reason, passwordFields)) return [];
  const results: CloneCaptureLoginResult[] = [];
  try {
    const now = opts.now ?? Date.now();
    const deadline = opts.deadline ?? now + 20_000;
    const res = await db.prepare(CLONE_HOSTS_BY_CAPTURE_SQL).bind(captureId, CLONE_HOSTS_BY_CAPTURE_MAX).all<HostByCaptureRow>();
    for (const row of res.results ?? []) {
      results.push(await actOnLoginCapture(env, db, row, captureId, String(pageState), String(reason ?? ""), now, deadline, opts.waitUntil));
    }
  } catch {
    // Best effort: the capture itself is already stored.
  }
  return results;
}

async function actOnLoginCapture(
  env: Env,
  db: D1Database,
  row: HostByCaptureRow,
  captureId: string,
  pageState: string,
  reason: string,
  now: number,
  deadline: number,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
): Promise<CloneCaptureLoginResult> {
  const base = { host: row.host, orgId: Number(row.org_id) };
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

  const verdict = reason ? `${pageState} / ${reason}` : pageState;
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

  // Closed (or no alert): ONE new alert for this capture.
  let alertId: string | null = null;
  let existing = false;
  try {
    const owned = await db.prepare(`SELECT 1 AS ok FROM org_brands WHERE org_id = ? AND brand_id = ? LIMIT 1`)
      .bind(row.org_id, row.brand_id).first<{ ok: number }>();
    if (!owned) return { ...base, outcome: "not_owned" }; // settled: guard kept
    const userId = await resolveAlertUserForOrg(env, Number(row.org_id));
    if (!userId) {
      errors.push("alert: org has no active member");
    } else {
      const content = buildCloneBeaconLoginAlertContent(row.display_host, sqliteUtc(now), row.label, row.alert_id);
      alertId = await overloadOnly(
        () => createAlert(db, {
          brandId: row.brand_id,
          userId,
          orgId: Number(row.org_id),
          alertType: CLONE_BEACON_ALERT_TYPE,
          severity: "high",
          title: content.title,
          summary: content.summary,
          details: content.details,
          sourceType: CLONE_BEACON_SOURCE_TYPE,
          sourceId: row.host,
          bypassTierGate: true,
          // Only an OPEN alert for the host blocks it (the closed one is the point).
          dedupeBySource: { excludeStatuses: [...CLOSED_ALERT_STATUSES], matchOrgAndBrand: true },
          eventData: cloneBeaconEventData(row.display_host, "login_form_captured"),
        }, { env, waitUntil }),
        deadline,
      );
      if (!alertId) {
        // Deduped: an open alert for the host exists (e.g. a lost insert
        // response) — resolve it instead of looping.
        alertId = await findExistingCloneAlert(db, Number(row.org_id), row.brand_id, row.host, CLOSED_ALERT_STATUSES);
        existing = !!alertId;
        if (!alertId) errors.push("alert: not created and no open alert found");
      }
    }
  } catch (err) {
    errors.push(`alert: ${errMsg(err)}`);
  }
  if (!alertId) {
    await releaseLoginGuard(db, row, captureId, deadline, errors);
    return { ...base, outcome: "failed", errors };
  }

  const note = existing
    ? `Clone beacon: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}); screenshot at ${shot}.`
    : `Clone beacon re-alert: page capture ${captureId} of ${row.display_host} shows a login form (${verdict}) after ` +
      `${row.alert_id ? `alert ${row.alert_id} was closed` : "the host's alert was missing"}; screenshot at ${shot}.`;
  try {
    await overloadOnly(() => db.batch([
      db.prepare(`UPDATE clone_beacon_hosts SET alert_id = ? WHERE org_id = ? AND brand_id = ? AND host = ?`)
        .bind(alertId, row.org_id, row.brand_id, row.host),
      appendStaffNoteStmt(db, alertId!, note),
    ]), deadline);
  } catch (err) {
    errors.push(`stamp: ${errMsg(err)}`);
  }
  return { ...base, outcome: existing ? "existing_noted" : "realerted", alertId, ...(errors.length ? { errors } : {}) };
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
