// Cartographer Phase 1b — lib/provider-fill.ts. Pins: the page is a
// descending range SEEK on idx_threats_ip_no_provider with no sort, bounded
// below at 7 days; the newest rows are filled first; only rows with
// coordinates and a public IP are looked up; at most PROVIDER_FILL_LOOKUPS
// lookups per run; the KV cursor moves past answered rows AND rows whose
// lookup failed with anything but a 429 (a dead IP never pins the walk),
// but never past an un-tried one; a short page or a stale walk restarts at
// the top; an unusable index hint returns an empty page (never unhinted).
//
// Speed: the file migrates ONE in-memory DB (beforeAll) and clears the
// tables these tests touch before each test, seeds in one transaction, and
// makes batchGeoLookup's 300 ms inter-request pause instant — the cap test
// alone used to spend ~3.9 s sleeping and timed out in CI at 5 s.
import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import {
  fillMissingProviders, PROVIDER_FILL_SELECT_SQL, PROVIDER_FILL_CURSOR_KEY, PROVIDER_FILL_LOOKUPS,
  PROVIDER_FILL_SWEEP_RESET_HOURS,
} from "../src/lib/provider-fill";
import type { Env } from "../src/types";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const FLOOR = "2026-11-26 12:00:00";

const plan = (raw: SqliteDb, sql: string, ...binds: unknown[]): string =>
  (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>)
    .map((r) => r.detail).join(" | ");

let shared: SqliteDb | null = null;
/** The file's migrated DB, emptied of the rows earlier tests wrote. */
function openMigratedDbShared(): SqliteDb {
  if (!shared) shared = openMigratedDb();
  return shared;
}

function seed(raw: SqliteDb, rows: Array<{ id: string; ip: string | null; lat: number | null; priv?: number; provider?: string | null; at: string }>) {
  const ins = raw.prepare(
    `INSERT INTO threats (id, source_feed, threat_type, ip_address, lat, lng, is_private_ip, hosting_provider_id, created_at)
     VALUES (?, 'feed', 'phishing', ?, ?, ?, ?, ?, ?)`,
  );
  raw.exec("BEGIN");
  try {
    for (const r of rows) ins.run(r.id, r.ip, r.lat, r.lat, r.priv ?? 0, r.provider ?? null, r.at);
    raw.exec("COMMIT");
  } catch (err) {
    raw.exec("ROLLBACK");
    throw err;
  }
}

/** ipinfo stub: org "AS64500 Example Hosting" for every IP except `noOrg`; `status` overrides per IP. */
function mockIpinfo(opts: { noOrg?: Set<string>; status?: Map<string, number> } = {}) {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (u: string) => {
    const ip = new URL(String(u)).pathname.split("/")[1]!;
    calls.push(ip);
    const st = opts.status?.get(ip);
    if (st) return new Response("", { status: st });
    const org = opts.noOrg?.has(ip) ? undefined : "AS64500 Example Hosting";
    return new Response(JSON.stringify({ ip, country: "NL", loc: "52.3,4.9", ...(org ? { org } : {}) }));
  }) as unknown as typeof fetch;
  return calls;
}

const cursorOf = async (env: Env) =>
  JSON.parse((await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY))!) as { c: string; r: number; s: number };

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe.skipIf(!hasSqlite())("provider fill (Cartographer Phase 1b)", () => {
  beforeAll(() => { openMigratedDbShared(); });
  beforeEach(() => {
    shared?.exec("DELETE FROM threats; DELETE FROM hosting_providers;");
    // batchGeoLookup pauses 300 ms between ipinfo requests; run it at once.
    // (Only that pause is replaced — a zero/absent delay keeps real timing.)
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
      ms === 300 ? realSetTimeout(fn, 0, ...a) : realSetTimeout(fn, ms, ...a)) as unknown as typeof setTimeout);
  });

  it("the page is a descending range seek on idx_threats_ip_no_provider with no temp sort", () => {
    const raw = openMigratedDbShared();
    const p = plan(raw, PROVIDER_FILL_SELECT_SQL, "9999-12-31 23:59:59", Number.MAX_SAFE_INTEGER, FLOOR);
    expect(p).toMatch(/SEARCH threats USING INDEX idx_threats_ip_no_provider \(created_at>\? AND created_at<\?\)/);
    expect(p).not.toMatch(/TEMP B-TREE/);
    expect(p).not.toMatch(/SCAN threats/);
  });

  it("fills only rows with coordinates and a public IP, newest first; never reads rows older than 7 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    seed(raw, [
      { id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-01 00:00:01" },
      { id: "b", ip: "198.51.100.2", lat: null, at: "2026-12-01 00:00:02" }, // Phase 0/1's job
      { id: "c", ip: "10.0.0.1", lat: 1, priv: 1, at: "2026-12-01 00:00:03" }, // private
      { id: "d", ip: "198.51.100.4", lat: 1, at: "2026-12-01 00:00:04" }, // ipinfo gives no org
      { id: "e", ip: "198.51.100.5", lat: 1, provider: "hp_x", at: "2026-12-01 00:00:05" }, // not in index
      { id: "old", ip: "198.51.100.9", lat: 1, at: "2026-11-20 00:00:00" }, // older than 7 days
    ]);
    raw.exec(`INSERT INTO hosting_providers (id, name) VALUES ('hp_x', 'x')`);
    const calls = mockIpinfo({ noOrg: new Set(["198.51.100.4"]) });
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;

    const r = await fillMissingProviders(env);
    expect(r.error).toBeNull();
    expect(calls).toEqual(["198.51.100.4", "198.51.100.1"]); // newest first
    expect(r).toMatchObject({ scanned: 4, eligible: 2, looked_up: 2, filled: 1, wrapped: true, from_top: true });
    expect(raw.prepare(`SELECT id, hosting_provider_id AS p, asn FROM threats WHERE id IN ('a','d','old') ORDER BY id`).all())
      .toEqual([{ id: "a", p: "hp_AS64500", asn: "AS64500" }, { id: "d", p: null, asn: null }, { id: "old", p: null, asn: null }]);
    expect(await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY)).toBeNull();
  });

  it("caps lookups per run and continues below the last handled row (no re-pick of attempted rows)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    const rows = Array.from({ length: PROVIDER_FILL_LOOKUPS + 5 }, (_, i) => ({
      id: `r${String(i).padStart(2, "0")}`, ip: `198.51.100.${i + 1}`, lat: 1,
      at: `2026-12-01 00:00:${String(i).padStart(2, "0")}`,
    }));
    seed(raw, rows);
    const newestFirst = [...rows].reverse();
    const calls = mockIpinfo({ noOrg: new Set(rows.map((r) => r.ip)) }); // nothing fixable
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;

    const first = await fillMissingProviders(env);
    expect(calls).toEqual(newestFirst.slice(0, PROVIDER_FILL_LOOKUPS).map((r) => r.ip));
    expect(first).toMatchObject({ looked_up: PROVIDER_FILL_LOOKUPS, wrapped: false, from_top: true });
    expect((await cursorOf(env)).c).toBe(newestFirst[PROVIDER_FILL_LOOKUPS - 1]!.at);

    calls.length = 0;
    const second = await fillMissingProviders(env);
    expect(calls).toEqual(newestFirst.slice(PROVIDER_FILL_LOOKUPS).map((r) => r.ip));
    expect(second).toMatchObject({ wrapped: true, from_top: false });
  });

  it("a non-429 failure counts as handled: the cursor moves past it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    seed(raw, [
      { id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-01 00:00:01" },
      { id: "b", ip: "198.51.100.2", lat: 1, at: "2026-12-01 00:00:02" },
    ]);
    // b (newest) answers HTTP 500; a is filled. b is handled, so the walk wraps.
    mockIpinfo({ status: new Map([["198.51.100.2", 500]]) });
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;
    const r = await fillMissingProviders(env);
    expect(r).toMatchObject({ looked_up: 2, filled: 1, wrapped: true });
  });

  it("a failed lookup on the only candidate does not pin the walk", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: `r${String(i).padStart(3, "0")}`, ip: i === 199 ? "198.51.100.1" : "198.51.100.2", lat: i === 199 ? 1 : null,
      at: `2026-12-01 00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
    }));
    seed(raw, rows);
    mockIpinfo({ status: new Map([["198.51.100.1", 503]]) });
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;
    await fillMissingProviders(env);
    // Full page (no wrap); the cursor sits at the last row read, below the failed one.
    expect((await cursorOf(env)).c).toBe(rows[0]!.at);
  });

  it("a 429 stops the cursor before the rate-limited row (retried next run)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    seed(raw, [
      { id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-01 00:00:01" },
      { id: "b", ip: "198.51.100.2", lat: 1, at: "2026-12-01 00:00:02" },
    ]);
    mockIpinfo({ status: new Map([["198.51.100.1", 429]]) });
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;
    const r = await fillMissingProviders(env);
    expect(r).toMatchObject({ wrapped: false, looked_up: 1, filled: 1 });
    expect((await cursorOf(env)).c).toBe("2026-12-01 00:00:02");
  });

  it("a walk older than the reset period restarts at the newest row", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const raw = openMigratedDbShared();
    seed(raw, [{ id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-03 11:00:00" }]);
    const calls = mockIpinfo();
    const stale = { c: "2026-11-28 00:00:00", r: 1, s: NOW - (PROVIDER_FILL_SWEEP_RESET_HOURS + 1) * 3_600_000 };
    const env = {
      DB: d1FromSqlite(raw), CACHE: fakeKv({ [PROVIDER_FILL_CURSOR_KEY]: JSON.stringify(stale) }), IPINFO_TOKEN: "tok",
    } as unknown as Env;
    const r = await fillMissingProviders(env);
    expect(r.from_top).toBe(true);
    expect(calls).toEqual(["198.51.100.1"]);
  });

  it("an unusable INDEXED BY hint returns an empty page and never runs unhinted", async () => {
    const sqls: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          sqls.push(sql);
          return { bind: () => ({ all: async () => { throw new Error("no such index: idx_threats_ip_no_provider"); } }) };
        },
      },
      CACHE: fakeKv(),
    } as unknown as Env;
    const r = await fillMissingProviders(env);
    expect(r).toMatchObject({ scanned: 0, looked_up: 0 });
    expect(r.error).toMatch(/unusable/);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toMatch(/INDEXED BY idx_threats_ip_no_provider/);
  });

  it("never throws: a DB error is returned", async () => {
    const env = {
      DB: { prepare: () => { throw new Error("D1 overloaded"); } },
      CACHE: fakeKv(),
    } as unknown as Env;
    expect((await fillMissingProviders(env)).error).toMatch(/overloaded/);
  });
});
