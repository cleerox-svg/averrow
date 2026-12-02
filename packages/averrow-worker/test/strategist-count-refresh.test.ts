/**
 * Strategist overload hardening (2026-12): the chunked, resumable full
 * campaign count pass (06/18 UTC runs only), the overload retry on run-level
 * statements, best-effort tail steps, and `degraded` when the pass does not
 * finish. Prod evidence: the single correlated UPDATE over every campaign
 * (~6,600 campaigns / ~343K linked threats) ran 96–853 s with no deadline and
 * failed 8/13 00:10 runs; one overload rejection on any unguarded statement
 * failed the whole run.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, sqliteTimestampHoursAgo, sqlContaining, type SqliteDb,
} from "./sqlite-d1-harness";
import {
  strategistAgent, groupCampaignsForCountRefresh, runFullCountRefreshPass, pickFullCountRefreshPass,
  isFullCountRefreshHour, fullCountRefreshKey, countRefreshCursorKey,
  COUNT_REFRESH_MAX_THREATS, COUNT_REFRESH_MAX_IDS, COUNT_REFRESH_PAGE_SIZE, TAIL_DEADLINE_MS,
} from "../src/agents/strategist";
import type { AgentResult } from "../src/lib/agentRunner";

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

afterEach(() => { vi.useRealTimers(); });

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

  it("NULL / negative / stale threat_count counts as 0 (sizing only)", () => {
    expect(groupCampaignsForCountRefresh([camp("a", null), camp("b", -4), camp("c", 20_000)])).toEqual([["a", "b", "c"]]);
    expect(groupCampaignsForCountRefresh([])).toEqual([]);
  });
});

describe("isFullCountRefreshHour", () => {
  it("is true only on UTC hours 6 and 18 (never a NEXUS hour % 4 === 0)", () => {
    const hours = Array.from({ length: 24 }, (_, h) => h).filter(isFullCountRefreshHour);
    expect(hours).toEqual([6, 18]);
    for (const h of hours) expect(h % 4).not.toBe(0);
  });
});

// ─── the pass ─────────────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("runFullCountRefreshPass", () => {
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
  const stale = (db: SqliteDb) =>
    (db.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE brand_count = 99").all() as Array<{ n: number }>)[0]!.n;
  const updates = (log: Array<{ sql: string }>) => log.filter((e) => e.sql.startsWith("UPDATE campaigns"));

  it("every chunk statement binds ≤ 90 ids; the stamp is written only after the last chunk", async () => {
    const db = seed(10); // threat_count 15K each → one campaign per chunk
    const log: Array<{ sql: string }> = [];
    const kv = fakeKv();
    const stampSeen: boolean[] = [];
    const r = await runFullCountRefreshPass(d1FromSqlite(db, { log }), kv, { day: "2026-12-01", after: "" }, {
      deadline: Date.now() + 60_000,
      sleep: async () => { stampSeen.push(kv.store.has(fullCountRefreshKey("2026-12-01"))); },
    });
    expect(r).toMatchObject({ complete: true, chunks: 10, campaigns: 10 });
    expect(updates(log)).toHaveLength(10);
    for (const u of updates(log)) expect((u.sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(COUNT_REFRESH_MAX_IDS);
    expect(stampSeen).toEqual(Array(9).fill(false)); // paused between chunks, never stamped mid-pass
    expect(kv.store.get(fullCountRefreshKey("2026-12-01"))).toBe("1");
    expect(kv.store.has(countRefreshCursorKey("2026-12-01"))).toBe(false);
    expect(stale(db)).toBe(0);
  });

  it("pages past COUNT_REFRESH_PAGE_SIZE", async () => {
    const db = seed(COUNT_REFRESH_PAGE_SIZE + 7, 1, 1);
    const r = await runFullCountRefreshPass(d1FromSqlite(db), fakeKv(), { day: "d", after: "" }, { deadline: Date.now() + 60_000, sleep: async () => {} });
    expect(r.complete).toBe(true);
    expect(r.campaigns).toBe(COUNT_REFRESH_PAGE_SIZE + 7);
    expect(stale(db)).toBe(0);
  });

  it("a killed run leaves the cursor; the next run resumes after it and only then stamps", async () => {
    const db = seed(8);
    const kv = fakeKv();
    let pauses = 0;
    const killed = new Error("worker killed");
    await expect(runFullCountRefreshPass(d1FromSqlite(db), kv, { day: "2026-12-01", after: "" }, {
      deadline: Date.now() + 60_000,
      sleep: async () => { if (++pauses === 3) throw killed; },
    })).rejects.toBe(killed);
    expect(kv.store.get(countRefreshCursorKey("2026-12-01"))).toBe("c0002");
    expect(kv.store.has(fullCountRefreshKey("2026-12-01"))).toBe(false);
    expect(stale(db)).toBe(5);

    // 18:10 the same day picks the stored cursor up.
    const pass = await pickFullCountRefreshPass(kv, new Date("2026-12-01T18:10:00Z"));
    expect(pass).toEqual({ day: "2026-12-01", after: "c0002" });
    const log: Array<{ sql: string; binds?: unknown[] }> = [];
    const r = await runFullCountRefreshPass(d1FromSqlite(db, { log }), kv, pass!, { deadline: Date.now() + 60_000, sleep: async () => {} });
    expect(r).toMatchObject({ complete: true, chunks: 5 });
    expect(log.find((e) => e.sql.startsWith("SELECT id, threat_count"))!.binds![0]).toBe("c0002");
    expect(kv.store.get(fullCountRefreshKey("2026-12-01"))).toBe("1");
    expect(stale(db)).toBe(0);
  });

  it("deadline: stops before the next chunk, keeps the cursor, no stamp", async () => {
    const db = seed(6);
    const kv = fakeKv();
    let t = 1_000_000;
    const r = await runFullCountRefreshPass(d1FromSqlite(db), kv, { day: "d", after: "" }, {
      deadline: 1_000_000 + 40_000,
      now: () => t,
      sleep: async () => { t += 10_000; },
    });
    expect(r.complete).toBe(false);
    expect(r.stopReason).toBe("deadline");
    expect(r.chunks).toBe(3);
    expect(kv.store.get(countRefreshCursorKey("d"))).toBe(r.cursor);
    expect(kv.store.has(fullCountRefreshKey("d"))).toBe(false);
  });

  it("a transient error that survives the retries stops the pass (no throw); a non-transient one throws", async () => {
    const db = seed(3);
    const failing = (msg: string): D1Database => {
      const real = d1FromSqlite(db);
      return { ...real, prepare: (sql: string) => (sql.startsWith("UPDATE campaigns") ? { bind: () => ({ run: async () => { throw new Error(msg); } }) } : real.prepare(sql)) } as unknown as D1Database;
    };
    const r = await runFullCountRefreshPass(failing(OVERLOAD), fakeKv(), { day: "d", after: "" }, { deadline: Date.now() + 60_000 });
    expect(r).toMatchObject({ complete: false, stopReason: "error", chunks: 0 });
    await expect(runFullCountRefreshPass(failing("no such column: x"), fakeKv(), { day: "d", after: "" }, { deadline: Date.now() + 60_000 }))
      .rejects.toThrow(/no such column/);
  });
});

describe.skipIf(!hasSqlite())("full pass query plans", () => {
  const SRC = readFileSync(resolve(__dirname, "../src/agents/strategist.ts"), "utf8");
  const PAGE = sqlContaining(SRC, ["SELECT id, threat_count FROM campaigns WHERE id > ?"]);
  it("the keyset page read seeks the campaigns PK in id order (no scan, no sort)", () => {
    const db = openMigratedDb();
    const p = (db.prepare(`EXPLAIN QUERY PLAN ${PAGE}`).all("", 500) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
    expect(p).toMatch(/^SEARCH campaigns USING INDEX sqlite_autoindex_campaigns_1 \(id>\?\)$/);
  });
});

describe("pickFullCountRefreshPass", () => {
  const now = new Date("2026-12-02T06:10:00Z");
  it("resumes yesterday's unfinished pass before starting today's", async () => {
    const kv = fakeKv({ [countRefreshCursorKey("2026-12-01")]: "c0042" });
    expect(await pickFullCountRefreshPass(kv, now)).toEqual({ day: "2026-12-01", after: "c0042" });
  });
  it("ignores yesterday's cursor once yesterday is stamped; resumes today's cursor", async () => {
    const kv = fakeKv({
      [countRefreshCursorKey("2026-12-01")]: "c0042",
      [fullCountRefreshKey("2026-12-01")]: "1",
      [countRefreshCursorKey("2026-12-02")]: "c0007",
    });
    expect(await pickFullCountRefreshPass(kv, now)).toEqual({ day: "2026-12-02", after: "c0007" });
  });
  it("today stamped → nothing to do", async () => {
    expect(await pickFullCountRefreshPass(fakeKv({ [fullCountRefreshKey("2026-12-02")]: "1" }), now)).toBeNull();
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

  it("18:10 resumes the 06:10 cursor (earlier ids skipped) and completes the pass", async () => {
    const kv = fakeKv({ [countRefreshCursorKey("2026-12-02")]: "m" });
    let before = -1;
    const { result, stale } = await run("2026-12-02T18:10:00Z", () => null, kv, (db) => {
      db.exec("INSERT INTO campaigns (id, name, threat_count, brand_count, provider_count, status, last_seen) VALUES ('aaa', 'a', 0, 99, 99, 'active', datetime('now'))");
      before = 0;
    });
    expect(before).toBe(0);
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "complete", day: "2026-12-02", cursor: "stale" });
    expect(stale).toBe(1);
    expect(kv.store.get(fullCountRefreshKey("2026-12-02"))).toBe("1");
    expect(kv.store.has(countRefreshCursorKey("2026-12-02"))).toBe(false);
  });

  it("12:10 never runs the full pass", async () => {
    const { result, stale, kv } = await run("2026-12-02T12:10:00Z", () => null);
    expect(result!.output.campaignCountsFull).toEqual({ status: "not_scheduled_hour" });
    expect(stale).toBe(99);
    expect(kv.store.size).toBe(0);
  });

  it("budget hit mid-pass → degraded campaign_counts_incomplete, cursor kept, no stamp", async () => {
    // The pass's page read "takes" until past the tail deadline.
    const { result, error, kv } = await run("2026-12-02T06:10:00Z", (sql) => {
      if (sql.startsWith("SELECT id, threat_count FROM campaigns")) vi.setSystemTime(Date.now() + TAIL_DEADLINE_MS);
      return null;
    });
    expect(error).toBeUndefined();
    expect(result!.degraded).toEqual({ reason: "campaign_counts_incomplete" });
    expect(result!.output.campaignCountsFull).toMatchObject({ status: "incomplete", stop_reason: "deadline", chunks: 0 });
    expect(kv.store.has(fullCountRefreshKey("2026-12-02"))).toBe(false);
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

  it("all clusters failing still fails the run (unchanged)", async () => {
    const { error } = await run("2026-12-02T12:10:00Z",
      (sql) => (sql.startsWith("INSERT INTO campaigns") ? new Error("CHECK constraint failed") : null));
    expect(String(error)).toMatch(/all 1 clusters failed/);
  });
});
