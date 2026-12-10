// Cartographer Phase 1b — lib/provider-fill.ts. Pins: the page is a range
// SEEK on idx_threats_ip_no_provider with no sort; only rows that already
// have coordinates and a public IP are looked up; at most
// PROVIDER_FILL_LOOKUPS lookups per run; the KV cursor moves past handled
// rows (an unfixable row is not re-picked next run) but never past an
// un-attempted eligible one; a short page wraps the cursor.
import { describe, it, expect, vi, afterEach } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import {
  fillMissingProviders, PROVIDER_FILL_SELECT_SQL, PROVIDER_FILL_CURSOR_KEY, PROVIDER_FILL_LOOKUPS,
} from "../src/lib/provider-fill";
import type { Env } from "../src/types";

const plan = (raw: SqliteDb, sql: string, ...binds: unknown[]): string =>
  (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>)
    .map((r) => r.detail).join(" | ");

function seed(raw: SqliteDb, rows: Array<{ id: string; ip: string | null; lat: number | null; priv?: number; provider?: string | null; at: string }>) {
  const ins = raw.prepare(
    `INSERT INTO threats (id, source_feed, threat_type, ip_address, lat, lng, is_private_ip, hosting_provider_id, created_at)
     VALUES (?, 'feed', 'phishing', ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) ins.run(r.id, r.ip, r.lat, r.lat, r.priv ?? 0, r.provider ?? null, r.at);
}

/** ipinfo stub: org "AS64500 Example Hosting" for every IP except `fail`. */
function mockIpinfo(opts: { noOrg?: Set<string> } = {}) {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (u: string) => {
    const ip = new URL(String(u)).pathname.split("/")[1]!;
    calls.push(ip);
    const org = opts.noOrg?.has(ip) ? undefined : "AS64500 Example Hosting";
    return new Response(JSON.stringify({ ip, country: "NL", loc: "52.3,4.9", ...(org ? { org } : {}) }));
  }) as unknown as typeof fetch;
  return calls;
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe.skipIf(!hasSqlite())("provider fill (Cartographer Phase 1b)", () => {
  it("the page seeks idx_threats_ip_no_provider by created_at with no temp sort", () => {
    const raw = openMigratedDb();
    const p = plan(raw, PROVIDER_FILL_SELECT_SQL, "", 0);
    expect(p).toMatch(/SEARCH threats USING INDEX idx_threats_ip_no_provider \(created_at>\?\)/);
    expect(p).not.toMatch(/TEMP B-TREE/);
    expect(p).not.toMatch(/SCAN threats/);
  });

  it("fills only rows with coordinates and a public IP, then moves the cursor past them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const raw = openMigratedDb();
    seed(raw, [
      { id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-01 00:00:01" },
      { id: "b", ip: "198.51.100.2", lat: null, at: "2026-12-01 00:00:02" }, // Phase 0/1's job
      { id: "c", ip: "10.0.0.1", lat: 1, priv: 1, at: "2026-12-01 00:00:03" }, // private
      { id: "d", ip: "198.51.100.4", lat: 1, at: "2026-12-01 00:00:04" }, // ipinfo gives no org
      { id: "e", ip: "198.51.100.5", lat: 1, provider: "hp_x", at: "2026-12-01 00:00:05" }, // not in index
    ]);
    raw.exec(`INSERT INTO hosting_providers (id, name) VALUES ('hp_x', 'x')`);
    const calls = mockIpinfo({ noOrg: new Set(["198.51.100.4"]) });
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;

    const r = await fillMissingProviders(env);
    expect(r.error).toBeNull();
    expect(calls.sort()).toEqual(["198.51.100.1", "198.51.100.4"]);
    expect(r).toMatchObject({ scanned: 4, eligible: 2, looked_up: 2, filled: 1, wrapped: true });
    expect(raw.prepare(`SELECT id, hosting_provider_id AS p, asn FROM threats WHERE id IN ('a','d') ORDER BY id`).all())
      .toEqual([{ id: "a", p: "hp_AS64500", asn: "AS64500" }, { id: "d", p: null, asn: null }]);
    // Short page → the walk wrapped; the cursor is cleared.
    expect(await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY)).toBeNull();
  });

  it("caps lookups per run and resumes after the last handled row (no re-pick of attempted rows)", async () => {
    const raw = openMigratedDb();
    const rows = Array.from({ length: PROVIDER_FILL_LOOKUPS + 5 }, (_, i) => ({
      id: `r${String(i).padStart(2, "0")}`, ip: `198.51.100.${i + 1}`, lat: 1,
      at: `2026-12-01 00:00:${String(i).padStart(2, "0")}`,
    }));
    seed(raw, rows);
    const calls = mockIpinfo({ noOrg: new Set(rows.map((r) => r.ip)) }); // nothing fixable
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;

    const first = await fillMissingProviders(env);
    expect(first.looked_up).toBe(PROVIDER_FILL_LOOKUPS);
    expect(first.wrapped).toBe(false);
    const cur = JSON.parse((await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY))!) as { c: string };
    expect(cur.c).toBe(rows[PROVIDER_FILL_LOOKUPS - 1]!.at);

    calls.length = 0;
    const second = await fillMissingProviders(env);
    expect(calls.sort()).toEqual(rows.slice(PROVIDER_FILL_LOOKUPS).map((r) => r.ip).sort());
    expect(second.wrapped).toBe(true);
  });

  it("a 429 mid-batch leaves the un-attempted rows for the next run", async () => {
    const raw = openMigratedDb();
    seed(raw, [
      { id: "a", ip: "198.51.100.1", lat: 1, at: "2026-12-01 00:00:01" },
      { id: "b", ip: "198.51.100.2", lat: 1, at: "2026-12-01 00:00:02" },
    ]);
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ ip: "198.51.100.1", country: "NL", loc: "1,1" }));
      return new Response("", { status: 429 });
    }) as unknown as typeof fetch;
    const env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), IPINFO_TOKEN: "tok" } as unknown as Env;
    const r = await fillMissingProviders(env);
    expect(r.wrapped).toBe(false);
    const cur = JSON.parse((await env.CACHE.get(PROVIDER_FILL_CURSOR_KEY))!) as { c: string };
    expect(cur.c).toBe("2026-12-01 00:00:01");
  });

  it("never throws: a DB error is returned", async () => {
    const env = {
      DB: { prepare: () => { throw new Error("D1 overloaded"); } },
      CACHE: fakeKv(),
    } as unknown as Env;
    expect((await fillMissingProviders(env)).error).toMatch(/overloaded/);
  });
});
