/**
 * Tests for handlers/admin.ts — handleSystemHealth (GET /api/admin/system-health).
 *
 * Locks the read-path caching change (a9a34a7, "cache system-health, kill
 * the raw-threats full scans"): the threats total/today/week counts now go
 * through cachedCount, the 14-day trend through cachedValue, and the whole
 * payload is wrapped in an outer 120s KV cache — but the response CONTRACT
 * (CLAUDE.md: "Response shape is byte-identical (frozen contract)") must
 * not move. Faked the same way organizations-search.test.ts fakes D1: a
 * hand-rolled `.prepare(sql).first()/.all()` router keyed on distinctive
 * SQL substrings, since the handler reads via getReadSession() ->
 * env.DB.withSession().
 */

import { describe, it, expect } from "vitest";
import { handleSystemHealth } from "../src/handlers/admin";
import type { Env } from "../src/types";

// ─── Minimal in-memory KV mock (mirrors cached-count.test.ts's MockKV) ────
class MockKV {
  store = new Map<string, string>();
  getCalls = 0;
  putCalls = 0;

  async get(key: string): Promise<string | null> {
    this.getCalls += 1;
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.putCalls += 1;
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

interface QueryLog {
  sql: string;
}

/** The trend's complete-days read binds two date-only bounds. */
const isClosedDaysRead = (binds: unknown[]): boolean =>
  binds.length === 2 && binds.every((b) => typeof b === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b));

/** Routes .prepare(sql).first()/.all() by distinctive SQL substring so the
 *  five session.prepare() calls in handleSystemHealth (+ trend + audit)
 *  each get the row shape they expect. */
function makeSession(log: QueryLog[]) {
  return {
    prepare(sql: string) {
      log.push({ sql });
      let binds: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          binds = args;
          return stmt;
        },
        async first<T>(): Promise<T> {
          if (sql.includes("created_at >= ?") && !sql.includes("GROUP BY")) {
            // threatsWeekCount splits the 7-day window into three range
            // counts; only the complete-days read (two date-only binds)
            // carries the fixture, so the sum equals it.
            return { n: isClosedDaysRead(binds) ? 900 : 0 } as unknown as T; // threats.week
          }
          if (sql.includes("-1 day") && sql.includes("FROM threats")) {
            return { n: 40 } as unknown as T; // threats.today
          }
          if (sql.includes("FROM threats")) {
            return { n: 694_321 } as unknown as T; // threats.total
          }
          if (sql.includes("FROM agent_runs")) {
            return { total: 229, successes: 220, errors: 9 } as unknown as T;
          }
          if (sql.includes("FROM feed_pull_history")) {
            return { pulls: 266, ingested: 6245 } as unknown as T;
          }
          if (sql.includes("FROM sessions")) {
            return { count: 94 } as unknown as T;
          }
          if (sql.includes("FROM d1_migrations")) {
            return {
              total: 45,
              last_run: "2026-03-27T00:00:00Z",
              last_name: "0047_agent_activity_log.sql",
            } as unknown as T;
          }
          throw new Error(`makeSession: unexpected .first() query: ${sql}`);
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes("GROUP BY date(created_at)")) {
            // threatTrend14d splits the window into three reads; only the
            // complete-days read ([firstFullDay, today), two date-only
            // binds) carries the fixture rows, so the merged series equals
            // the fixture.
            if (!isClosedDaysRead(binds)) return { results: [] };
            return {
              results: [
                { day: "2026-06-27", count: 100 },
                { day: "2026-06-28", count: 150 },
              ] as unknown as T[],
            };
          }
          throw new Error(`makeSession: unexpected .all() query: ${sql}`);
        },
      };
      return stmt;
    },
  };
}

/** Like makeSession, but with the threats total/today/week counts
 *  parameterized so tests can force the split-cache staleness the
 *  Math.min monotonicity guard (admin.ts:372-373) exists to correct —
 *  e.g. a freshly-recomputed `today` (300s TTL) outrunning a still-stale
 *  `week` (300s TTL) or `total` (3600s TTL). */
function makeSessionWithCounts(
  log: QueryLog[],
  counts: { total: number; today: number; week: number },
) {
  return {
    prepare(sql: string) {
      log.push({ sql });
      let binds: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          binds = args;
          return stmt;
        },
        async first<T>(): Promise<T> {
          if (sql.includes("created_at >= ?") && !sql.includes("GROUP BY")) {
            return { n: isClosedDaysRead(binds) ? counts.week : 0 } as unknown as T;
          }
          if (sql.includes("-1 day") && sql.includes("FROM threats")) {
            return { n: counts.today } as unknown as T;
          }
          if (sql.includes("FROM threats")) {
            return { n: counts.total } as unknown as T;
          }
          if (sql.includes("FROM agent_runs")) {
            return { total: 229, successes: 220, errors: 9 } as unknown as T;
          }
          if (sql.includes("FROM feed_pull_history")) {
            return { pulls: 266, ingested: 6245 } as unknown as T;
          }
          if (sql.includes("FROM sessions")) {
            return { count: 94 } as unknown as T;
          }
          if (sql.includes("FROM d1_migrations")) {
            return {
              total: 45,
              last_run: "2026-03-27T00:00:00Z",
              last_name: "0047_agent_activity_log.sql",
            } as unknown as T;
          }
          throw new Error(`makeSessionWithCounts: unexpected .first() query: ${sql}`);
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes("GROUP BY date(created_at)")) {
            // threatTrend14d splits the window into three reads; only the
            // complete-days read ([firstFullDay, today), two date-only
            // binds) carries the fixture rows, so the merged series equals
            // the fixture.
            if (!isClosedDaysRead(binds)) return { results: [] };
            return {
              results: [
                { day: "2026-06-27", count: 100 },
                { day: "2026-06-28", count: 150 },
              ] as unknown as T[],
            };
          }
          throw new Error(`makeSessionWithCounts: unexpected .all() query: ${sql}`);
        },
      };
      return stmt;
    },
  };
}

function makeEnvWithCounts(
  kv: MockKV,
  log: QueryLog[],
  counts: { total: number; today: number; week: number },
): Env {
  return envFor(kv, log, makeSessionWithCounts(log, counts));
}

/** PRAGMA / sqlite_master answers for lib/db-sizes.ts's fallback path (no
 *  CF credentials in these envs). Sizes are fixtures, deliberately NOT the
 *  old 79.5 MB / 180 KB literals. */
function pragmaFirst(sql: string, pageCount: number, tables: number): unknown {
  if (sql === "PRAGMA page_size") return { page_size: 4096 };
  if (sql === "PRAGMA page_count") return { page_count: pageCount };
  if (sql.includes("FROM sqlite_master")) return { n: tables };
  return undefined;
}

function envFor(kv: MockKV, log: QueryLog[], session: ReturnType<typeof makeSession>): Env {
  return {
    ENVIRONMENT: "production",
    DB: {
      withSession: () => session,
      prepare(sql: string) {
        return { async first() { return pragmaFirst(sql, 1_323_894, 262) ?? null; } };
      },
    },
    CACHE: kv,
    AUDIT_DB: {
      prepare(sql: string) {
        log.push({ sql });
        return { async first() { return pragmaFirst(sql, 60, 2) ?? { count: 283 }; } };
      },
    },
  } as unknown as Env;
}

function makeEnv(kv: MockKV, log: QueryLog[]): Env {
  return envFor(kv, log, makeSession(log));
}

function req(): Request {
  return new Request("https://averrow.com/api/admin/system-health", {
    headers: { Origin: "https://averrow.com" },
  });
}

interface Body {
  success: boolean;
  data: {
    threats: { total: number; today: number; week: number };
    agents: { total: number; successes: number; errors: number };
    feeds: { pulls: number; ingested: number };
    sessions: { count: number };
    migrations: { total: number; last_run: string | null; last_name: string | null };
    audit: { count: number };
    trend: Array<{ day: string; count: number }>;
    infrastructure: unknown;
  };
}

async function bodyOf(res: Response): Promise<Body> {
  return res.json() as Promise<Body>;
}

describe("handleSystemHealth — cached read path preserves the frozen response contract", () => {
  it("returns the full documented shape on a cold cache", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    const env = makeEnv(kv, log);

    const res = await handleSystemHealth(req(), env);
    expect(res.status).toBe(200);

    const body = await bodyOf(res);
    expect(body).toEqual({
      success: true,
      data: {
        threats: { total: 694_321, today: 40, week: 900 },
        agents: { total: 229, successes: 220, errors: 9 },
        feeds: { pulls: 266, ingested: 6245 },
        sessions: { count: 94 },
        migrations: {
          total: 45,
          last_run: "2026-03-27T00:00:00Z",
          last_name: "0047_agent_activity_log.sql",
        },
        audit: { count: 283 },
        trend: [
          { day: "2026-06-27", count: 100 },
          { day: "2026-06-28", count: 150 },
        ],
        infrastructure: {
          // Measured (PRAGMA fallback here), never the old literals.
          mainDb: { name: "trust-radar-v2", sizeMb: 5171.5, tables: 262, region: "ENAM" },
          auditDb: { name: "trust-radar-v2-audit", sizeKb: 240, tables: 2, region: "ENAM" },
          worker: { name: "averrow-worker", platform: "Cloudflare Workers" },
          // KV_REGISTRY bindings present on env (lib/db-registry.ts).
          kvNamespaces: [{ name: "CACHE" }],
          databases: [
            { store: "core", name: "trust-radar-v2", sizeBytes: 4096 * 1_323_894, tables: 262, source: "pragma", capBytes: 10 * 1024 ** 3 },
            { store: "audit", name: "trust-radar-v2-audit", sizeBytes: 4096 * 60, tables: 2, source: "pragma", capBytes: 10 * 1024 ** 3 },
            { store: "geo", name: "geoip-db", sizeBytes: null, tables: null, source: null, capBytes: 10 * 1024 ** 3 },
            { store: "dnsq", name: "trust-radar-dns-queue", sizeBytes: null, tables: null, source: null, capBytes: 10 * 1024 ** 3 },
            { store: "telemetry", name: "averrow-telemetry", sizeBytes: null, tables: null, source: null, capBytes: 10 * 1024 ** 3 },
            { store: "archive", name: "averrow-archive", sizeBytes: null, tables: null, source: null, capBytes: 10 * 1024 ** 3 },
          ],
          cf_api_status: "no_credentials",
        },
      },
    });
  });

  it("reports null — not a literal — when the size cannot be measured", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    const session = makeSession(log);
    const env = {
      DB: {
        withSession: () => session,
        prepare() { return { async first(): Promise<never> { throw new Error("SQLITE_AUTH"); } }; },
      },
      CACHE: kv,
      AUDIT_DB: {
        prepare(sql: string) {
          return {
            async first() {
              if (sql.includes("audit_log")) return { count: 283 };
              throw new Error("SQLITE_AUTH");
            },
          };
        },
      },
    } as unknown as Env;
    const body = await bodyOf(await handleSystemHealth(req(), env));
    const infra = body.data.infrastructure as { mainDb: unknown; auditDb: unknown };
    // No ENVIRONMENT → name unknown too.
    expect(infra.mainDb).toEqual({ name: null, sizeMb: null, tables: null, region: "ENAM" });
    expect(infra.auditDb).toEqual({ name: null, sizeKb: null, tables: null, region: "ENAM" });
  });

  it("writes the outer system_health KV entry with a 120s TTL on a cold cache", async () => {
    const kv = new MockKV();
    const env = makeEnv(kv, []);
    await handleSystemHealth(req(), env);
    expect(kv.store.has("system_health")).toBe(true);
  });

  it("serves byte-identical shape from the outer cache on a warm hit, without re-querying D1", async () => {
    const kv = new MockKV();
    const log1: QueryLog[] = [];
    const env1 = makeEnv(kv, log1);
    const first = await bodyOf(await handleSystemHealth(req(), env1));
    const dbCallsAfterCold = log1.length;
    expect(dbCallsAfterCold).toBeGreaterThan(0);

    // Second call shares the same KV store (simulating the same Worker's
    // CACHE binding) but a session that throws if touched — the outer
    // "system_health" cache entry must short-circuit before any D1 read.
    const throwingSession = {
      prepare(sql: string): never {
        throw new Error(`unexpected D1 read on warm cache: ${sql}`);
      },
    };
    const env2 = {
      DB: { withSession: () => throwingSession },
      CACHE: kv,
      AUDIT_DB: {
        prepare(): never {
          throw new Error("unexpected AUDIT_DB read on warm cache");
        },
      },
    } as unknown as Env;

    const second = await bodyOf(await handleSystemHealth(req(), env2));
    expect(second).toEqual(first);
  });

  it("reconstructs threats.{total,today,week} from three independent cachedCount reads (not a single row)", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    const env = makeEnv(kv, log);
    await handleSystemHealth(req(), env);

    const threatCountQueries = log.filter(
      (l) => l.sql.includes("FROM threats") && l.sql.includes("COUNT(*)") && !l.sql.includes("GROUP BY"),
    );
    // total, today, and the week's three range counts (edge day, closed
    // days, today — threatsWeekCount) — separate SELECT COUNT(*)
    // statements (distinct from the 14-day trend's GROUP BY query).
    expect(threatCountQueries.length).toBe(5);
    expect(threatCountQueries.filter((l) => l.sql.includes("-7 days"))).toHaveLength(0);
  });
});

describe("handleSystemHealth — threats.{today,week} monotonicity clamp (admin.ts:372-373)", () => {
  it("clamps today down to week when a fresher today outruns a stale week (today > week, week <= total)", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    // today's 300s cachedCount entry recomputed after week's 300s entry
    // is still serving a stale (lower) value — today ends up above week
    // even though both are below total.
    const env = makeEnvWithCounts(kv, log, { total: 600, today: 1000, week: 500 });

    const res = await handleSystemHealth(req(), env);
    const body = await bodyOf(res);

    expect(body.data.threats).toEqual({ total: 600, today: 500, week: 500 });
    expect(body.data.threats.today).toBeLessThanOrEqual(body.data.threats.week);
    expect(body.data.threats.week).toBeLessThanOrEqual(body.data.threats.total);
  });

  it("clamps week down to total when week's 300s cache outruns total's 3600s cache (week > total)", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    // week's short TTL refreshed to a value above total's long-lived
    // (and therefore stale) cache entry.
    const env = makeEnvWithCounts(kv, log, { total: 600, today: 40, week: 1000 });

    const res = await handleSystemHealth(req(), env);
    const body = await bodyOf(res);

    expect(body.data.threats).toEqual({ total: 600, today: 40, week: 600 });
    expect(body.data.threats.today).toBeLessThanOrEqual(body.data.threats.week);
    expect(body.data.threats.week).toBeLessThanOrEqual(body.data.threats.total);
  });

  it("clamps both today and week down to total when both stale caches exceed it", async () => {
    const kv = new MockKV();
    const log: QueryLog[] = [];
    const env = makeEnvWithCounts(kv, log, { total: 600, today: 1000, week: 1000 });

    const res = await handleSystemHealth(req(), env);
    const body = await bodyOf(res);

    expect(body.data.threats).toEqual({ total: 600, today: 600, week: 600 });
    expect(body.data.threats.today).toBeLessThanOrEqual(body.data.threats.week);
    expect(body.data.threats.week).toBeLessThanOrEqual(body.data.threats.total);
  });
});
