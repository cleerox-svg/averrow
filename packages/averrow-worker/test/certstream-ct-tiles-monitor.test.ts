// CertStreamMonitor tails static-ct-api logs (the calidog WebSocket it used
// froze on 2025-10-31 and read "connected" for 13 months while processing
// nothing). Pins, with fetch stubbed:
//   - new log → cursor at the current end, no backfill;
//   - names-tile probe; 404 → data-only log; data tiles parsed + matched;
//   - names-tile matches enriched from the data tile (serial / issuer);
//   - cross-entry dedupe (one pending match per SAN set);
//   - a failing tile doesn't advance the cursor; errors counted;
//   - health = processed recently, and feed_status is written degraded
//     with a reason (never healthy) until tiles are processed.

import { describe, it, expect, vi, afterEach } from "vitest";
import { CertStreamMonitor, CERTSTREAM_BRAND_SETS_CACHE_KEY, CT_CAPTURES_PER_DAY, CT_TIER_QUOTAS } from "../src/durableObjects/CertStreamMonitor";
import { CtBrandMatcher } from "../src/lib/ct-brand-matcher";
import { seedValue } from "../src/lib/cached-value";
import { CT_TILE_WIDTH, extractCertFields, parseDataTile } from "../src/lib/ct-tiles";
import type { Env } from "../src/types";
import { fullFixtureTile } from "./ct-fixture";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type StatementLogEntry } from "./sqlite-d1-harness";

const LIST_URL = "https://www.gstatic.com/ct/log_list/v3/log_list.json";
const DATA_LOG = "https://data.example/2027h1/";
const NAMES_LOG = "https://names.example/2027h1/";
const BAD_LOG = "https://bad.example/2027h1/";

function logList(urls: string[]) {
  return {
    operators: [{
      name: "Test",
      tiled_logs: urls.map((u) => ({
        description: `Log ${u}`,
        monitoring_url: u,
        state: { usable: {} },
        temporal_interval: { start_inclusive: "2026-12-01T00:00:00Z", end_exclusive: "2027-06-01T00:00:00Z" },
      })),
    }],
  };
}

function fakeCtx() {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    store,
    get alarm() { return alarm; },
    ctx: {
      storage: {
        get: async (k: string) => store.get(k),
        put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); },
        getAlarm: async () => alarm,
        setAlarm: async (t: number) => { alarm = t; },
        deleteAlarm: async () => { alarm = null; },
      },
    } as unknown as DurableObjectState,
  };
}

/** Names-tile JSONL matching the fixture tile entry by entry. */
function namesTileText(): string {
  const t = parseDataTile(fullFixtureTile());
  return t.entries.map((e) => {
    const f = extractCertFields(e.tbsDer)!;
    return JSON.stringify({ Timestamp: e.timestamp, Subject: { CommonName: f.subjectCn ?? undefined }, DNS: f.names });
  }).join("\n") + "\n";
}

interface Routes {
  sizes: Record<string, number>;
  namesSupported: Set<string>;
  failData?: Set<string>;
  /** Data tiles whose body stream errors mid-read (slow / aborted transfer). */
  bodyErrorData?: Set<string>;
  calls: string[];
}

function stubFetch(r: Routes, list: unknown) {
  const tile = fullFixtureTile();
  const names = namesTileText();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    r.calls.push(url);
    if (url === LIST_URL) return Response.json(list);
    for (const base of [DATA_LOG, NAMES_LOG, BAD_LOG]) {
      if (!url.startsWith(base)) continue;
      const rest = url.slice(base.length);
      if (rest === "checkpoint") return new Response(`origin\n${r.sizes[base]}\nhash=\n`);
      if (rest.startsWith("tile/names/")) {
        return r.namesSupported.has(base) ? new Response(names) : new Response("nope", { status: 404 });
      }
      if (rest.startsWith("tile/data/")) {
        if (r.failData?.has(base)) return new Response("busy", { status: 503 });
        if (r.bodyErrorData?.has(base)) {
          return new Response(new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new Uint8Array([1, 2, 3])); },
            pull(c) { c.error(new Error("TimeoutError: body read aborted")); },
          }));
        }
        return new Response(tile);
      }
    }
    return new Response("not found", { status: 404 });
  }));
}

type Stats = {
  status: string;
  healthy: boolean;
  reason: string | null;
  stats: { certsProcessed: number; certsMatched: number; duplicates: number; tilesFetched: number; fetchErrors: number; unenrichedMatches: number; connected: boolean; lastCertAt: number };
  logs: Array<{ url: string; tiles: string; cursorEntry: number | null; lagEntries: number | null; entriesProcessed: number; fetchErrors: number; lastError: string | null }>;
  logList: { source: string; active: number };
  pendingBatch: number;
};

async function stats(mon: CertStreamMonitor): Promise<Stats> {
  return (await (await mon.fetch(new Request("https://do/stats"))).json()) as Stats;
}

type Pending = { domain: string; key: string; serialNumber: string; issuer: string; source: string };
function pending(mon: CertStreamMonitor): Pending[] {
  return (mon as unknown as { pendingMatches: Pending[] }).pendingMatches;
}

const env = { DB: undefined, CACHE: fakeKv() } as unknown as Env;

/**
 * Monitored brand "Poltronieri" (poltronieri.it). Under the CT lure gate a
 * real match needs a lure word (`poltronieri-login.top`); the real fixture
 * cert `poltronieri.net` has none, so tiles-pipeline tests pin the fixture
 * key as a match with `fixtureHit` (the matcher rules are tested in
 * test/ct-brand-matcher.test.ts).
 */
const BRAND_ROWS = [{ id: "b1", name: "Poltronieri", canonical_domain: "poltronieri.it" }];
function withBrand(mon: CertStreamMonitor, fixtureHit = true): CertStreamMonitor {
  const mm = new CtBrandMatcher(BRAND_ROWS, []);
  if (fixtureHit) {
    const real = mm.match.bind(mm);
    mm.match = (c) => (c.key === "poltronieri.net" ? { brandId: "b1", keyword: "poltronieri" } : real(c));
  }
  (mon as unknown as { matcher: CtBrandMatcher }).matcher = mm;
  return mon;
}

afterEach(() => vi.unstubAllGlobals());

describe("CertStreamMonitor — static-ct-api tailing", () => {
  it("data-only log: no backfill, names probe → 404, then data tiles parsed, matched and deduped", async () => {
    const routes: Routes = { sizes: { [DATA_LOG]: CT_TILE_WIDTH * 10 + 5 }, namesSupported: new Set(), calls: [] };
    stubFetch(routes, logList([DATA_LOG]));
    const { ctx } = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(ctx, env));

    await mon.pollOnce();
    let s = await stats(mon);
    expect(s.logList).toMatchObject({ source: "live", active: 1 });
    expect(s.logs[0]).toMatchObject({ cursorEntry: CT_TILE_WIDTH * 10, entriesProcessed: 0 });
    expect(s.healthy).toBe(false);
    expect(s.status).toBe("stale");
    expect(s.stats.connected).toBe(false);
    expect(routes.calls.some((u) => u.includes("/tile/"))).toBe(false);

    routes.sizes[DATA_LOG] = CT_TILE_WIDTH * 12 + 3;
    await mon.pollOnce(); // names probe for tile 10 → 404 → data-only
    s = await stats(mon);
    expect(s.logs[0]).toMatchObject({ tiles: "data", cursorEntry: CT_TILE_WIDTH * 10 });

    await mon.pollOnce(); // tiles 10 + 11 as data tiles
    s = await stats(mon);
    expect(s.logs[0]).toMatchObject({ tiles: "data", cursorEntry: CT_TILE_WIDTH * 12, lagEntries: 3, entriesProcessed: 512 });
    expect(s.stats.tilesFetched).toBe(2);
    expect(s.stats.certsProcessed).toBe(512);
    // 4 distinct SAN sets in the fixture, each repeated → everything else is a duplicate.
    expect(s.stats.duplicates).toBe(512 - 4);
    // The Poltronieri brand hit is queued; the Amazon MQ precert scores ≥ 70 but is
    // neither a brand nor IdP-family → counted + sampled, never queued.
    expect(s.stats.certsMatched).toBe(1);
    expect((s.stats as unknown as { scoreOnlyMatches: number }).scoreOnlyMatches).toBe(1);
    expect((s as unknown as { scoreOnlySample: Array<{ domain: string; score: number }> }).scoreOnlySample).toEqual([
      { domain: "44cobhsmhyx60d7culrpwdb7et.mq-gamma.ap-southeast-6.amazonaws.com", score: 70 },
    ]);
    expect(s.healthy).toBe(true);
    expect(s.status).toBe("running");
    expect(s.stats.connected).toBe(true);

    const [m] = pending(mon);
    expect(pending(mon)).toHaveLength(1);
    expect(m).toMatchObject({
      domain: "poltronieri.net",
      key: "poltronieri.net",
      brandId: "b1",
      serialNumber: "0B7CE1B97D66A3E9",
      issuer: "GoDaddy.com",
      source: `Log ${DATA_LOG}`,
    });
  });

  it("names log: names tiles processed, matches enriched from the data tile", async () => {
    const routes: Routes = { sizes: { [NAMES_LOG]: CT_TILE_WIDTH * 4 }, namesSupported: new Set([NAMES_LOG]), calls: [] };
    stubFetch(routes, logList([NAMES_LOG]));
    const { ctx } = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(ctx, env));
    await mon.pollOnce();
    routes.sizes[NAMES_LOG] = CT_TILE_WIDTH * 5;
    await mon.pollOnce();
    const s = await stats(mon);
    expect(s.logs[0]).toMatchObject({ tiles: "names", cursorEntry: CT_TILE_WIDTH * 5, entriesProcessed: 256 });
    expect(s.stats.certsMatched).toBe(1);
    expect(s.stats.unenrichedMatches).toBe(0);
    expect(routes.calls.filter((u) => u.includes("/tile/data/"))).toEqual([`${NAMES_LOG}tile/data/004`]);
    expect(pending(mon)[0]).toMatchObject({
      domain: "poltronieri.net",
      serialNumber: "0B7CE1B97D66A3E9",
      issuer: "GoDaddy.com",
    });
  });

  it("a failing data tile keeps the cursor, counts the error and backs off after repeats", async () => {
    const routes: Routes = { sizes: { [DATA_LOG]: CT_TILE_WIDTH * 2 }, namesSupported: new Set(), failData: new Set([DATA_LOG]), calls: [] };
    stubFetch(routes, logList([DATA_LOG]));
    const { ctx, store } = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(ctx, env));
    await mon.pollOnce();
    routes.sizes[DATA_LOG] = CT_TILE_WIDTH * 3;
    await mon.pollOnce(); // probe → 404 → data-only
    await mon.pollOnce(); // 503
    const s = await stats(mon);
    expect(s.logs[0]).toMatchObject({ cursorEntry: CT_TILE_WIDTH * 2, fetchErrors: 1, lastError: "data tile 2: HTTP 503" });
    expect(s.healthy).toBe(false);
    expect(s.reason).toContain("no CT tiles processed yet");
    expect(s.reason).toContain("1/1 logs failing");
    // Cursors persist in DO storage (survive eviction).
    const persisted = store.get("ct:state") as { logs: Record<string, { cursor: number }> };
    expect(persisted.logs[DATA_LOG]!.cursor).toBe(2);
  });

  it("falls back to the stored list, then the hardcoded list, when the log list fetch fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 500 })));
    const { ctx } = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(ctx, env));
    await mon.pollOnce(Date.parse("2026-12-01T12:00:00Z"));
    const s = await stats(mon);
    expect(s.logList.source).toBe("fallback");
    expect(s.logList.active).toBeGreaterThan(10);
    expect(s.healthy).toBe(false);
  });

  it("/stop halts the alarm chain; /start resumes it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 500 })));
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, { ...env, DB: { prepare: () => { throw new Error("no db"); } } } as unknown as Env);
    await mon.fetch(new Request("https://do/stop"));
    expect(fc.alarm).toBeNull();
    expect((await stats(mon)).status).toBe("stopped");
    await mon.fetch(new Request("https://do/start"));
    expect(fc.alarm).not.toBeNull();
    expect((await stats(mon)).status).toBe("stale");
  });
});

describe("CertStreamMonitor write gate (score-only hits are not written)", () => {
  const rec = (names: string[]) => ({ names, serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });

  it("IdP-family pattern hit (no brand) is queued; plain score-only hit is counted + sampled only", () => {
    const mon = new CertStreamMonitor(fakeCtx().ctx, env);
    expect(mon.handleCert(rec(["okta-secure-login-verify.top"]))).not.toBeNull();
    expect(mon.handleCert(rec(["secure-login-verify-account.top"]))).toBeNull();
    expect(pending(mon).map((p) => p.domain)).toEqual(["okta-secure-login-verify.top"]);
    const st = (mon as unknown as { stats: { certsMatched: number; scoreOnlyMatches: number } }).stats;
    expect(st).toMatchObject({ certsMatched: 1, scoreOnlyMatches: 1 });
  });

  it("a later SAN that brand-matches (with a lure word) still qualifies the cert", () => {
    const mon = withBrand(new CertStreamMonitor(fakeCtx().ctx, env), false);
    const m = mon.handleCert(rec(["secure-login-verify-account.top", "poltronieri-login.example"]));
    expect(m?.domain).toBe("poltronieri-login.example");
  });

  it("lure gate: a brand name without a lure word is not a match", () => {
    const mon = withBrand(new CertStreamMonitor(fakeCtx().ctx, env), false);
    expect(mon.handleCert(rec(["poltronieri-shop.example"]))).toBeNull();
    expect(mon.handleCert(rec(["poltronieri.net"]))).toBeNull();
  });

  it("CT IdP tightening: vendor tenants and lure-less IdP-ish names are rejected; a lure tenant on pages.dev is accepted", () => {
    const mon = new CertStreamMonitor(fakeCtx().ctx, env);
    expect(mon.handleCert(rec(["openam-iga12.forgeblocks.com"]))).toBeNull();
    expect(mon.handleCert(rec(["eracommons.com"]))).toBeNull();
    expect(mon.handleCert(rec(["acme.okta.com"]))).toBeNull();
    expect(mon.handleCert(rec(["microsoftonline-login-verify.pages.dev"]))?.key).toBe("microsoftonline-login-verify.pages.dev");
  });

  it("the score-only sample is a rolling window of the last 20", () => {
    const mon = new CertStreamMonitor(fakeCtx().ctx, env);
    for (let i = 0; i < 25; i++) mon.handleCert(rec([`secure-login-verify-account${i}.top`]));
    const sample = (mon as unknown as { scoreOnlySample: Array<{ domain: string }> }).scoreOnlySample;
    expect(sample).toHaveLength(20);
    expect(sample[0]!.domain).toBe("secure-login-verify-account5.top");
    expect(pending(mon)).toHaveLength(0);
  });
});

describe.skipIf(!hasSqlite())("CertStreamMonitor alarm — truthful feed_status", () => {
  it("writes degraded + reason until tiles are processed, then healthy, and flushes matches to threats", async () => {
    const raw = openDerivedDb(["threats", "feed_status"]);
    raw.prepare(`INSERT INTO feed_status (feed_name, health_status) VALUES ('certstream', 'healthy')`).run();
    const db = d1FromSqlite(raw);
    const kv = fakeKv();
    // Warm brand sets so the alarm's hourly reload issues no brand reads.
    const testEnv = { DB: db, CACHE: kv } as unknown as Env;
    await seedValue(testEnv, CERTSTREAM_BRAND_SETS_CACHE_KEY, { brands: BRAND_ROWS, ownDomains: [] }, 3600);

    const routes: Routes = { sizes: { [DATA_LOG]: CT_TILE_WIDTH * 10 }, namesSupported: new Set(), calls: [] };
    stubFetch(routes, logList([DATA_LOG]));
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, testEnv);

    await mon.alarm(); // loads the brand sets (KV) for the hour
    withBrand(mon);
    let row = raw.prepare(`SELECT health_status, last_error, last_successful_pull FROM feed_status WHERE feed_name = 'certstream'`).get() as
      { health_status: string; last_error: string | null; last_successful_pull: string | null };
    expect(row.health_status).toBe("degraded");
    expect(row.last_error).toContain("no CT tiles processed yet");
    expect(row.last_successful_pull).toBeNull();
    expect(fc.alarm).not.toBeNull();

    routes.sizes[DATA_LOG] = CT_TILE_WIDTH * 11;
    await mon.alarm(); // names probe → 404
    await mon.alarm(); // data tile 10 → match → flush
    row = raw.prepare(`SELECT health_status, last_error, last_successful_pull FROM feed_status WHERE feed_name = 'certstream'`).get() as typeof row;
    expect(row.health_status).toBe("healthy");
    expect(row.last_error).toBeNull();
    expect(row.last_successful_pull).not.toBeNull();

    const threats = raw.prepare(`SELECT id, malicious_domain, malicious_url, target_brand_id, threat_type, source_feed, ssl_cert_serial, ssl_cert_issuer FROM threats`).all() as
      Array<{ id: string; malicious_domain: string; malicious_url: string; target_brand_id: string; threat_type: string; source_feed: string; ssl_cert_serial: string; ssl_cert_issuer: string }>;
    expect(threats).toHaveLength(1);
    expect(threats[0]).toMatchObject({
      malicious_domain: "poltronieri.net",
      malicious_url: "https://poltronieri.net",
      target_brand_id: "b1",
      source_feed: "certstream",
      ssl_cert_serial: "0B7CE1B97D66A3E9",
      ssl_cert_issuer: "GoDaddy.com",
      threat_type: "typosquatting",
    });
    expect(threats[0]!.id).toMatch(/^thr-certstream-[0-9a-f]{16}$/);

    // A later certificate for the same domain is a no-op row, counted as alreadyKnown.
    // (clear the dedupe window, which would otherwise suppress the key)
    (mon as unknown as { seenCurrent: Set<string> }).seenCurrent.clear();
    mon.handleCert({
      names: ["shop.poltronieri.net", "other.example"],
      serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x",
    });
    await (mon as unknown as { flushMatches(): Promise<void> }).flushMatches();
    expect((raw.prepare(`SELECT COUNT(*) AS n FROM threats`).get() as { n: number }).n).toBe(1);
    const s = await stats(mon) as unknown as { stats: { certsWritten: number; alreadyKnown: number } };
    expect(s.stats).toMatchObject({ certsWritten: 1, alreadyKnown: 1 });
  });

  it("a failing threat write keeps matches for retry and reports unhealthy with the reason", async () => {
    const raw = openDerivedDb(["feed_status"]); // no threats table → every INSERT fails
    const kv = fakeKv();
    const mon = withBrand(new CertStreamMonitor(fakeCtx().ctx, { DB: d1FromSqlite(raw), CACHE: kv } as unknown as Env));
    mon.handleCert({ names: ["poltronieri-login.top"], serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });
    await (mon as unknown as { flushMatches(): Promise<void> }).flushMatches();
    expect(pending(mon)).toHaveLength(1);
    // Pretend tiles were processed just now so only the write failure is unhealthy.
    (mon as unknown as { state: { logs: object; lastProcessedAt: number; stopped: boolean } }).state =
      { logs: {}, lastProcessedAt: Date.now(), stopped: false };
    const s = await stats(mon);
    expect(s.healthy).toBe(false);
    expect(s.reason).toContain("threat writes failing");
  });
});

describe.skipIf(!hasSqlite())("CertStreamMonitor page-capture cap", () => {
  const rec = (names: string[]) => ({ names, serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });
  const flush = (mon: CertStreamMonitor) => (mon as unknown as { flushMatches(): Promise<void> }).flushMatches();
  const capStats = (mon: CertStreamMonitor) =>
    (mon as unknown as { stats: { capturesQueued: number; capturesCapped: number; certsWritten: number } }).stats;

  const tiers = (over: Partial<Record<"idp" | "tenant" | "lure" | "other", number>>) => ({ idp: 0, tenant: 0, lure: 0, other: 0, ...over });

  it("caps IdP-family capture enqueues at the IdP quota (250/UTC day); threat writes continue past the cap", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    const today = new Date().toISOString().slice(0, 10);
    fc.store.set("ct:captures", { day: today, count: CT_TIER_QUOTAS.idp - 1, tiers: tiers({ idp: CT_TIER_QUOTAS.idp - 1 }) });
    const mon = new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);

    mon.handleCert(rec(["okta-secure-login-verify.top"]));
    mon.handleCert(rec(["microsoftonline-login-verify.pages.dev"]));
    await flush(mon);
    expect(capStats(mon)).toMatchObject({ certsWritten: 2, capturesQueued: 1, capturesCapped: 1 });
    expect(fc.store.get("ct:captures")).toEqual({ day: today, count: CT_TIER_QUOTAS.idp, tiers: tiers({ idp: CT_TIER_QUOTAS.idp }) });

    mon.handleCert(rec(["okta-account-verify.top"]));
    await flush(mon);
    expect(capStats(mon)).toMatchObject({ certsWritten: 3, capturesQueued: 1, capturesCapped: 2 });
  });

  it("per-tier quotas are independent: a spent IdP quota does not stop a lure-tier name, and vice versa", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    const today = new Date().toISOString().slice(0, 10);
    fc.store.set("ct:captures", { day: today, count: CT_TIER_QUOTAS.idp, tiers: tiers({ idp: CT_TIER_QUOTAS.idp }) });
    const mon = withBrand(new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env), false);
    mon.handleCert(rec(["poltronieri-login.top"]));
    mon.handleCert(rec(["okta-secure-login-verify.top"]));
    await flush(mon);
    const st = (mon as unknown as { stats: { certsWritten: number; capturesQueued: number; capturesCapped: number;
      capturesQueuedByTier: Record<string, number>; capturesCappedByTier: Record<string, number> } }).stats;
    expect(st).toMatchObject({ certsWritten: 2, capturesQueued: 1, capturesCapped: 1 });
    expect(st.capturesQueuedByTier).toEqual(tiers({ lure: 1 }));
    expect(st.capturesCappedByTier).toEqual(tiers({ idp: 1 }));
    expect(fc.store.get("ct:captures")).toEqual({ day: today, count: CT_TIER_QUOTAS.idp + 1, tiers: tiers({ idp: CT_TIER_QUOTAS.idp, lure: 1 }) });
    // /stats exposes today's per-tier spend and quotas.
    const body = await (await mon.fetch(new Request("https://do/stats"))).json() as { captureBudget: { used: Record<string, number>; quotas: Record<string, number> } };
    expect(body.captureBudget).toMatchObject({ used: tiers({ idp: CT_TIER_QUOTAS.idp, lure: 1 }), quotas: { idp: 250, tenant: 100, lure: 40, other: 10 } });
  });

  it("a bare <account>.workers.dev apex (wildcard cert) is written but never offered to page capture or charged to a tier", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);
    mon.handleCert(rec(["*.microsoftonline-login-verify.workers.dev", "microsoftonline-login-verify.workers.dev"]));
    mon.handleCert(rec(["app.okta-secure-login-verify.workers.dev"]));
    await flush(mon);
    const st = (mon as unknown as { stats: { certsWritten: number; capturesQueued: number; capturesCapped: number; capturesSkippedUncapturable: number } }).stats;
    expect(st).toMatchObject({ certsWritten: 2, capturesQueued: 1, capturesCapped: 0, capturesSkippedUncapturable: 1 });
    expect((fc.store.get("ct:captures") as { count: number }).count).toBe(1);
    const urls = (raw.prepare("SELECT malicious_url FROM threats ORDER BY malicious_url").all() as Array<{ malicious_url: string }>).map((r) => r.malicious_url);
    expect(urls).toEqual(["https://app.okta-secure-login-verify.workers.dev", "https://microsoftonline-login-verify.workers.dev"]);
    const body = await (await mon.fetch(new Request("https://do/stats"))).json() as { stats: { capturesSkippedUncapturable: number } };
    expect(body.stats.capturesSkippedUncapturable).toBe(1);
  });

  it("a legacy {day, count} record counts as IdP spend", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    const today = new Date().toISOString().slice(0, 10);
    fc.store.set("ct:captures", { day: today, count: 150 });
    const mon = new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);
    mon.handleCert(rec(["okta-secure-login-verify.top"]));
    await flush(mon);
    expect(fc.store.get("ct:captures")).toEqual({ day: today, count: 151, tiers: tiers({ idp: 151 }) });
  });

  it("a non-IdP brand typosquat is captured within its tier's paced allowance", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env), false);
    mon.handleCert(rec(["poltronieri-login.top"]));
    await flush(mon);
    const st = (mon as unknown as { stats: { capturesQueued: number; capturesQueuedByTier: Record<string, number> } }).stats;
    expect(st.capturesQueued).toBe(1);
    expect(st.capturesQueuedByTier).toEqual({ idp: 0, tenant: 0, lure: 1, other: 0 });
  });

  it("a new UTC day resets the budget", async () => {
    const raw = openDerivedDb(["threats"]);
    const fc = fakeCtx();
    fc.store.set("ct:captures", { day: "2000-01-01", count: CT_CAPTURES_PER_DAY });
    const mon = new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);
    mon.handleCert(rec(["okta-secure-login-verify.top"]));
    await flush(mon);
    expect(capStats(mon)).toMatchObject({ capturesQueued: 1, capturesCapped: 0 });
  });
});

describe.skipIf(!hasSqlite())("CertStreamMonitor — a failing tile body never takes down the cycle", () => {
  it("other logs' matches are flushed, cursors saved, the bad log is recorded and backs off", async () => {
    const raw = openDerivedDb(["threats", "feed_status"]);
    raw.prepare(`INSERT INTO feed_status (feed_name, health_status) VALUES ('certstream', 'healthy')`).run();
    const kv = fakeKv();
    const testEnv = { DB: d1FromSqlite(raw), CACHE: kv } as unknown as Env;
    await seedValue(testEnv, CERTSTREAM_BRAND_SETS_CACHE_KEY, { brands: BRAND_ROWS, ownDomains: [] }, 3600);
    const routes: Routes = {
      sizes: { [DATA_LOG]: CT_TILE_WIDTH * 10, [BAD_LOG]: CT_TILE_WIDTH * 10 },
      namesSupported: new Set(), bodyErrorData: new Set([BAD_LOG]), calls: [],
    };
    stubFetch(routes, logList([DATA_LOG, BAD_LOG]));
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, testEnv);
    await mon.alarm(); // cursors initialised, brand sets loaded
    withBrand(mon);
    routes.sizes[DATA_LOG] = CT_TILE_WIDTH * 11;
    routes.sizes[BAD_LOG] = CT_TILE_WIDTH * 11;
    await mon.alarm(); // names probes → 404 → data-only
    for (let i = 0; i < 3; i++) await mon.alarm(); // good log processes; bad log's body read fails ×3

    const threats = raw.prepare(`SELECT malicious_domain FROM threats`).all() as Array<{ malicious_domain: string }>;
    expect(threats.map((t) => t.malicious_domain)).toEqual(["poltronieri.net"]);
    const persisted = fc.store.get("ct:state") as { logs: Record<string, { cursor: number; consecutiveErrors: number; backoffUntil: number; lastError: string }> };
    expect(persisted.logs[DATA_LOG]!.cursor).toBe(11);
    expect(persisted.logs[BAD_LOG]!.cursor).toBe(10);
    expect(persisted.logs[BAD_LOG]!.consecutiveErrors).toBe(3);
    expect(persisted.logs[BAD_LOG]!.backoffUntil).toBeGreaterThan(Date.now());
    expect(persisted.logs[BAD_LOG]!.lastError).toContain("body read aborted");
    expect(fc.alarm).not.toBeNull();
  });

  it("a poll that throws marks the monitor unhealthy (last alarm error) while still flushing", async () => {
    const raw = openDerivedDb(["threats", "feed_status"]);
    raw.prepare(`INSERT INTO feed_status (feed_name, health_status) VALUES ('certstream', 'healthy')`).run();
    const fc = fakeCtx();
    const mon = withBrand(new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env));
    (mon as unknown as { lastBrandReload: number }).lastBrandReload = Date.now();
    (mon as unknown as { state: object }).state = { logs: {}, lastProcessedAt: Date.now(), stopped: false };
    mon.handleCert({ names: ["poltronieri-login.top"], serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });
    mon.pollOnce = async () => { throw new Error("storage exploded"); };
    await mon.alarm();
    const s = await stats(mon);
    expect(s.healthy).toBe(false);
    expect(s.reason).toContain("storage exploded");
    expect((raw.prepare(`SELECT COUNT(*) AS n FROM threats`).get() as { n: number }).n).toBe(1);
    const row = raw.prepare(`SELECT health_status, last_error FROM feed_status`).get() as { health_status: string; last_error: string };
    expect(row.health_status).toBe("degraded");
  });

  it("health requires a loaded brand set; /stop writes feed_status 'stopped' and the alarm doesn't re-arm", async () => {
    const raw = openDerivedDb(["feed_status"]);
    raw.prepare(`INSERT INTO feed_status (feed_name, health_status) VALUES ('certstream', 'healthy')`).run();
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);
    (mon as unknown as { state: object }).state = { logs: {}, lastProcessedAt: Date.now(), stopped: false };
    let s = await stats(mon);
    expect(s.healthy).toBe(false);
    expect(s.reason).toBe("brand set not loaded");

    await mon.fetch(new Request("https://do/stop"));
    let row = raw.prepare(`SELECT health_status, last_error FROM feed_status`).get() as { health_status: string; last_error: string };
    expect(row).toEqual({ health_status: "degraded", last_error: "stopped via /stop" });
    await fc.ctx.storage.setAlarm(1); // a stale alarm fires anyway
    await mon.alarm();
    expect(fc.alarm).toBe(1); // not re-armed by the stopped alarm (setAlarm not called again)
    s = await stats(mon);
    expect(s.status).toBe("stopped");
    row = raw.prepare(`SELECT health_status, last_error FROM feed_status`).get() as typeof row;
    expect(row.last_error).toBe("stopped via /stop");
  });

  it("surfaces a missing feed_status row instead of creating one", async () => {
    const raw = openDerivedDb(["feed_status"]);
    const mon = new CertStreamMonitor(fakeCtx().ctx, { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env);
    await mon.fetch(new Request("https://do/stop"));
    const s = (await stats(mon)) as unknown as { feedStatusWriteMissing: boolean };
    expect(s.feedStatusWriteMissing).toBe(true);
    expect((raw.prepare(`SELECT COUNT(*) AS n FROM feed_status`).get() as { n: number }).n).toBe(0);
  });

  it("all of a cert's keys are marked seen on the first match (no double insert from another copy)", () => {
    const mon = withBrand(new CertStreamMonitor(fakeCtx().ctx, env), false);
    const rec = (names: string[]) => ({ names, serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });
    expect(mon.handleCert(rec(["poltronieri-login.top", "poltronieri-verify.top"]))?.key).toBe("poltronieri-login.top");
    // The same cert from another log, SANs in another order: nothing new.
    expect(mon.handleCert(rec(["poltronieri-verify.top", "poltronieri-login.top"]))).toBeNull();
    expect(pending(mon)).toHaveLength(1);
  });

  it("flush uses ON CONFLICT(id) DO NOTHING (constraint violations throw), dedupes by id, and bumps the brand counter", async () => {
    const raw = openDerivedDb(["threats", "brands"]);
    raw.prepare(`INSERT INTO brands (id, name, canonical_domain, threat_count) VALUES ('b1', 'Poltronieri', 'poltronieri.it', 5)`).run();
    const log: StatementLogEntry[] = [];
    const mon = withBrand(new CertStreamMonitor(fakeCtx().ctx, { DB: d1FromSqlite(raw, { log }), CACHE: fakeKv() } as unknown as Env), false);
    const rec = (names: string[]) => ({ names, serialHex: "01", issuer: "X", notBefore: 0, notAfter: 0, source: "x" });
    mon.handleCert(rec(["poltronieri-login.top"]));
    await (mon as unknown as { flushMatches(): Promise<void> }).flushMatches();
    const insert = log.find((l) => /INSERT INTO threats/.test(l.sql));
    expect(insert?.sql).toContain("ON CONFLICT(id) DO NOTHING");
    expect(insert?.sql).not.toContain("OR IGNORE");
    expect((raw.prepare(`SELECT threat_count FROM brands WHERE id = 'b1'`).get() as { threat_count: number }).threat_count).toBe(6);
    // Same key again (window cleared): no new row, no second bump.
    (mon as unknown as { seenCurrent: Set<string> }).seenCurrent.clear();
    mon.handleCert(rec(["www.poltronieri-login.top"]));
    await (mon as unknown as { flushMatches(): Promise<void> }).flushMatches();
    expect((raw.prepare(`SELECT COUNT(*) AS n FROM threats`).get() as { n: number }).n).toBe(1);
    expect((raw.prepare(`SELECT threat_count FROM brands WHERE id = 'b1'`).get() as { threat_count: number }).threat_count).toBe(6);
  });

  it("schedules the next alarm from the cycle start (≈ 30 s cycle), never sooner than 5 s from now", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 500 })));
    const fc = fakeCtx();
    const mon = new CertStreamMonitor(fc.ctx, env);
    const before = Date.now();
    await mon.alarm();
    const s = (await stats(mon)) as unknown as { stats: { lastAlarmAt: number; lastAlarmMs: number } };
    expect(fc.alarm).toBe(Math.max(s.stats.lastAlarmAt + 30_000, fc.alarm!));
    expect(fc.alarm!).toBeLessThanOrEqual(before + 30_000 + s.stats.lastAlarmMs + 5_000);
    expect(fc.alarm!).toBeGreaterThanOrEqual(s.stats.lastAlarmAt + 30_000);
  });
});
