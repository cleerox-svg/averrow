/**
 * Track B1 step 2a — the FULL-HISTORY telemetry backfill (scope=all).
 *
 * Two real SQLite databases stand in for core (every migrations/ file) and
 * TELEMETRY_DB (every migrations-telemetry/ file). Pins:
 *   1. The union stays exactly-once (aggregates AND row lists) at every
 *      moment: before arming, armed, mid-copy, done — and for a reader that
 *      still holds an EARLIER cursor state (armed → copied more; copying →
 *      done). Telemetry rows that existed before arming (even older than
 *      core's newest row) and rows written during the copy stay visible.
 *   2. Arming copies nothing and no row is copied before copy_not_before.
 *   3. After done, core contributes 0 rows to the union (status verify=1 too).
 *   4. A row already on telemetry must be identical: a differing one stops
 *      the call (409 class) without advancing the cursor; the dry run reports it.
 *   5. Arming refuses while core is still written (< 24 h) or the windowed
 *      backfill is unfinished.
 *   6. agent_budget_rollups: closed months are copied, the overlap month
 *      (on both DBs) is never merged — it stays a per-key SUM and is reported.
 *   7. The chunk read seeks by rowid with and without ANALYZE.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, sqliteTimestampHoursAgo, type SqliteDb } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import type { Env } from "../src/types";
import { FAMILY_ROUTE_KV_KEYS, resetTelemetryRouteCache } from "../src/lib/db-route";
import {
  backfillCursorKey,
  fullBackfillCursorKey,
  historyParts,
  parseFullBackfillCursor,
  resetBackfillCursorCache,
  unionAggregateFirst,
  unionGrouped,
  unionRows,
  type ReadPart,
  type TelemetryHistoryTable,
} from "../src/lib/telemetry-read";
import {
  BACKFILL_ALL_SETTLE_MS,
  BackfillConflictError,
  BackfillPrerequisiteError,
  assertTcMaxSafe,
  backfillAllSelectSql,
  sqliteTs,
  backfillTelemetryHistory,
  backfillTelemetryHistoryAll,
  parseBackfillParams,
  telemetryBackfillStatus,
} from "../src/lib/telemetry-cutover";
import { handleTelemetryCutover } from "../src/handlers/telemetryCutover";

function openTelemetryDb(): SqliteDb {
  const nodeRequire = createRequire(import.meta.url);
  const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
  const db = new DatabaseSync(":memory:");
  const dir = resolve(__dirname, "..", "migrations-telemetry");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of splitStatements(readFileSync(resolve(dir, file), "utf8"))) db.exec(stmt);
  }
  return db;
}

interface World {
  core: SqliteDb;
  tel: SqliteDb;
  audit: SqliteDb;
  kv: ReturnType<typeof fakeKv>;
  env: Env;
}

let coreTemplate: SqliteDb | null = null;

function world(): World {
  coreTemplate ??= openMigratedDb();
  const core = coreTemplate;
  for (const t of ["agent_runs", "agent_activity_log", "agent_budget_rollups"]) core.exec(`DELETE FROM ${t}`);
  const tel = openTelemetryDb();
  const nodeRequire = createRequire(import.meta.url);
  const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
  const audit = new DatabaseSync(":memory:");
  audit.exec("CREATE TABLE audit_log (id TEXT PRIMARY KEY, user_id TEXT, action TEXT, resource_type TEXT, resource_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT, outcome TEXT)");
  const kv = fakeKv();
  kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "telemetry");
  kv.store.set(FAMILY_ROUTE_KV_KEYS.budget, "telemetry");
  const env = { DB: d1FromSqlite(core), TELEMETRY_DB: d1FromSqlite(tel), AUDIT_DB: d1FromSqlite(audit), CACHE: kv } as unknown as Env;
  return { core, tel, audit, kv, env };
}

const rowsOf = (db: SqliteDb, sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as Array<Record<string, unknown>>;
const countOf = (db: SqliteDb, table: string): number => Number(rowsOf(db, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n);

function insertRun(db: SqliteDb, id: string, hoursAgo: number, records: number): void {
  const ts = sqliteTimestampHoursAgo(hoursAgo);
  db.prepare(
    `INSERT INTO agent_runs (id, agent_id, started_at, completed_at, duration_ms, status, records_processed) VALUES (?, 'sentinel', ?, ?, 1000, 'success', ?)`,
  ).run(id, ts, ts, records);
}

beforeEach(() => {
  resetTelemetryRouteCache();
  resetBackfillCursorCache();
});

/** Union totals as a reader holding `parts` sees them; `ids` keeps duplicates (no dedupe key). */
async function totals(parts: ReadPart[]): Promise<{ n: number; s: number; ids: string[] }> {
  const agg = await unionAggregateFirst<{ n: number; s: number | null }>(
    parts,
    () => ({ sql: "SELECT COUNT(*) AS n, SUM(records_processed) AS s FROM agent_runs WHERE agent_id = 'sentinel'/*split*/", binds: [] }),
    { sum: ["n", "s"] },
  );
  const rows = await unionRows<{ id: string }>(
    parts,
    () => ({ sql: "SELECT id FROM agent_runs WHERE agent_id = 'sentinel'/*split*/", binds: [] }),
  );
  return { n: Number(agg?.n ?? 0), s: Number(agg?.s ?? 0), ids: rows.map((r) => r.id).sort() };
}

const fresh = async (w: World, table: TelemetryHistoryTable = "agent_runs"): Promise<ReadPart[]> => {
  resetBackfillCursorCache();
  return historyParts(w.env, table);
};

/** The prod shape: old history, a window already copied two days ago, a core-only tail, native telemetry rows. */
function seedRuns(w: World): { expected: { n: number; s: number; ids: string[] } } {
  const ids: Array<[string, number]> = [];
  const core = (id: string, h: number, rec: number) => { insertRun(w.core, id, h, rec); ids.push([id, rec]); };
  for (let i = 0; i < 5; i++) core(`old${i}`, 200 + i * 10, 1);      // before the window
  for (let i = 0; i < 4; i++) core(`win${i}`, 80 + i * 10, 10);      // inside the window (copied)
  for (let i = 0; i < 3; i++) core(`tail${i}`, 30 + i * 10, 100);    // after the window, core only
  // Native telemetry rows written around the flip: one OLDER than core's newest row.
  insertRun(w.tel, "nat_flip", 31, 1000);
  ids.push(["nat_flip", 1000]);
  insertRun(w.tel, "nat_new", 2, 1000);
  ids.push(["nat_new", 1000]);
  return {
    expected: {
      n: ids.length,
      s: ids.reduce((a, [, r]) => a + r, 0),
      ids: ids.map(([id]) => id).sort(),
    },
  };
}

async function windowedBackfill(w: World): Promise<void> {
  // Ran two days ago with days=3: window [now-120h, now-72h).
  const nowMs = Date.now() - 48 * 3_600_000;
  let r = await backfillTelemetryHistory(w.env, { table: "agent_runs", days: 3, dryRun: false }, { nowMs, pauseMs: 0 });
  while (!r.done) r = await backfillTelemetryHistory(w.env, { table: "agent_runs", days: 3, dryRun: false }, { nowMs, pauseMs: 0 });
  expect(rowsOf(w.tel, "SELECT id FROM agent_runs WHERE id LIKE 'win%' ORDER BY id").map((x) => x.id)).toEqual(["win0", "win1", "win2", "win3"]);
}

describe.skipIf(!hasSqlite())("full-history backfill: exactly-once union at every moment", () => {
  it("armed → copying → done, with fresh and stale readers", async () => {
    const w = world();
    const { expected } = seedRuns(w);
    await windowedBackfill(w);
    const t0 = Date.now();
    const copyAt = t0 + BACKFILL_ALL_SETTLE_MS + 1000;
    const step = (maxRows: number, nowMs = copyAt) =>
      backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs, pauseMs: 0, maxRows, chunkRows: 2 });

    const noCursorReader = await fresh(w);
    expect(await totals(noCursorReader)).toEqual(expected);

    // Dry run plans without writing.
    const dry = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: true }, { nowMs: t0 });
    expect(dry).toMatchObject({ state: "not_started", armed_now: true, scanned: 0 });
    expect(w.kv.store.has(fullBackfillCursorKey("agent_runs"))).toBe(false);

    // Arm: copies nothing; a call before the settle time copies nothing either.
    const armed = await step(500, t0);
    expect(armed).toMatchObject({ state: "armed", armed_now: true, scanned: 0, inserted: 0, done: false });
    expect(armed.wait_ms).toBe(BACKFILL_ALL_SETTLE_MS);
    expect(armed.tc_max).toBe(rowsOf(w.core, "SELECT MAX(started_at) AS m FROM agent_runs")[0]!.m);
    const early = await step(500, t0 + 1000);
    expect(early).toMatchObject({ state: "armed", scanned: 0, inserted: 0 });
    expect(early.wait_ms).toBeGreaterThan(0);
    expect(countOf(w.tel, "agent_runs")).toBe(6);

    const armedReader = await fresh(w);
    expect(await totals(armedReader)).toEqual(expected);

    // Copy part: old0..old4 first (lowest rowids), win* already present.
    const p1 = await step(3);
    expect(p1).toMatchObject({ state: "copying", scanned: 3, inserted: 3, already_present: 0, done: false });
    expect(await totals(armedReader)).toEqual(expected); // stale (armed) reader
    const copyingReader = await fresh(w);
    expect(await totals(copyingReader)).toEqual(expected);

    // A native row written during the copy is visible to every reader.
    insertRun(w.tel, "nat_during", 1, 5000);
    const expected2 = { n: expected.n + 1, s: expected.s + 5000, ids: [...expected.ids, "nat_during"].sort() };
    expect(await totals(armedReader)).toEqual(expected2);
    expect(await totals(await fresh(w))).toEqual(expected2);

    let r = await step(3);
    expect(await totals(copyingReader)).toEqual(expected2);
    while (!r.done) {
      r = await step(3);
      expect(await totals(copyingReader)).toEqual(expected2);
      expect(await totals(await fresh(w))).toEqual(expected2);
    }
    expect(r.copied_total).toBe(8); // old* + tail*
    expect(r.already_present_total).toBe(4); // win*
    expect(r.state).toBe("done");

    // Done: fresh readers take the region from telemetry; stale readers stay exact.
    const doneReader = await fresh(w);
    expect(await totals(doneReader)).toEqual(expected2);
    expect(await totals(armedReader)).toEqual(expected2);
    expect(await totals(copyingReader)).toEqual(expected2);
    expect(doneReader[0]).toMatchObject({ source: "telemetry", split: "", splitBinds: [] });
    expect(await totals([doneReader[1]!])).toEqual({ n: 0, s: 0, ids: [] }); // core contributes nothing

    // Grouped aggregate (GROUP BY) across the parts is exact too.
    const grouped = await unionGrouped<{ agent_id: string; n: number }>(
      doneReader,
      () => ({ sql: "SELECT agent_id, COUNT(*) AS n FROM agent_runs WHERE 1 = 1/*split*/ GROUP BY agent_id", binds: [] }),
      { groupBy: ["agent_id"], sum: ["n"] },
    );
    expect(grouped).toEqual([{ agent_id: "sentinel", n: expected2.n }]);

    // Idempotent once done; status verify agrees.
    expect(await step(500)).toMatchObject({ done: true, scanned: 0, inserted: 0 });
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"], verify: true, nowMs: copyAt });
    expect(status.all_done).toBe(true);
    expect(status.tables[0]).toMatchObject({ state: "done", remaining_rowid_span: 0, core_rows_in_union: 0, telemetry_rows_in_union: expected2.n });
  });

  it("before done, status reports the remaining span and a size estimate; verify counts each part", async () => {
    const w = world();
    const { expected } = seedRuns(w);
    await windowedBackfill(w);
    const before = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"], verify: true });
    expect(before.tables[0]).toMatchObject({ state: "not_started", core_min_rowid: expect.any(Number), remaining_rowid_span: 12 });
    expect(before.tables[0]!.avg_row_bytes).toBeGreaterThan(0);
    expect(before.tables[0]!.est_bytes_remaining).toBeGreaterThan(0);
    expect(before.tables[0]!.core_rows_in_union! + before.tables[0]!.telemetry_rows_in_union!).toBe(expected.n);
    expect(before.d1_limit_bytes).toBe(10_000_000_000);
    expect(before.all_done).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("full-history backfill: guards", () => {
  it("a differing row already on telemetry stops the call; the dry run reports it", async () => {
    const w = world();
    insertRun(w.core, "a", 100, 1);
    insertRun(w.core, "b", 90, 2);
    insertRun(w.tel, "b", 90, 999); // same id, different content
    const t0 = Date.now();
    await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 });
    const at = t0 + BACKFILL_ALL_SETTLE_MS + 1;
    const dry = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: true }, { nowMs: at, pauseMs: 0 });
    expect(dry).toMatchObject({ scanned: 2, inserted: 0, already_present: 1, differing: ["b"], done: false });
    await expect(backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: at, pauseMs: 0 }))
      .rejects.toBeInstanceOf(BackfillConflictError);
    const cursor = parseFullBackfillCursor(w.kv.store.get(fullBackfillCursorKey("agent_runs")) ?? null)!;
    expect(cursor).toMatchObject({ done: false, copied: 0 });
    expect(countOf(w.tel, "agent_runs")).toBe(1); // 'a' not written either: the whole chunk is refused
  });

  it("arming refuses while core is still written, or while the windowed backfill is unfinished", async () => {
    const w = world();
    insertRun(w.core, "recent", 3, 1);
    await expect(backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }))
      .rejects.toBeInstanceOf(BackfillPrerequisiteError);
    expect(w.kv.store.has(fullBackfillCursorKey("agent_runs"))).toBe(false);

    w.core.exec("DELETE FROM agent_runs");
    insertRun(w.core, "old", 100, 1);
    w.kv.store.set(backfillCursorKey("agent_runs"), JSON.stringify({ from: "2026-01-01 00:00:00", until: "2026-02-01 00:00:00", rowid: 1, done: false, copied: 1, updated_at: "x" }));
    await expect(backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }))
      .rejects.toThrow(/windowed backfill .* still running/);
  });

  it("M1: the windowed backfill is refused while a full backfill is armed / copying", async () => {
    const w = world();
    insertRun(w.core, "a", 100, 1);
    const t0 = Date.now();
    await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 });
    await expect(backfillTelemetryHistory(w.env, { table: "agent_runs", days: 30, dryRun: false }, { pauseMs: 0 }))
      .rejects.toThrow(/full-history backfill .* in progress/);
    expect(w.kv.store.has(backfillCursorKey("agent_runs"))).toBe(false);
    expect(countOf(w.tel, "agent_runs")).toBe(0);
    // Once the full backfill is done the windowed path may run again (it copies nothing new).
    let r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    const win = await backfillTelemetryHistory(w.env, { table: "agent_runs", days: 30, dryRun: false }, { pauseMs: 0 });
    expect(win.inserted).toBe(0);
  });

  it("M2: arming refuses an unparseable MAX(time) and a recent one in either stored format", async () => {
    const w = world();
    insertRun(w.core, "a", 100, 1);
    w.core.prepare("INSERT INTO agent_activity_log (id, agent_id, event_type, created_at) VALUES ('g', 'x', 'y', 'garbage')").run();
    await expect(backfillTelemetryHistoryAll(w.env, { table: "agent_activity_log", dryRun: false }))
      .rejects.toThrow(/not a timestamp/);
    expect(w.kv.store.has(fullBackfillCursorKey("agent_activity_log"))).toBe(false);
    const nowMs = Date.now();
    // ISO 'T' format 23 h old (sorts after the space-format horizon of the same day).
    expect(() => assertTcMaxSafe("agent_runs", new Date(nowMs - 23 * 3_600_000).toISOString(), nowMs)).toThrow(BackfillPrerequisiteError);
    expect(() => assertTcMaxSafe("agent_runs", sqliteTs(nowMs - 23 * 3_600_000), nowMs)).toThrow(BackfillPrerequisiteError);
    expect(() => assertTcMaxSafe("agent_runs", "9999-01-01 00:00:00", nowMs)).toThrow(BackfillPrerequisiteError);
    expect(() => assertTcMaxSafe("agent_runs", sqliteTs(nowMs - 48 * 3_600_000), nowMs)).not.toThrow();
    expect(() => assertTcMaxSafe("agent_runs", new Date(nowMs - 48 * 3_600_000).toISOString(), nowMs)).not.toThrow();
    expect(() => assertTcMaxSafe("agent_runs", "", nowMs)).not.toThrow();
  });

  it("L4: a done cursor is sticky — a slower concurrent call never un-finishes it", async () => {
    const w = world();
    for (let i = 0; i < 4; i++) insertRun(w.core, `r${i}`, 100 + i, 1);
    const t0 = Date.now();
    await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 });
    const key = fullBackfillCursorKey("agent_runs");
    const armed = parseFullBackfillCursor(w.kv.store.get(key) ?? null)!;
    // After this call's first chunk lands, "another call" finishes the table.
    const tel = w.env.TELEMETRY_DB;
    const finished = JSON.stringify({ ...armed, rowid: armed.core_max_rowid, done: true, copied: 4 });
    const env = {
      ...w.env,
      TELEMETRY_DB: { prepare: tel.prepare.bind(tel), batch: async (st: D1PreparedStatement[]) => { const r = await tel.batch(st); w.kv.store.set(key, finished); return r; } },
    } as unknown as Env;
    const r = await backfillTelemetryHistoryAll(env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0, maxRows: 4, chunkRows: 1 });
    expect(r.done).toBe(true);
    expect(w.kv.store.get(key)).toBe(finished);
    // Arming again never replaces it either.
    expect(await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false })).toMatchObject({ done: true, armed_now: false });
    expect(w.kv.store.get(key)).toBe(finished);
  });

  it("a live NULL-time telemetry row stays visible while copying when core had none", async () => {
    const w = world();
    w.core.prepare("INSERT INTO agent_activity_log (id, agent_id, event_type, created_at) VALUES ('c1', 'nexus', 'x', ?)").run(sqliteTimestampHoursAgo(100));
    const t0 = Date.now();
    const armed = await backfillTelemetryHistoryAll(w.env, { table: "agent_activity_log", dryRun: false }, { nowMs: t0 });
    expect(parseFullBackfillCursor(w.kv.store.get(fullBackfillCursorKey("agent_activity_log")) ?? null)?.null_time_rows).toBe(false);
    expect(armed.state).toBe("armed");
    w.tel.prepare("INSERT INTO agent_activity_log (id, agent_id, event_type, created_at) VALUES ('live_null', 'nexus', 'x', NULL)").run();
    const ids = async () => (await unionRows<{ id: string }>(await fresh(w, "agent_activity_log"),
      () => ({ sql: "SELECT id FROM agent_activity_log WHERE 1 = 1/*split*/", binds: [] }))).map((r) => r.id).sort();
    expect(await ids()).toEqual(["c1", "live_null"]);
    await backfillTelemetryHistoryAll(w.env, { table: "agent_activity_log", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    expect(await ids()).toEqual(["c1", "live_null"]);
  });

  it("L5: status counts core rows written outside the armed region; all_done stays false", async () => {
    const w = world();
    insertRun(w.core, "a", 100, 1);
    const t0 = Date.now();
    await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 });
    let r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    const clean = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"] });
    expect(clean.all_done).toBe(true);
    expect(clean.tables[0]!.core_rows_outside_region).toEqual({ above_max_rowid: 0, after_tc_max: 0 });
    insertRun(w.core, "late", 1, 1); // a stray core write after arming
    const dirty = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"] });
    expect(dirty.tables[0]!.core_rows_outside_region).toEqual({ above_max_rowid: 1, after_tc_max: 0 });
    expect(dirty.all_done).toBe(false);
  });

  it("an empty core table is done at once", async () => {
    const w = world();
    const r = await backfillTelemetryHistoryAll(w.env, { table: "agent_activity_log", dryRun: false });
    expect(r).toMatchObject({ state: "done", done: true, core_max_rowid: null, tc_max: null, wait_ms: 0 });
    const parts = await fresh(w, "agent_activity_log");
    expect(parts).toHaveLength(2);
  });

  it("params: scope=all rejects days; bad scope is 400-class", () => {
    expect(parseBackfillParams(new URLSearchParams("table=agent_runs&scope=all"))).toMatchObject({ ok: true, params: { scope: "all" } });
    expect(parseBackfillParams(new URLSearchParams("table=agent_runs"))).toMatchObject({ ok: true, params: { scope: "window" } });
    expect(parseBackfillParams(new URLSearchParams("table=agent_runs&scope=all&days=30")).ok).toBe(false);
    expect(parseBackfillParams(new URLSearchParams("table=agent_runs&scope=everything")).ok).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("full-history backfill: agent_budget_rollups", () => {
  function rollup(db: SqliteDb, agent: string, ym: string, cost: number, calls: number): void {
    db.prepare(
      `INSERT INTO agent_budget_rollups (agent_id, year_month, total_input_tokens, total_output_tokens, total_cost_usd, call_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-11-01 00:00:00')`,
    ).run(agent, ym, calls * 10, calls, cost, calls);
  }

  async function monthTotals(parts: ReadPart[]): Promise<Array<{ agent_id: string; year_month: string; cost: number; calls: number }>> {
    return unionGrouped<{ agent_id: string; year_month: string; cost: number; calls: number }>(
      parts,
      () => ({ sql: "SELECT agent_id, year_month, SUM(total_cost_usd) AS cost, SUM(call_count) AS calls FROM agent_budget_rollups WHERE 1 = 1/*split*/ GROUP BY agent_id, year_month", binds: [] }),
      { groupBy: ["agent_id", "year_month"], sum: ["cost", "calls"], sort: (a, b) => `${a.agent_id}${a.year_month}`.localeCompare(`${b.agent_id}${b.year_month}`) },
    );
  }

  it("copies closed months, leaves the cut-over month as a per-key SUM and reports it", async () => {
    const w = world();
    rollup(w.core, "observer", "2026-08", 1, 10);
    rollup(w.core, "observer", "2026-09", 2, 20);
    rollup(w.core, "observer", "2026-10", 3, 30); // copied by the windowed backfill
    rollup(w.core, "observer", "2026-11", 4, 40); // pre-flip increments
    rollup(w.tel, "observer", "2026-10", 3, 30);
    rollup(w.tel, "observer", "2026-11", 5, 50); // post-flip increments
    rollup(w.tel, "observer", "2026-12", 6, 60);
    const winRowid = Number(rowsOf(w.core, "SELECT rowid AS r FROM agent_budget_rollups WHERE year_month = '2026-10'")[0]!.r);
    w.kv.store.set(backfillCursorKey("agent_budget_rollups"), JSON.stringify({ from: "2026-10", until: "2026-11", rowid: winRowid, done: true, copied: 1, updated_at: "x" }));
    const expected = [
      { agent_id: "observer", year_month: "2026-08", cost: 1, calls: 10 },
      { agent_id: "observer", year_month: "2026-09", cost: 2, calls: 20 },
      { agent_id: "observer", year_month: "2026-10", cost: 3, calls: 30 },
      { agent_id: "observer", year_month: "2026-11", cost: 9, calls: 90 },
      { agent_id: "observer", year_month: "2026-12", cost: 6, calls: 60 },
    ];
    expect(await monthTotals(await fresh(w, "agent_budget_rollups"))).toEqual(expected);

    const t0 = Date.now();
    const armed = await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: t0 });
    expect(armed).toMatchObject({ state: "armed", tc_max: "2026-10", overlap_from: "2026-11" });
    const stale = await fresh(w, "agent_budget_rollups");
    const at = t0 + BACKFILL_ALL_SETTLE_MS + 1;
    let r = await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: at, pauseMs: 0, maxRows: 1, chunkRows: 1 });
    expect(await monthTotals(stale)).toEqual(expected);
    expect(await monthTotals(await fresh(w, "agent_budget_rollups"))).toEqual(expected);
    while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: at, pauseMs: 0, maxRows: 1, chunkRows: 1 });
    expect(r).toMatchObject({ copied_total: 2, already_present_total: 1 });
    expect(r.rollup_overlap).toEqual([{ year_month: "2026-11", core_rows: 1, core_cost_usd: 4, core_calls: 40, telemetry_rows: 1 }]);
    // Telemetry's Nov row was never merge-written.
    expect(rowsOf(w.tel, "SELECT total_cost_usd FROM agent_budget_rollups WHERE year_month = '2026-11'")[0]!.total_cost_usd).toBe(5);
    const done = await fresh(w, "agent_budget_rollups");
    expect(await monthTotals(done)).toEqual(expected);
    expect(await monthTotals(stale)).toEqual(expected);
    // Core now contributes only the overlap month.
    expect((await monthTotals([done[1]!])).map((x) => x.year_month)).toEqual(["2026-11"]);
  });
});

describe.skipIf(!hasSqlite())("full-history backfill: handler + plan", () => {
  it("POST scope=all audits each applied call; GET backfill-status reports per table", async () => {
    const w = world();
    insertRun(w.core, "x", 100, 1);
    const post = await handleTelemetryCutover(
      new Request("https://x/api/internal/telemetry/backfill?table=agent_runs&scope=all&dry_run=0", { method: "POST" }),
      w.env, new URL("https://x/api/internal/telemetry/backfill?table=agent_runs&scope=all&dry_run=0"),
    );
    expect(post.status).toBe(200);
    const body = await post.json() as { data: { state: string; armed_now: boolean } };
    expect(body.data).toMatchObject({ state: "armed", armed_now: true });
    const audits = rowsOf(w.audit, "SELECT action, details FROM audit_log WHERE action = 'telemetry_backfill'");
    expect(audits).toHaveLength(1);
    expect(JSON.parse(String(audits[0]!.details))).toMatchObject({ scope: "all", state: "armed", table: "agent_runs" });

    const bad = await handleTelemetryCutover(
      new Request("https://x/api/internal/telemetry/backfill?table=agent_runs&scope=all&days=3", { method: "POST" }),
      w.env, new URL("https://x/api/internal/telemetry/backfill?table=agent_runs&scope=all&days=3"),
    );
    expect(bad.status).toBe(400);

    const url = new URL("https://x/api/internal/telemetry/backfill-status?family=budget");
    const get = await handleTelemetryCutover(new Request(url, { method: "GET" }), w.env, url);
    const st = await get.json() as { data: { tables: Array<{ table: string; state: string }> } };
    expect(st.data.tables.map((t) => t.table)).toEqual(["budget_ledger", "agent_budget_rollups"]);
    const one = new URL("https://x/api/internal/telemetry/backfill-status?table=agent_runs");
    const got = await (await handleTelemetryCutover(new Request(one, { method: "GET" }), w.env, one)).json() as { data: { tables: Array<{ table: string; state: string }> } };
    expect(got.data.tables).toEqual([expect.objectContaining({ table: "agent_runs", state: "armed" })]);
  });

  it("the full-backfill chunk seeks by rowid on every history table, with and without ANALYZE", () => {
    const db = openMigratedDb();
    for (let i = 0; i < 300; i++) {
      db.prepare("INSERT INTO agent_runs (id, agent_id, started_at, status) VALUES (?, 'a', ?, 'success')").run(`r${i}`, sqliteTimestampHoursAgo(i));
      db.prepare("INSERT INTO agent_activity_log (id, agent_id, event_type, created_at) VALUES (?, 'nexus', 'started', ?)").run(`l${i}`, sqliteTimestampHoursAgo(i));
    }
    const tables = ["agent_runs", "agent_events", "agent_activity_log", "agent_outputs", "feed_pull_history", "budget_ledger", "agent_budget_rollups"] as const;
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE");
      for (const table of tables) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${backfillAllSelectSql(table)}`).all(10, 500, "2100-01-01", 100) as Array<{ detail: string }>)
          .map((r) => r.detail).join(" | ");
        expect(plan, `${table} analyzed=${analyzed}`).toMatch(/SEARCH \w+ USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/);
        expect(plan, `${table} analyzed=${analyzed}`).not.toMatch(/TEMP B-TREE|USING (COVERING )?INDEX/);
      }
    }
  });
});
