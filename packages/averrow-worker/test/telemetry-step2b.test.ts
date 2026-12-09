/**
 * Track B1 step 2b — history reads on route 'telemetry' stop reading core
 * for the tables in STEP2B_CORE_HISTORY (lib/telemetry-read.ts).
 *
 * Real SQLite core (every migrations/ file) + TELEMETRY_DB (every
 * migrations-telemetry/ file), a done full-history backfill, then:
 *   1. prod + route telemetry → ONE telemetry part, no split, no KV cursor
 *      read; totals exact; a cold isolate whose cursor reads fail cannot
 *      double-count (the old union did).
 *   2. a table / environment not in step 2b (staging, unknown ENVIRONMENT)
 *      keeps the KV-split union.
 *   3. route core + the 'used' marker (rollback) keeps the union incl.
 *      telemetry, in prod too.
 *   4. agent_budget_rollups: telemetry + core's overlap months only — the
 *      overlap is still summed, also on a cold isolate; spend gates
 *      (getMonthlySpend / getStatus throttle) read the same totals.
 *   5. backfill-status reports the plan; preflight blocks a flip to telemetry
 *      while core holds rows the plan would hide.
 *   6. isSingleCoreRead / historyPartsIfUnion treat a lone telemetry part as
 *      not-core.
 */

import { describe, it, expect, beforeEach } from "vitest";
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
  historyPartsIfUnion,
  isSingleCoreRead,
  resetBackfillCursorCache,
  step2bCorePlan,
  unionAggregateFirst,
  unionGrouped,
  unionRows,
  type ReadPart,
  type TelemetryHistoryTable,
} from "../src/lib/telemetry-read";
import {
  BACKFILL_ALL_SETTLE_MS,
  backfillTelemetryHistoryAll,
  telemetryBackfillStatus,
  telemetryPreflight,
} from "../src/lib/telemetry-cutover";
import { BudgetManager } from "../src/lib/budgetManager";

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

type Kv = ReturnType<typeof fakeKv> & { gets: string[]; failCursorReads: boolean };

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
  const get = base.get.bind(base) as (k: string) => Promise<string | null>;
  (kv as unknown as { get: (k: string) => Promise<string | null> }).get = async (key: string) => {
    kv.gets.push(key);
    if (kv.failCursorReads && key.startsWith("telemetry_backfill")) throw new Error("kv down");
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

beforeEach(() => {
  resetTelemetryRouteCache();
  resetBackfillCursorCache();
});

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
  const t0 = Date.now();
  await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 });
  let r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
  while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table: "agent_runs", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
  return { n: 6, s: 204, ids: ["nat1", "nat2", "old0", "old1", "old2", "old3"] };
}

describe("step 2b: the plan constant", () => {
  it("prod lists every history table; staging, dev and an unknown ENVIRONMENT list none", () => {
    expect(Object.keys(STEP2B_CORE_HISTORY.prod).sort()).toEqual([
      "agent_activity_log", "agent_budget_rollups", "agent_events", "agent_outputs", "agent_runs", "budget_ledger", "feed_pull_history",
    ]);
    expect(STEP2B_CORE_HISTORY.prod.agent_budget_rollups).toEqual({ from: "2026-11" });
    expect(STEP2B_CORE_HISTORY.staging).toEqual({});
    expect(STEP2B_CORE_HISTORY.dev).toEqual({});
    expect(step2bCorePlan({ ENVIRONMENT: "production" } as Env, "agent_runs")).toBe("none");
    expect(step2bCorePlan({ ENVIRONMENT: "staging" } as Env, "agent_runs")).toBeNull();
    expect(step2bCorePlan({} as Env, "agent_runs")).toBeNull();
  });
});

describe.skipIf(!hasSqlite())("step 2b: route telemetry + done", () => {
  it("reads one telemetry part with no split and no KV cursor read; totals exact", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    w.kv.gets.length = 0;
    const parts = await fresh(w);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ source: "telemetry", split: "", splitBinds: [] });
    expect(parts[0]!.writeDb).toBe(w.env.TELEMETRY_DB);
    expect(w.kv.gets.filter((k) => k.startsWith("telemetry_backfill"))).toEqual([]);
    expect(await totals(parts)).toEqual(expected);
    expect(isSingleCoreRead(parts)).toBe(false);
    expect(await historyPartsIfUnion(w.env, "agent_runs")).toHaveLength(1);
  });

  it("a cold isolate whose cursor reads fail cannot double-count (the KV-split union did)", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    w.kv.failCursorReads = true;
    expect(await totals(await fresh(w))).toEqual(expected);
    // The same cold isolate outside step 2b (staging) shows the documented gap.
    (w.env as unknown as { ENVIRONMENT: string }).ENVIRONMENT = "staging";
    const legacy = await fresh(w);
    expect(legacy).toHaveLength(2);
    expect((await totals(legacy)).n).toBe(expected.n + 4);
  });

  it("feeds / budget_ledger / agent_events read one telemetry part too", async () => {
    const w = world();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.feeds, "telemetry");
    for (const t of ["feed_pull_history", "budget_ledger", "agent_events", "agent_activity_log", "agent_outputs"] as const) {
      const parts = await fresh(w, t);
      expect(parts.map((p) => p.source)).toEqual(["telemetry"]);
    }
  });
});

describe.skipIf(!hasSqlite())("step 2b: tables / environments outside it keep the union", () => {
  for (const environment of ["staging", null]) {
    it(`route telemetry in ${environment ?? "an unknown ENVIRONMENT"} → telemetry + core with the KV splits`, async () => {
      const w = world(environment);
      const expected = await seedDoneRuns(w);
      const parts = await fresh(w);
      expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
      expect(parts[1]!.split).toContain("NOT (");
      expect(await totals(parts)).toEqual(expected);
      expect(await totals([parts[1]!])).toEqual({ n: 0, s: 0, ids: [] });
    });
  }

  it("route telemetry, full backfill not done, outside step 2b → the union (core rows visible)", async () => {
    const w = world("staging");
    insertRun(w.core, "c1", 100, 1);
    insertRun(w.tel, "t1", 2, 10);
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    expect(await totals(parts)).toEqual({ n: 2, s: 11, ids: ["c1", "t1"] });
  });
});

describe.skipIf(!hasSqlite())("step 2b: rollback (route core + used marker)", () => {
  it("prod route core with the marker → union incl. telemetry rows and new core rows", async () => {
    const w = world();
    const expected = await seedDoneRuns(w);
    await fresh(w); // route telemetry once → the marker is written
    expect(w.kv.store.has(FAMILY_USED_KV_KEYS.agents)).toBe(true);
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core");
    insertRun(w.core, "rollback1", 1, 1000); // written on core after the flip back
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    expect(await totals(parts)).toEqual({ n: expected.n + 1, s: expected.s + 1000, ids: [...expected.ids, "rollback1"].sort() });
  });

  it("prod route core without the marker → the single core read", async () => {
    const w = world();
    w.kv.store.set(FAMILY_ROUTE_KV_KEYS.agents, "core");
    const parts = await fresh(w);
    expect(parts.map((p) => p.source)).toEqual(["core"]);
    expect(isSingleCoreRead(parts)).toBe(true);
    expect(await historyPartsIfUnion(w.env, "agent_runs")).toBeNull();
  });

  it("re-flipping to telemetry is blocked while core holds rows step 2b would hide", async () => {
    const w = world();
    await seedDoneRuns(w);
    const clean = await telemetryPreflight(w.env, "agents");
    expect(clean.blocking.some((b) => b.includes("STEP2B_CORE_HISTORY"))).toBe(false);
    expect(clean.history.find((h) => h.table === "agent_runs")?.step2b_core_rows_hidden).toBe(0);
    insertRun(w.core, "rollback1", 1, 1);
    const dirty = await telemetryPreflight(w.env, "agents");
    expect(dirty.history.find((h) => h.table === "agent_runs")?.step2b_core_rows_hidden).toBe(1);
    expect(dirty.ok).toBe(false);
    expect(dirty.blocking.some((b) => b.startsWith("agent_runs: 1 core row(s)") && b.includes("STEP2B_CORE_HISTORY"))).toBe(true);
    // Not in step 2b (staging): no such check.
    (w.env as unknown as { ENVIRONMENT: string }).ENVIRONMENT = "staging";
    const staging = await telemetryPreflight(w.env, "agents");
    expect(staging.blocking.some((b) => b.includes("STEP2B_CORE_HISTORY"))).toBe(false);
  });

  it("a table whose full backfill never ran counts every core row as hidden", async () => {
    const w = world();
    insertRun(w.core, "c1", 100, 1);
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_runs"] });
    expect(status.tables[0]!.step2b).toEqual({ core_plan: "none", core_rows_hidden: 1 });
  });
});

describe.skipIf(!hasSqlite())("step 2b: agent_budget_rollups keeps the overlap SUM", () => {
  const thisMonth = new Date().toISOString().slice(0, 7);

  function rollup(db: SqliteDb, agent: string, ym: string, cost: number, calls: number): void {
    db.prepare(
      `INSERT INTO agent_budget_rollups (agent_id, year_month, total_input_tokens, total_output_tokens, total_cost_usd, call_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-11-01 00:00:00')`,
    ).run(agent, ym, calls * 10, calls, cost, calls);
  }

  async function monthTotals(parts: ReadPart[]): Promise<Array<{ year_month: string; cost: number; calls: number }>> {
    return unionGrouped<{ year_month: string; cost: number; calls: number }>(
      parts,
      () => ({ sql: "SELECT year_month, SUM(total_cost_usd) AS cost, SUM(call_count) AS calls FROM agent_budget_rollups WHERE 1 = 1/*split*/ GROUP BY year_month", binds: [] }),
      { groupBy: ["year_month"], sum: ["cost", "calls"], sort: (a, b) => a.year_month.localeCompare(b.year_month) },
    );
  }

  /** The prod shape: closed months copied, 2026-11 on both DBs, the current month on telemetry. */
  async function seed(w: World): Promise<void> {
    rollup(w.core, "observer", "2026-09", 2, 20);
    rollup(w.core, "observer", "2026-10", 3, 30);
    rollup(w.core, "observer", "2026-11", 0.366, 75); // pre-flip increments
    rollup(w.tel, "observer", "2026-11", 5, 50); // post-flip increments
    rollup(w.tel, "observer", thisMonth, 6, 60);
    const t0 = Date.now();
    await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: t0 });
    let r = await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    while (!r.done) r = await backfillTelemetryHistoryAll(w.env, { table: "agent_budget_rollups", dryRun: false }, { nowMs: t0 + BACKFILL_ALL_SETTLE_MS + 1, pauseMs: 0 });
    expect(r.rollup_overlap?.map((o) => o.year_month)).toEqual(["2026-11"]);
  }

  const expected = (): Array<{ year_month: string; cost: number; calls: number }> => [
    { year_month: "2026-09", cost: 2, calls: 20 },
    { year_month: "2026-10", cost: 3, calls: 30 },
    { year_month: "2026-11", cost: 5.366, calls: 125 },
    ...(thisMonth === "2026-11" ? [] : [{ year_month: thisMonth, cost: 6, calls: 60 }]),
  ];

  it("telemetry + core's months >= 2026-11, no KV cursor read; the overlap is summed, also on a cold isolate", async () => {
    const w = world();
    await seed(w);
    w.kv.gets.length = 0;
    const parts = await fresh(w, "agent_budget_rollups");
    expect(parts.map((p) => p.source)).toEqual(["telemetry", "core"]);
    expect(parts[0]!.split).toBe("");
    expect(parts[1]).toMatchObject({ split: " AND COALESCE(year_month, '') >= ?", splitBinds: ["2026-11"] });
    expect(w.kv.gets.filter((k) => k.startsWith("telemetry_backfill"))).toEqual([]);
    const got = await monthTotals(parts);
    expect(got.map((g) => ({ ...g, cost: Math.round(g.cost * 1000) / 1000 }))).toEqual(expected());
    expect((await monthTotals([parts[1]!])).map((g) => g.year_month)).toEqual(["2026-11"]);

    w.kv.failCursorReads = true;
    const cold = await monthTotals(await fresh(w, "agent_budget_rollups"));
    expect(cold.map((g) => ({ ...g, cost: Math.round(g.cost * 1000) / 1000 }))).toEqual(expected());

    // Status: the plan, nothing hidden, the core rows it reads = the overlap = core's union rows.
    w.kv.failCursorReads = false;
    const status = await telemetryBackfillStatus(w.env, { tables: ["agent_budget_rollups"], verify: true });
    expect(status.tables[0]!.step2b).toEqual({ core_plan: { from: "2026-11" }, core_rows_hidden: 0, core_rows_read: 1 });
    expect(status.tables[0]!.core_rows_in_union).toBe(1);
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
    // A current-month core row (e.g. written during a rollback) still counts: gates never loosen.
    rollup(w.core, "analyst", thisMonth, 1, 1);
    const again = await BudgetManager.forEnv(w.env);
    expect(await again.getMonthlySpend()).toBe(7);
    expect((await again.getSpendByAgent()).map((r) => r.agent_id).sort()).toEqual(["analyst", "observer"]);
  });
});
