/**
 * Track B1 step 2b — history reads on route 'telemetry' stop reading core
 * for the tables in STEP2B_CORE_HISTORY (lib/telemetry-read.ts).
 *
 * Real SQLite core (every migrations/ file) + TELEMETRY_DB (every
 * migrations-telemetry/ file), a done full-history backfill, then:
 *   1. prod + a listed table → a rowid probe; nothing above the frozen bound
 *      → ONE telemetry part, else telemetry (no split) + core rows above the
 *      bound; no KV cursor read; totals exact; a cold isolate whose cursor
 *      reads fail cannot double-count (the old union did). The probe is a
 *      rowid SEARCH (EXPLAIN QUERY PLAN).
 *   2. M1: a row written on core after the copy (a rollback) is visible on
 *      EVERY isolate — still serving a stale 'telemetry' flag, cold with KV
 *      down (prod cold default 'telemetry'), or on route core + marker.
 *   3. a table / environment not in step 2b keeps the KV-split union.
 *   4. agent_budget_rollups: rowid bound OR the 2026-11 overlap — summed, also
 *      on a cold isolate; rollback upserts stay visible; spend gates
 *      (getMonthlySpend / getStatus throttle) read the same totals.
 *   5. backfill-status / preflight check the constant against the done
 *      cursor: a mismatch, a row hidden inside the bound, or a rollups `from`
 *      off the overlap blocks; a rollback row does not.
 *   6. isSingleCoreRead.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, sqliteTimestampHoursAgo, type SqliteDb } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import type { Env } from "../src/types";
import { FAMILY_ROUTE_KV_KEYS, FAMILY_USED_KV_KEYS, resetTelemetryRouteCache } from "../src/lib/db-route";
import {
  STEP2B_CORE_HISTORY,
  backfillCursorKey,
  fullBackfillCursorKey,
  historyParts,
  isSingleCoreRead,
  step2bCoreHasRows,
  parseFullBackfillCursor,
  resetBackfillCursorCache,
  step2bCorePlan,
  unionAggregateFirst,
  unionGrouped,
  unionRows,
  type ReadPart,
  type Step2bCorePlan,
  type TelemetryHistoryTable,
} from "../src/lib/telemetry-read";
import {
  BACKFILL_ALL_SETTLE_MS,
  backfillTelemetryHistoryAll,
  telemetryBackfillStatus,
  telemetryPreflight,
} from "../src/lib/telemetry-cutover";
import { BudgetManager } from "../src/lib/budgetManager";
import { withRoutedFeedConfig } from "../src/handlers/diagnostics";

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

type Kv = ReturnType<typeof fakeKv> & { gets: string[]; failCursorReads: boolean; failRouteReads: boolean };

interface World {
  core: SqliteDb;
  tel: SqliteDb;
  kv: Kv;
  env: Env;
}

let coreTemplate: SqliteDb | null = null;

/** KV that records every key read and can fail the backfill-cursor reads (a cold isolate's KV blip). */
function spyKv(): Kv {
  const base = fakeKv();
  const kv = base as Kv;
  kv.gets = [];
  kv.failCursorReads = false;
  kv.failRouteReads = false;
  const get = base.get.bind(base) as (k: string) => Promise<string | null>;
  (kv as unknown as { get: (k: string) => Promise<string | null> }).get = async (key: string) => {
    kv.gets.push(key);
    if (kv.failCursorReads && key.startsWith("telemetry_backfill")) throw new Error("kv down");
    if (kv.failRouteReads && key.startsWith("db_route:")) throw new Error("kv down");
    return get(key);
  };
  return kv;
}

function world(environment: string | null = "production"): World {
  coreTemplate ??= openMigratedDb();
  const core = coreTemplate;
  for (const t of ["agent_runs", "agent_budget_rollups"]) core.exec(`DELETE FROM ${t}`);
  const tel = openTelemetryDb();
  const kv = spyKv();
  kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "telemetry");
  kv.store.set(FAMILY_ROUTE_KV_KEYS.budget, "telemetry");
  const env = {
    DB: d1FromSqlite(core),
    TELEMETRY_DB: d1FromSqlite(tel),
    CACHE: kv,
    ...(environment ? { ENVIRONMENT: environment } : {}),
  } as unknown as Env;
  return { core, tel, kv, env };
}

const rowsOf = (db: SqliteDb, sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as Array<Record<string, unknown>>;

function insertRun(db: SqliteDb, id: string, hoursAgo: number, records: number): void {
  const ts = sqliteTimestampHoursAgo(hoursAgo);
  db.prepare(
    `INSERT INTO agent_runs (id, agent_id, started_at, completed_at, duration_ms, status, records_processed) VALUES (?, 'sentinel', ?, ?, 1000, 'success', ?)`,
  ).run(id, ts, ts, records);
}

// The prod constant's bounds are prod's rowids; tests freeze each table at
// its own done cursor and restore the constant afterwards.
const prodPlans = { ...STEP2B_CORE_HISTORY.prod };
beforeEach(() => {
  resetTelemetryRouteCache();
  resetBackfillCursorCache();
});
afterEach(() => {
  for (const k of Object.keys(STEP2B_CORE_HISTORY.prod)) delete STEP2B_CORE_HISTORY.prod[k as TelemetryHistoryTable];
  Object.assign(STEP2B_CORE_HISTORY.prod, prodPlans);
});

/** Set prod's plan for `table` from its done full-backfill cursor (± `skew`). */
function freeze(w: World, table: TelemetryHistoryTable, extra: Partial<Step2bCorePlan> = {}, skew = 0): Step2bCorePlan {
  const full = parseFullBackfillCursor(w.kv.store.get(fullBackfillCursorKey(table)) ?? null);
  expect(full?.done).toBe(true);
  const plan = { coreRowidAbove: (full!.core_max_rowid ?? 0) + skew, ...extra };
  STEP2B_CORE_HISTORY.prod[table] = plan;
  return plan;
}

async function fullBackfill(w: World, table: TelemetryHistoryTable): Promise<void> {
  const t0 = Date.now();
  await backfillTelemetryHistoryAll(w.env, { table, dryRun: false }, { nowMs: t0 });
  let r = await backfillTelemetryHistoryAll(w.env, { table, dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
  while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table, dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
}

const fresh = async (w: World, table: TelemetryHistoryTable = "agent_runs"): Promise<ReadPart[]> => {
  resetBackfillCursorCache();
  resetTelemetryRouteCache();
  return historyParts(w.env, table);
};

async function totals(parts: ReadPart[]): Promise<{ n: number; s: number; ids: string[] }> {
  const agg = await unionAggregateFirst<{ n: number; s: number | null }>(
    parts,
    () => ({ sql: "SELECT COUNT(*) AS n, SUM(records_processed) AS s FROM agent_runs WHERE agent_id = 'sentinel'/*split*/", binds: [] }),
    { sum: ["n", "s"] },
  );
  const rows = await unionRows<{ id: string }>(parts, () => ({ sql: "SELECT id FROM agent_runs WHERE agent_id = 'sentinel'/*split*/", binds: [] }));
  return { n: Number(agg?.n ?? 0), s: Number(agg?.s ?? 0), ids: rows.map((r) => r.id).sort() };
}

/** Old core history (fully copied) + native telemetry rows; returns the exact union. */
async function seedDoneRuns(w: World): Promise<{ n: number; s: number; ids: string[] }> {
  for (let i = 0; i < 4; i++) insertRun(w.core, `old${i}`, 100 + i * 10, 1);
  insertRun(w.tel, "nat1", 30, 100);
  insertRun(w.tel, "nat2", 2, 100);
  await fullBackfill(w, "agent_runs");
  return { n: 6, s: 204, ids: ["nat1", "nat2", "old0", "old1", "old2", "old3"] };
}

describe("step 2b: the plan constant", () => {
  it("prod freezes every history table at its done cursor's core_max_rowid; staging, dev, unknown list none", () => {
    expect(prodPlans).toEqual({
      agent_runs: { coreRowidAbove: 143490 },
      agent_events: { coreRowidAbove: 30930 },
      agent_activity_log: { coreRowidAbove: 133287 },
      agent_outputs: { coreRowidAbove: 540418 },
      feed_pull_history: { coreRowidAbove: 100087 },
      budget_ledger: { coreRowidAbove: 269758 },
      agent_budget_rollups: { coreRowidAbove: 66, from: "2026-11" },
    });
    expect(STEP2B_CORE_HISTORY.staging).toEqual({});
    expect(STEP2B_CORE_HISTORY.dev).toEqual({});
    expect(step2bCorePlan({ ENVIRONMENT: "production" } as Env, "agent_runs")).toEqual({ coreRowidAbove: 143490 });
    expect(step2bCorePlan({ ENVIRONMENT: "staging" } as Env, "agent_runs")).toBeNull();
    expect(step2bCorePlan({} as Env, "agent_runs")).toBeNull();
  });

  it("every history table is a rowid table on both schemas (the bound needs a real rowid)", () => {
    const core = openMigratedDb();
    const tel = openTelemetryDb();
    for (const t of Object.keys(prodPlans)) {
      for (const db of [core, tel]) {
        const sql = String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").all(t)[0] as { sql: string }).sql);
        expect(sql.toUpperCase()).not.toContain("WITHOUT ROWID");
        expect(() => db.prepare(`SELECT rowid FROM ${t} LIMIT 1`).all()).not.toThrow();
      }
    }
  });
});

describe.skipIf(!hasSqlite())("step 2b: listed table, done backfill", () => {
  it("nothing on core above the bound → ONE telemetry part (no split, no KV cursor read); totals exact", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    freeze(w, "agent_runs");
    w.kv.gets.length = 0;
    const parts = await fresh(w);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ source: "telemetry", split: "", splitBinds: [] });
    expect(parts[0]!.writeDb).toBe(w.env.TELEMETRY_DB);
    expect(w.kv.gets.filter((k) => k.startsWith("telemetry_backfill"))).toEqual([]);
    expect(await totals(parts)).toEqual(expected);
    expect(isSingleCoreRead(parts)).toBe(false);
  });

  it("a core row above the bound → telemetry + core (rowid split, alias-qualified)", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    const plan = freeze(w, "agent_runs");
    insertRun(w.core, "late", 1, 5);
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    expect(parts[1]).toMatchObject({ split: " AND rowid > ?", splitBinds: [plan.coreRowidAbove] });
    expect(await totals(parts)).toEqual({ n: expected.n + 1, s: expected.s + 5, ids: [...expected.ids, "late"].sort() });
    resetTelemetryRouteCache();
    const aliased = await historyParts(w.env, "agent_runs", { alias: "ar" });
    expect(aliased[1]).toMatchObject({ split: " AND ar.rowid > ?", splitBinds: [plan.coreRowidAbove] });
  });

  it("the probe is a pure rowid SEARCH on every history table; a probe error keeps the core part", async () => {
    const core = openMigratedDb();
    for (const t of Object.keys(prodPlans)) {
      const plan = core.prepare(`EXPLAIN QUERY PLAN SELECT 1 AS x FROM ${t} WHERE rowid > ? LIMIT 1`).all(1) as Array<{ detail: string }>;
      expect(plan.map((p) => p.detail)).toEqual([`SEARCH ${t} USING INTEGER PRIMARY KEY (rowid>?)`]);
    }
    const w = world();
    await seedDoneRuns(w);
    freeze(w, "agent_runs");
    const failing = { prepare: (sql: string) => { if (sql.startsWith("SELECT 1 AS x")) throw new Error("core down"); return w.env.DB.prepare(sql); } };
    expect(await step2bCoreHasRows(failing, "agent_runs", { coreRowidAbove: 1 })).toBe(true);
    resetTelemetryRouteCache();
    const parts = await historyParts(w.env, "agent_runs", { core: failing });
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
  });

  it("a cold isolate whose cursor reads fail cannot double-count (the KV-split union did)", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    freeze(w, "agent_runs");
    w.kv.failCursorReads = true;
    expect(await totals(await fresh(w))).toEqual(expected);
    (w.env as unknown as { ENVIRONMENT: string }).ENVIRONMENT = "staging";
    expect((await totals(await fresh(w))).n).toBe(expected.n + 4);
  });
});

describe.skipIf(!hasSqlite())("step 2b: M1 — rows written on core after the copy are never lost", () => {
  async function rolledBack(): Promise<{ w: World; expected: { n: number; s: number; ids: string[] } }> {
    const w = world();
    const base = await seedDoneRuns(w);
    freeze(w, "agent_runs");
    await fresh(w); // route telemetry once → the 'used' marker
    insertRun(w.core, "rb1", 1, 1000); // written on core during a rollback
    insertRun(w.tel, "nat3", 1, 7); // telemetry rows stay visible too
    return { w, expected: { n: base.n + 2, s: base.s + 1007, ids: [...base.ids, "nat3", "rb1"].sort() } };
  }

  it("an isolate still serving its cached 'telemetry' flag sees the rollback rows", async () => {
    const { w, expected } = await rolledBack();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core"); // flag flipped, isolate not yet refreshed
    resetBackfillCursorCache();
    const parts = await historyParts(w.env, "agent_runs"); // route cache still 'telemetry'
    expect(await totals(parts)).toEqual(expected);
  });

  it("a cold isolate with KV down (prod cold default 'telemetry') sees them", async () => {
    const { w, expected } = await rolledBack();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core");
    w.kv.failRouteReads = true;
    w.kv.failCursorReads = true;
    expect(await totals(await fresh(w))).toEqual(expected);
  });

  it("route core + marker reads the same set, also without KV cursors", async () => {
    const { w, expected } = await rolledBack();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core");
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    expect(parts[1]!.split).toBe(" AND rowid > ?");
    expect(await totals(parts)).toEqual(expected);
    w.kv.failCursorReads = true;
    expect(await totals(await fresh(w))).toEqual(expected);
  });

  it("route core without the marker → the single core read", async () => {
    const w = world();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core");
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["core"]);
    expect(isSingleCoreRead(parts)).toBe(true);
    expect(w.kv.store.has(FAMILY_USED_KV_KEYS.agents)).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("step 2b: tables / environments outside it keep the union", () => {
  for (const environment of ["staging", null]) {
    it(`${environment ?? "an unknown ENVIRONMENT"} → telemetry + core with the KV splits`, async () => {
      const w = world(environment);
      const expected = await seedDoneRuns(w);
      const parts = await fresh(w);
      expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
      expect(parts[1]!.split).toContain("NOT (");
      expect(await totals(parts)).toEqual(expected);
    });
  }

  it("not done, outside step 2b → the union (core rows visible)", async () => {
    const w = world("staging");
    insertRun(w.core, "c1", 100, 1);
    insertRun(w.tel, "t1", 2, 10);
    expect(await totals(await fresh(w))).toEqual({ n: 2, s: 11, ids: ["c1", "t1"] });
  });
});

describe.skipIf(!hasSqlite())("step 2b: the constant is checked against the done cursor", () => {
  // Only agent_runs is backfilled here; the other agents-family tables keep
  // prod's bounds (no cursor → reported as a problem), so look at agent_runs.
  const step2bBlock = (b: string[]) => b.filter((x) => x.startsWith("agent_runs:") && x.includes("STEP2B_CORE_HISTORY"));

  it("matching constant: preflight passes the check; a rollback row does not block", async () => {
    const w = world();
    await seedDoneRuns(w);
    freeze(w, "agent_runs");
    const clean = await telemetryPreflight(w.env, "agents");
    expect(step2bBlock(clean.blocking)).toEqual([]);
    expect(clean.history.find((h) => h.table === "agent_runs")?.step2b).toEqual({ matches_cursor: true, core_rows_hidden: 0, problem: null });
    insertRun(w.core, "rb1", 1, 1);
    expect(step2bBlock((await telemetryPreflight(w.env, "agents")).blocking)).toEqual([]);
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"], verify: true });
    expect(status.tables[0]!.step2b).toMatchObject({ matches_cursor: true, core_rows_hidden: 0, problem: null, core_rows_read: 1 });
  });

  for (const skew of [1, -1]) {
    it(`a bound ${skew > 0 ? "above" : "below"} the cursor blocks`, async () => {
      const w = world();
      await seedDoneRuns(w);
      freeze(w, "agent_runs", {}, skew);
      const pf = await telemetryPreflight(w.env, "agents");
      expect(pf.ok).toBe(false);
      expect(step2bBlock(pf.blocking)[0]).toMatch(skew > 0 ? /would be hidden/ : /counted twice/);
      expect(step2bBlock(pf.blocking)[0]).toContain("cannot re-copy");
    });
  }

  it("a row inside the bound but outside the region (a reused rowid) is reported hidden", async () => {
    const w = world();
    await seedDoneRuns(w);
    freeze(w, "agent_runs");
    const r = rowsOf(w.core, "SELECT rowid AS r FROM agent_runs WHERE id = 'old1'")[0]!.r;
    w.core.exec("DELETE FROM agent_runs WHERE id = 'old1'");
    const ts = sqliteTimestampHoursAgo(1);
    w.core.prepare(`INSERT INTO agent_runs (rowid, id, agent_id, started_at, completed_at, status) VALUES (?, 'reused', 'sentinel', ?, ?, 'success')`).run(r, ts, ts);
    const pf = await telemetryPreflight(w.env, "agents");
    expect(pf.history.find((h) => h.table === "agent_runs")?.step2b).toMatchObject({ matches_cursor: true, core_rows_hidden: 1 });
    expect(step2bBlock(pf.blocking)).toHaveLength(1);
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"] });
    expect(status.tables[0]!.step2b?.core_rows_hidden).toBe(1);
  });

  it("rollups: a `from` at or below tc_max (double count) or off the cursor's overlap_from is a problem", async () => {
    const w = world();
    const r = (db: SqliteDb, ym: string) => db.prepare(
      `INSERT INTO agent_budget_rollups (agent_id, year_month, total_input_tokens, total_output_tokens, total_cost_usd, call_count, updated_at) VALUES ('observer', ?, 1, 1, 1, 1, '2026-11-01 00:00:00')`,
    ).run(ym);
    r(w.core, "2026-09"); r(w.core, "2026-10"); r(w.core, "2026-11"); r(w.tel, "2026-11");
    await fullBackfill(w, "agent_budget_rollups");
    const check = async (from: string) => {
      freeze(w, "agent_budget_rollups", { from });
      return (await telemetryBackfillStatus(w.env, { tables: ["agent_budget_rollups"] })).tables[0]!.step2b!.problem;
    };
    expect(await check("2026-11")).toBeNull();
    expect(await check("2026-10")).toMatch(/counted twice/);
    expect(await check("2026-12")).toMatch(/would be hidden|overlap_from/);
  });

  it("after a flip back to core the core part stays even with nothing above the bound (routedFirst config comes from core)", async () => {
    const w = world();
    STEP2B_CORE_HISTORY.prod.feed_pull_history = { coreRowidAbove: Number.MAX_SAFE_INTEGER };
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.feeds, "core");
    w.kv.store.set(FAMILY_USED_KV_KEYS.feeds, "2026-11-23T00:00:00Z");
    const parts = await (resetTelemetryRouteCache(), historyParts(w.env, "feed_pull_history", { routedFirst: true }));
    expect(parts.map((p) => p.source)).toEqual(["core", "telemetry"]);
    expect(parts[0]!.split).toBe(" AND rowid > ?");
  });

  it("withRoutedFeedConfig overlays the routed (core) config after a flip back", async () => {
    const w = world();
    STEP2B_CORE_HISTORY.prod.feed_pull_history = { coreRowidAbove: Number.MAX_SAFE_INTEGER };
    const feed = String((rowsOf(w.core, "SELECT feed_name FROM feed_configs ORDER BY feed_name LIMIT 1")[0] as { feed_name: string }).feed_name);
    w.core.prepare("UPDATE feed_configs SET display_name = 'core name' WHERE feed_name = ?").run(feed);
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.feeds, "core");
    w.kv.store.set(FAMILY_USED_KV_KEYS.feeds, "2026-11-23T00:00:00Z");
    const parts = await fresh(w, "feed_pull_history");
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    const out = await withRoutedFeedConfig(w.env, { results: [{ feed_name: feed, display_name: "tel name", enabled: 1, paused_reason: null }], meta: { rows_read: 0, rows_written: 0 } });
    expect(out.results[0]!.display_name).toBe("core name");
  });

  it("a listed table whose full backfill never ran is a problem", async () => {
    const w = world();
    insertRun(w.core, "c1", 100, 1);
    STEP2B_CORE_HISTORY.prod.agent_runs = { coreRowidAbove: 1 };
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"] });
    expect(status.tables[0]!.step2b).toMatchObject({ matches_cursor: false, core_rows_hidden: null, problem: "the full-history backfill is not started" });
  });
});

describe.skipIf(!hasSqlite())("step 2b: agent_budget_rollups keeps the overlap SUM", () => {
  const thisMonth = new Date().toISOString().slice(0, 7);

  function rollup(db: SqliteDb, agent: string, ym: string, cost: number, calls: number): void {
    db.prepare(
      `INSERT INTO agent_budget_rollups (agent_id, year_month, total_input_tokens, total_output_tokens, total_cost_usd, call_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-11-01 00:00:00')
       ON CONFLICT(agent_id, year_month) DO UPDATE SET
         total_input_tokens = total_input_tokens + excluded.total_input_tokens,
         total_output_tokens = total_output_tokens + excluded.total_output_tokens,
         total_cost_usd = total_cost_usd + excluded.total_cost_usd,
         call_count = call_count + excluded.call_count`,
    ).run(agent, ym, calls * 10, calls, cost, calls);
  }

  async function monthTotals(parts: ReadPart[]): Promise<Array<{ year_month: string; cost: number; calls: number }>> {
    const rows = await unionGrouped<{ year_month: string; cost: number; calls: number }>(
      parts,
      () => ({ sql: "SELECT year_month, SUM(total_cost_usd) AS cost, SUM(call_count) AS calls FROM agent_budget_rollups WHERE 1 = 1/*split*/ GROUP BY year_month", binds: [] }),
      { groupBy: ["year_month"], sum: ["cost", "calls"], sort: (a, b) => a.year_month.localeCompare(b.year_month) },
    );
    return rows.map((g) => ({ ...g, cost: Math.round(g.cost * 1000) / 1000 }));
  }

  /** The prod shape: closed months copied, 2026-11 on both DBs, the current month on telemetry. */
  async function seed(w: World): Promise<Step2bCorePlan> {
    rollup(w.core, "observer", "2026-09", 2, 20);
    rollup(w.core, "observer", "2026-10", 3, 30);
    rollup(w.core, "observer", "2026-11", 0.366, 75); // pre-flip increments
    rollup(w.tel, "observer", "2026-11", 5, 50); // post-flip increments
    rollup(w.tel, "observer", thisMonth, 6, 60);
    await fullBackfill(w, "agent_budget_rollups");
    return freeze(w, "agent_budget_rollups", { from: "2026-11" });
  }

  const expected = (): Array<{ year_month: string; cost: number; calls: number }> => [
    { year_month: "2026-09", cost: 2, calls: 20 },
    { year_month: "2026-10", cost: 3, calls: 30 },
    { year_month: "2026-11", cost: 5.366, calls: 125 },
    ...(thisMonth === "2026-11" ? [] : [{ year_month: thisMonth, cost: 6, calls: 60 }]),
  ];

  it("core part = rowid above the bound OR the overlap month; summed, also on a cold isolate", async () => {
    const w = world();
    const plan = await seed(w);
    w.kv.gets.length = 0;
    const parts = await fresh(w, "agent_budget_rollups");
    expect(parts[1]).toMatchObject({ split: " AND (rowid > ? OR COALESCE(year_month, '') >= ?)", splitBinds: [plan.coreRowidAbove, "2026-11"] });
    expect(w.kv.gets.filter((k) => k.startsWith("telemetry_backfill"))).toEqual([]);
    expect(await monthTotals(parts)).toEqual(expected());
    expect((await monthTotals([parts[1]!])).map((g) => g.year_month)).toEqual(["2026-11"]);
    w.kv.failCursorReads = true;
    expect(await monthTotals(await fresh(w, "agent_budget_rollups"))).toEqual(expected());
    w.kv.failCursorReads = false;
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_budget_rollups"], verify: true });
    expect(status.tables[0]!.step2b).toMatchObject({ matches_cursor: true, core_rows_hidden: 0, problem: null, core_rows_read: 1 });
    expect(status.tables[0]!.core_rows_in_union).toBe(1);
  });

  it("rollback upserts on core stay visible: a new current-month key (new rowid) and an existing overlap key", async () => {
    const w = world();
    await seed(w);
    rollup(w.core, "analyst", thisMonth, 1, 1); // new key → rowid above the bound
    rollup(w.core, "observer", "2026-11", 1, 5); // existing key: same rowid (<= bound), kept by `from`
    w.kv.failRouteReads = true; // cold isolate, prod default 'telemetry'
    w.kv.failCursorReads = true;
    const got = await monthTotals(await fresh(w, "agent_budget_rollups"));
    const want = expected().map((e) =>
      e.year_month === "2026-11" ? { ...e, cost: 6.366, calls: 130 }
      : e.year_month === thisMonth ? { ...e, cost: e.cost + 1, calls: e.calls + 1 } : e);
    expect(got).toEqual(want);
  });

  it("spend gates read the same totals: current month from telemetry plus any core row of it", async () => {
    const w = world();
    await seed(w);
    w.tel.prepare(`INSERT INTO budget_config (id, monthly_limit_usd, soft_pct, hard_pct, emergency_pct) VALUES (1, 6, 80, 95, 99)
                   ON CONFLICT(id) DO UPDATE SET monthly_limit_usd = 6, soft_pct = 80, hard_pct = 95, emergency_pct = 99`).run();
    const budget = await BudgetManager.forEnv(w.env);
    expect(await budget.getMonthlySpend()).toBe(6);
    expect(await budget.getAgentMonthlyTokens("observer")).toBe(660);
    const status = await budget.getStatus();
    expect(status.throttle_level).toBe("emergency");
    expect(status.partial_spend).toBeUndefined();
    rollup(w.core, "analyst", thisMonth, 1, 1);
    const again = await BudgetManager.forEnv(w.env);
    expect(await again.getMonthlySpend()).toBe(7);
    expect((await again.getSpendByAgent()).map((r) => r.agent_id).sort()).toEqual(["analyst", "observer"]);
  });
});
