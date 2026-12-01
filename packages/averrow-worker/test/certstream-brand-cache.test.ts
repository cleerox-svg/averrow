// Pin: CertStreamMonitor caches its brand sets in KV (D1 read-spend PR,
// fix 10), and since the 2026-12-01 matcher redesign the sets are the
// platform's typosquat scope.
//
// loadCertStreamBrandSets now reads (1) monitored + customer tier brands
// (MONITORED_BRAND_PREDICATE_SQL, CLAUDE.md §8 — monitoring_status is
// vestigial and NOT filtered on) and (2) trusted official domains
// (TRUSTED_BRAND_CANONICAL_SQL via the Tranco-rank index + trusted safe
// domains). Pins: the scope, the own/trusted set, a warm cache means zero
// D1 statements on a fresh DO instance; a KV failure falls back to D1; a D1
// failure is never cached and leaves the previous sets in place; the
// operator /reload-brands bypasses the cache.

import { describe, it, expect } from "vitest";
import {
  hasSqlite,
  openDerivedDb,
  d1FromSqlite,
  fakeKv,
  type SqliteDb,
  type StatementLogEntry,
} from "./sqlite-d1-harness";
import {
  CertStreamMonitor,
  CERTSTREAM_BRAND_SETS_CACHE_KEY,
  CERTSTREAM_BRAND_SETS_TTL_S,
  loadCertStreamBrandSets,
} from "../src/durableObjects/CertStreamMonitor";
import type { Env } from "../src/types";

function seed(): SqliteDb {
  const raw = openDerivedDb(["brands", "brand_safe_domains"]);
  raw.exec("CREATE INDEX idx_brands_tier ON brands(tier)");
  raw.exec("CREATE INDEX idx_brands_tranco ON brands(tranco_rank)");
  const b = raw.prepare(
    `INSERT INTO brands (id, name, canonical_domain, monitoring_status, tier, source, tranco_rank)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  b.run("b1", "Acme Bank", "AcmeBank.com", "inactive", "monitored", null, null);   // monitored, status ignored
  b.run("b2", "Globex", "globex.com", "active", "customer", "manual", null);        // customer
  b.run("b3", "Initech", "initech.com", "active", "tracked", null, null);           // tracked: not in scope
  b.run("b4", "Google", "google.com", "active", "tracked", null, 1);                // trusted by rank
  b.run("b5", "Typo", "g00gle.com", "active", "tracked", "ai_attributed", 500);     // never trusted
  const s = raw.prepare(`INSERT INTO brand_safe_domains (id, brand_id, domain, source) VALUES (?, ?, ?, ?)`);
  s.run("s1", "b1", "*.acme-partner.net", "manual");
  s.run("s2", "b1", "auto-copy.com", "auto_detected");                                // untrusted source
  return raw;
}

const fakeCtx = { storage: { getAlarm: async () => null, setAlarm: async () => {} } } as unknown as DurableObjectState;

function makeEnv(raw: SqliteDb, log: StatementLogEntry[], kv = fakeKv()) {
  return { env: { DB: d1FromSqlite(raw, { log }), CACHE: kv } as unknown as Env, kv };
}

async function load(mon: CertStreamMonitor): Promise<void> {
  await (mon as unknown as { loadBrandKeywords(o?: { bypassCache?: boolean }): Promise<void> }).loadBrandKeywords();
}

async function counts(mon: CertStreamMonitor): Promise<{ brands: number; ownDomains: number }> {
  const res = await mon.fetch(new Request("https://do/stats"));
  return (await res.json()) as { brands: number; ownDomains: number };
}

const STATEMENTS = 3;

describe.skipIf(!hasSqlite())("CertStream brand sets (typosquat scope) + KV cache", () => {
  it("TTL is 1h", () => {
    expect(CERTSTREAM_BRAND_SETS_TTL_S).toBe(3600);
  });

  it("brands = monitored + customer tier (monitoring_status ignored); own = trusted canonicals + trusted safe domains", async () => {
    const sets = await loadCertStreamBrandSets(d1FromSqlite(seed()));
    expect(sets.brands.map((b) => b.id).sort()).toEqual(["b1", "b2"]);
    expect(sets.ownDomains.sort()).toEqual(["acme-partner.net", "google.com"]);
  });

  it("a fresh DO instance with a warm KV entry issues zero D1 statements", async () => {
    const raw = seed();
    const log: StatementLogEntry[] = [];
    const { env, kv } = makeEnv(raw, log);

    const first = new CertStreamMonitor(fakeCtx, env);
    await load(first);
    expect(log.length).toBe(STATEMENTS);
    expect(kv.store.has(`cv:${CERTSTREAM_BRAND_SETS_CACHE_KEY}`)).toBe(true);

    const second = new CertStreamMonitor(fakeCtx, env); // DO wakeup
    await load(second);
    expect(log.length).toBe(STATEMENTS);
    expect(await counts(second)).toMatchObject({ brands: 2 });
  });

  it("a KV read failure falls back to D1", async () => {
    const raw = seed();
    const log: StatementLogEntry[] = [];
    const kv = fakeKv();
    kv.get = (async () => { throw new Error("KV down"); }) as typeof kv.get;
    kv.put = (async () => { throw new Error("KV down"); }) as typeof kv.put;
    const { env } = makeEnv(raw, log, kv);
    const mon = new CertStreamMonitor(fakeCtx, env);
    await load(mon);
    expect(log.length).toBe(STATEMENTS);
    expect(await counts(mon)).toMatchObject({ brands: 2 });
  });

  it("a D1 failure is not cached and keeps the previously loaded sets", async () => {
    const raw = seed();
    const log: StatementLogEntry[] = [];
    const { env, kv } = makeEnv(raw, log);
    const mon = new CertStreamMonitor(fakeCtx, env);
    await load(mon);
    kv.store.clear();
    raw.exec("DROP TABLE brand_safe_domains"); // next compute throws
    await load(mon);
    expect(kv.store.has(`cv:${CERTSTREAM_BRAND_SETS_CACHE_KEY}`)).toBe(false);
    expect(await counts(mon)).toMatchObject({ brands: 2 });
  });

  it("/reload-brands reads D1 even when the cache is warm, and re-seeds KV", async () => {
    const raw = seed();
    const log: StatementLogEntry[] = [];
    const { env, kv } = makeEnv(raw, log);
    const mon = new CertStreamMonitor(fakeCtx, env);
    await load(mon);
    raw.prepare(
      `INSERT INTO brands (id, name, canonical_domain, monitoring_status, tier) VALUES ('b6', 'Hooli', 'hooli.com', 'inactive', 'monitored')`,
    ).run();
    const res = await mon.fetch(new Request("https://do/reload-brands"));
    expect(log.length).toBe(STATEMENTS * 2);
    expect(await res.json()).toMatchObject({ brandsLoaded: 3 });

    const entry = JSON.parse(kv.store.get(`cv:${CERTSTREAM_BRAND_SETS_CACHE_KEY}`)!) as {
      v: { brands: Array<{ id: string }> };
    };
    expect(entry.v.brands.map((b) => b.id)).toContain("b6");
    const restarted = new CertStreamMonitor(fakeCtx, env);
    await load(restarted);
    expect(log.length).toBe(STATEMENTS * 2);
    expect(await counts(restarted)).toMatchObject({ brands: 3 });
  });
});
