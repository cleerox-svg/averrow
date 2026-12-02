/**
 * App-store alert cleanup — one-off, bounded, undoable maintenance of old
 * `app_store_impersonation` alerts (owner decision 2026-12-02). Driven by
 * POST /api/internal/app-store-classifier-v2/alert-cleanup
 * (handlers/appStoreAlertCleanup.ts). Every step is a DRY RUN unless
 * dry_run=0, pages with limit / cursor, and writes one statement pair per
 * alert (log INSERT … SELECT + UPDATE under the same guard, one db.batch),
 * so app_store_alert_cleanup_log (migration 0343) holds exactly the rows a
 * call changed, keyed by the call's run_at.
 *
 *   relink   — alerts raised before the scanner's listing-id fix carry a
 *              source_id that names no listing. Re-point source_id at the
 *              listing the details match (lib/app-store-alert-match.ts, the
 *              same rule the v2 shadow report uses), only when that match is
 *              unambiguous: details.app_id present, a listing found, and —
 *              when details has no store — the brand has that app_id in one
 *              store only. Any status. Run FIRST: the live scanner dedupes on
 *              source_id, so an orphaned open alert does not stop it from
 *              re-alerting the same listing.
 *   collapse — per listing (resolved like the shadow report), when several
 *              alerts are open (new / acknowledged / investigating), keep the
 *              oldest (created_at, then id) and close the others as
 *              'resolved' with resolution_notes 'auto: duplicate of <id>' —
 *              the shared column auto-triage writes its 'auto:' reasons into
 *              (lib/alerts.ts). Only an UNTOUCHED duplicate is closed: status
 *              'new', no assigned_to / staff_assigned_to, empty
 *              resolution_notes; and only while the kept alert is still open.
 *              Paged by listing id.
 *   retriage — dismiss open, untouched alerts whose listing's v2 verdict is
 *              not an alert tier (APP_V2_ALERT_CLASSIFICATIONS) as
 *              'false_positive', 'auto: v2 <rule_v2>'. REFUSED
 *              (AppStoreV2NotPromotedError) while APP_STORE_V2_PROMOTED is
 *              false — built and tested, not runnable until v2 is promoted.
 *   undo     — reverse one run_at (any step), only where the alert still
 *              holds exactly what that run wrote; stamps undone_at. Undo
 *              runs newest first when one alert was touched by two runs.
 *
 * Writes never emit alert.created / webhooks (closures, like auto-triage
 * dismissals). Ops alert KV caches (alerts_triage: / alerts_stats:) expire
 * on their 60 s TTL. Every statement binds ≤ 8 values (D1 cap 100).
 */

import {
  alertDetailAppIdSql,
  alertDetailStoreSql,
  listingByDetailsSql,
  listingBySourceSql,
  listingsAnyStoreCountSql,
  resolvedListingIdSql,
} from "./app-store-alert-match";
import { APP_STORE_V2_PROMOTED, APP_V2_ALERT_CLASSIFICATIONS } from "./app-store-classifier-v2";
import { OPEN_ALERT_STATUSES_SQL } from "./tenant-open-alerts";
import type { StoreDb } from "./db-registry";

export const CLEANUP_STEPS = ["relink", "collapse", "retriage", "undo"] as const;
export type CleanupStep = (typeof CLEANUP_STEPS)[number];

/** Per-step page size: alerts (relink / retriage), listings (collapse), log rows (undo). */
export const CLEANUP_LIMITS: Record<CleanupStep, { default: number; max: number }> = {
  relink: { default: 200, max: 500 },
  collapse: { default: 50, max: 200 },
  retriage: { default: 200, max: 500 },
  undo: { default: 200, max: 500 },
};
export const CLEANUP_MAX_CURSOR = 128;
/** Statements per db.batch (25 log + update pairs). */
export const CLEANUP_WRITE_BATCH = 50;
/** Largest bind count of any statement this module prepares (asserted by tests). */
export const CLEANUP_MAX_BINDS = 90;
const SAMPLE_SIZE = 20;
const RUN_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const DUPLICATE_NOTE_PREFIX = "auto: duplicate of ";
export const V2_RETRIAGE_NOTE_PREFIX = "auto: v2 ";

export class AppStoreV2NotPromotedError extends Error {
  constructor() {
    super("retriage refused: app-store classifier v2 is not promoted (APP_STORE_V2_PROMOTED = false)");
    this.name = "AppStoreV2NotPromotedError";
  }
}

export interface CleanupParams {
  step: CleanupStep;
  dryRun: boolean;
  limit: number;
  cursor: string | null;
  /** undo only: the run to reverse. */
  runAt: string | null;
}

export function parseCleanupParams(
  sp: URLSearchParams,
): { ok: true; value: CleanupParams } | { ok: false; error: string } {
  const step = sp.get("step");
  if (!step || !(CLEANUP_STEPS as readonly string[]).includes(step)) {
    return { ok: false, error: `step must be one of ${CLEANUP_STEPS.join(", ")}` };
  }
  const s = step as CleanupStep;
  const bounds = CLEANUP_LIMITS[s];
  const rawLimit = Number.parseInt(sp.get("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(bounds.max, rawLimit)) : bounds.default;
  const cursor = sp.get("cursor");
  if (cursor !== null && cursor.length > CLEANUP_MAX_CURSOR) {
    return { ok: false, error: `cursor longer than ${CLEANUP_MAX_CURSOR} characters` };
  }
  const runAt = sp.get("run_at");
  if (s === "undo" && (!runAt || !RUN_AT_RE.test(runAt))) {
    return { ok: false, error: "undo needs run_at (the run_at an applied call returned, e.g. 2026-12-02T10:00:00.000Z)" };
  }
  return {
    ok: true,
    value: { step: s, dryRun: sp.get("dry_run") !== "0", limit, cursor: cursor || null, runAt: s === "undo" ? runAt : null },
  };
}

export interface CleanupResult {
  step: CleanupStep;
  dry_run: boolean;
  /** The run_at this applied call stamped on its log rows (null on a dry run); undo echoes the run it reversed. */
  run_at: string | null;
  limit: number;
  cursor: string | null;
  next_cursor: string | null;
  done: boolean;
  /** Rows read: alerts (relink / retriage), listings with duplicates (collapse), log rows (undo). */
  scanned: number;
  /** collapse only: open alerts on the scanned listings. */
  alerts_scanned?: number;
  /** Rows this call would change (dry run) or tried to change (applied). */
  eligible: number;
  /** Rows actually changed (0 on a dry run). Below `eligible` = a guard skipped a row that changed concurrently. */
  applied: number;
  /** Rows left alone, by reason. */
  skipped: Record<string, number>;
  sample: Array<Record<string, string | null>>;
}

type Db = StoreDb;
type Stmt = D1PreparedStatement;

const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };

function newResult(params: CleanupParams, runAt: string | null): CleanupResult {
  return {
    step: params.step, dry_run: params.dryRun, run_at: runAt, limit: params.limit, cursor: params.cursor,
    next_cursor: null, done: true, scanned: 0, eligible: 0, applied: 0, skipped: {}, sample: [],
  };
}

/** Runs `pairs` (log write, alert write) in batches; returns how many alert writes changed a row. */
async function applyPairs(db: Db, pairs: Array<[Stmt, Stmt]>): Promise<number> {
  let changed = 0;
  const perBatch = Math.max(1, Math.floor(CLEANUP_WRITE_BATCH / 2));
  for (let i = 0; i < pairs.length; i += perBatch) {
    const chunk = pairs.slice(i, i + perBatch);
    const res = await db.batch(chunk.flat());
    for (let j = 1; j < res.length; j += 2) changed += res[j]?.meta?.changes ?? 0;
  }
  return changed;
}

/** An open alert no human has touched — the only kind collapse / retriage close. */
const UNTOUCHED_SQL = (a: string) => `${a}.status = 'new'
  AND COALESCE(${a}.assigned_to, '') = ''
  AND COALESCE(${a}.staff_assigned_to, '') = ''
  AND COALESCE(${a}.resolution_notes, '') = ''`;

const isUntouched = (r: { status: string | null; assigned_to: string | null; staff_assigned_to: string | null; resolution_notes: string | null }) =>
  r.status === "new" && !r.assigned_to && !r.staff_assigned_to && !r.resolution_notes;

// ─── relink ─────────────────────────────────────────────────────

export const RELINK_PAGE_SQL = `
  SELECT a.id, a.source_id,
         ${listingBySourceSql("a")} AS by_source,
         ${listingByDetailsSql("a")} AS by_details,
         ${alertDetailStoreSql("a")} AS d_store,
         ${alertDetailAppIdSql("a")} AS d_app_id,
         ${listingsAnyStoreCountSql("a")} AS any_store
  FROM alerts a
  WHERE a.alert_type = 'app_store_impersonation' AND a.id > ?
  ORDER BY a.id
  LIMIT ?`;

/** Guard shared by the log INSERT and the UPDATE: source_id unchanged, still orphaned, target still exists. Binds: (id, old_source_id, new_listing_id). */
const RELINK_GUARD = (a: string) => `${a}.id = ? AND ${a}.source_id IS ?
  AND NOT EXISTS (SELECT 1 FROM app_store_listings l WHERE l.id = ${a}.source_id)
  AND EXISTS (SELECT 1 FROM app_store_listings l WHERE l.id = ?)`;

export const RELINK_LOG_SQL = `INSERT INTO app_store_alert_cleanup_log (run_at, alert_id, step, old_source_id, new_source_id)
  SELECT ?, a.id, 'relink', a.source_id, ? FROM alerts a WHERE ${RELINK_GUARD("a")}
  ON CONFLICT (run_at, alert_id) DO NOTHING`;
export const RELINK_UPDATE_SQL = `UPDATE alerts SET source_id = ? WHERE ${RELINK_GUARD("alerts")}`;

interface RelinkRow {
  id: string; source_id: string | null; by_source: string | null; by_details: string | null;
  d_store: string | null; d_app_id: string | null; any_store: number;
}

async function runRelink(db: Db, params: CleanupParams, runAt: string | null): Promise<CleanupResult> {
  const result = newResult(params, runAt);
  const rows = (await db.prepare(RELINK_PAGE_SQL).bind(params.cursor ?? "", params.limit).all<RelinkRow>()).results ?? [];
  result.scanned = rows.length;
  result.done = rows.length < params.limit;
  result.next_cursor = result.done ? null : rows[rows.length - 1]!.id;

  const pairs: Array<[Stmt, Stmt]> = [];
  for (const r of rows) {
    if (r.by_source) { bump(result.skipped, "already_linked"); continue; }
    if (!r.d_app_id) { bump(result.skipped, "no_details_app_id"); continue; }
    if (!r.by_details) { bump(result.skipped, "no_listing"); continue; }
    if (!r.d_store && Number(r.any_store) > 1) { bump(result.skipped, "ambiguous_store"); continue; }
    result.eligible++;
    if (result.sample.length < SAMPLE_SIZE) result.sample.push({ alert_id: r.id, old_source_id: r.source_id, new_source_id: r.by_details });
    if (runAt) {
      pairs.push([
        db.prepare(RELINK_LOG_SQL).bind(runAt, r.by_details, r.id, r.source_id, r.by_details),
        db.prepare(RELINK_UPDATE_SQL).bind(r.by_details, r.id, r.source_id, r.by_details),
      ]);
    }
  }
  if (runAt) result.applied = await applyPairs(db, pairs);
  return result;
}

// ─── collapse ───────────────────────────────────────────────────

/** Open alerts of the next `limit` listings (by id after cursor) that hold more than one. Binds: (cursor, limit). */
export const COLLAPSE_PAGE_SQL = `
  WITH r AS (
    SELECT a.id, a.created_at, a.status, a.assigned_to, a.staff_assigned_to, a.resolution_notes,
           ${resolvedListingIdSql("a")} AS lid
    FROM alerts a
    WHERE a.alert_type = 'app_store_impersonation' AND a.status IN ${OPEN_ALERT_STATUSES_SQL}
  ),
  g AS (
    SELECT lid FROM r WHERE lid IS NOT NULL AND lid > ?
    GROUP BY lid HAVING COUNT(*) > 1
    ORDER BY lid LIMIT ?
  )
  SELECT r.id, r.lid, r.created_at, r.status, r.assigned_to, r.staff_assigned_to, r.resolution_notes
  FROM r JOIN g ON g.lid = r.lid
  ORDER BY r.lid, r.created_at, r.id`;

/** Binds: (id, kept_id). */
const COLLAPSE_GUARD = (a: string) => `${a}.id = ? AND ${UNTOUCHED_SQL(a)}
  AND EXISTS (SELECT 1 FROM alerts k WHERE k.id = ? AND k.status IN ${OPEN_ALERT_STATUSES_SQL})`;

export const COLLAPSE_LOG_SQL = `INSERT INTO app_store_alert_cleanup_log
    (run_at, alert_id, step, old_source_id, new_source_id, old_status, new_status, old_resolved_at,
     old_resolution_notes, new_resolution_notes, old_updated_at, kept_alert_id)
  SELECT ?, a.id, 'collapse', a.source_id, a.source_id, a.status, 'resolved', a.resolved_at,
         a.resolution_notes, ?, a.updated_at, ?
  FROM alerts a WHERE ${COLLAPSE_GUARD("a")}
  ON CONFLICT (run_at, alert_id) DO NOTHING`;
export const COLLAPSE_UPDATE_SQL = `UPDATE alerts
  SET status = 'resolved', resolved_at = datetime('now'), resolution_notes = ?, updated_at = datetime('now')
  WHERE ${COLLAPSE_GUARD("alerts")}`;

interface CollapseRow {
  id: string; lid: string; created_at: string | null; status: string | null;
  assigned_to: string | null; staff_assigned_to: string | null; resolution_notes: string | null;
}

async function runCollapse(db: Db, params: CleanupParams, runAt: string | null): Promise<CleanupResult> {
  const result = newResult(params, runAt);
  const rows = (await db.prepare(COLLAPSE_PAGE_SQL).bind(params.cursor ?? "", params.limit).all<CollapseRow>()).results ?? [];
  const groups = new Map<string, CollapseRow[]>();
  for (const r of rows) {
    const g = groups.get(r.lid);
    if (g) g.push(r); else groups.set(r.lid, [r]);
  }
  const listingIds = [...groups.keys()];
  result.scanned = listingIds.length;
  result.alerts_scanned = rows.length;
  result.done = listingIds.length < params.limit;
  result.next_cursor = result.done ? null : listingIds[listingIds.length - 1]!;

  const pairs: Array<[Stmt, Stmt]> = [];
  for (const [lid, group] of groups) {
    const kept = group[0]!;
    for (const dup of group.slice(1)) {
      if (!isUntouched(dup)) { bump(result.skipped, "human_touched"); continue; }
      const note = `${DUPLICATE_NOTE_PREFIX}${kept.id}`;
      result.eligible++;
      if (result.sample.length < SAMPLE_SIZE) result.sample.push({ listing_id: lid, alert_id: dup.id, kept_alert_id: kept.id });
      if (runAt) {
        pairs.push([
          db.prepare(COLLAPSE_LOG_SQL).bind(runAt, note, kept.id, dup.id, kept.id),
          db.prepare(COLLAPSE_UPDATE_SQL).bind(note, dup.id, kept.id),
        ]);
      }
    }
  }
  if (runAt) result.applied = await applyPairs(db, pairs);
  return result;
}

// ─── retriage (v2) ──────────────────────────────────────────────

/** Next `limit` open alerts by id after cursor, with their listing's v2 verdict. Binds: (cursor, limit). */
export const RETRIAGE_PAGE_SQL = `
  SELECT x.id, x.status, x.assigned_to, x.staff_assigned_to, x.resolution_notes, x.lid,
         l.classification_v2, l.rule_v2
  FROM (
    SELECT a.id, a.status, a.assigned_to, a.staff_assigned_to, a.resolution_notes,
           ${resolvedListingIdSql("a")} AS lid
    FROM alerts a
    WHERE a.alert_type = 'app_store_impersonation' AND a.status IN ${OPEN_ALERT_STATUSES_SQL} AND a.id > ?
    ORDER BY a.id
    LIMIT ?
  ) x
  LEFT JOIN app_store_listings l ON l.id = x.lid
  ORDER BY x.id`;

/** Binds: (id, listing_id, classification_v2, rule_v2) — the verdict must still be the one read. */
const RETRIAGE_GUARD = (a: string) => `${a}.id = ? AND ${UNTOUCHED_SQL(a)}
  AND EXISTS (SELECT 1 FROM app_store_listings l WHERE l.id = ? AND l.classification_v2 = ? AND l.rule_v2 IS ?)`;

export const RETRIAGE_LOG_SQL = `INSERT INTO app_store_alert_cleanup_log
    (run_at, alert_id, step, old_source_id, new_source_id, old_status, new_status, old_resolved_at,
     old_resolution_notes, new_resolution_notes, old_updated_at)
  SELECT ?, a.id, 'retriage', a.source_id, a.source_id, a.status, 'false_positive', a.resolved_at,
         a.resolution_notes, ?, a.updated_at
  FROM alerts a WHERE ${RETRIAGE_GUARD("a")}
  ON CONFLICT (run_at, alert_id) DO NOTHING`;
export const RETRIAGE_UPDATE_SQL = `UPDATE alerts
  SET status = 'false_positive', resolved_at = datetime('now'), resolution_notes = ?, updated_at = datetime('now')
  WHERE ${RETRIAGE_GUARD("alerts")}`;

interface RetriageRow {
  id: string; status: string | null; assigned_to: string | null; staff_assigned_to: string | null;
  resolution_notes: string | null; lid: string | null; classification_v2: string | null; rule_v2: string | null;
}

async function runRetriage(db: Db, params: CleanupParams, runAt: string | null): Promise<CleanupResult> {
  const result = newResult(params, runAt);
  const rows = (await db.prepare(RETRIAGE_PAGE_SQL).bind(params.cursor ?? "", params.limit).all<RetriageRow>()).results ?? [];
  result.scanned = rows.length;
  result.done = rows.length < params.limit;
  result.next_cursor = result.done ? null : rows[rows.length - 1]!.id;
  const alertTier = new Set<string>(APP_V2_ALERT_CLASSIFICATIONS);

  const pairs: Array<[Stmt, Stmt]> = [];
  for (const r of rows) {
    if (!r.lid) { bump(result.skipped, "no_listing"); continue; }
    if (!r.classification_v2) { bump(result.skipped, "v2_not_computed"); continue; }
    if (alertTier.has(r.classification_v2)) { bump(result.skipped, "v2_keeps"); continue; }
    if (!isUntouched(r)) { bump(result.skipped, "human_touched"); continue; }
    const note = `${V2_RETRIAGE_NOTE_PREFIX}${r.rule_v2 ?? "(none)"}`;
    result.eligible++;
    if (result.sample.length < SAMPLE_SIZE) {
      result.sample.push({ alert_id: r.id, listing_id: r.lid, classification_v2: r.classification_v2, rule_v2: r.rule_v2 });
    }
    if (runAt) {
      pairs.push([
        db.prepare(RETRIAGE_LOG_SQL).bind(runAt, note, r.id, r.lid, r.classification_v2, r.rule_v2),
        db.prepare(RETRIAGE_UPDATE_SQL).bind(note, r.id, r.lid, r.classification_v2, r.rule_v2),
      ]);
    }
  }
  if (runAt) result.applied = await applyPairs(db, pairs);
  return result;
}

// ─── undo ───────────────────────────────────────────────────────

/** One page of a run's not-yet-undone log rows, with the alert's current state. Binds: (run_at, cursor, limit). */
export const UNDO_PAGE_SQL = `
  SELECT g.alert_id, g.step, g.old_source_id, g.new_source_id, g.old_status, g.new_status,
         g.old_resolved_at, g.old_resolution_notes, g.new_resolution_notes, g.old_updated_at,
         a.id AS present, a.source_id AS cur_source_id, a.status AS cur_status, a.resolution_notes AS cur_notes
  FROM app_store_alert_cleanup_log g
  LEFT JOIN alerts a ON a.id = g.alert_id
  WHERE g.run_at = ? AND g.undone_at IS NULL AND g.alert_id > ?
  ORDER BY g.alert_id
  LIMIT ?`;

/** Relink undo guard: the alert still holds the run's new source_id. Binds: (alert_id, new_source_id). */
const UNDO_RELINK_GUARD = (a: string) => `${a}.id = ? AND ${a}.source_id IS ?`;
/** Status undo guard: still exactly what the run wrote. Binds: (alert_id, new_status, new_resolution_notes). */
const UNDO_STATUS_GUARD = (a: string) => `${a}.id = ? AND ${a}.status = ? AND ${a}.resolution_notes IS ?`;

/** Marks the log row undone iff the guard holds (runs BEFORE the alert write in the same batch). Binds: (undone_at, run_at, alert_id, …guard). */
const undoMarkSql = (guard: string) => `UPDATE app_store_alert_cleanup_log SET undone_at = ?
  WHERE run_at = ? AND alert_id = ? AND undone_at IS NULL
    AND EXISTS (SELECT 1 FROM alerts a WHERE ${guard})`;
export const UNDO_RELINK_MARK_SQL = undoMarkSql(UNDO_RELINK_GUARD("a"));
export const UNDO_STATUS_MARK_SQL = undoMarkSql(UNDO_STATUS_GUARD("a"));
export const UNDO_RELINK_SQL = `UPDATE alerts SET source_id = ? WHERE ${UNDO_RELINK_GUARD("alerts")}`;
export const UNDO_STATUS_SQL = `UPDATE alerts
  SET status = ?, resolved_at = ?, resolution_notes = ?, updated_at = ?
  WHERE ${UNDO_STATUS_GUARD("alerts")}`;

interface UndoRow {
  alert_id: string; step: string; old_source_id: string | null; new_source_id: string | null;
  old_status: string | null; new_status: string | null; old_resolved_at: string | null;
  old_resolution_notes: string | null; new_resolution_notes: string | null; old_updated_at: string | null;
  present: string | null; cur_source_id: string | null; cur_status: string | null; cur_notes: string | null;
}

async function runUndo(db: Db, params: CleanupParams, nowIso: string): Promise<CleanupResult> {
  const runAt = params.runAt!;
  const result = newResult(params, runAt);
  const rows = (await db.prepare(UNDO_PAGE_SQL).bind(runAt, params.cursor ?? "", params.limit).all<UndoRow>()).results ?? [];
  result.scanned = rows.length;
  result.done = rows.length < params.limit;
  result.next_cursor = result.done ? null : rows[rows.length - 1]!.alert_id;

  const pairs: Array<[Stmt, Stmt]> = [];
  for (const r of rows) {
    if (!r.present) { bump(result.skipped, "alert_gone"); continue; }
    const relink = r.step === "relink";
    const holds = relink
      ? r.cur_source_id === r.new_source_id
      : r.cur_status === r.new_status && r.cur_notes === r.new_resolution_notes;
    if (!holds) { bump(result.skipped, "changed_since"); continue; }
    result.eligible++;
    if (result.sample.length < SAMPLE_SIZE) result.sample.push({ alert_id: r.alert_id, step: r.step });
    if (params.dryRun) continue;
    pairs.push(relink
      ? [
          db.prepare(UNDO_RELINK_MARK_SQL).bind(nowIso, runAt, r.alert_id, r.alert_id, r.new_source_id),
          db.prepare(UNDO_RELINK_SQL).bind(r.old_source_id, r.alert_id, r.new_source_id),
        ]
      : [
          db.prepare(UNDO_STATUS_MARK_SQL).bind(nowIso, runAt, r.alert_id, r.alert_id, r.new_status, r.new_resolution_notes),
          db.prepare(UNDO_STATUS_SQL).bind(
            r.old_status, r.old_resolved_at, r.old_resolution_notes, r.old_updated_at,
            r.alert_id, r.new_status, r.new_resolution_notes,
          ),
        ]);
  }
  if (!params.dryRun) result.applied = await applyPairs(db, pairs);
  return result;
}

// ─── entry point ────────────────────────────────────────────────

export interface CleanupOptions {
  nowMs?: number;
  /** Defaults to APP_STORE_V2_PROMOTED; tests pass true to exercise retriage. */
  v2Promoted?: boolean;
}

/**
 * Runs one bounded page of `params.step`. Throws AppStoreV2NotPromotedError
 * for retriage (dry run included) while v2 is not promoted.
 */
export async function runAppStoreAlertCleanup(db: Db, params: CleanupParams, opts: CleanupOptions = {}): Promise<CleanupResult> {
  const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString();
  const runAt = params.dryRun ? null : nowIso;
  switch (params.step) {
    case "relink": return runRelink(db, params, runAt);
    case "collapse": return runCollapse(db, params, runAt);
    case "retriage":
      if (!(opts.v2Promoted ?? APP_STORE_V2_PROMOTED)) throw new AppStoreV2NotPromotedError();
      return runRetriage(db, params, runAt);
    case "undo": return runUndo(db, params, nowIso);
  }
}
