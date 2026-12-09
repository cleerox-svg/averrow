// Averrow — telemetry cut-over operations, per family (Track B1c agents, B1d feeds + budget)
//
// Operator tools behind /api/internal/telemetry/* (index.ts). Every tool takes
// `family=agents|feeds|budget` (default agents — the B1c behaviour):
//
//   copyTelemetryConfig  POST /api/internal/telemetry/copy-config[?family=…][&mode=insert|reconcile][&direction=to_telemetry|to_core][&force=1][&dry_run=0]
//       A DRY RUN unless dry_run=0. The family's config / state tables:
//         agents  agent_configs, agent_approvals   (key agent_id)
//         feeds   feed_configs, feed_status        (key feed_name)
//         budget  budget_config                    (key id = 1)
//       mode=insert (default) copies rows missing on the target (ON CONFLICT
//       DO NOTHING). mode=reconcile also overwrites a differing target row
//       when the source row is the same age or newer (force=1: always) and
//       reports per-row diffs. Age = updated_at, except feed_status (no
//       updated_at): the newer of last_successful_pull / last_failure.
//       Reconcile NEVER lifts a pause on its own (agent_configs /
//       feed_configs: enabled 0→1, or clearing paused_reason) — force=1 only.
//       direction=to_core is the reverse reconcile, before a flip back. After
//       a flip these tables are read from the routed store only, so a missing
//       / stale row would lose a pause, a breaker state, an approval or the
//       AI spend ceiling.
//
//   backfillTelemetryHistory  POST /api/internal/telemetry/backfill?table=…&days=30[&dry_run=0]  (dry run unless dry_run=0)
//       Copies recent history of one table core → telemetry so the union
//       reads (lib/telemetry-read.ts) can later drop core: agent_runs /
//       agent_events / agent_activity_log / agent_outputs (agents), feed_pull_history
//       (feeds), budget_ledger / agent_budget_rollups (budget). The family
//       follows from the table. One bounded call: ≤ 500 rows in chunks of
//       100 with a pause between chunks, keyset on core rowid, KV cursor
//       (resumable; loop until data.done). The window [from, until) is fixed
//       by the first call: from = now − days, until = now − 24 h, so only
//       finished rows are copied (a copied row is never updated again on
//       core). agent_budget_rollups is a keyed counter table whose window is
//       in whole months: until = the month of (now − 24 h), and never later
//       than the oldest month already on telemetry, so only CLOSED months
//       that telemetry never wrote are copied; a conflicting row with
//       different content stops the call (never silently dropped). The
//       cursor is what the union reads' split predicate excludes from core.
//
//   telemetryPreflight  GET /api/internal/telemetry/preflight[?family=…]
//       The flip gate for one family: ok:true only when TELEMETRY_DB is
//       bound, the family's tables exist there with core's columns and
//       indexes (agents: every wave-1 table, as in B1c, plus agent_outputs), and every config
//       row on core is present on telemetry with the same flip-relevant
//       content (budget: also the budget_config id=1 row). Telemetry-side
//       history row counts and backfill cursors are reported, not blocking.
//
//   setTelemetryRoute  POST /api/internal/telemetry/route?family=…&to=core|telemetry[&force=1][&dry_run=0]
//   telemetryRoutes    GET  /api/internal/telemetry/route
//       The flip itself (one KV write of the family's flag). A DRY RUN unless
//       dry_run=0. to=telemetry is refused unless that family's preflight is
//       ok. to=core (rollback) is refused while telemetry's config rows differ
//       from core's (run copy-config?direction=to_core&mode=reconcile first)
//       unless force=1. GET lists every family's flag, effective route and
//       'used' marker.
//
// All reads of core here are deliberate one-off operator reads (bounded or
// tiny tables). Core is written only by copy-config direction=to_core.

import type { Env } from "../types";
import {
  FAMILY_ROUTE_KV_KEYS,
  FAMILY_TABLES,
  FAMILY_USED_KV_KEYS,
  TELEMETRY_FAMILIES,
  TELEMETRY_ROUTE_CACHE_MS,
  familyRouteState,
  parseTelemetryRoute,
  telemetryDbFor,
  type TelemetryFamily,
  type TelemetryRoute,
  type TelemetryRouteSource,
} from "./db-route";
import {
  BACKFILL_CURSOR_CACHE_MS,
  backfillCursorKey,
  coreSplitPredicate,
  FAMILY_HISTORY_TABLES,
  forgetBackfillCursor,
  fullBackfillCursorKey,
  HISTORY_TABLE_FAMILY,
  HISTORY_TIME_COLUMN,
  parseBackfillCursor,
  parseFullBackfillCursor,
  step2bCorePlan,
  step2bCoreSplit,
  telemetrySplitPredicate,
  type BackfillCursor,
  type FullBackfillCursor,
  type Step2bCorePlan,
  type TelemetryHistoryTable,
} from "./telemetry-read";

/** The wave-1 tables migrations-telemetry/0001_init.sql creates. */
export const WAVE1_TABLES = [
  "agent_runs",
  "agent_configs",
  "agent_events",
  "agent_activity_log",
  "agent_approvals",
  "feed_configs",
  "feed_status",
  "feed_pull_history",
  "budget_ledger",
  "budget_config",
  "agent_budget_rollups",
] as const;

/** Every table on TELEMETRY_DB: wave 1 plus agent_outputs (wave 2, agents family; migrations-telemetry/0002). */
export const TELEMETRY_TABLES = [...WAVE1_TABLES, "agent_outputs"] as const;

/**
 * Columns copied per table — exactly the telemetry schema's columns
 * (pinned against migrations-telemetry/ by test/telemetry-agent-runs-cutover.test.ts).
 */
export const COPY_COLUMNS = {
  agent_configs: [
    "agent_id", "enabled", "paused_reason", "consecutive_failures", "consecutive_failure_threshold",
    "circuit_trip_rule", "paused_at", "paused_after_n_failures", "created_at", "updated_at",
  ],
  agent_approvals: [
    "agent_id", "state", "requested_at", "reviewed_at", "reviewed_by", "reviewer_notes",
    "source_pr", "created_at", "updated_at",
  ],
  agent_runs: [
    "id", "agent_id", "started_at", "completed_at", "duration_ms", "status", "error_message",
    "records_processed", "outputs_generated", "tokens_used", "input_tokens", "output_tokens",
  ],
  agent_events: [
    "id", "event_type", "source_agent", "target_agent", "payload_json", "priority",
    "created_at", "processed_at", "status",
  ],
  agent_activity_log: [
    "id", "agent_id", "run_id", "event_type", "message", "metadata_json", "severity", "created_at",
  ],
  agent_outputs: [
    "id", "agent_id", "type", "summary", "severity", "details", "related_brand_ids",
    "related_campaign_id", "related_provider_ids", "created_at",
  ],
  feed_configs: [
    "feed_name", "display_name", "description", "source_url", "api_key_encrypted", "schedule_cron",
    "rate_limit", "batch_size", "retry_count", "retry_delay_seconds", "enabled", "filters",
    "normalization_rules", "created_at", "updated_at", "updated_by", "feed_type", "paused_reason",
    "consecutive_failure_threshold", "taxii_root_url", "taxii_collection_id", "taxii_auth_type",
    "taxii_username", "taxii_api_key_env", "taxii_next_added_after",
  ],
  feed_status: [
    "feed_name", "last_successful_pull", "last_failure", "records_ingested_today", "health_status",
    "last_error", "consecutive_failures", "next_retry_at",
  ],
  feed_pull_history: [
    "id", "feed_name", "started_at", "completed_at", "duration_ms", "records_ingested",
    "records_rejected", "status", "error_message",
  ],
  budget_ledger: [
    "id", "agent_id", "run_id", "model", "input_tokens", "output_tokens", "cost_usd", "created_at",
  ],
  budget_config: [
    "id", "monthly_limit_usd", "soft_pct", "hard_pct", "emergency_pct", "updated_at",
  ],
  agent_budget_rollups: [
    "agent_id", "year_month", "total_input_tokens", "total_output_tokens", "total_cost_usd",
    "call_count", "updated_at",
  ],
} as const;

type CopyTable = keyof typeof COPY_COLUMNS;

export type ConfigTable = "agent_configs" | "agent_approvals" | "feed_configs" | "feed_status" | "budget_config";

/** Config / state tables per family, in copy order. */
export const FAMILY_CONFIG_TABLES: Record<TelemetryFamily, readonly ConfigTable[]> = {
  agents: ["agent_configs", "agent_approvals"],
  feeds: ["feed_configs", "feed_status"],
  budget: ["budget_config"],
};

/** Primary key of each config table. */
export const CONFIG_KEY: Record<ConfigTable, string> = {
  agent_configs: "agent_id",
  agent_approvals: "agent_id",
  feed_configs: "feed_name",
  feed_status: "feed_name",
  budget_config: "id",
};

/** Conflict target of each history table (backfill INSERT … ON CONFLICT DO NOTHING). */
const HISTORY_CONFLICT_KEY: Record<TelemetryHistoryTable, string> = {
  agent_runs: "id",
  agent_events: "id",
  agent_activity_log: "id",
  agent_outputs: "id",
  feed_pull_history: "id",
  budget_ledger: "id",
  agent_budget_rollups: "agent_id, year_month",
};

export class TelemetryUnboundError extends Error {
  constructor() {
    super("telemetry_unbound: TELEMETRY_DB is not bound in this environment");
    this.name = "TelemetryUnboundError";
  }
}

/** A backfill chunk whose prerequisite is missing on telemetry (feed_pull_history before copy-config). */
export class BackfillPrerequisiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackfillPrerequisiteError";
  }
}

/**
 * feed_pull_history.feed_name REFERENCES feed_configs on telemetry: every
 * feed of the chunk must be copied first, or the batch fails on the FK. Checked
 * before the insert, so the cursor never advances past the chunk.
 */
async function assertPullFeedsCopied(telemetry: D1Database, rows: Array<Record<string, unknown>>): Promise<void> {
  const names = [...new Set(rows.map((r) => String(r.feed_name)))];
  const found = new Set<string>();
  for (let i = 0; i < names.length; i += 90) {
    const slice = names.slice(i, i + 90);
    const r = await telemetry.prepare(
      `SELECT feed_name FROM feed_configs WHERE feed_name IN (${slice.map(() => "?").join(", ")})`,
    ).bind(...slice).all<{ feed_name: string }>();
    for (const row of r.results ?? []) found.add(row.feed_name);
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length > 0) {
    throw new BackfillPrerequisiteError(
      `feed_pull_history: feed_configs row(s) missing on TELEMETRY_DB (${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", …" : ""}) — run POST /api/internal/telemetry/copy-config?family=feeds&dry_run=0 first; the cursor was not advanced`,
    );
  }
}

/** A backfill that met a conflicting row it must not drop (agent_budget_rollups). */
export class BackfillConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackfillConflictError";
  }
}

async function telemetryOrThrow(env: Env): Promise<D1Database> {
  const { bound } = await familyRouteState(env, "agents");
  if (!bound) throw new TelemetryUnboundError();
  return telemetryDbFor(env, "telemetry");
}

function insertSql(table: CopyTable, conflictKey: string): string {
  const cols = COPY_COLUMNS[table];
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(${conflictKey}) DO NOTHING`;
}

function rowValues(table: CopyTable, row: Record<string, unknown>): unknown[] {
  return COPY_COLUMNS[table].map((c) => (row[c] === undefined ? null : row[c]));
}

/** Parse `family=` (default agents). */
export function parseFamily(sp: URLSearchParams): { ok: true; family: TelemetryFamily } | { ok: false; error: string } {
  const raw = sp.get("family");
  // Absent = agents (B1c back-compat). Present but EMPTY (an unset shell
  // variable) is an error, never silently agents.
  if (raw === null) return { ok: true, family: "agents" };
  const f = raw.trim().toLowerCase();
  if (f === "") return { ok: false, error: `family is empty — pass one of ${TELEMETRY_FAMILIES.join(", ")}` };
  return (TELEMETRY_FAMILIES as readonly string[]).includes(f)
    ? { ok: true, family: f as TelemetryFamily }
    : { ok: false, error: `family must be one of ${TELEMETRY_FAMILIES.join(", ")}` };
}

// ─── copy-config ─────────────────────────────────────────────────

export type ConfigCopyMode = "insert" | "reconcile";
export type ConfigCopyDirection = "to_telemetry" | "to_core";

export interface ConfigRowDiff {
  /** The row's primary key value (agent_id / feed_name / id). */
  key: string;
  /** Same as `key`, agents family only (the B1c field name). */
  agent_id?: string;
  /** insert = missing on target; update = differs and source is as new or newer (or force);
   *  skip_target_newer = differs but the target row is newer;
   *  skip_unpause_needs_force = would re-enable a paused agent / feed (enabled
   *  0→1 or clear paused_reason) — never done without force=1. */
  action: "insert" | "update" | "skip_target_newer" | "skip_unpause_needs_force";
  /** Changed columns, target value → source value (empty for an insert). */
  changed: Record<string, { target: unknown; source: unknown }>;
}

export interface ConfigCopyTableResult {
  table: ConfigTable;
  source_rows: number;
  target_rows_before: number;
  missing_on_target: number;
  /** Rows present on both whose content differs (reconcile mode). */
  differing: number;
  /** Rows written (0 on a dry run). */
  inserted: number;
  updated: number;
  skipped_target_newer: number;
  skipped_unpause_needs_force: number;
  /** Per-row plan (≤ CONFIG_DIFF_REPORT_LIMIT rows), dry run or not. */
  diffs: ConfigRowDiff[];
}

export interface ConfigCopyResult {
  family: TelemetryFamily;
  dry_run: boolean;
  mode: ConfigCopyMode;
  direction: ConfigCopyDirection;
  force: boolean;
  tables: ConfigCopyTableResult[];
}

/** Statements per D1 batch when copying (well inside D1's batch limits). */
const COPY_BATCH = 50;
export const CONFIG_DIFF_REPORT_LIMIT = 200;

const sameValue = (a: unknown, b: unknown): boolean =>
  (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));

/**
 * Config columns whose VALUES are never echoed in a diff / preflight /
 * reverse-config report (credentials and credential identifiers). The
 * comparison still uses the real values; only the report is redacted.
 */
export const REDACTED_CONFIG_COLUMNS: ReadonlySet<string> = new Set(["api_key_encrypted", "taxii_username"]);
export const REDACTED = "[redacted]";

/** Columns whose values differ between two rows of a config table (sensitive values redacted). */
export function configRowDiff(
  table: ConfigTable,
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  columns: readonly string[] = COPY_COLUMNS[table],
): Record<string, { target: unknown; source: unknown }> {
  const changed: Record<string, { target: unknown; source: unknown }> = {};
  for (const c of columns) {
    if (sameValue(target[c], source[c])) continue;
    changed[c] = REDACTED_CONFIG_COLUMNS.has(c)
      ? { target: REDACTED, source: REDACTED }
      : { target: target[c] ?? null, source: source[c] ?? null };
  }
  return changed;
}

/** Tables whose rows carry an operator pause (enabled / paused_reason). */
const PAUSABLE_TABLES: ReadonlySet<ConfigTable> = new Set(["agent_configs", "feed_configs"]);

/**
 * Would overwriting `target` with `source` re-enable a paused agent / feed? A
 * pause (manual or a tripped breaker) is only ever lifted by an operator, so
 * reconcile never does it on its own — an age comparison is not a safe tiebreak.
 */
function wouldUnpause(target: Record<string, unknown>, source: Record<string, unknown>): boolean {
  const tgtPaused = Number(target.enabled) === 0;
  const srcEnabled = Number(source.enabled) !== 0;
  const clearsReason = target.paused_reason != null && source.paused_reason == null;
  return (tgtPaused && srcEnabled) || clearsReason;
}

/** Epoch ms of a stored timestamp ('YYYY-MM-DD HH:MM:SS' UTC or ISO); null when absent / unparseable. */
export function timestampMs(v: unknown): number | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  const s = v.trim();
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * How recent a config row is, for reconcile's "source newer" rule. Every
 * config table has updated_at except feed_status, whose freshest event is
 * the newer of its last success / last failure (the breaker fields change
 * only on those events). null = unknown age (treated as oldest).
 */
export function configRowAge(table: ConfigTable, row: Record<string, unknown>): number | null {
  if (table === "feed_status") {
    const a = timestampMs(row.last_successful_pull);
    const b = timestampMs(row.last_failure);
    return a === null ? b : b === null ? a : Math.max(a, b);
  }
  return timestampMs(row.updated_at);
}

function upsertSql(table: ConfigTable): string {
  const cols = COPY_COLUMNS[table];
  const key = CONFIG_KEY[table];
  const set = cols.filter((c) => c !== key).map((c) => `${c} = excluded.${c}`).join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(${key}) DO UPDATE SET ${set}`;
}

export interface CopyConfigParams {
  family: TelemetryFamily;
  dryRun: boolean;
  mode: ConfigCopyMode;
  direction: ConfigCopyDirection;
  force: boolean;
}

export function parseCopyConfigParams(sp: URLSearchParams): { ok: true; params: CopyConfigParams } | { ok: false; error: string } {
  const fam = parseFamily(sp);
  if (!fam.ok) return fam;
  const mode = sp.get("mode") ?? "insert";
  if (mode !== "insert" && mode !== "reconcile") return { ok: false, error: "mode must be insert or reconcile" };
  const direction = sp.get("direction") ?? "to_telemetry";
  if (direction !== "to_telemetry" && direction !== "to_core") return { ok: false, error: "direction must be to_telemetry or to_core" };
  if (direction === "to_core" && mode !== "reconcile") return { ok: false, error: "direction=to_core requires mode=reconcile" };
  const force = sp.get("force") === "1";
  if (force && mode !== "reconcile") return { ok: false, error: "force=1 requires mode=reconcile" };
  // A DRY RUN unless dry_run=0.
  return { ok: true, params: { family: fam.family, dryRun: sp.get("dry_run") !== "0", mode, direction, force } };
}

const diffKey = (family: TelemetryFamily, key: string): Pick<ConfigRowDiff, "key" | "agent_id"> =>
  family === "agents" ? { key, agent_id: key } : { key };

/**
 * Copy a family's config / state tables between core and TELEMETRY_DB.
 *
 *  mode=insert (default): rows missing on the target only, ON CONFLICT DO
 *    NOTHING — never touches an existing target row. The pre-flip seed.
 *  mode=reconcile: also overwrites a target row whose content differs, when
 *    the source row is the same age or newer (force=1: always). Run again
 *    after the flip once in-flight work has drained: runs / pulls / isolates
 *    still holding a cached 'core' route can trip a breaker, pause a feed or
 *    record an approval on core (agents ~90 s; feeds: the longest pull,
 *    ~11 min — see CLAUDE.md §8 runbook).
 *  direction=to_core (reconcile only): the reverse, before flipping back —
 *    config changes made while the route was 'telemetry' live only there.
 */
export async function copyTelemetryConfig(
  env: Env,
  opts: { dryRun: boolean; mode?: ConfigCopyMode; direction?: ConfigCopyDirection; force?: boolean; family?: TelemetryFamily },
): Promise<ConfigCopyResult> {
  const telemetry = await telemetryOrThrow(env);
  const family = opts.family ?? "agents";
  const mode = opts.mode ?? "insert";
  const direction = opts.direction ?? "to_telemetry";
  const force = opts.force === true;
  const source = direction === "to_telemetry" ? env.DB : telemetry;
  const target = direction === "to_telemetry" ? telemetry : env.DB;
  const tables: ConfigCopyTableResult[] = [];
  for (const table of FAMILY_CONFIG_TABLES[family]) {
    const key = CONFIG_KEY[table];
    const cols = COPY_COLUMNS[table].join(", ");
    const srcRows = (await source.prepare(`SELECT ${cols} FROM ${table}`).all<Record<string, unknown>>()).results ?? [];
    const tgtRows = (await target.prepare(`SELECT ${cols} FROM ${table}`).all<Record<string, unknown>>()).results ?? [];
    const tgtByKey = new Map(tgtRows.map((r) => [String(r[key]), r]));
    const plan: Array<{ row: Record<string, unknown>; diff: ConfigRowDiff }> = [];
    let differing = 0;
    for (const row of srcRows) {
      const id = String(row[key]);
      const tgt = tgtByKey.get(id);
      if (!tgt) {
        plan.push({ row, diff: { ...diffKey(family, id), action: "insert", changed: {} } });
        continue;
      }
      if (mode !== "reconcile") continue;
      const changed = configRowDiff(table, tgt, row);
      if (Object.keys(changed).length === 0) continue;
      differing++;
      const sourceNewer = (configRowAge(table, row) ?? -Infinity) >= (configRowAge(table, tgt) ?? -Infinity);
      const action: ConfigRowDiff["action"] = force
        ? "update"
        : PAUSABLE_TABLES.has(table) && wouldUnpause(tgt, row)
          ? "skip_unpause_needs_force"
          : sourceNewer ? "update" : "skip_target_newer";
      plan.push({ row, diff: { ...diffKey(family, id), action, changed } });
    }
    let inserted = 0;
    let updated = 0;
    if (!opts.dryRun) {
      const writes = plan.filter((p) => p.diff.action === "insert" || p.diff.action === "update");
      const sql = mode === "reconcile" ? upsertSql(table) : insertSql(table, key);
      for (let i = 0; i < writes.length; i += COPY_BATCH) {
        const chunk = writes.slice(i, i + COPY_BATCH);
        const res = await target.batch(chunk.map((p) => target.prepare(sql).bind(...rowValues(table, p.row))));
        res.forEach((r, k) => {
          if (Number(r.meta?.changes ?? 0) === 0) return;
          if (chunk[k]!.diff.action === "insert") inserted++;
          else updated++;
        });
      }
    }
    tables.push({
      table,
      source_rows: srcRows.length,
      target_rows_before: tgtRows.length,
      missing_on_target: plan.filter((p) => p.diff.action === "insert").length,
      differing,
      inserted,
      updated,
      skipped_target_newer: plan.filter((p) => p.diff.action === "skip_target_newer").length,
      skipped_unpause_needs_force: plan.filter((p) => p.diff.action === "skip_unpause_needs_force").length,
      diffs: plan.slice(0, CONFIG_DIFF_REPORT_LIMIT).map((p) => p.diff),
    });
  }
  return { family, dry_run: opts.dryRun, mode, direction, force, tables };
}

/**
 * Seed a feed's missing feeds-family rows on TELEMETRY_DB from core (Track
 * B1d) — the feeds counterpart of seedConfigRowFromCore. runFeed calls it
 * when a pull on telemetry fails the feed_pull_history → feed_configs FK: a
 * feed whose config exists only on core (added after copy-config, or by a
 * core migration not mirrored in migrations-telemetry/). Copies feed_configs
 * and, if present, feed_status (so its breaker state is not reset), insert-
 * only (ON CONFLICT DO NOTHING — never overwrites telemetry). Returns true
 * when a core feed_configs row existed.
 */
export async function seedFeedRowsFromCore(env: Env, telemetry: D1Database, feedName: string): Promise<boolean> {
  const core = telemetryDbFor(env, "core");
  const cfg = await core.prepare(`SELECT ${COPY_COLUMNS.feed_configs.join(", ")} FROM feed_configs WHERE feed_name = ?`)
    .bind(feedName).first<Record<string, unknown>>();
  if (!cfg) return false;
  await telemetry.prepare(insertSql("feed_configs", "feed_name")).bind(...rowValues("feed_configs", cfg)).run();
  const st = await core.prepare(`SELECT ${COPY_COLUMNS.feed_status.join(", ")} FROM feed_status WHERE feed_name = ?`)
    .bind(feedName).first<Record<string, unknown>>();
  if (st) await telemetry.prepare(insertSql("feed_status", "feed_name")).bind(...rowValues("feed_status", st)).run();
  return true;
}

/**
 * Seed a missing agents-family config row on TELEMETRY_DB from core's row (Track B1c).
 * executeAgent calls this when the route is 'telemetry' and telemetry has no
 * row for the agent, so a flip made before copy-config can't reset a manual
 * pause / breaker state (agent_configs) or block a grandfathered agent
 * (agent_approvals). Without a core row it seeds nothing (the caller keeps
 * its own default). Returns true when a core row was copied.
 */
export async function seedConfigRowFromCore(env: Env, telemetry: D1Database, table: "agent_configs" | "agent_approvals", agentId: string): Promise<boolean> {
  const cols = COPY_COLUMNS[table];
  const row = await env.DB.prepare(`SELECT ${cols.join(", ")} FROM ${table} WHERE agent_id = ?`)
    .bind(agentId).first<Record<string, unknown>>();
  if (!row) return false;
  await telemetry.prepare(insertSql(table, "agent_id")).bind(...rowValues(table, row)).run();
  return true;
}

// ─── backfill ────────────────────────────────────────────────────

export const BACKFILL_MAX_ROWS_PER_CALL = 500;
export const BACKFILL_CHUNK_ROWS = 100;
export const BACKFILL_CHUNK_PAUSE_MS = 250;
export const BACKFILL_DEFAULT_DAYS = 30;
export const BACKFILL_MAX_DAYS = 90;
/** Rows younger than this are never copied (may still be finalized on core). */
export const BACKFILL_HORIZON_HOURS = 24;

export const ALL_HISTORY_TABLES: readonly TelemetryHistoryTable[] = TELEMETRY_FAMILIES.flatMap((f) => [...FAMILY_HISTORY_TABLES[f]]);

export type BackfillScope = "window" | "all";

export interface BackfillParams {
  table: TelemetryHistoryTable;
  days: number;
  dryRun: boolean;
  /** window (default): the fixed recent window; all: every remaining core row (backfillTelemetryHistoryAll). */
  scope?: BackfillScope;
}

export function parseBackfillParams(sp: URLSearchParams): { ok: true; params: BackfillParams } | { ok: false; error: string } {
  const table = sp.get("table") ?? "";
  if (!(ALL_HISTORY_TABLES as readonly string[]).includes(table)) {
    return { ok: false, error: `table must be one of ${ALL_HISTORY_TABLES.join(", ")}` };
  }
  // family= is optional (the table names it); when given it must agree.
  if (sp.get("family") !== null) {
    const fam = parseFamily(sp);
    if (!fam.ok) return fam;
    if (HISTORY_TABLE_FAMILY[table as TelemetryHistoryTable] !== fam.family) {
      return { ok: false, error: `table ${table} belongs to family ${HISTORY_TABLE_FAMILY[table as TelemetryHistoryTable]}` };
    }
  }
  const rawScope = sp.get("scope");
  const scope: BackfillScope = rawScope === null ? "window" : (rawScope.trim().toLowerCase() as BackfillScope);
  if (scope !== "window" && scope !== "all") return { ok: false, error: "scope must be window or all" };
  const rawDays = sp.get("days");
  if (scope === "all" && rawDays !== null) return { ok: false, error: "days does not apply to scope=all (it copies every remaining core row)" };
  const days = rawDays === null ? BACKFILL_DEFAULT_DAYS : Number(rawDays);
  if (!Number.isInteger(days) || days < 1 || days > BACKFILL_MAX_DAYS) {
    return { ok: false, error: `days must be an integer 1..${BACKFILL_MAX_DAYS}` };
  }
  // Default is a dry run; only dry_run=0 writes.
  const dryRun = sp.get("dry_run") !== "0";
  return { ok: true, params: { table: table as TelemetryHistoryTable, days, dryRun, scope } };
}

/** SQLite `datetime()` text for `ms` (UTC, 'YYYY-MM-DD HH:MM:SS'). */
export function sqliteTs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** 'YYYY-MM' (UTC) for `ms` — agent_budget_rollups.year_month. */
export function yearMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/**
 * One backfill chunk: a rowid seek on the table's own B-tree. NOT INDEXED +
 * the unary `+` on the time column keep the planner from range-scanning a
 * time index and sorting the whole remaining window by rowid (a TEMP B-TREE
 * per call); pinned by test/telemetry-agent-runs-cutover.test.ts and
 * test/telemetry-feeds-budget-cutover.test.ts with and without ANALYZE.
 */
export function backfillSelectSql(table: TelemetryHistoryTable): string {
  const tc = HISTORY_TIME_COLUMN[table];
  return `SELECT rowid AS _rowid, ${COPY_COLUMNS[table].join(", ")} FROM ${table} NOT INDEXED
     WHERE rowid > ? AND +${tc} >= ? AND +${tc} < ?
     ORDER BY rowid
     LIMIT ?`;
}

export interface BackfillResult {
  table: TelemetryHistoryTable;
  family: TelemetryFamily;
  dry_run: boolean;
  /** The window this backfill copies — fixed by its first call. */
  from: string;
  until: string;
  /** Rows read from core this call (≤ BACKFILL_MAX_ROWS_PER_CALL). */
  scanned: number;
  /** Rows newly written to telemetry (0 on a dry run; a row already there is not counted). */
  inserted: number;
  /** Cursor after this call (unchanged on a dry run). */
  cursor_rowid: number | null;
  copied_total: number;
  done: boolean;
  /** `days` was ignored because the backfill already started with another window. */
  window_fixed?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The window a FIRST backfill call fixes. For agent_budget_rollups (keyed
 * counters, PK agent_id + year_month) it is whole months, and `until` is
 * clamped to the oldest month already on telemetry: a month telemetry has
 * written to holds post-flip increments there and pre-flip ones on core, so
 * copying core's row would be dropped by ON CONFLICT DO NOTHING while the
 * split hid core's — losing spend. Months before it were never written on
 * telemetry (writes stamp the current month), and the month of (now − 24 h)
 * is excluded so a month is at least a day closed.
 */
async function initialWindow(telemetry: D1Database, table: TelemetryHistoryTable, days: number, nowMs: number): Promise<{ from: string; until: string }> {
  if (table !== "agent_budget_rollups") {
    return { from: sqliteTs(nowMs - days * 86_400_000), until: sqliteTs(nowMs - BACKFILL_HORIZON_HOURS * 3_600_000) };
  }
  const from = yearMonth(nowMs - days * 86_400_000);
  let until = yearMonth(nowMs - BACKFILL_HORIZON_HOURS * 3_600_000);
  const oldest = await telemetry.prepare(`SELECT MIN(year_month) AS m FROM agent_budget_rollups`).first<{ m: string | null }>();
  if (oldest?.m && oldest.m < until) until = oldest.m;
  return { from, until };
}

const ROLLUP_COMPARE_COLUMNS = ["total_input_tokens", "total_output_tokens", "total_cost_usd", "call_count"] as const;

/**
 * agent_budget_rollups chunk guard: a row the INSERT did not write (it
 * exists on telemetry) is fine only if telemetry holds the same counters (a
 * re-copy after a crash). Anything else would lose spend once the split
 * hides core's row, so the call stops before advancing the cursor.
 */
async function assertRollupConflictsIdentical(telemetry: D1Database, rows: Array<Record<string, unknown>>, results: D1Result[]): Promise<void> {
  for (let i = 0; i < rows.length; i++) {
    if (Number(results[i]?.meta?.changes ?? 0) > 0) continue;
    const r = rows[i]!;
    const t = await telemetry.prepare(
      `SELECT ${ROLLUP_COMPARE_COLUMNS.join(", ")} FROM agent_budget_rollups WHERE agent_id = ? AND year_month = ?`,
    ).bind(r.agent_id, r.year_month).first<Record<string, unknown>>();
    const differs = !t || ROLLUP_COMPARE_COLUMNS.some((c) => !sameValue(t[c], r[c]));
    if (differs) {
      throw new BackfillConflictError(
        `agent_budget_rollups (${String(r.agent_id)}, ${String(r.year_month)}) already exists on TELEMETRY_DB with different counters — not copied; the cursor was not advanced past it`,
      );
    }
  }
}

export async function backfillTelemetryHistory(
  env: Env,
  params: BackfillParams,
  opts: { nowMs?: number; pauseMs?: number; maxRows?: number; chunkRows?: number } = {},
): Promise<BackfillResult> {
  const telemetry = await telemetryOrThrow(env);
  const nowMs = opts.nowMs ?? Date.now();
  const pauseMs = opts.pauseMs ?? BACKFILL_CHUNK_PAUSE_MS;
  const maxRows = Math.min(opts.maxRows ?? BACKFILL_MAX_ROWS_PER_CALL, BACKFILL_MAX_ROWS_PER_CALL);
  const chunkRows = Math.max(1, Math.min(opts.chunkRows ?? BACKFILL_CHUNK_ROWS, maxRows));
  const { table } = params;
  const family = HISTORY_TABLE_FAMILY[table];
  const key = backfillCursorKey(table);
  const tc = HISTORY_TIME_COLUMN[table];

  const stored = parseBackfillCursor(await env.CACHE.get(key));
  const requestedFrom = table === "agent_budget_rollups"
    ? yearMonth(nowMs - params.days * 86_400_000)
    : sqliteTs(nowMs - params.days * 86_400_000);
  const cursor: BackfillCursor = stored ?? {
    ...(await initialWindow(telemetry, table, params.days, nowMs)),
    rowid: null,
    done: false,
    copied: 0,
    updated_at: new Date(nowMs).toISOString(),
  };
  const windowFixed = stored !== null && stored.from !== requestedFrom ? true : undefined;
  const base = { table, family, dry_run: params.dryRun, from: cursor.from, until: cursor.until, ...(windowFixed ? { window_fixed: true } : {}) };

  if (cursor.done) {
    return { ...base, scanned: 0, inserted: 0, cursor_rowid: cursor.rowid, copied_total: cursor.copied, done: true };
  }

  // A full-history backfill in progress owns the region (lib/telemetry-read.ts
  // FullBackfillCursor): a row this path copied now would land above its
  // telemetry_max_rowid — hidden by the telemetry split — while the window
  // clause hid it on core, so it would vanish from the union until done.
  const full = parseFullBackfillCursor(await env.CACHE.get(fullBackfillCursorKey(table)));
  if (full && !full.done) {
    throw new BackfillPrerequisiteError(
      `${table}: a full-history backfill (scope=all, armed ${full.armed_at}) is in progress — the windowed backfill is refused until it is done (it copies these rows too)`,
    );
  }

  // First call: start at the first rowid inside the window (one indexed
  // MIN for every table but agent_events, which has no index on created_at
  // alone, so that one MIN is a single scan).
  let after = cursor.rowid;
  if (after === null) {
    const first = await env.DB.prepare(
      `SELECT MIN(rowid) AS r FROM ${table} WHERE ${tc} >= ? AND ${tc} < ?`,
    ).bind(cursor.from, cursor.until).first<{ r: number | null }>();
    if (first?.r === null || first?.r === undefined) {
      const finished: BackfillCursor = { ...cursor, done: true, updated_at: new Date(nowMs).toISOString() };
      if (!params.dryRun) {
        await env.CACHE.put(key, JSON.stringify(finished));
        forgetBackfillCursor(table);
      }
      return { ...base, scanned: 0, inserted: 0, cursor_rowid: null, copied_total: cursor.copied, done: true };
    }
    after = first.r - 1;
  }

  const select = backfillSelectSql(table);
  const insert = insertSql(table, HISTORY_CONFLICT_KEY[table]);
  let scanned = 0;
  let inserted = 0;
  let done = false;
  let last = after;
  while (scanned < maxRows) {
    if (scanned > 0 && pauseMs > 0) await sleep(pauseMs);
    const want = Math.min(chunkRows, maxRows - scanned);
    const rows = (await env.DB.prepare(select).bind(last, cursor.from, cursor.until, want)
      .all<Record<string, unknown> & { _rowid: number }>()).results ?? [];
    if (rows.length === 0) {
      done = true;
      break;
    }
    scanned += rows.length;
    if (!params.dryRun) {
      if (table === "feed_pull_history") await assertPullFeedsCopied(telemetry, rows);
      const res = await telemetry.batch(rows.map((r) => telemetry.prepare(insert).bind(...rowValues(table, r))));
      if (table === "agent_budget_rollups") await assertRollupConflictsIdentical(telemetry, rows, res);
      inserted += res.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0);
      // Copy first, cursor after: a crash between the two re-copies the
      // chunk next call (ON CONFLICT DO NOTHING), never skips it.
      last = Number(rows[rows.length - 1]!._rowid);
      const next: BackfillCursor = {
        ...cursor,
        rowid: last,
        copied: cursor.copied + inserted,
        done: false,
        updated_at: new Date(nowMs).toISOString(),
      };
      await env.CACHE.put(key, JSON.stringify(next));
    } else {
      last = Number(rows[rows.length - 1]!._rowid);
    }
    if (rows.length < want) {
      done = true;
      break;
    }
  }

  const finalCursor: BackfillCursor = {
    ...cursor,
    rowid: params.dryRun ? cursor.rowid : last,
    copied: cursor.copied + inserted,
    done: params.dryRun ? false : done,
    updated_at: new Date(nowMs).toISOString(),
  };
  if (!params.dryRun) {
    await env.CACHE.put(key, JSON.stringify(finalCursor));
    forgetBackfillCursor(table);
  }
  return {
    ...base,
    scanned,
    inserted,
    cursor_rowid: finalCursor.rowid,
    copied_total: finalCursor.copied,
    done: params.dryRun ? false : done,
  };
}

// ─── full-history backfill (scope=all) ───────────────────────────
//
// POST /api/internal/telemetry/backfill?table=…&scope=all[&dry_run=0]
//
// Copies EVERY remaining core row of one history table to telemetry, so the
// core copies can be dropped (step 2b: stop reading core; step 3: delete).
// Separate KV cursor (telemetry_backfill_all:<table>) from the windowed one.
//
//   1st applied call  ARMS the copy and copies nothing: fixes the region
//                     (core rowid <= core_max_rowid AND COALESCE(time,'') <=
//                     tc_max), records telemetry's MAX(rowid), and sets
//                     copy_not_before = now + BACKFILL_ALL_SETTLE_MS.
//   later calls       before copy_not_before: return state 'armed' + wait_ms;
//                     after: ≤ 500 rows per call, chunks of 100 with a pause,
//                     keyset on core rowid, INSERT … ON CONFLICT DO NOTHING.
//                     A row already on telemetry must be identical (the
//                     windowed backfill copied it verbatim); any difference
//                     stops the call (409) before the chunk is written.
//   last chunk        done = true: the union's core part now excludes the
//                     region (lib/telemetry-read.ts FullBackfillCursor).
//
// Exactly-once at every moment: until done the region is read from CORE (the
// telemetry part hides the copied rows: rowid > telemetry_max_rowid AND time
// <= tc_max — no live writer inserts a row that old), after done from
// TELEMETRY. Neither rule depends on how far the copy got, so a reader with
// a stale cursor is still exact; the settle wait makes sure no reader still
// has NO cursor when the first row lands.
//
// agent_budget_rollups: the region is the closed months before overlap_from
// (the windowed backfill's `until` — the oldest month telemetry wrote itself —
// or, without one, the same clamp initialWindow applies). The months from
// overlap_from on (the cut-over month 2026-11) are NOT copied or merged: they
// stay a per-key SUM across both DBs and are reported as rollup_overlap.

/**
 * Wait between arming a full backfill and its first copied row: KV
 * propagation (~60 s) + the readers' cursor cache (BACKFILL_CURSOR_CACHE_MS,
 * 60 s) + a 60 s margin for a slow KV edge.
 */
export const BACKFILL_ALL_SETTLE_MS = 120_000 + BACKFILL_CURSOR_CACHE_MS;

/** D1's per-database size limit (bytes). */
export const D1_DATABASE_LIMIT_BYTES = 10_000_000_000;

/**
 * Bytes on disk per byte of column data in the status estimate: the table's
 * secondary indexes (2-4 per history table) plus B-tree page slack. A
 * deliberately generous allowance — the estimate should overshoot.
 */
export const BACKFILL_SIZE_OVERHEAD_FACTOR = 2;

/** One full-backfill chunk: a rowid seek bounded by the armed region (plan pinned by test). */
export function backfillAllSelectSql(table: TelemetryHistoryTable): string {
  const tc = HISTORY_TIME_COLUMN[table];
  return `SELECT rowid AS _rowid, ${COPY_COLUMNS[table].join(", ")} FROM ${table} NOT INDEXED
     WHERE rowid > ? AND rowid <= ? AND COALESCE(+${tc}, '') <= ?
     ORDER BY rowid
     LIMIT ?`;
}

export type FullBackfillState = "not_started" | "armed" | "copying" | "done";

export interface RollupOverlapMonth {
  year_month: string;
  core_rows: number;
  core_cost_usd: number;
  core_calls: number;
  telemetry_rows: number;
}

export interface FullBackfillResult {
  table: TelemetryHistoryTable;
  family: TelemetryFamily;
  scope: "all";
  dry_run: boolean;
  state: FullBackfillState;
  /** This call armed the copy (a dry run: would arm it). */
  armed_now: boolean;
  core_max_rowid: number | null;
  telemetry_max_rowid: number;
  tc_max: string | null;
  overlap_from?: string | null;
  copy_not_before: string;
  /** > 0 while armed: wait this long before the next call copies anything. */
  wait_ms: number;
  /** Rows read from core this call. */
  scanned: number;
  /** Rows newly written to telemetry this call (0 on a dry run). */
  inserted: number;
  /** Rows of this call already on telemetry with identical content. */
  already_present: number;
  /** Dry run only: keys of scanned rows on telemetry with DIFFERENT content (an applied call would stop on them). ≤ 20. */
  differing?: string[];
  cursor_rowid: number | null;
  copied_total: number;
  already_present_total: number;
  done: boolean;
  /** agent_budget_rollups: months left on both DBs (per-key SUM) for step 3. */
  rollup_overlap?: RollupOverlapMonth[];
}

const fullState = (c: FullBackfillCursor | null, nowMs: number): FullBackfillState =>
  !c ? "not_started" : c.done ? "done" : nowMs < Date.parse(c.copy_not_before) ? "armed" : "copying";

async function maxRowid(db: D1Database, table: string, fn: "MAX" | "MIN" = "MAX"): Promise<{ r: number | null; sizeAfter: number | null }> {
  const res = await db.prepare(`SELECT ${fn}(rowid) AS r FROM ${table}`).all<{ r: number | null }>();
  const r = res.results?.[0]?.r ?? null;
  const size = (res.meta as { size_after?: number } | undefined)?.size_after;
  return { r: r === null ? null : Number(r), sizeAfter: typeof size === "number" ? size : null };
}

/**
 * Rows of a chunk that already exist on telemetry: how many, and the keys
 * whose content differs from core's (compared on every copied column; for
 * agent_budget_rollups on its counters, as the windowed backfill does).
 */
async function classifyExisting(
  telemetry: D1Database,
  table: TelemetryHistoryTable,
  rows: Array<Record<string, unknown>>,
): Promise<{ present: number; differing: string[] }> {
  let present = 0;
  const differing: string[] = [];
  if (table === "agent_budget_rollups") {
    // One row-value IN per ≤ 45 keys (90 binds, under D1's 100-bind cap).
    const rk = (r: Record<string, unknown>): string => `${String(r.agent_id)}|${String(r.year_month)}`;
    const byKey = new Map(rows.map((r) => [rk(r), r]));
    for (let i = 0; i < rows.length; i += 45) {
      const slice = rows.slice(i, i + 45);
      const found = (await telemetry.prepare(
        `SELECT agent_id, year_month, ${ROLLUP_COMPARE_COLUMNS.join(", ")} FROM agent_budget_rollups
          WHERE (agent_id, year_month) IN (VALUES ${slice.map(() => "(?, ?)").join(", ")})`,
      ).bind(...slice.flatMap((r) => [r.agent_id, r.year_month])).all<Record<string, unknown>>()).results ?? [];
      for (const t of found) {
        const src = byKey.get(rk(t));
        if (!src) continue;
        present++;
        if (ROLLUP_COMPARE_COLUMNS.some((c) => !sameValue(t[c], src[c]))) differing.push(rk(t));
      }
    }
    return { present, differing };
  }
  const cols = COPY_COLUMNS[table];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 90) {
    const slice = ids.slice(i, i + 90);
    const found = (await telemetry.prepare(
      `SELECT ${cols.join(", ")} FROM ${table} WHERE id IN (${slice.map(() => "?").join(", ")})`,
    ).bind(...slice).all<Record<string, unknown>>()).results ?? [];
    for (const t of found) {
      const src = byId.get(String(t.id));
      if (!src) continue;
      present++;
      if (cols.some((c) => !sameValue(t[c], src[c]))) differing.push(String(t.id));
    }
  }
  return { present, differing };
}

/** Core vs telemetry rows of the rollup months the full backfill leaves on both DBs. */
async function rollupOverlap(core: D1Database, telemetry: D1Database, tcMax: string | null): Promise<RollupOverlapMonth[]> {
  const bound = tcMax ?? "";
  const coreRows = (await core.prepare(
    `SELECT year_month, COUNT(*) AS n, SUM(total_cost_usd) AS cost, SUM(call_count) AS calls
       FROM agent_budget_rollups WHERE COALESCE(year_month, '') > ? GROUP BY year_month ORDER BY year_month`,
  ).bind(bound).all<{ year_month: string; n: number; cost: number | null; calls: number | null }>()).results ?? [];
  const telRows = (await telemetry.prepare(
    `SELECT year_month, COUNT(*) AS n FROM agent_budget_rollups WHERE COALESCE(year_month, '') > ? GROUP BY year_month`,
  ).bind(bound).all<{ year_month: string; n: number }>()).results ?? [];
  const tel = new Map(telRows.map((r) => [r.year_month, Number(r.n)]));
  return coreRows.map((r) => ({
    year_month: r.year_month,
    core_rows: Number(r.n),
    core_cost_usd: Number(r.cost ?? 0),
    core_calls: Number(r.calls ?? 0),
    telemetry_rows: tel.get(r.year_month) ?? 0,
  }));
}

/**
 * The telemetry split hides every telemetry row above telemetry_max_rowid
 * whose time sorts <= tc_max, so tc_max must sort below anything a live
 * writer produces. Refused: a non-empty value that is not a timestamp (a
 * garbage TEXT row would sort above every date), one less than 24 h old, or
 * one that sorts >= (now - 24 h) in either stored format ('YYYY-MM-DD HH:MM:SS'
 * or ISO 'YYYY-MM-DDTHH:MM:SS…' — live rows may use either).
 */
export function assertTcMaxSafe(table: TelemetryHistoryTable, tcMax: string, nowMs: number): void {
  if (tcMax === "") return;
  const tc = HISTORY_TIME_COLUMN[table];
  const newest = timestampMs(tcMax);
  if (newest === null) {
    throw new BackfillPrerequisiteError(
      `${table}: core's MAX(${tc}) is ${JSON.stringify(tcMax.slice(0, 40))}, which is not a timestamp — it would sort above live rows and hide them; fix or remove that row before scope=all`,
    );
  }
  const horizonMs = nowMs - BACKFILL_HORIZON_HOURS * 3_600_000;
  const spaced = sqliteTs(horizonMs);
  const iso = spaced.replace(" ", "T");
  if (newest > horizonMs || tcMax >= spaced || tcMax >= iso) {
    throw new BackfillPrerequisiteError(
      `${table}: core's newest ${tc} is ${tcMax} (not older than ${BACKFILL_HORIZON_HOURS} h, or sorts at/after ${spaced}) — core is still being written, so its rows cannot be moved yet`,
    );
  }
}

/** The region and bounds a first applied scope=all call fixes (nothing is written here). */
async function planFullBackfill(
  env: Env,
  core: D1Database,
  telemetry: D1Database,
  table: TelemetryHistoryTable,
  nowMs: number,
): Promise<FullBackfillCursor> {
  const window = parseBackfillCursor(await env.CACHE.get(backfillCursorKey(table)));
  if (window && !window.done) {
    throw new BackfillPrerequisiteError(
      `${table}: the windowed backfill (telemetry_backfill:${table}) is still running — loop POST /api/internal/telemetry/backfill?table=${table}&dry_run=0 until done before scope=all`,
    );
  }
  const tc = HISTORY_TIME_COLUMN[table];
  const coreMax = (await maxRowid(core, table)).r;
  const coreMin = coreMax === null ? null : (await maxRowid(core, table, "MIN")).r;
  const telMax = (await maxRowid(telemetry, table)).r ?? 0;
  let tcMax: string | null = null;
  let nullTime = false;
  let overlapFrom: string | null | undefined;
  if (table === "agent_budget_rollups") {
    if (window) {
      overlapFrom = window.until;
    } else {
      overlapFrom = yearMonth(nowMs - BACKFILL_HORIZON_HOURS * 3_600_000);
      const oldest = await telemetry.prepare(`SELECT MIN(year_month) AS m FROM agent_budget_rollups`).first<{ m: string | null }>();
      if (oldest?.m && oldest.m < overlapFrom) overlapFrom = oldest.m;
    }
    if (coreMax !== null) {
      const r = await core.prepare(`SELECT MAX(year_month) AS m FROM agent_budget_rollups WHERE year_month < ?`)
        .bind(overlapFrom).first<{ m: string | null }>();
      tcMax = r?.m ?? null;
    }
  } else if (coreMax !== null) {
    // The newest time value on core (MAX uses the same comparison as the
    // region predicate, so every core row satisfies COALESCE(tc,'') <= it).
    const r = await core.prepare(`SELECT MAX(${tc}) AS m FROM ${table}`).first<{ m: string | null }>();
    tcMax = r?.m ?? "";
    assertTcMaxSafe(table, tcMax, nowMs);
    // Does the region hold NULL-time rows? If not, the telemetry split
    // compares the raw column, so a live NULL-time row is never hidden.
    const nul = await core.prepare(`SELECT 1 AS x FROM ${table} WHERE ${tc} IS NULL LIMIT 1`).first<{ x: number }>();
    nullTime = nul !== null;
  }
  const nothing = coreMax === null || tcMax === null;
  return {
    scope: "all",
    armed_at: new Date(nowMs).toISOString(),
    copy_not_before: new Date(nowMs + (nothing ? 0 : BACKFILL_ALL_SETTLE_MS)).toISOString(),
    core_max_rowid: coreMax,
    telemetry_max_rowid: telMax,
    tc_max: tcMax,
    ...(overlapFrom !== undefined ? { overlap_from: overlapFrom } : {}),
    null_time_rows: nullTime,
    rowid: coreMin === null ? null : coreMin - 1,
    done: nothing,
    copied: 0,
    already_present: 0,
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Write a full cursor unless KV already holds one that must not be replaced:
 * a done cursor is sticky (a slow concurrent call can never un-finish a
 * table), and arming never replaces an existing cursor. Returns the cursor
 * that is stored afterwards.
 */
async function putFullCursor(env: Env, key: string, next: FullBackfillCursor, arming: boolean): Promise<FullBackfillCursor> {
  const current = parseFullBackfillCursor(await env.CACHE.get(key));
  if (current && (current.done || arming)) return current;
  await env.CACHE.put(key, JSON.stringify(next));
  return next;
}

export async function backfillTelemetryHistoryAll(
  env: Env,
  params: Pick<BackfillParams, "table" | "dryRun">,
  opts: { nowMs?: number; pauseMs?: number; maxRows?: number; chunkRows?: number } = {},
): Promise<FullBackfillResult> {
  const telemetry = await telemetryOrThrow(env);
  const core = telemetryDbFor(env, "core");
  const nowMs = opts.nowMs ?? Date.now();
  const pauseMs = opts.pauseMs ?? BACKFILL_CHUNK_PAUSE_MS;
  const maxRows = Math.min(opts.maxRows ?? BACKFILL_MAX_ROWS_PER_CALL, BACKFILL_MAX_ROWS_PER_CALL);
  const chunkRows = Math.max(1, Math.min(opts.chunkRows ?? BACKFILL_CHUNK_ROWS, maxRows));
  const { table, dryRun } = params;
  const family = HISTORY_TABLE_FAMILY[table];
  const key = fullBackfillCursorKey(table);

  const stored = parseFullBackfillCursor(await env.CACHE.get(key));
  let cursor = stored ?? (await planFullBackfill(env, core, telemetry, table, nowMs));
  const armedNow = stored === null;
  if (armedNow && !dryRun) {
    cursor = await putFullCursor(env, key, cursor, true);
    forgetBackfillCursor(table);
  }

  const result = async (c: FullBackfillCursor, extra: Partial<FullBackfillResult>): Promise<FullBackfillResult> => ({
    table, family, scope: "all", dry_run: dryRun,
    state: armedNow && dryRun ? "not_started" : fullState(c, nowMs),
    armed_now: armedNow,
    core_max_rowid: c.core_max_rowid,
    telemetry_max_rowid: c.telemetry_max_rowid,
    tc_max: c.tc_max,
    ...(c.overlap_from !== undefined ? { overlap_from: c.overlap_from } : {}),
    copy_not_before: c.copy_not_before,
    wait_ms: c.done ? 0 : Math.max(0, Date.parse(c.copy_not_before) - nowMs),
    scanned: 0, inserted: 0, already_present: 0,
    cursor_rowid: c.rowid,
    copied_total: c.copied,
    already_present_total: c.already_present,
    done: c.done,
    ...(table === "agent_budget_rollups" && c.done ? { rollup_overlap: await rollupOverlap(core, telemetry, c.tc_max) } : {}),
    ...extra,
  });

  // Arming copies nothing; nor does any call before the settle time.
  if (armedNow || cursor.done || nowMs < Date.parse(cursor.copy_not_before)) return result(cursor, {});
  const coreMax = cursor.core_max_rowid!;
  const tcMax = cursor.tc_max!;

  const select = backfillAllSelectSql(table);
  const insert = insertSql(table, HISTORY_CONFLICT_KEY[table]);
  let scanned = 0;
  let inserted = 0;
  let present = 0;
  const differing: string[] = [];
  let done = false;
  let last = cursor.rowid ?? 0;
  let live = cursor;
  while (scanned < maxRows) {
    if (scanned > 0 && pauseMs > 0) await sleep(pauseMs);
    const want = Math.min(chunkRows, maxRows - scanned);
    const rows = (await core.prepare(select).bind(last, coreMax, tcMax, want)
      .all<Record<string, unknown> & { _rowid: number }>()).results ?? [];
    if (rows.length === 0) {
      done = true;
      break;
    }
    scanned += rows.length;
    const existing = await classifyExisting(telemetry, table, rows);
    if (dryRun) {
      present += existing.present;
      differing.push(...existing.differing);
    } else {
      if (existing.differing.length > 0) {
        throw new BackfillConflictError(
          `${table}: ${existing.differing.length} row(s) already on TELEMETRY_DB with different content (${existing.differing.slice(0, 10).join(", ")}${existing.differing.length > 10 ? ", …" : ""}) — not copied; the cursor was not advanced past them`,
        );
      }
      if (table === "feed_pull_history") await assertPullFeedsCopied(telemetry, rows);
      const res = await telemetry.batch(rows.map((r) => telemetry.prepare(insert).bind(...rowValues(table, r))));
      const n = res.reduce((acc, r) => acc + Number(r.meta?.changes ?? 0), 0);
      inserted += n;
      present += rows.length - n;
      last = Number(rows[rows.length - 1]!._rowid);
      // Copy first, cursor after: a crash in between re-copies the chunk (ON
      // CONFLICT DO NOTHING; its rows then count as already present).
      live = await putFullCursor(env, key, { ...live, rowid: last, copied: live.copied + n, already_present: live.already_present + rows.length - n, updated_at: new Date(nowMs).toISOString() }, false);
      if (live.done) break; // another call finished the table meanwhile: its done cursor stands
    }
    if (dryRun) last = Number(rows[rows.length - 1]!._rowid);
    if (rows.length < want) {
      done = true;
      break;
    }
  }
  if (!dryRun) {
    if (!live.done) live = await putFullCursor(env, key, { ...live, done, updated_at: new Date(nowMs).toISOString() }, false);
    forgetBackfillCursor(table);
  }
  return result(live, {
    state: dryRun ? "copying" : fullState(live, nowMs),
    scanned,
    inserted,
    already_present: present,
    ...(dryRun ? { differing: differing.slice(0, 20), done: false } : {}),
  });
}

// ─── backfill status ─────────────────────────────────────────────

export interface BackfillTableStatus {
  table: TelemetryHistoryTable;
  family: TelemetryFamily;
  /** The route this isolate serves for the family. */
  route: TelemetryRoute;
  core_min_rowid: number | null;
  core_max_rowid: number | null;
  telemetry_max_rowid: number | null;
  window: BackfillCursor | null;
  full: FullBackfillCursor | null;
  state: FullBackfillState;
  /** Core rowids still to walk (upper bound on rows left; exact when rowids are dense). */
  remaining_rowid_span: number | null;
  /** Column bytes per row over the newest ≤ 500 core rows (sample). */
  avg_row_bytes: number | null;
  /** avg_row_bytes × remaining span × BACKFILL_SIZE_OVERHEAD_FACTOR — an overestimate (rows already copied by the windowed backfill are inside the span). */
  est_bytes_remaining: number | null;
  /** verify=1: exact counts (full scans) of the rows each union part contributes right now. */
  core_rows_in_union?: number;
  telemetry_rows_in_union?: number;
  /** agent_budget_rollups: months that stay on both DBs (per-key SUM) once the copy is done. */
  rollup_overlap?: RollupOverlapMonth[];
  /**
   * Full backfill armed: core rows OUTSIDE its fixed region, i.e. rows the
   * copy never takes and the done split never excludes — written to core
   * after arming. above_max_rowid: rowid > core_max_rowid; after_tc_max:
   * rowid <= core_max_rowid but time > tc_max (not for agent_budget_rollups,
   * whose rows after tc_max are the reported overlap). Must be 0 before core's
   * copy is deleted; any > 0 keeps all_done false.
   */
  core_rows_outside_region?: { above_max_rowid: number; after_tc_max: number | null };
  /**
   * Step 2b (lib/telemetry-read.ts STEP2B_CORE_HISTORY), only for a listed
   * table: this environment's constant plan, whether its frozen rowid bound
   * equals the done full-backfill cursor's core_max_rowid, the core rows it
   * would hide although they are not on telemetry (null = cannot tell: not
   * done), and `problem` (null = consistent). With verify=1 also the rows the
   * plan reads from core (normally 0; rollups: the overlap; equals
   * core_rows_in_union when consistent).
   */
  step2b?: { core_plan: Step2bCorePlan; matches_cursor: boolean; core_rows_hidden: number | null; problem: string | null; core_rows_read?: number };
}

export interface BackfillStatus {
  /** Every listed table's full-history backfill is done AND no core row lies outside its region. */
  all_done: boolean;
  telemetry_db_bytes: number | null;
  core_db_bytes: number | null;
  est_bytes_remaining_total: number;
  /** telemetry_db_bytes + est_bytes_remaining_total, against D1's limit. */
  est_telemetry_bytes_after: number | null;
  d1_limit_bytes: number;
  tables: BackfillTableStatus[];
}

const SAMPLE_ROWS = 500;

export interface Step2bCheck {
  /** The constant's coreRowidAbove equals the done cursor's core_max_rowid (0 when core was empty). */
  matches_cursor: boolean;
  /** Core rows at or below the frozen bound, outside the copied region, not kept by `from` (null = not done). */
  core_rows_hidden: number | null;
  /** Why the constant does not describe this table's state; null = consistent. */
  problem: string | null;
}

/**
 * Checks a step-2b plan against the table's done full-backfill cursor.
 * Rows written to core after the copy (e.g. during a rollback) get rowids
 * above the bound and are always read, so the only ways the constant can
 * be wrong are: the backfill is not done, the bound differs from the
 * cursor's core_max_rowid (above → rows in between hidden; below → copied
 * rows double-counted), or a row inside the bound lies outside the region
 * (time column after tc_max — none once `core_rows_outside_region` is 0).
 * Bare time column (index range from tc_max); `knownAfterTcMax` reuses
 * backfill-status' `after_tc_max` count when the plan has no `from`.
 */
export async function step2bCheck(
  core: D1Database,
  table: TelemetryHistoryTable,
  full: FullBackfillCursor | null,
  plan: Step2bCorePlan,
  knownAfterTcMax?: number | null,
): Promise<Step2bCheck> {
  if (!full?.done) {
    return { matches_cursor: false, core_rows_hidden: null, problem: `the full-history backfill is ${full ? "not done" : "not started"}` };
  }
  const cursorMax = full.core_max_rowid ?? 0;
  const matches = plan.coreRowidAbove === cursorMax;
  const tc = HISTORY_TIME_COLUMN[table];
  let hidden = 0;
  if (full.tc_max === null) {
    // Nothing was copied: every core row inside the bound (not kept by `from`) is hidden.
    const stmt = core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE rowid <= ?${plan.from !== undefined ? ` AND COALESCE(${tc}, '') < ?` : ""}`);
    const r = await stmt.bind(plan.coreRowidAbove, ...(plan.from !== undefined ? [plan.from] : [])).first<{ n: number }>();
    hidden = Number(r?.n ?? 0);
  } else if (plan.from === undefined && typeof knownAfterTcMax === "number" && matches) {
    hidden = knownAfterTcMax;
  } else {
    const stmt = core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${tc} > ? AND rowid <= ?${plan.from !== undefined ? ` AND ${tc} < ?` : ""}`);
    const r = await stmt.bind(full.tc_max, Math.min(plan.coreRowidAbove, cursorMax), ...(plan.from !== undefined ? [plan.from] : [])).first<{ n: number }>();
    hidden = Number(r?.n ?? 0);
  }
  const problems: string[] = [];
  if (!matches) {
    problems.push(plan.coreRowidAbove > cursorMax
      ? `coreRowidAbove ${plan.coreRowidAbove} > the done cursor's core_max_rowid ${cursorMax}: core rows in between are not on TELEMETRY_DB and would be hidden`
      : `coreRowidAbove ${plan.coreRowidAbove} < the done cursor's core_max_rowid ${cursorMax}: copied rows in between would be counted twice`);
  }
  if (hidden > 0) problems.push(`${hidden} core row(s) inside the frozen rowid bound are outside the copied region and would be hidden`);
  // `from` keeps core rows >= from: those up to tc_max are in the copied
  // region (on telemetry too) and would be counted twice; it must be the
  // cursor's overlap start.
  if (plan.from !== undefined) {
    if (full.tc_max !== null && plan.from <= full.tc_max) {
      problems.push(`from ${plan.from} <= the done cursor's tc_max ${full.tc_max}: copied rows from ${plan.from} to ${full.tc_max} would be counted twice`);
    } else if (full.overlap_from != null && plan.from !== full.overlap_from) {
      problems.push(`from ${plan.from} differs from the done cursor's overlap_from ${full.overlap_from}`);
    }
  }
  return { matches_cursor: matches, core_rows_hidden: hidden, problem: problems.length > 0 ? problems.join("; ") : null };
}

/** GET /api/internal/telemetry/backfill-status — per history table: cursors, rowid span, size estimate. */
export async function telemetryBackfillStatus(
  env: Env,
  opts: { tables?: readonly TelemetryHistoryTable[]; verify?: boolean; nowMs?: number } = {},
): Promise<BackfillStatus> {
  const telemetry = await telemetryOrThrow(env);
  const core = telemetryDbFor(env, "core");
  const nowMs = opts.nowMs ?? Date.now();
  const tables = opts.tables ?? ALL_HISTORY_TABLES;
  const out: BackfillTableStatus[] = [];
  let telBytes: number | null = null;
  let coreBytes: number | null = null;
  for (const table of tables) {
    const family = HISTORY_TABLE_FAMILY[table];
    const { route } = await familyRouteState(env, family, nowMs);
    const window = parseBackfillCursor(await env.CACHE.get(backfillCursorKey(table)));
    const full = parseFullBackfillCursor(await env.CACHE.get(fullBackfillCursorKey(table)));
    const cmax = await maxRowid(core, table);
    coreBytes = cmax.sizeAfter ?? coreBytes;
    const cmin = cmax.r === null ? null : (await maxRowid(core, table, "MIN")).r;
    const tmax = await maxRowid(telemetry, table);
    telBytes = tmax.sizeAfter ?? telBytes;
    const span = cmax.r === null
      ? 0
      : full?.done ? 0
      : full ? Math.max(0, (full.core_max_rowid ?? 0) - (full.rowid ?? 0))
      : cmax.r - ((cmin ?? 1) - 1);
    let avgBytes: number | null = null;
    if (cmax.r !== null) {
      const expr = COPY_COLUMNS[table].map((c) => `COALESCE(LENGTH(CAST(${c} AS BLOB)), 0)`).join(" + ");
      const s = await core.prepare(`SELECT AVG(${expr}) AS b FROM ${table} WHERE rowid > ?`)
        .bind(cmax.r - SAMPLE_ROWS).first<{ b: number | null }>();
      avgBytes = s?.b === null || s?.b === undefined ? null : Math.round(Number(s.b));
    }
    const row: BackfillTableStatus = {
      table, family, route,
      core_min_rowid: cmin, core_max_rowid: cmax.r, telemetry_max_rowid: tmax.r,
      window, full, state: fullState(full, nowMs),
      remaining_rowid_span: span,
      avg_row_bytes: avgBytes,
      est_bytes_remaining: avgBytes === null ? (span === 0 ? 0 : null) : Math.round(avgBytes * span * BACKFILL_SIZE_OVERHEAD_FACTOR),
    };
    if (opts.verify) {
      const cs = coreSplitPredicate(table, window, "", full);
      const coreStmt = core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE 1 = 1${cs.split}`);
      const coreN = await (cs.splitBinds.length > 0 ? coreStmt.bind(...cs.splitBinds) : coreStmt).first<{ n: number }>();
      row.core_rows_in_union = Number(coreN?.n ?? 0);
      const ts = telemetrySplitPredicate(table, full);
      const telStmt = telemetry.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE 1 = 1${ts.split}`);
      const telN = await (ts.splitBinds.length > 0 ? telStmt.bind(...ts.splitBinds) : telStmt).first<{ n: number }>();
      row.telemetry_rows_in_union = Number(telN?.n ?? 0);
    }
    if (table === "agent_budget_rollups") {
      row.rollup_overlap = await rollupOverlap(core, telemetry, full?.tc_max ?? null);
    }
    if (full) {
      // One rowid seek, plus one range read on the time column (indexed on
      // every table but agent_events, ~31K rows).
      const above = await core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE rowid > ?`)
        .bind(full.core_max_rowid ?? Number.MIN_SAFE_INTEGER).first<{ n: number }>();
      let after: number | null = null;
      if (table !== "agent_budget_rollups" && full.core_max_rowid !== null && full.tc_max !== null) {
        const tc = HISTORY_TIME_COLUMN[table];
        const r = await core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${tc} > ? AND rowid <= ?`)
          .bind(full.tc_max, full.core_max_rowid).first<{ n: number }>();
        after = Number(r?.n ?? 0);
      }
      row.core_rows_outside_region = { above_max_rowid: Number(above?.n ?? 0), after_tc_max: after };
    }
    const plan = step2bCorePlan(env, table);
    if (plan !== null) {
      const check = await step2bCheck(core, table, full, plan, row.core_rows_outside_region?.after_tc_max);
      row.step2b = { core_plan: plan, ...check };
      if (opts.verify) {
        const sp = step2bCoreSplit(table, plan);
        const r = await core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE 1 = 1${sp.split}`).bind(...sp.splitBinds).first<{ n: number }>();
        row.step2b.core_rows_read = Number(r?.n ?? 0);
      }
    }
    out.push(row);
  }
  const remaining = out.reduce((n, t) => n + (t.est_bytes_remaining ?? 0), 0);
  return {
    all_done: out.every((t) =>
      t.state === "done" && (t.core_rows_outside_region?.above_max_rowid ?? 0) === 0 && (t.core_rows_outside_region?.after_tc_max ?? 0) === 0),
    telemetry_db_bytes: telBytes,
    core_db_bytes: coreBytes,
    est_bytes_remaining_total: remaining,
    est_telemetry_bytes_after: telBytes === null ? null : telBytes + remaining,
    d1_limit_bytes: D1_DATABASE_LIMIT_BYTES,
    tables: out,
  };
}

// ─── preflight ───────────────────────────────────────────────────

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

export interface TablePreflight {
  table: string;
  on_telemetry: boolean;
  columns_match: boolean;
  column_diff: string[];
  missing_indexes: string[];
  index_sql_differs: string[];
  extra_indexes: string[];
}

export interface ConfigPreflight {
  table: ConfigTable;
  core_rows: number;
  telemetry_rows: number;
  missing_on_telemetry: string[];
  /** Rows whose flip-relevant content differs (≤ 50 reported). */
  content_mismatch: Array<{ key: string; agent_id?: string; changed: Record<string, { target: unknown; source: unknown }> }>;
}

export interface TelemetryPreflight {
  family: TelemetryFamily;
  ok: boolean;
  blocking: string[];
  warnings: string[];
  route: { route: string; requested: string | null; bound: boolean; source?: TelemetryRouteSource };
  tables: TablePreflight[];
  config: ConfigPreflight[];
  /** Telemetry-side counts only: a COUNT(*) over core's history tables is a full scan. */
  history: Array<{
    table: TelemetryHistoryTable;
    telemetry_rows: number | null;
    backfill: BackfillCursor | null;
    backfill_all: FullBackfillCursor | null;
    /** Step 2b only: the constant plan checked against the done cursor (blocks when `problem` is set). */
    step2b?: Step2bCheck;
  }>;
}

/**
 * The columns that change what an agent / feed / the AI throttle DOES after
 * the flip. A mismatch on any of them blocks the flip.
 */
export const PREFLIGHT_CONTENT_COLUMNS: Record<ConfigTable, readonly string[]> = {
  agent_configs: ["enabled", "paused_reason", "consecutive_failures", "consecutive_failure_threshold", "circuit_trip_rule"],
  agent_approvals: ["state"],
  feed_configs: ["enabled", "paused_reason", "consecutive_failure_threshold", "schedule_cron", "source_url", "feed_type", "taxii_next_added_after"],
  // last_successful_pull drives the due check (shouldRunNow): a stale copy
  // would make every non-hourly feed look due right after the flip.
  feed_status: ["consecutive_failures", "next_retry_at", "last_successful_pull", "health_status"],
  budget_config: ["monthly_limit_usd", "soft_pct", "hard_pct", "emergency_pct"],
};

/** Schema the preflight checks: agents keeps B1c's full wave-1 check (plus agent_outputs); the others their own tables. */
const PREFLIGHT_SCHEMA_TABLES: Record<TelemetryFamily, readonly string[]> = {
  agents: TELEMETRY_TABLES,
  feeds: FAMILY_TABLES.feeds,
  budget: FAMILY_TABLES.budget,
};

const normSql = (sql: string | null): string =>
  (sql ?? "").replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").replace(/\bIF NOT EXISTS\b/gi, "").replace(/\s*([(),])\s*/g, "$1").trim().toLowerCase();

async function columnsOf(db: D1Database, table: string): Promise<ColumnInfo[]> {
  const rows = (await db.prepare(
    `SELECT name, type, "notnull" AS nn, dflt_value, pk FROM pragma_table_info(?) ORDER BY cid`,
  ).bind(table).all<Omit<ColumnInfo, "notnull"> & { nn: number }>()).results ?? [];
  return rows.map(({ nn, ...c }) => ({ ...c, notnull: nn }));
}

async function indexesOf(db: D1Database, table: string): Promise<Map<string, string>> {
  const rows = (await db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex_%'`,
  ).bind(table).all<{ name: string; sql: string | null }>()).results ?? [];
  return new Map(rows.map((r) => [r.name, normSql(r.sql)]));
}

async function countRows(db: D1Database, table: string): Promise<number | null> {
  try {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    return r?.n ?? 0;
  } catch {
    return null;
  }
}

const colKey = (c: ColumnInfo): string =>
  `${c.name} ${String(c.type).toUpperCase()} notnull=${c.notnull} default=${c.dflt_value ?? "NULL"} pk=${c.pk}`;

/**
 * Every config row of `family` on `source` must be on `target` with the same
 * flip-relevant content. Used forwards (preflight: core → telemetry) and
 * backwards (a flip back to core: telemetry → core).
 */
async function configParity(
  family: TelemetryFamily,
  source: D1Database,
  target: D1Database,
  tableOk: (table: ConfigTable) => boolean,
): Promise<ConfigPreflight[]> {
  const out: ConfigPreflight[] = [];
  for (const table of FAMILY_CONFIG_TABLES[family]) {
    const key = CONFIG_KEY[table];
    const cols = COPY_COLUMNS[table].join(", ");
    const src = (await source.prepare(`SELECT ${cols} FROM ${table}`).all<Record<string, unknown>>()).results ?? [];
    const tgt = tableOk(table)
      ? new Map(((await target.prepare(`SELECT ${cols} FROM ${table}`).all<Record<string, unknown>>()).results ?? []).map((r) => [String(r[key]), r]))
      : new Map<string, Record<string, unknown>>();
    const missing: string[] = [];
    const mismatch: ConfigPreflight["content_mismatch"] = [];
    for (const row of src) {
      const id = String(row[key]);
      const t = tgt.get(id);
      if (!t) { missing.push(id); continue; }
      const changed = configRowDiff(table, t, row, PREFLIGHT_CONTENT_COLUMNS[table]);
      if (Object.keys(changed).length > 0) mismatch.push({ ...diffKey(family, id), changed });
    }
    out.push({
      table, core_rows: src.length, telemetry_rows: tgt.size,
      missing_on_telemetry: missing.slice(0, 50), content_mismatch: mismatch.slice(0, 50),
    });
  }
  return out;
}

export async function telemetryPreflight(env: Env, family: TelemetryFamily = "agents"): Promise<TelemetryPreflight> {
  const state = await familyRouteState(env, family);
  const blocking: string[] = [];
  const warnings: string[] = [];
  const result: TelemetryPreflight = {
    family,
    ok: false,
    blocking,
    warnings,
    route: { route: state.route, requested: state.requested, bound: state.bound, source: state.source },
    tables: [],
    config: [],
    history: [],
  };
  if (!state.bound) {
    blocking.push("TELEMETRY_DB is not bound in this environment");
    return result;
  }
  const telemetry = telemetryDbFor(env, "telemetry");

  // Schema: the family's tables on telemetry, with core's columns + indexes.
  for (const table of PREFLIGHT_SCHEMA_TABLES[family]) {
    const [coreCols, telCols, coreIdx, telIdx] = await Promise.all([
      columnsOf(env.DB, table), columnsOf(telemetry, table), indexesOf(env.DB, table), indexesOf(telemetry, table),
    ]);
    const onTelemetry = telCols.length > 0;
    const coreKeys = coreCols.map(colKey);
    const telKeys = telCols.map(colKey);
    const columnDiff = [
      ...coreKeys.filter((k) => !telKeys.includes(k)).map((k) => `core only: ${k}`),
      ...telKeys.filter((k) => !coreKeys.includes(k)).map((k) => `telemetry only: ${k}`),
    ];
    const missingIdx = [...coreIdx.keys()].filter((n) => !telIdx.has(n));
    const differs = [...coreIdx.keys()].filter((n) => telIdx.has(n) && telIdx.get(n) !== coreIdx.get(n));
    const extra = [...telIdx.keys()].filter((n) => !coreIdx.has(n));
    result.tables.push({
      table, on_telemetry: onTelemetry, columns_match: onTelemetry && columnDiff.length === 0,
      column_diff: columnDiff, missing_indexes: missingIdx, index_sql_differs: differs, extra_indexes: extra,
    });
    if (!onTelemetry) blocking.push(`${table}: missing on TELEMETRY_DB (apply migrations-telemetry)`);
    else if (columnDiff.length > 0) blocking.push(`${table}: column mismatch (${columnDiff.join("; ")})`);
    if (onTelemetry && missingIdx.length > 0) blocking.push(`${table}: indexes missing on TELEMETRY_DB: ${missingIdx.join(", ")}`);
    if (differs.length > 0) warnings.push(`${table}: index definitions differ: ${differs.join(", ")}`);
    if (extra.length > 0) warnings.push(`${table}: indexes only on TELEMETRY_DB: ${extra.join(", ")}`);
  }

  // Config rows: every core row must be on telemetry with the same
  // flip-relevant content (pause / breaker state, approval, spend ceiling).
  const famQ = family === "agents" ? "" : `family=${family}&`;
  result.config = await configParity(family, env.DB, telemetry,
    (t) => result.tables.find((x) => x.table === t)?.columns_match === true);
  for (const c of result.config) {
    const missing = c.missing_on_telemetry.length;
    const mismatch = c.content_mismatch.length;
    if (missing > 0) blocking.push(`${c.table}: ${missing} core row(s) not copied to TELEMETRY_DB (POST /api/internal/telemetry/copy-config?${famQ}dry_run=0)`);
    if (mismatch > 0) blocking.push(`${c.table}: ${mismatch} row(s) differ from core in ${PREFLIGHT_CONTENT_COLUMNS[c.table].join(" / ")} — run POST /api/internal/telemetry/copy-config?${famQ}mode=reconcile (dry run, review, then dry_run=0) IMMEDIATELY before the flip (core keeps changing until then); rows reported skip_target_newer or skip_unpause_needs_force need force=1 after review`);
  }

  // Budget: the AI spend ceiling. BudgetManager.getConfig() falls back to a
  // built-in default when the singleton row is missing, so the throttle would
  // silently run against the wrong limit — the row must be there.
  if (family === "budget" && result.tables.find((t) => t.table === "budget_config")?.columns_match === true) {
    const row = await telemetry.prepare(`SELECT id FROM budget_config WHERE id = 1`).first<{ id: number }>();
    if (!row) blocking.push("budget_config: the id=1 row (monthly AI ceiling) is missing on TELEMETRY_DB (POST /api/internal/telemetry/copy-config?family=budget&dry_run=0; if core has none either, set the ceiling first)");
  }

  // History: informational (the union reads cover anything not backfilled).
  for (const table of FAMILY_HISTORY_TABLES[family]) {
    let backfill: BackfillCursor | null = null;
    let backfillAll: FullBackfillCursor | null = null;
    try { backfill = parseBackfillCursor(await env.CACHE.get(backfillCursorKey(table))); } catch { backfill = null; }
    try { backfillAll = parseFullBackfillCursor(await env.CACHE.get(fullBackfillCursorKey(table))); } catch { backfillAll = null; }
    const telRows = await countRows(telemetry, table);
    const entry: TelemetryPreflight["history"][number] = { table, telemetry_rows: telRows, backfill, backfill_all: backfillAll };
    // Step 2b: a listed table's reads use the constant rowid bound, not the
    // KV cursor. Rows written on core after the copy (a rollback) stay
    // visible on their own; block only if the constant does not match the
    // done cursor (rows would be hidden or double-counted).
    const plan = step2bCorePlan(env, table);
    if (plan !== null) {
      const check = await step2bCheck(telemetryDbFor(env, "core"), table, backfillAll, plan);
      entry.step2b = check;
      if (check.problem !== null) {
        blocking.push(`${table}: STEP2B_CORE_HISTORY (lib/telemetry-read.ts) does not match this table's state — ${check.problem}. Correct the constant from GET /api/internal/telemetry/backfill-status (full.core_max_rowid), or remove the table from it for this environment, and deploy before flipping; the backfill tools cannot re-copy rows (a done full-backfill cursor is sticky)`);
      }
    }
    result.history.push(entry);
  }

  result.ok = blocking.length === 0;
  return result;
}

// ─── route flip ──────────────────────────────────────────────────

export interface FamilyRouteInfo {
  family: TelemetryFamily;
  kv_key: string;
  /** The parsed flag as KV holds it now (null = unset / invalid, or KV unreadable — see flag_read_ok). */
  flag: TelemetryRoute | null;
  /** False when the direct KV read of the flag failed (flag is then null = unknown). */
  flag_read_ok: boolean;
  /** The route this isolate serves (≤ 60 s behind the flag). */
  route: TelemetryRoute;
  /** Where this isolate's route came from: a real flag, the last known value, the cold default, or unset. */
  source?: TelemetryRouteSource;
  bound: boolean;
  /** The family's durable 'used' marker (ISO time of the first telemetry use), if any. */
  used_at: string | null;
}

/** GET /api/internal/telemetry/route — every family's flag and route. */
export async function telemetryRoutes(env: Env): Promise<FamilyRouteInfo[]> {
  const out: FamilyRouteInfo[] = [];
  for (const family of TELEMETRY_FAMILIES) {
    const state = await familyRouteState(env, family);
    let flag: TelemetryRoute | null = null;
    let flagReadOk = true;
    let usedAt: string | null = null;
    // A failed read reports the flag as unknown (null + flag_read_ok=false),
    // never this isolate's route — that may be a synthetic cold default.
    try { flag = parseTelemetryRoute(await env.CACHE.get(FAMILY_ROUTE_KV_KEYS[family])); } catch { flag = null; flagReadOk = false; }
    try { usedAt = await env.CACHE.get(FAMILY_USED_KV_KEYS[family]); } catch { usedAt = null; }
    out.push({
      family, kv_key: FAMILY_ROUTE_KV_KEYS[family], flag, flag_read_ok: flagReadOk,
      route: state.route, source: state.source, bound: state.bound, used_at: usedAt,
    });
  }
  return out;
}

/**
 * Upper bound for every isolate to serve a new flag: KV's global propagation
 * (eventually consistent, ~60 s) plus the 60 s in-isolate flag cache.
 */
export const ROUTE_FLIP_EFFECTIVE_MS = 60_000 + TELEMETRY_ROUTE_CACHE_MS;

export interface SetRouteParams {
  family: TelemetryFamily;
  to: TelemetryRoute;
  dryRun: boolean;
  force: boolean;
  /** Refuse unless the flag currently holds this value ('unset' = absent). */
  expectFrom?: TelemetryRoute | "unset";
}

export function parseSetRouteParams(sp: URLSearchParams): { ok: true; params: SetRouteParams } | { ok: false; error: string } {
  if (sp.get("family") === null) return { ok: false, error: "family is required (agents, feeds or budget)" };
  const fam = parseFamily(sp);
  if (!fam.ok) return fam;
  const to = parseTelemetryRoute(sp.get("to"));
  if (!to) return { ok: false, error: "to must be core or telemetry" };
  // Optional compare-and-set guard: refuse unless the flag is currently this
  // value ('unset' = no flag). Stops a stale runbook step from flipping twice.
  const rawExpect = sp.get("expect_from");
  let expectFrom: TelemetryRoute | "unset" | undefined;
  if (rawExpect !== null) {
    const v = rawExpect.trim().toLowerCase();
    if (v === "unset") expectFrom = "unset";
    else {
      const r = parseTelemetryRoute(v);
      if (!r) return { ok: false, error: "expect_from must be core, telemetry or unset" };
      expectFrom = r;
    }
  }
  return { ok: true, params: { family: fam.family, to, dryRun: sp.get("dry_run") !== "0", force: sp.get("force") === "1", ...(expectFrom ? { expectFrom } : {}) } };
}

export interface SetRouteResult {
  family: TelemetryFamily;
  dry_run: boolean;
  /** true = the flag was (or, on a dry run, would be) written. */
  allowed: boolean;
  written: boolean;
  /** The flag before the flip; null = unset, or unknown when from_read_ok is false. */
  from: TelemetryRoute | null;
  /** False when the KV read of the current flag failed (`from` is then unknown). */
  from_read_ok: boolean;
  to: TelemetryRoute;
  refused_reasons: string[];
  /** Flip-to-telemetry gate. */
  preflight?: TelemetryPreflight;
  /** Flip-back gate: telemetry's config rows that core lacks / differs from. */
  reverse_config?: ConfigPreflight[];
  /** Upper bound (ms) until every isolate serves the new flag: KV propagation + the in-isolate cache. */
  effective_within_ms: number;
  routes: FamilyRouteInfo[];
}

/**
 * Flip one family's route flag (owner-approved operator tool). Refuses
 * to=telemetry unless that family's preflight is ok; refuses to=core while
 * telemetry's config rows are missing on / differ from core (they would be
 * lost by the flip back) unless force=1. Writes nothing on a dry run.
 */
export async function setTelemetryRoute(env: Env, params: SetRouteParams): Promise<SetRouteResult> {
  const { family, to } = params;
  const refused: string[] = [];
  let preflight: TelemetryPreflight | undefined;
  let reverse: ConfigPreflight[] | undefined;
  const state = await familyRouteState(env, family);
  if (!state.bound) refused.push("TELEMETRY_DB is not bound in this environment");
  // `from` is what KV holds now. A failed read leaves it null (unknown) — never
  // this isolate's route, which may be a synthetic cold default — and an
  // expect_from guard cannot be checked, so the flip is refused.
  let from: TelemetryRoute | null = null;
  let fromReadOk = true;
  try { from = parseTelemetryRoute(await env.CACHE.get(FAMILY_ROUTE_KV_KEYS[family])); } catch { from = null; fromReadOk = false; }
  if (params.expectFrom !== undefined) {
    if (!fromReadOk) {
      refused.push(`expect_from=${params.expectFrom} cannot be checked: the ${family} flag could not be read from KV`);
    } else if ((from ?? "unset") !== params.expectFrom) {
      refused.push(`expect_from=${params.expectFrom} but the ${family} flag is ${from ?? "unset"}`);
    }
  }

  if (state.bound && to === "telemetry") {
    preflight = await telemetryPreflight(env, family);
    if (!preflight.ok) refused.push(...preflight.blocking.map((b) => `preflight: ${b}`));
  }
  if (state.bound && to === "core") {
    const telemetry = telemetryDbFor(env, "telemetry");
    reverse = await configParity(family, telemetry, env.DB, () => true);
    const stale = reverse.filter((c) => c.missing_on_telemetry.length > 0 || c.content_mismatch.length > 0);
    if (stale.length > 0 && !params.force) {
      const famQ = family === "agents" ? "" : `family=${family}&`;
      refused.push(
        `core's config differs from TELEMETRY_DB in ${stale.map((c) => c.table).join(", ")} — run POST /api/internal/telemetry/copy-config?${famQ}mode=reconcile&direction=to_core (dry run first), or pass force=1 to flip back anyway`,
      );
    }
  }

  const allowed = refused.length === 0;
  let written = false;
  if (allowed && !params.dryRun) {
    await env.CACHE.put(FAMILY_ROUTE_KV_KEYS[family], to);
    written = true;
  }
  return {
    family,
    dry_run: params.dryRun,
    allowed,
    written,
    from,
    from_read_ok: fromReadOk,
    to,
    refused_reasons: refused,
    ...(preflight ? { preflight } : {}),
    ...(reverse ? { reverse_config: reverse } : {}),
    effective_within_ms: ROUTE_FLIP_EFFECTIVE_MS,
    routes: await telemetryRoutes(env),
  };
}
