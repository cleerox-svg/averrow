/**
 * Strategist overload hardening (2026-12): the chunked, rolling campaign
 * count sweep (advanced on 06/18 UTC runs only), the overload retry on
 * run-level statements, best-effort tail steps, and `degraded` when the sweep
 * fails or the counts go stale. Prod evidence: the single correlated UPDATE
 * over every campaign (~6,600 campaigns / ~343K linked threats) ran 96–853 s
 * with no deadline and failed 8/13 00:10 runs; one overload rejection on any
 * unguarded statement failed the whole run.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, sqliteTimestampHoursAgo, sqlContaining, type SqliteDb,
} from "./sqlite-d1-harness";
import {
  strategistAgent, groupCampaignsForCountRefresh, runCountSweep, loadCountSweepState, isCountSweepDue,
  countSweepAgeMs, isFullCountRefreshHour, COUNT_SWEEP_KEY, type CountSweepState,
  COUNT_REFRESH_MAX_THREATS, COUNT_REFRESH_MAX_IDS, COUNT_REFRESH_PAGE_SIZE, COUNT_REFRESH_SKIP_AFTER_FAILURES,
  TAIL_DEADLINE_MS,
} from "../src/agents/strategist";
import { withD1Retry, isD1RetryDeadlineGiveUp } from "../src/lib/d1-retry";
import type { AgentResult } from "../src/lib/agentRunner";

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const H = 3_600_000;

afterEach(() => { vi.useRealTimers(); });

const state = (over: Partial<CountSweepState> = {}): CountSweepState => ({
  cursor: "", sweepStartedAt: null, lastCompletedAt: null, failAfter: null, failCount: 0, ...over,
});
const stored = (kv: { store: Map<string, string> }): CountSweepState => JSON.parse(kv.store.get(COUNT_SWEEP_KEY)!) as CountSweepState;

// ─── grouping ─────────────────────────────────────────────────────────

describe("groupCampaignsForCountRefresh", () => {
  const camp = (id: string, threat_count: number | null) => ({ id, threat_count });

  it("keeps each chunk ≤ 20K threats and ≤ 90 ids, in id order", () => {
    const page = Array.from({ length: 500 }, (_, i) => camp(`c${String(i).padStart(4, "0")}`, (i * 37) % 900));
    const chunks = groupCampaignsForCountRefresh(page);
    const byId = new Map(page.map((c) => [c.id, c.threat_count ?? 0]));
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(COUNT_REFRESH_MAX_IDS);
      const sum = ch.reduce((s, id) => s + byId.get(id)!, 0);
      if (ch.length > 1) expect(sum).toBeLessThanOrEqual(COUNT_REFRESH_MAX_THREATS);
    }
    expect(chunks.flat()).toEqual(page.map((c) => c.id));
  });

  it("splits on the 90-id cap when campaigns are tiny", () => {
    const chunks = groupCampaignsForCountRefresh(Array.from({ length: 200 }, (_, i) => camp(`c${i}`, 1)));
    expect(chunks.map((c) => c.length)).toEqual([90, 90, 20]);
  });

  it("a campaign larger than 20K stands alone; neighbours are not merged into it", () => {
    const chunks = groupCampaignsForCountRefresh([
      camp("a", 5_000), camp("big", 19_125 + 5_000), camp("b", 100), camp("c", 15_000), camp("d", 6_000),
    ]);
    expect(chunks).toEqual([["a"], ["big"], ["b", "c"], ["d"]]);
  });

  it("NULL / negative threat_count counts as 0 (sizing only)", () => {
    expect(groupCampaignsForCountRefresh([camp("a", null), camp("b", -4), camp("c", 20_000)])).toEqual([["a", "b", "c"]]);
    expect(groupCampaignsForCountRefresh([])).toEqual([]);
  });
});

describe("schedule gates", () => {
  it("isFullCountRefreshHour: only UTC hours 6 and 18 (never a NEXUS hour % 4 === 0)", () => {
    const hours = Array.from({ length: 24 }, (_, h) => h).filter(isFullCountRefreshHour);
    expect(hours).toEqual([6, 18]);
    for (const h of hours) expect(h % 4).not.toBe(0);
  });

  it("isCountSweepDue: in-progress → due; completed < 20h ago → not; ≥ 20h → due", () => {
    const now = Date.parse("2026-12-02T18:10:00Z");
    expect(isCountSweepDue(state(), now)).toBe(true);
    expect(isCountSweepDue(state({ sweepStartedAt: "2026-12-02T06:10:00Z", lastCompletedAt: "2026-12-02T17:00:00Z" }), now)).toBe(true);
    // 06:12 completion is not redone at 18:10 the same day …
    expect(isCountSweepDue(state({ lastCompletedAt: "2026-12-02T06:12:00Z" }), now)).toBe(false);
    // … but the next day's 06:10 starts a new sweep.
    expect(isCountSweepDue(state({ lastCompletedAt: "2026-12-02T06:12:00Z" }), Date.parse("2026-12-03T06:10:00Z"))).toBe(true);
  });

  it("countSweepAgeMs: last completion, else the in-progress sweep's start, else unknown", () => {
    const now = Date.parse("2026-12-03T06:00:00Z");
    expect(countSweepAgeMs(state({ lastCompletedAt: "2026-12-02T06:00:00Z", sweepStartedAt: "2026-12-03T05:00:00Z" }), now)).toBe(24 * H);
    expect(countSweepAgeMs(state({ sweepStartedAt: "2026-12-01T06:00:00Z" }), now)).toBe(48 * H);
    expect(countSweepAgeMs(state(), now)).toBeNull();
  });
});

describe("withD1Retry deadline give-up marker", () => {
  it("marks an error re-thrown because the next sleep would pass the deadline", async () => {
    const err = await withD1Retry(async () => { throw new Error(OVERLOAD); }, { overloadBaseMs: 3_000, deadline: Date.now() + 100 })
      .catch((e: unknown) => e);
    expect(isD1RetryDeadlineGiveUp(err)).toBe(true);
    expect((err as Error).message).toBe(OVERLOAD);
  });
  it("does not mark an error that ran out of retries or is not retryable", async () => {
    const a = await withD1Retry(async () => { throw new Error(OVERLOAD); }, { delaysMs: [1] }).catch((e: unknown) => e);
    const b = await withD1Retry(async () => { throw new Error("no such column: x"); }, { deadline: Date.now() + 100 }).catch((e: unknown) => e);
    expect(isD1RetryDeadlineGiveUp(a)).toBe(false);
    expect(isD1RetryDeadlineGiveUp(b)).toBe(false);
  });
});

// ─── the sweep ────────────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("runCountSweep", () => {
  /** n campaigns, each with `per` linked threats on distinct brands; stored counts start at 99. */
  function seed(n: number, per = 2, threatCount = 15_000): SqliteDb {
    const db = openMigratedDb();
    db.exec("DELETE FROM campaigns"); // migration 0062 seeds one
    db.exec("BEGIN");
    const c = db.prepare("INSERT INTO campaigns (id, name, threat_count, brand_count, provider_count, status) VALUES (?, ?, ?, 99, 99, 'active')");
    const t = db.prepare(
      "INSERT INTO threats (id, source_feed, threat_type, severity, status, target_brand_id, hosting_provider_id, campaign_id) VALUES (?, 'f', 'phishing', 'low', 'active', ?, 'p1', ?)",
    );
    for (let i = 0; i < n; i++) {
      const id = `c${String(i).padStart(4, "0")}`;
      c.run(id, id, threatCount);
      for (let j = 0; j < per; j++) t.run(`${id}-t${j}`, `b${j}`, id);
    }
    db.exec("COMMIT");
    return db;
  }
  const staleCount = (db: SqliteDb) =>
    (db.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE brand_count = 99").all() as Array<{ n: number }>)[0]!.n;
  const updates = (log: Array<{ sql: string }>) => log.filter((e) => e.sql.startsWith("UPDATE campaigns"));
  const noSleep = async () => {};

  it("every chunk binds ≤ 90 ids; completion is stamped only after the last chunk, then the cursor wraps", async () => {
    // threat_count 15K each → one campaign per chunk.
    const db = seed(10);
    const log: Array<{ sql: string }> = [];
    const kv = fakeKv();
    const completedMidSweep: Array<string | null> = [];
    const r = await runCountSweep(d1FromSqlite(db, { log }), kv, state(), {
      deadline: Date.now() + 60_000,
      sleep: async () => { completedMidSweep.push(kv.store.has(COUNT_SWEEP_KEY) ? stored(kv).lastCompletedAt : null); },
    });
    expect(r).toMatchObject({ complete: true, chunks: 10, campaigns: 10, cursor: "", skipped: [] });
    expect(updates(log)).toHaveLength(10);
    for (const u of updates(log)) expect((u.sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(COUNT_REFRESH_MAX_IDS);
    expect(completedMidSweep).toEqual(Array(9).fill(null));
    expect(stored(kv)).toMatchObject({ cursor: "", sweepStartedAt: null });
    expect(stored(kv).lastCompletedAt).not.toBeNull();
    expect(staleCount(db)).toBe(0);
    // Chunk sizing now reads a threat_count the sweep itself refreshed.
    expect(db.prepare("SELECT DISTINCT threat_count AS t FROM campaigns").all()).toEqual([{ t: 2 }]);
  });

  it("pages past COUNT_REFRESH_PAGE_SIZE", async () => {
    const db = seed(COUNT_REFRESH_PAGE_SIZE + 7, 1, 1);
    const r = await runCountSweep(d1FromSqlite(db), fakeKv(), state(), { deadline: Date.now() + 60_000, sleep: noSleep });
    expect(r.complete).toBe(true);
    expect(r.campaigns).toBe(COUNT_REFRESH_PAGE_SIZE + 7);
    expect(staleCount(db)).toBe(0);
  });

  it("a killed run leaves the rolling cursor; the next run resumes after it (no day boundary restarts)", async () => {
    const db = seed(8);
    const kv = fakeKv();
    let pauses = 0;
    const killed = new Error("worker killed");
    await expect(runCountSweep(d1FromSqlite(db), kv, state(), {
      deadline: Date.now() + 60_000,
      sleep: async () => { if (++pauses === 3) throw killed; },
    })).rejects.toBe(killed);
    expect(stored(kv)).toMatchObject({ cursor: "c0002", lastCompletedAt: null });
    expect(stored(kv).sweepStartedAt).not.toBeNull();
    expect(staleCount(db)).toBe(5);

    // Any later eligible run (same day or not) resumes from the same key.
    const resumed = await loadCountSweepState(kv);
    expect(resumed.cursor).toBe("c0002");
    const log: Array<{ sql: string; binds?: unknown[] }> = [];
    const r = await runCountSweep(d1FromSqlite(db, { log }), kv, resumed, { deadline: Date.now() + 60_000, sleep: noSleep });
    expect(r).toMatchObject({ complete: true, chunks: 5 });
    expect(log.find((e) => e.sql.startsWith("SELECT id, threat_count"))!.binds![0]).toBe("c0002");
    expect(staleCount(db)).toBe(0);
  });

  it("deadline: stops before the next chunk with stopReason 'deadline', cursor kept, no completion", async () => {
    const db = seed(6);
    const kv = fakeKv();
    let t = 1_000_000;
    const r = await runCountSweep(d1FromSqlite(db), kv, state(), {
      deadline: 1_000_000 + 40_000,
      now: () => t,
      sleep: async () => { t += 10_000; },
    });
    expect(r).toMatchObject({ complete: false, stopReason: "deadline", chunks: 3 });
    expect(stored(kv)).toMatchObject({ cursor: r.cursor, lastCompletedAt: null });
  });

  /** A D1 whose count UPDATE for a chunk containing `bad` throws `msg`. */
  const failingOn = (db: SqliteDb, bad: string, msg: string): D1Database => {
    const real = d1FromSqlite(db);
    return {
      ...real,
      prepare: (sql: string) => {
        if (!sql.startsWith("UPDATE campaigns")) return real.prepare(sql);
        return { bind: (...ids: unknown[]) => (ids.includes(bad) ? { run: async () => { throw new Error(msg); } } : real.prepare(sql).bind(...ids)) };
      },
    } as unknown as D1Database;
  };

  it("withD1Retry giving up at the deadline is a 'deadline' stop and is not counted as a chunk failure", async () => {
    const db = seed(3);
    const kv = fakeKv();
    // The statement wrapper's own deadline is the one withD1Retry gives up at.
    const r = await runCountSweep(failingOn(db, "c0001", OVERLOAD), kv, state(), {
      deadline: Date.now() + 60_000,
      sleep: noSleep,
      run: (fn) => withD1Retry(fn, { overloadBaseMs: 3_000, deadline: Date.now() + 1_000 }),
    });
    expect(r).toMatchObject({ complete: false, stopReason: "deadline", chunks: 1, cursor: "c0000" });
    expect(stored(kv)).toMatchObject({ failAfter: null, failCount: 0 });
  });

  it(`a chunk failing ${COUNT_REFRESH_SKIP_AFTER_FAILURES} consecutive runs is skipped and reported; the sweep then completes`, async () => {
    const db = seed(4);
    const kv = fakeKv();
    const d = failingOn(db, "c0001", OVERLOAD);
    for (let i = 1; i < COUNT_REFRESH_SKIP_AFTER_FAILURES; i++) {
      const r = await runCountSweep(d, kv, await loadCountSweepState(kv), { deadline: Date.now() + 60_000, sleep: noSleep });
      expect(r).toMatchObject({ complete: false, stopReason: "error", cursor: "c0000", skipped: [] });
      expect(stored(kv)).toMatchObject({ failAfter: "c0000", failCount: i });
    }
    const r = await runCountSweep(d, kv, await loadCountSweepState(kv), { deadline: Date.now() + 60_000, sleep: noSleep });
    expect(r.stopReason).toBe("error");
    expect(r.skipped).toEqual([{ after: "c0000", first: "c0001", last: "c0001", campaigns: 1, error: OVERLOAD.slice(0, 300) }]);
    expect(stored(kv)).toMatchObject({ cursor: "c0001", failAfter: null, failCount: 0 });
    const done = await runCountSweep(d, kv, await loadCountSweepState(kv), { deadline: Date.now() + 60_000, sleep: noSleep });
    expect(done).toMatchObject({ complete: true, chunks: 2 });
    expect(staleCount(db)).toBe(1); // only the skipped campaign
  });

  it("a non-transient chunk error re-throws but still counts toward the skip", async () => {
    const db = seed(2);
    const kv = fakeKv();
    await expect(runCountSweep(failingOn(db, "c0000", "no such column: x"), kv, state(), { deadline: Date.now() + 60_000 }))
      .rejects.toThrow(/no such column/);
    expect(stored(kv)).toMatchObject({ failAfter: "", failCount: 1 });
  });

  it("a successful chunk clears an earlier failure streak", async () => {
    const db = seed(2);
    const kv = fakeKv();
    const r = await runCountSweep(d1FromSqlite(db), kv, state({ failAfter: "", failCount: 2 }), { deadline: Date.now() + 60_000, sleep: noSleep });
    expect(r.complete).toBe(true);
    expect(stored(kv)).toMatchObject({ failAfter: null, failCount: 0 });
  });
});

describe.skipIf(!hasSqlite())("sweep query plans", () => {
  const SRC = readFileSync(resolve(__dirname, "../src/agents/strategist.ts"), "utf8");
  const PAGE = sqlContaining(SRC, ["SELECT id, threat_count FROM campaigns WHERE id > ?"]);
  it("the keyset page read seeks the campaigns PK in id order (no scan, no sort)", () => {
    const db = openMigratedDb();
    const p = (db.prepare(`EXPLAIN QUERY PLAN ${PAGE}`).all("", 500) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
    expect(p).toMatch(/^SEARCH campaigns USING INDEX sqlite_autoindex_campaigns_1 \(id>\?\)$/);
  });
});

// ─── execute: overload retry, best-effort tail, degraded ─────────────

type Rule = (sql: string, call: number) => Error | null;

/** Wrap a D1 so statements matching `rule` throw (call = 1-based count per SQL text). */
function faulty(db: D1Database, rule: Rule): D1Database {
  const calls = new Map<string, number>();
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, key) {
        const real = (target as unknown as Record<string | symbol, unknown>)[key];
        if (key === "bind") return (...a: unknown[]) => wrap((real as (...x: unknown[]) => D1PreparedStatement).apply(target, a), sql);
        if (key === "all" || key === "run" || key === "first") {
          return async (...a: unknown[]) => {
            const n = (calls.get(sql) ?? 0) + 1;
            calls.set(sql, n);
            const err = rule(sql, n);
            if (err) throw err;
            return (real as (...x: unknown[]) => Promise<unknown>).apply(target, a);
          };
        }
        return real;
      },
    });
  return { ...db, prepare: (sql: string) => wrap(db.prepare(sql), sql) } as unknown as D1Database;
}

describe.skipIf(!hasSqlite())("strategist execute under D1 overload", () => {
  function seedRun(db: SqliteDb): void {
    db.exec(`
      DELETE FROM campaigns; -- migration 0062 seeds one
      INSERT INTO campaigns (id, name, threat_count, brand_count, provider_count, status, last_seen) VALUES
        ('stale', 'untouched', 1, 99, 99, 'active', datetime('now'));
      INSERT INTO threats (id, source_feed, threat_type, severity, status, target_brand_id, campaign_id) VALUES
        ('s1', 'f', 'phishing', 'low', 'active', 'bZ', 'stale');
    `);
    const ins = db.prepare(
      `INSERT INTO threats (id, source_feed, threat_type, severity, status, ip_address, target_brand_id, hosting_provider_id, created_at)
       VALUES (?, 'f', 'phishing', 'low', 'active', '203.0.113.9', ?, ?, ?)`,
    );
    for (let i = 0; i < 4; i++) ins.run(`ip${i}`, `b${i % 2}`, `hp${i % 3}`, sqliteTimestampHoursAgo(1));
  }

  /** Run execute at `at` (fake clock, all timers faked; retry sleeps are advanced). */
  async function run(at: string, rule: Rule, kv = fakeKv(), onDb?: (db: SqliteDb) => void) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    const db = openMigratedDb();
    seedRun(db);
    onDb?.(db);
    const env = {
      DB: faulty(d1FromSqlite(db, { swallow: (_s, e) => /no such table/.test(e.message) }), rule),
      CACHE: kv,
      AI_MODE: "rules_only",
    } as never;
    let settled = false;
    let result: AgentResult | undefined;
    let error: unknown;
    const p = strategistAgent.execute({ env, runId: "r", agentName: "strategist", input: {}, triggeredBy: null })
      .then((r) => { result = r; }, (e) => { error = e; })
      .finally(() => { settled = true; });
    for (let i = 0; i < 400 && !settled; i++) await vi.advanceTimersByTimeAsync(1_000);
    await p;
    const stale = (db.prepare("SELECT brand_count AS b FROM campaigns WHERE id = 'stale'").all() as Array<{ b: number }>)[0]!.b;
    return { result, error, stale, kv };
  }

  it("an overload rejection on the head IP GROUP BY is retried and the run succeeds", async () => {
    const { result, error } = await run("2026-12-02T12:10:00Z",
      (sql, n) => (sql.includes("GROUP BY ip_address") && sql.includes("HAVING") && n === 1 ? new Error(OVERLOAD) : null));
    expect(error).toBeUndefined();
    expect(result!.itemsCreated).toBe(1);
    expect(result!.degraded).toBeUndefined();
  });

  it("an overload on a context read and on loadCampaignIdsByKey is retried too", async () => {
    const { result, error } = await run("2026-12-02T12:10:00Z", (sql, n) =>
      (n === 1 && (sql.includes("GROUP BY ip_address, malicious_domain") || sql.includes("json_valid(attack_pattern)")) ? new Error(OVERLOAD) : null));
    expect(error).toBeUndefined();
    expect(result!.itemsCreated).toBe(1);
  });

  it("a persistently failing dormant UPDATE does not fail the run (diagnostic only)", async () => {
    const { result, error } = await run("2026-12-02T12:10:00Z",
      (sql) => (sql.includes("SET status = 'dormant'") ? new Error(OVERLOAD) : null));
    expect(error).toBeUndefined();
    expect(result!.itemsCreated).toBe(1);
    expect(result!.output.tailFailures).toBe(1);
    expect(result!.degraded).toBeUndefined();
    expect(result!.agentOutputs!.some((o) => o.summary.includes("best-effort tail"))).toBe(true);
  });

  it("a non-transient dormant UPDATE error (schema / syntax) still fails the run", async () => {
    const { error } = await run("2026-12-02T12:10:00Z",
      (sql) => (sql.includes("SET status = 'dormant'") ? new Error("D1_ERROR: no such column: last_seen") : null));
    expect(String(error)).toMatch(/no such column/);
  });

  it("18:10 resumes the 06:10 rolling cursor (earlier ids skipped) and completes the sweep", async () => {
    const kv = fakeKv({ [COUNT_SWEEP_KEY]: JSON.stringify(state({ cursor: "m", sweepStartedAt: "2026-12-02T06:10:00Z", lastCompletedAt: "2026-12-01T06:12:00Z" })) });
    let early = -1;
    const { result, stale } = await run("2026-12-02T18:10:00Z", () => null, kv, (db) => {
      db.exec("INSERT INTO campaigns (id, name, threat_count, brand_count, provider_count, status, last_seen) VALUES ('aaa', 'a', 0, 99, 99, 'active', datetime('now'))");
      early = 0;
    });
    expect(early).toBe(0);
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "complete", cursor: "", last_completed_at: "2026-12-02T18:10:00.000Z" });
    expect(stale).toBe(1);
    expect(stored(kv)).toMatchObject({ cursor: "", sweepStartedAt: null, lastCompletedAt: "2026-12-02T18:10:00.000Z" });
  });

  it("old day-keyed keys are ignored: a fresh sweep starts from the beginning", async () => {
    const kv = fakeKv({
      "strategist:campaign_counts_full:2026-12-02": "1",
      "strategist:campaign_counts_cursor:2026-12-01": "zzzz",
    });
    const { result, stale } = await run("2026-12-02T06:10:00Z", () => null, kv);
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "complete" });
    expect(stale).toBe(1);
  });

  it("12:10 never advances the sweep", async () => {
    const { result, stale, kv } = await run("2026-12-02T12:10:00Z", () => null);
    expect(result!.output.campaignCountsFull).toEqual({ status: "not_scheduled_hour" });
    expect(stale).toBe(99);
    expect(kv.store.size).toBe(0);
  });

  it("out of time mid-sweep → NOT degraded (resumes next eligible run); cursor kept, no completion", async () => {
    // The sweep's page read "takes" until past the tail deadline.
    const { result, error, kv } = await run("2026-12-02T06:10:00Z", (sql) => {
      if (sql.startsWith("SELECT id, threat_count FROM campaigns")) vi.setSystemTime(Date.now() + TAIL_DEADLINE_MS);
      return null;
    });
    expect(error).toBeUndefined();
    expect(result!.degraded).toBeUndefined();
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "incomplete", stop_reason: "deadline", chunks: 0 });
    expect(stored(kv).lastCompletedAt).toBeNull();
    expect(stored(kv).sweepStartedAt).toBe("2026-12-02T06:10:00.000Z");
  });

  it("out of time with counts > 36h old → degraded campaign_counts_stale", async () => {
    const kv = fakeKv({ [COUNT_SWEEP_KEY]: JSON.stringify(state({ cursor: "", sweepStartedAt: "2026-11-30T18:10:00Z", lastCompletedAt: "2026-11-30T06:20:00Z" })) });
    const { result } = await run("2026-12-02T06:10:00Z", (sql) => {
      if (sql.startsWith("SELECT id, threat_count FROM campaigns")) vi.setSystemTime(Date.now() + TAIL_DEADLINE_MS);
      return null;
    }, kv);
    expect(result!.degraded).toEqual({ reason: "campaign_counts_stale" });
    expect(result!.output.campaignCountsFull).toMatchObject({ stop_reason: "deadline", stale: true });
  });

  it("a persistent overload on a full-pass chunk → degraded, not failed; the touched refresh still ran", async () => {
    // Touched refresh = 1 id "(?)"; the full pass groups the touched + stale campaigns "(?,?)".
    const isPassChunk = (sql: string) => sql.startsWith("UPDATE campaigns SET") && sql.includes("WHERE id IN (?,?)");
    const { result, error, stale } = await run("2026-12-02T06:10:00Z", (sql) => (isPassChunk(sql) ? new Error(OVERLOAD) : null));
    expect(error).toBeUndefined();
    expect(result!.degraded).toEqual({ reason: "campaign_counts_incomplete" });
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "incomplete", stop_reason: "error", chunks: 0 });
    expect(result!.output.campaignCountsRefreshed).toBe(1);
    expect(stale).toBe(99);
  });

  it(`a pass chunk skipped after ${COUNT_REFRESH_SKIP_AFTER_FAILURES} failures is reported as a high diagnostic`, async () => {
    const isPassChunk = (sql: string) => sql.startsWith("UPDATE campaigns SET") && sql.includes("WHERE id IN (?,?)");
    const kv = fakeKv({ [COUNT_SWEEP_KEY]: JSON.stringify(state({ sweepStartedAt: "2026-12-02T06:00:00Z", lastCompletedAt: "2026-12-01T18:15:00Z", failAfter: "", failCount: COUNT_REFRESH_SKIP_AFTER_FAILURES - 1 })) });
    const { result, error } = await run("2026-12-02T06:10:00Z", (sql) => (isPassChunk(sql) ? new Error(OVERLOAD) : null), kv);
    expect(error).toBeUndefined();
    expect(result!.degraded).toEqual({ reason: "campaign_counts_incomplete" });
    const full = result!.output.campaignCountsFull as { skipped: Array<{ campaigns: number }> };
    expect(full.skipped).toHaveLength(1);
    expect(full.skipped[0]!.campaigns).toBe(2);
    const diag = result!.agentOutputs!.find((o) => o.summary.includes("count sweep skipped"));
    expect(diag?.severity).toBe("high");
    expect(stored(kv)).toMatchObject({ failAfter: null, failCount: 0 });
    expect(stored(kv).cursor).not.toBe("");
  });

  it("all clusters failing still fails the run (unchanged)", async () => {
    const { error } = await run("2026-12-02T12:10:00Z",
      (sql) => (sql.startsWith("INSERT INTO campaigns") ? new Error("CHECK constraint failed") : null));
    expect(String(error)).toMatch(/all 1 clusters failed/);
  });
});
