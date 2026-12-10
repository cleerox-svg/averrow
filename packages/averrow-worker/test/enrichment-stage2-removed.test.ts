// runEnrichmentPipeline Stage 2 (GeoIP + ASN + hosting provider) was removed
// 2026-12-10: Cartographer (dedicated `9 * * * *` cron, Phases 0 / 0.5 / 1)
// owns geo / ASN / provider enrichment, and Stage 2's unindexed
// `(country_code IS NULL OR asn IS NULL OR hosting_provider_id IS NULL OR
// lat IS NULL) ORDER BY CASE …` SELECT scanned the whole threats table 6×/day.
//
// Pins: the pipeline issues no geo-candidate SELECT, makes no GeoIP HTTP
// call, never writes threats.lat / hosting_provider_id, and keeps the
// EnrichmentResult shape (geoEnriched / providersUpserted = 0).

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runEnrichmentPipeline } from "../src/lib/enrichment";
import { resetTelemetryRouteCache } from "../src/lib/db-route";
import type { Env } from "../src/types";

function makeEnv() {
  const sqls: string[] = [];
  const kv = new Map<string, string>();
  const stmt = (sql: string) => {
    const s = {
      bind: (..._a: unknown[]) => s,
      async run() { sqls.push(sql); return { success: true, meta: { changes: 0 } }; },
      async all() { sqls.push(sql); return { results: [] }; },
      async first() { sqls.push(sql); return { n: 0 }; },
      async raw() { sqls.push(sql); return []; },
    };
    return s;
  };
  const db = {
    prepare: (sql: string) => stmt(sql),
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out: unknown[] = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  const env = {
    DB: db,
    CACHE: {
      async get(k: string) { return kv.get(k) ?? null; },
      async put(k: string, v: string) { kv.set(k, v); },
      async delete(k: string) { kv.delete(k); },
      async list() { return { keys: [], list_complete: true }; },
    },
    IPINFO_TOKEN: "tok",
  } as unknown as Env;
  return { env, sqls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runEnrichmentPipeline — Stage 2 removed (geo is Cartographer's)", () => {
  it("issues no geo-candidate SELECT, no GeoIP fetch, no geo/provider threat UPDATE", async () => {
    resetTelemetryRouteCache();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env, sqls } = makeEnv();

    const result = await runEnrichmentPipeline(env);

    expect(result.geoEnriched).toBe(0);
    expect(result.providersUpserted).toBe(0);
    expect(Object.keys(result).sort()).toEqual([
      "brandActiveCountsUpdated", "brandsMatched", "corroborationBoosted", "dnsResolved",
      "domainRanksChecked", "geoEnriched", "providerCountsUpdated", "providersUpserted", "whoisEnriched",
    ]);
    // The only remaining mention of the geo predicate is the cached
    // diagnostic COUNT; no row-returning geo-candidate SELECT.
    const geoSelects = sqls.filter((s) => /hosting_provider_id IS NULL OR lat IS NULL/.test(s) && !/COUNT\(\*\)/i.test(s));
    expect(geoSelects).toEqual([]);
    expect(sqls.some((s) => /UPDATE threats SET[\s\S]*hosting_provider_id\s*=/.test(s))).toBe(false);
    expect(sqls.some((s) => /UPDATE threats SET[\s\S]*\blat\s*=/.test(s))).toBe(false);
    const hosts = (fetchMock.mock.calls as unknown as Array<[string]>).map((c) => new URL(String(c[0])).host);
    expect(hosts.filter((h) => /ipinfo\.io|ip-api\.com/.test(h))).toEqual([]);
  });

  it("enrichment.ts no longer imports the geo lookup / provider upsert helpers", () => {
    const src = readFileSync(resolve(__dirname, "..", "src", "lib", "enrichment.ts"), "utf8");
    expect(src).not.toMatch(/\bbatchGeoLookup\b\s*\(/);
    expect(src).not.toMatch(/\bupsertHostingProvider\b\s*\(/);
    expect(src).not.toMatch(/import \{[^}]*\bbatchGeoLookup\b/);
  });
});
