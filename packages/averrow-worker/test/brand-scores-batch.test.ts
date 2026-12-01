/**
 * Daily brand-score batch (lib/brand-scoring.ts computeBrandScoresBatch +
 * handlers/brandScores.ts runBrandScores), 2026-12-01 D1-flood fix.
 *
 * Runs the real scoring SQL against an in-memory SQLite whose schema is
 * derived from migrations/ (sqlite-d1-harness). Pins:
 *   1. Scope: tier monitored + customer only (MONITORED_BRAND_PREDICATE_SQL),
 *      deleted/merged excluded, customer first, then least recently scored.
 *   2. Concurrency 4: never more than 4 brands in flight.
 *   3. D1 overload: the brand backs off and is retried (counted in
 *      `overloads`); no retry starts after the budget; non-overload errors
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
  BRAND_SCORES_OVERLOAD_RETRIES,
  BRAND_SCORES_TARGETS_SQL,
  computeBrandScoresBatch,
} from "../src/lib/brand-scoring";
import { MONITORED_BRAND_PREDICATE_SQL } from "../src/lib/monitored-brands";
import { runBrandScores, brandScoresRunStatus } from "../src/handlers/brandScores";
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";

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

describe.skipIf(!hasSqlite())("daily brand-score batch", () => {
  let raw: SqliteDb;

  beforeEach(() => {
    raw = openDerivedDb(TABLES);
  });

  it("targets only monitored + customer tier, excludes deleted/merged, customer first then least recently scored", async () => {
    expect(BRAND_SCORES_TARGETS_SQL).toContain(MONITORED_BRAND_PREDICATE_SQL);
    brand(raw, "m_recent", "monitored", { scoredAt: "2026-11-30 00:16:00" });
    brand(raw, "m_old", "monitored", { scoredAt: "2026-11-01 00:16:00" });
    brand(raw, "m_never", "monitored");
    brand(raw, "c1", "customer", { scoredAt: "2026-11-30 00:16:00" });
    brand(raw, "t1", "tracked");
    brand(raw, "m_deleted", "monitored", { status: "deleted" });
    brand(raw, "m_merged", "monitored", { status: "merged" });
    brand(raw, "m_inactive", "monitored", { status: "inactive" });

    const rows = raw.prepare(BRAND_SCORES_TARGETS_SQL).all() as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(["c1", "m_inactive", "m_never", "m_old", "m_recent"]);

    const summary = await computeBrandScoresBatch({ DB: d1FromSqlite(raw) } as unknown as Env, { overloadBaseMs: 1 });
    expect(summary).toMatchObject({ scanned: 5, scored: 5, errors: 0, overloads: 0, budget_hit: false });
    expect(snapshotIds(raw)).toEqual(["c1", "m_inactive", "m_never", "m_old", "m_recent"]);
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
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, { overloadBaseMs: 1 });
    expect(summary.scored).toBe(10);
    expect(peak).toBe(4);
  });

  it("backs a brand off on a D1 overload rejection and retries it, counting the rejections", async () => {
    brand(raw, "m1", "monitored");
    brand(raw, "m2", "monitored");
    let rejected = 0;
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m2" && rejected < 2) {
        rejected++;
        throw new Error(OVERLOAD);
      }
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", { overloadBaseMs: 1, finalizeBackoffMs: [] });
    expect(result.status).toBe("success");
    expect(result.summary).toMatchObject({ scanned: 2, scored: 2, errors: 0, overloads: 2 });
    expect(snapshotIds(raw)).toEqual(["m1", "m2"]);
  });

  it("gives up on a brand after the overload retries and finishes partial", async () => {
    brand(raw, "m1", "monitored");
    brand(raw, "m2", "monitored");
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m2") throw new Error(OVERLOAD);
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", { overloadBaseMs: 1, finalizeBackoffMs: [] });
    expect(result.status).toBe("partial");
    expect(result.summary).toMatchObject({ scored: 1, errors: 1, overloads: BRAND_SCORES_OVERLOAD_RETRIES + 1 });
    const r = runs(raw);
    expect(r[0]).toMatchObject({ agent_id: "brand_scores", status: "partial", records_processed: 1 });
    expect(r[0]!.completed_at).not.toBeNull();
    expect(String(r[0]!.error_message)).toMatch(/1 brand\(s\) failed; 4 D1 overload rejection/);
  });

  it("never starts an overload retry that would end after the budget", async () => {
    brand(raw, "m1", "monitored");
    const db = intercept(d1FromSqlite(raw), (sql) => {
      if (isSnapshotWrite(sql)) throw new Error(OVERLOAD);
    });
    const t0 = Date.now();
    // Budget 2 s; the first overload backoff would be ≥ 60 s.
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, { budgetMs: 2_000, overloadBaseMs: 60_000 });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(summary).toMatchObject({ scored: 0, errors: 1, overloads: 1 });
  });

  it("counts a non-overload error once and moves on (no retry)", async () => {
    brand(raw, "m1", "monitored");
    brand(raw, "m2", "monitored");
    let attempts = 0;
    const db = intercept(d1FromSqlite(raw), (sql, binds) => {
      if (isSnapshotWrite(sql) && binds[0] === "m1") {
        attempts++;
        throw new Error("D1_ERROR: no such column: bogus");
      }
    });
    const summary = await computeBrandScoresBatch({ DB: db } as unknown as Env, { overloadBaseMs: 1 });
    expect(attempts).toBe(1);
    expect(summary).toMatchObject({ scanned: 2, scored: 1, errors: 1, overloads: 0 });
  });

  it("stops starting waves once the budget is spent: budget_hit, run partial with completed_at", async () => {
    for (let i = 0; i < 9; i++) brand(raw, `m${i}`, "monitored");
    // Clock advances 100 ms per snapshot write; budget 450 ms → wave 1
    // (4 writes, t=400) passes the check, wave 2 ends at t=800, so wave 3
    // never starts.
    let t = 0;
    const db = intercept(d1FromSqlite(raw), (sql) => {
      if (isSnapshotWrite(sql)) t += 100;
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "cron", {
      budgetMs: 450, now: () => t, overloadBaseMs: 1, finalizeBackoffMs: [],
    });
    expect(result.status).toBe("partial");
    expect(result.summary).toMatchObject({ scanned: 9, scored: 8, budget_hit: true, skipped: 1 });
    const r = runs(raw);
    expect(r[0]).toMatchObject({ status: "partial", records_processed: 8 });
    expect(r[0]!.completed_at).not.toBeNull();
    expect(String(r[0]!.error_message)).toMatch(/budget exhausted after 8 of 9 brands/);
  });

  it("success run: agent_runs start + finish, records_processed = scored, one telemetry event", async () => {
    brand(raw, "c1", "customer");
    brand(raw, "m1", "monitored");
    const result = await runBrandScores({ DB: d1FromSqlite(raw) } as unknown as Env, "cron", { overloadBaseMs: 1, finalizeBackoffMs: [] });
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
      if (/SELECT b\.id FROM brands b/.test(sql)) throw new Error("D1_ERROR: simulated");
    });
    const result = await runBrandScores({ DB: db } as unknown as Env, "manual", { overloadBaseMs: 1, finalizeBackoffMs: [] });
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
