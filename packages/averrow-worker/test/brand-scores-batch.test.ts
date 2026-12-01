/**
 * Daily brand-score batch (lib/brand-scoring.ts computeBrandScoresBatch +
 * handlers/brandScores.ts runBrandScores), 2026-12-01 D1-flood fix.
 *
 * Runs the real scoring SQL against an in-memory SQLite whose schema is
 * derived from migrations/ (sqlite-d1-harness). Pins:
 *   1. Scope: tier monitored + customer only (MONITORED_BRAND_PREDICATE_SQL),
 *      deleted/merged excluded, customer first, then by last SNAPSHOT day
 *      (not brand_health_updated_at, which the analyst stamps hourly);
 *      the cron skips brands already snapshotted today, manual does not.
 *      Plan: idx_brands_tier seek + PK seeks on brand_score_snapshots.
 *   2. Concurrency 4: never more than 4 brands in flight.
 *   3. D1 overload: ONE batch-wide pause per overloaded wave attempt,
 *      then only the overloaded brands retry (≤ 2 retries each; counted in
 *      `overloads`); no pause starts past the budget; non-overload errors
 *      are counted once and not retried.
 *   4. Budget stop: budget_hit, run 'partial' with completed_at set.
 *   5. Run tracking: agent_runs 'brand_scores' success / partial / failed,
 *      records_processed = scored, one telemetry agent_events row
 *      (brand_scores_computed, target_agent NULL).
 *   6. Dispatch: the 16 0 * * * cron branch and the admin route use the
 *      run wrapper.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Env } from "../src/types";
import {
  BRAND_SCORES_CONCURRENCY,
  BRAND_SCORES_OVERLOAD_PAUSE_MS,
  BRAND_SCORES_OVERLOAD_RETRIES,
  BRAND_SCORES_TARGETS_SQL,
  computeBrandScoresBatch,
} from "../src/lib/brand-scoring";
import { MONITORED_BRAND_PREDICATE_SQL } from "../src/lib/monitored-brands";
import { runBrandScores, brandScoresRunStatus } from "../src/handlers/brandScores";
import { hasSqlite, openDerivedDb, openMigratedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const TABLES = [
  "brands",
  "threats",
  "social_profiles",
  "lookalike_domains",
  "app_store_listings",
  "dark_web_mentions",
  "brand_score_snapshots",
  "agent_runs",
  "agent_events",
];

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window";

type Hook = (sql: string, binds: unknown[]) => Promise<void> | void;

/** Wrap a D1 so `hook` runs (and may throw) before every statement executes. */
function intercept(db: D1Database, hook: Hook): D1Database {
  const wrap = (stmt: D1PreparedStatement, sql: string, binds: unknown[]): D1PreparedStatement =>
    ({
      bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql, args),
      all: async () => { await hook(sql, binds); return stmt.all(); },
      first: async (col?: string) => { await hook(sql, binds); return col ? stmt.first(col) : stmt.first(); },
      run: async () => { await hook(sql, binds); return stmt.run(); },
    }) as unknown as D1PreparedStatement;
  return { ...db, prepare: (sql: string) => wrap(db.prepare(sql), sql, []) } as D1Database;
}

function brand(raw: SqliteDb, id: string, tier: string, opts: { status?: string; scoredAt?: string | null } = {}): void {
  raw.prepare(
    `INSERT INTO brands (id, name, canonical_domain, tier, monitoring_status, brand_health_updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, id, `${id}.example`, tier, opts.status ?? "active", opts.scoredAt ?? null);
}

const runs = (raw: SqliteDb): Array<Record<string, unknown>> =>
  raw.prepare(`SELECT agent_id, status, records_processed, error_message, completed_at FROM agent_runs`).all() as Array<Record<string, unknown>>;

const events = (raw: SqliteDb): Array<Record<string, unknown>> =>
  raw.prepare(`SELECT event_type, source_agent, target_agent, payload_json FROM agent_events`).all() as Array<Record<string, unknown>>;

const snapshotIds = (raw: SqliteDb): string[] =>
  (raw.prepare(`SELECT brand_id FROM brand_score_snapshots ORDER BY brand_id`).all() as Array<{ brand_id: string }>).map((r) => r.brand_id);

const isSnapshotWrite = (sql: string): boolean => /INSERT INTO brand_score_snapshots/.test(sql);

const TODAY = new Date().toISOString().slice(0, 10);

function snapshot(raw: SqliteDb, brandId: string, day: string): void {
  raw.prepare(`INSERT INTO brand_score_snapshots (brand_id, snapshot_day) VALUES (?, ?)`).run(brandId, day);
}

/** Injected clock + sleep: sleeping advances the clock, pauses are recorded. */
function fakeTime(): { now: () => number; sleep: (ms: number) => Promise<void>; pauses: number[]; advance: (ms: number) => void } {
  let t = 0;
  const pauses: number[] = [];
  return {
    now: () => t,
    sleep: async (ms) => { pauses.push(ms); t += ms; },
    pauses,
    advance: (ms) => { t += ms; },
  };
}

const targetIds = (raw: SqliteDb, skipDay: string | null = null): string[] =>
  (raw.prepare(BRAND_SCORES_TARGETS_SQL).all(skipDay) as Array<{ id: string }>).map((r) => r.id);

describe.skipIf(!hasSqlite())("daily brand-score batch", () => {
  let raw: SqliteDb;

  beforeEach(() => {
    raw = openDerivedDb(TABLES);
  });

  it("targets only monitored + customer tier, excludes deleted/merged, customer first then oldest snapshot day", async () => {
    expect(BRAND_SCORES_TARGETS_SQL).toContain(MONITORED_BRAND_PREDICATE_SQL);
    brand(raw, "m_recent", "monitored");
    snapshot(raw, "m_recent", "2026-11-30");
    brand(raw, "m_old", "monitored");
    snapshot(raw, "m_old", "2026-11-01");
    snapshot(raw, "m_old", "2026-10-01");
    brand(raw, "m_never", "monitored");
    brand(raw, "c1", "customer");
    snapshot(raw, "c1", "2026-11-30");
    brand(raw, "t1", "tracked");
    brand(raw, "m_deleted", "monitored", { status: "deleted" });
    brand(raw, "m_merged", "monitored", { status: "merged" });
    brand(raw, "m_inactive", "monitored", { status: "inactive" });

    expect(targetIds(raw)).toEqual(["c1", "m_inactive", "m_never", "m_old", "m_recent"]);

    const summary = await computeBrandScoresBatch({ DB: d1FromSqlite(raw) } as unknown as Env);
    expect(summary).toMatchObject({ scanned: 5, scored: 5, errors: 0, overloads: 0, budget_hit: false });
    const todays = (raw.prepare(`SELECT brand_id FROM brand_score_snapshots WHERE snapshot_day = ? ORDER BY brand_id`)
      .all(TODAY) as Array<{ brand_id: string }>).map((r) => r.brand_id);
    expect(todays).toEqual(["c1", "m_inactive", "m_never", "m_old", "m_recent"]);
  });

  it("an analyst-stamped brand is ordered by its last snapshot, not brand_health_updated_at", () => {
    // m_active was just re-scored by the hourly analyst (fresh
    // brand_health_updated_at) but its last snapshot is old; m_quiet was
    // snapshotted yesterday and not touched since.
    brand(raw, "m_active", "monitored", { scoredAt: `${TODAY} 00:07:00` });
    snapshot(raw, "m_active", "2026-11-20");
    brand(raw, "m_quiet", "monitored", { scoredAt: "2026-11-30 00:16:00" });
    snapshot(raw, "m_quiet", "2026-11-30");
    expect(targetIds(raw)).toEqual(["m_active", "m_quiet"]);
  });

  it("the cron skips brands already snapshotted today; a manual run re-scores them", async () => {
    brand(raw, "m_done", "monitored");
    snapshot(raw, "m_done", TODAY);
    brand(raw, "m_todo", "monitored");
    expect(targetIds(raw, TODAY)).toEqual(["m_todo"]);

    const env = { DB: d1FromSqlite(raw) } as unknown as Env;
    const cron = await runBrandScores(env, "cron", { finalizeBackoffMs: [] });
    expect(cron.summary).toMatchObject({ scanned: 1, scored: 1 });
    const manual = await runBrandScores(env, "manual", { finalizeBackoffMs: [] });
    expect(manual.summary).toMatchObject({ scanned: 2, scored: 2 });
  });

  it("target read seeks idx_brands_tier and the snapshot PK (no table scan)", () => {
    const migrated = openMigratedDb();
    const plan = (migrated.prepare(`EXPLAIN QUERY PLAN ${BRAND_SCORES_TARGETS_SQL}`).all(TODAY) as Array<{ detail: string }>)
      .map((r) => r.detail).join("\n");
    expect(plan).toContain("SEARCH b USING INDEX idx_brands_tier");
    expect(plan).toContain("SEARCH s USING COVERING INDEX sqlite_autoindex_brand_score_snapshots_1 (brand_id=?)");
    expect(plan).not.toMatch(/\bSCAN\b/);
  });

  it("scores at most 4 brands concurrently", async () => {
    expect(BRAND_SCORES_CONCURRENCY).toBe(4);
    for (let i = 0; i < 10; i++) brand(raw, `m${i}`, "monitored");
    let inFlight = 0;
    let peak = 0;
    const db = intercept(d1FromSqlite(raw), async (sql) => {
      if (!/SELECT email_security_grade FROM brands/.test(sql)) return;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
    });
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env);
    expect(summary.scored).toBe(10);
    expect(peak).toBe(4);
  });

  it("pauses the whole batch ONCE past the overload window when a wave is overloaded, then retries only the overloaded brands", async () => {
    expect(BRAND_SCORES_OVERLOAD_PAUSE_MS).toBeGreaterThanOrEqual(10_500);
    for (let i = 0; i < 4; i++) brand(raw, `m${i}`, "monitored");
    let rejected = 0;
    const snapshotAttempts: string[] = [];
    // Every brand of the wave is rejected on its first snapshot write.
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (!isSnapshotWrite(sql)) return;
      snapshotAttempts.push(String(binds[0]));
      if (rejected < 3) {
        rejected++;
        throw new Error(OVERLOAD);
      }
    });
    const time = fakeTime();
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", {
      now: time.now, sleep: time.sleep, finalizeBackoffMs: [],
    });
    expect(time.pauses).toEqual([BRAND_SCORES_OVERLOAD_PAUSE_MS]);
    expect(result.status).toBe("success");
    expect(result.summary).toMatchObject({ scanned: 4, scored: 4, errors: 0, overloads: 3 });
    // 4 first attempts + the 3 overloaded brands once more, nothing else.
    expect(snapshotAttempts).toHaveLength(7);
    expect(snapshotIds(raw)).toEqual(["m0", "m1", "m2", "m3"]);
  });

  it("gives up on a brand after its retries, pauses once more before the next wave, and finishes partial", async () => {
    for (let i = 0; i < 5; i++) brand(raw, `m${i}`, "monitored");
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m1") throw new Error(OVERLOAD);
    });
    const time = fakeTime();
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", {
      now: time.now, sleep: time.sleep, finalizeBackoffMs: [],
    });
    expect(BRAND_SCORES_OVERLOAD_RETRIES).toBe(2);
    // After attempt 0 and 1 (before each retry) + after the last attempt,
    // before wave 2. Never one per brand.
    expect(time.pauses).toHaveLength(3);
    expect(result.status).toBe("partial");
    expect(result.summary).toMatchObject({ scanned: 5, scored: 4, errors: 1, overloads: 3 });
    const r = runs(raw);
    expect(r[0]).toMatchObject({ agent_id: "brand_scores", status: "partial", records_processed: 4 });
    expect(r[0]!.completed_at).not.toBeNull();
    expect(String(r[0]!.error_message)).toMatch(/1 brand\(s\) failed; 3 D1 overload rejection/);
  });

  it("does not pause after the last wave when its brand is out of retries", async () => {
    brand(raw, "m1", "monitored");
    const db = intercept(d1FromSqlite(raw), (sql) => {
      if (isSnapshotWrite(sql)) throw new Error(OVERLOAD);
    });
    const time = fakeTime();
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, { now: time.now, sleep: time.sleep });
    expect(time.pauses).toHaveLength(BRAND_SCORES_OVERLOAD_RETRIES);
    expect(summary).toMatchObject({ scored: 0, errors: 1, overloads: BRAND_SCORES_OVERLOAD_RETRIES + 1, budget_hit: false });
  });

  it("never starts a pause that would end past the budget: stops the batch, budget_hit", async () => {
    for (let i = 0; i < 8; i++) brand(raw, `m${i}`, "monitored");
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m0") throw new Error(OVERLOAD);
    });
    const time = fakeTime();
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, {
      budgetMs: BRAND_SCORES_OVERLOAD_PAUSE_MS - 1, now: time.now, sleep: time.sleep,
    });
    expect(time.pauses).toEqual([]);
    expect(summary).toMatchObject({ scanned: 8, scored: 3, errors: 1, overloads: 1, budget_hit: true, skipped: 4 });
  });

  it("counts a non-overload error once and moves on (no retry, no pause)", async () => {
    brand(raw, "m1", "monitored");
    brand(raw, "m2", "monitored");
    let attempts = 0;
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m1") {
        attempts++;
        throw new Error("D1_ERROR: no such column: bogus");
      }
    });
    const time = fakeTime();
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, { now: time.now, sleep: time.sleep });
    expect(attempts).toBe(1);
    expect(time.pauses).toEqual([]);
    expect(summary).toMatchObject({ scanned: 2, scored: 1, errors: 1, overloads: 0 });
  });

  it("stops starting waves once the budget is spent: budget_hit, run partial with completed_at", async () => {
    for (let i = 0; i < 9; i++) brand(raw, `m${i}`, "monitored");
    // Clock advances 100 ms per snapshot write; budget 450 ms → wave 1
    // (4 writes, t=400) passes the check, wave 2 ends at t=800, so wave 3
    // never starts.
    const time = fakeTime();
    const db = intercept(d1FromSqlite(raw), (sql) => {
      if (isSnapshotWrite(sql)) time.advance(100);
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", {
      budgetMs: 450, now: time.now, sleep: time.sleep, finalizeBackoffMs: [],
    });
    expect(result.status).toBe("partial");
    expect(result.summary).toMatchObject({ scanned: 9, scored: 8, budget_hit: true, skipped: 1 });
    const r = runs(raw);
    expect(r[0]).toMatchObject({ status: "partial", records_processed: 8 });
    expect(r[0]!.completed_at).not.toBeNull();
    expect(String(r[0]!.error_message)).toMatch(/budget exhausted after 8 of 9 brands/);
    // The unreached brand has no snapshot, so it heads tomorrow's list.
    expect(targetIds(raw)[0]).toBe("m8");
  });

  it("success run: agent_runs start + finish, records_processed = scored, one telemetry event", async () => {
    brand(raw, "c1", "customer");
    brand(raw, "m1", "monitored");
    const result = await runBrandScores({ DB: d1FromSqlite(raw) } as unknown as Env, "cron", { finalizeBackoffMs: [] });
    expect(result.status).toBe("success");
    const r = runs(raw);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ agent_id: "brand_scores", status: "success", records_processed: 2, error_message: null });
    expect(r[0]!.completed_at).not.toBeNull();
    const ev = events(raw);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ event_type: "brand_scores_computed", source_agent: "brand_scores", target_agent: null });
    expect(JSON.parse(ev[0]!.payload_json as string)).toMatchObject({ trigger: "cron", status: "success", scored: 2, overloads: 0 });
  });

  it("failed run when the batch throws (target read fails)", async () => {
    brand(raw, "m1", "monitored");
    const db = intercept(d1FromSqlite(raw), (sql) => {
      if (/FROM brands b/.test(sql) && /last_day/.test(sql)) throw new Error("D1_ERROR: simulated");
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "manual", { finalizeBackoffMs: [] });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/simulated/);
    const r = runs(raw);
    expect(r[0]).toMatchObject({ agent_id: "brand_scores", status: "failed" });
    expect(r[0]!.completed_at).not.toBeNull();
    expect(String(r[0]!.error_message)).toMatch(/simulated/);
    expect(events(raw)).toHaveLength(1);
  });

  it("status helper: success only when every target was scored", () => {
    const base = { scanned: 3, scored: 3, skipped: 0, errors: 0, overloads: 2, duration_ms: 1, budget_hit: false };
    expect(brandScoresRunStatus(base)).toBe("success");
    expect(brandScoresRunStatus({ ...base, scored: 2, errors: 1 })).toBe("partial");
    expect(brandScoresRunStatus({ ...base, scored: 2, skipped: 1, budget_hit: true })).toBe("partial");
  });
});

describe("brand-score dispatch", () => {
  it("the 16 0 * * * cron branch and the admin route go through runBrandScores", () => {
    const orch = src("../src/cron/orchestrator.ts");
    const branch = orch.slice(orch.indexOf("if (event.cron === '16 0 * * *')"), orch.indexOf("runBrandLogoDailyRefresh"));
    expect(branch).toContain("runBrandScores(env, 'cron')");
    expect(branch).not.toContain("computeBrandScoresBatch(env)");
    expect(src("../src/handlers/admin/brands.ts")).toContain("runBrandScores(env, 'manual')");
    expect(src("../wrangler.toml")).toContain('"16 0 * * *"');
  });
});
