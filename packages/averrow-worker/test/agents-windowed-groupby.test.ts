// Pins: the time-window `GROUP BY agent_id` reads behind GET /api/agents
// (handleListAgents, warmed every 15 min by Navigator Phase B),
// GET /api/agents/stats (todayRuns) and getWorkflowAgentStats group on
// `+agent_id`, so the planner range-seeks the time index instead of walking
// the covering (agent_id, time) index whole to satisfy the GROUP BY order.
// Prod telemetry 2026-12-06: agent_runs 34,507 -> 1,780 rows, agent_outputs
// 64,520 -> ~3.9K, agent_activity_log 22,286 -> 546, per query per refill.
//
// Also pins mergeLastOutputs, the per-part fold of the last-output point
// lookups that replaced the 30-day MAX(created_at) GROUP BY.
//
// SQL is extracted from source (sqlContaining), so a reworded query changes
// what is tested instead of silently falling out of coverage.

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openMigratedDb, sqlContaining, type SqliteDb } from "./sqlite-d1-harness";
import { splitStatements } from "./migration-schema";
import { coreSplitPredicate, telemetrySplitPredicate, SPLIT_MARKER, type FullBackfillCursor } from "../src/lib/telemetry-read";
import { mergeLastOutputs } from "../src/handlers/agents";

const SRC = resolve(__dirname, "..", "src");
const read = (f: string) => readFileSync(resolve(SRC, f), "utf8");
const AGENTS = read("handlers/agents.ts");
const WF = read("lib/workflow-agent-stats.ts");
const FC = read("agents/flightControl.ts");

type Case = { name: string; sql: string; table: "agent_runs" | "agent_outputs" | "agent_activity_log"; alias?: string; walkIndex: string };

const CASES: Case[] = [
  { name: "runStats24h", sql: sqlContaining(AGENTS, ["jobs_24h", "FROM agent_runs"]), table: "agent_runs", walkIndex: "idx_agent_runs_agent" },
  { name: "outputStats24h", sql: sqlContaining(AGENTS, ["outputs_24h", "FROM agent_outputs"]), table: "agent_outputs", walkIndex: "idx_agent_outputs_agent" },
  { name: "hourlyActivity", sql: sqlContaining(AGENTS, ["CAST(strftime('%H', started_at)", "GROUP BY"]), table: "agent_runs", walkIndex: "idx_agent_runs_agent" },
  { name: "hourlyOutputs", sql: sqlContaining(AGENTS, ["CAST(strftime('%H', created_at)"]), table: "agent_outputs", walkIndex: "idx_agent_outputs_agent" },
  { name: "recentTickRows", sql: sqlContaining(AGENTS, ["AS bucket", "FROM agent_runs"]), table: "agent_runs", walkIndex: "idx_agent_runs_agent" },
  { name: "avgDurations", sql: sqlContaining(AGENTS, ["avg_duration_ms", "FROM agent_runs", "-1 day"]), table: "agent_runs", walkIndex: "idx_agent_runs_agent" },
  { name: "handleAgentStats todayRuns", sql: sqlContaining(AGENTS, ["'start of day'", "FROM agent_runs"]), table: "agent_runs", walkIndex: "idx_agent_runs_agent" },
  { name: "flightControl readAiFailingAgents", sql: sqlContaining(FC, ["AS attempted", "FROM agent_outputs"]), table: "agent_outputs", walkIndex: "idx_agent_outputs_agent" },
  { name: "getWorkflowAgentStats", sql: sqlContaining(WF, ["FROM agent_activity_log a"]), table: "agent_activity_log", alias: "a", walkIndex: "idx_activity_agent" },
];

const TIME_INDEX: Record<Case["table"], string> = {
  agent_runs: "idx_agent_runs_started",
  agent_outputs: "idx_agent_outputs_created_at",
  agent_activity_log: "idx_activity_recent",
};

describe("windowed GROUP BY agent_id reads use +agent_id (static)", () => {
  for (const c of CASES) {
    it(`${c.name}: selects and groups by +agent_id, keeps the split marker`, () => {
      expect(c.sql).toMatch(/SELECT \+agent_id AS agent_id\b/);
      expect(c.sql).toMatch(/GROUP BY \+agent_id\b/);
      // A bare `GROUP BY agent_id` binds to the column (not the alias) and
      // brings the full index walk back.
      expect(c.sql).not.toMatch(/GROUP BY agent_id\b/);
      expect(c.sql).toContain(SPLIT_MARKER);
    });
  }

  it("avgDurations keeps status = 'success' semantics but with +status (no idx_agent_runs_status seek)", () => {
    const sql = CASES.find((c) => c.name === "avgDurations")!.sql;
    expect(sql).toContain("+status = 'success'");
  });

  it("the 30-day last-output GROUP BY is gone", () => {
    const literals = [...AGENTS.matchAll(/`([^`]*)`/g)].map((m) => m[1]!);
    expect(literals.some((t) => t.includes("last_output_at") && /GROUP BY/.test(t))).toBe(false);
  });
});

const plan = (db: SqliteDb, sql: string): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

function telemetryDb(): SqliteDb {
  const db = openMigratedDb({ exclude: readdirSync(resolve(__dirname, "..", "migrations")) });
  const dir = resolve(__dirname, "..", "migrations-telemetry");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    for (const stmt of splitStatements(readFileSync(resolve(dir, f), "utf8"))) db.exec(stmt);
  }
  return db;
}

const FULL: FullBackfillCursor = {
  scope: "all", armed_at: "2026-12-01T00:00:00.000Z", copy_not_before: "2026-12-01T00:02:00.000Z",
  core_max_rowid: 900, telemetry_max_rowid: 50, tc_max: "2026-11-22 19:55:00", rowid: 10, done: false,
  copied: 1, already_present: 0, updated_at: "2026-12-01",
};
const WINDOW = { rowid: 1, from: "2026-01-01", until: "2026-02-01", done: false, copied: 1, updated_at: "2026-02-01" };

type SplitMode = "none" | "core" | "core_full_done" | "telemetry_full_copying";

/** The part's SQL: no split (single part), a core split (window; window + finished full backfill) or the telemetry split of a full backfill in progress. */
function partSql(c: Case, mode: SplitMode): string {
  const split = mode === "core"
    ? coreSplitPredicate(c.table, WINDOW, c.alias).split
    : mode === "core_full_done"
      ? coreSplitPredicate(c.table, WINDOW, c.alias, { ...FULL, done: true }).split
      : mode === "telemetry_full_copying"
        ? telemetrySplitPredicate(c.table, FULL, c.alias).split
        : "";
  return c.sql.split(SPLIT_MARKER).join(split);
}

describe.skipIf(!hasSqlite())("windowed GROUP BY plans range-seek the time index", () => {
  const dbs: Array<[string, () => SqliteDb]> = [["telemetry", telemetryDb], ["core", () => openMigratedDb()]];
  for (const [label, open] of dbs) {
    const db = open();
    for (const c of CASES) {
      for (const mode of ["none", "core", "core_full_done", "telemetry_full_copying"] as const) {
        it(`${label} · ${c.name}${mode === "none" ? "" : ` · ${mode} split`}`, () => {
          const p = plan(db, partSql(c, mode));
          // The outer read seeks the time index; the covering (agent_id, time)
          // index is never walked for the GROUP BY. (The workflow helper's
          // correlated last_error point seek on idx_activity_agent is fine.)
          expect(p).toContain(`USING INDEX ${TIME_INDEX[c.table]}`);
          expect(p).not.toMatch(/\bSCAN\b/);
          expect(p).not.toMatch(new RegExp(`SEARCH ${c.alias ?? c.table} USING (COVERING )?INDEX ${c.walkIndex}`));
        });
      }
    }

    it(`${label} · negative control: a bare GROUP BY agent_id walks the covering index`, () => {
      const c = CASES[0]!;
      const bare = partSql(c, "none").replace("SELECT +agent_id AS agent_id", "SELECT agent_id").replace("GROUP BY +agent_id", "GROUP BY agent_id");
      expect(plan(db, bare)).toMatch(/SCAN agent_runs USING (COVERING )?INDEX idx_agent_runs_agent/);
    });

    it(`${label} · last-output point lookup seeks idx_agent_outputs_agent`, () => {
      const sql = sqlContaining(AGENTS, ["SELECT ? AS agent_id, MAX(created_at) AS last_output_at"]);
      expect(plan(db, sql)).toMatch(/SEARCH agent_outputs USING COVERING INDEX idx_agent_outputs_agent \(agent_id=\? AND created_at>\?\)/);
    });
  }
});

describe("mergeLastOutputs", () => {
  it("keeps the newest last_output_at per agent across parts, drops NULL MAX rows, sums meta", () => {
    const merged = mergeLastOutputs([
      // telemetry part
      { results: [{ agent_id: "sentinel", last_output_at: "2026-12-06 10:00:00" }], meta: { rows_read: 1, rows_written: 0 } },
      { results: [{ agent_id: "analyst", last_output_at: null }], meta: { rows_read: 0, rows_written: 0 } },
      { results: [{ agent_id: "observer", last_output_at: "2026-12-01 00:41:00" }], meta: { rows_read: 1, rows_written: 0 } },
      // core part (older rows, one newer for observer)
      { results: [{ agent_id: "sentinel", last_output_at: "2026-11-20 10:00:00" }], meta: { rows_read: 1, rows_written: 0 } },
      { results: [{ agent_id: "analyst", last_output_at: null }], meta: { rows_read: 0, rows_written: 0 } },
      { results: [{ agent_id: "observer", last_output_at: "2026-12-02 00:41:00" }], meta: { rows_read: 1, rows_written: 0 } },
    ]);
    const byId = new Map(merged.results.map((r) => [r.agent_id, r.last_output_at]));
    expect(byId.get("sentinel")).toBe("2026-12-06 10:00:00");
    expect(byId.get("observer")).toBe("2026-12-02 00:41:00");
    expect(byId.has("analyst")).toBe(false);
    expect(merged.results).toHaveLength(2);
    expect(merged.meta).toEqual({ rows_read: 4, rows_written: 0 });
  });

  it("tolerates missing results / meta", () => {
    expect(mergeLastOutputs([{}, { results: [] }])).toEqual({ results: [], meta: { rows_read: 0, rows_written: 0 } });
  });
});
