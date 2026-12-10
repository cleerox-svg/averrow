/**
 * urlscan.io feed (feeds/urlscanio.ts) — restored 2026-12-10 with a
 * verdict-free query. Pins: the query never touches a plan-restricted
 * `verdicts.*` field; a 403 on the search fails the pull with a plan-
 * restriction error (breaker backs off, never a silent success); rows land at
 * the conservative no-verdict severity / confidence; search_after paging.
 *
 * Fixture shape mirrors a live anonymous search result (2026-12-10);
 * domains are placeholders.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  urlscanio, URLSCAN_QUERY, URLSCAN_PAGE_SIZE, URLSCAN_MAX_PAGES, URLSCAN_CONFIDENCE,
  parseUrlscanResult, pickThreatType, buildSearchUrl, dropTrustedOfficialDomains,
} from "../src/feeds/urlscanio";
import { feedModules } from "../src/feeds";
import type { Env } from "../src/types";

// Bound-arg offsets into the threats INSERT (buildThreatInsertStmt, feedRunner.ts).
const COL_ID = 0;
const COL_SOURCE = 1;
const COL_TYPE = 2;
const COL_URL = 3;
const COL_DOMAIN = 4;
const COL_IP = 7;
const COL_ASN = 8;
const COL_CONFIDENCE = 12;
const COL_SEVERITY = 15;

interface OfficialRow { domain: string; brand_id: string; brand_name: string | null; source: string; trusted: number }

function makeEnv(extra: Record<string, unknown> = {}, official: { rows?: OfficialRow[]; fail?: boolean } = {}) {
  const inserted: unknown[][] = [];
  const existing = new Set<string>();
  const sqls: string[] = [];
  const stmt = (sql: string, args: unknown[] = []) => ({
    __sql: sql, __args: args,
    bind: (...a: unknown[]) => stmt(sql, a),
    async run() { sqls.push(sql); return { meta: { changes: 0 } }; },
    async all() {
      sqls.push(sql);
      if (/FROM brand_safe_domains/.test(sql)) {
        if (official.fail) throw new Error("D1 overloaded");
        // Return the configured rows whose key was bound (the real query's IN lists).
        return { results: (official.rows ?? []).filter((r) => args.includes(r.domain)) };
      }
      return { results: [] };
    },
    async first() { sqls.push(sql); return null; },
  });
  const env = {
    CACHE: { async get() { return null; }, async put() { /* noop */ } },
    DB: {
      prepare: (sql: string) => stmt(sql),
      async batch(stmts: Array<{ __sql: string; __args: unknown[] }>) {
        return stmts.map((s) => {
          if (!/INSERT\s+OR\s+IGNORE\s+INTO\s+threats/i.test(s.__sql)) return { meta: { changes: 0 } };
          const id = s.__args[COL_ID] as string;
          if (existing.has(id)) return { meta: { changes: 0 } };
          existing.add(id);
          inserted.push(s.__args);
          return { meta: { changes: 1 } };
        });
      },
    },
    ...extra,
  } as unknown as Env;
  return { env, inserted, sqls };
}

const CTX = (env: Env) => ({ env, feedName: "urlscanio", feedUrl: "https://urlscan.io/api/v1/search/" });

function result(i: number, tags: string[] = ["phishing"], extra: Record<string, unknown> = {}) {
  const uuid = `01a25df6-d369-75fe-8ffa-${String(i).padStart(12, "0")}`;
  return {
    task: {
      visibility: "public", method: "api", domain: `shop-example${i}.test`,
      time: "2026-12-10T03:19:53.080Z", uuid, url: `https://shop-example${i}.test/`, tags,
    },
    page: {
      ip: "172.67.149.88", url: `https://shop-example${i}.test/`, domain: `shop-example${i}.test`,
      asn: "AS13335", asnname: "CLOUDFLARENET - Cloudflare, Inc., US", status: "200",
    },
    _id: uuid,
    sort: [1796872793080 - i, uuid],
    result: `https://urlscan.io/api/v1/result/${uuid}/`,
    screenshot: `https://urlscan.io/screenshots/${uuid}.png`,
    ...extra,
  };
}

function page(results: unknown[]): Response {
  return new Response(JSON.stringify({ results, total: 861, took: 12, has_more: false }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("urlscanio feed", () => {
  it("is registered as an ingest feed module", () => {
    expect(feedModules["urlscanio"]).toBe(urlscanio);
  });

  it("the search query uses no verdicts.* field (plan-restricted → HTTP 403)", () => {
    expect(URLSCAN_QUERY).not.toMatch(/verdicts?\./i);
    expect(URLSCAN_QUERY).toMatch(/task\.tags:/);
    expect(URLSCAN_QUERY).toMatch(/date:>now-3h/);
    const url = new URL(buildSearchUrl("https://urlscan.io/api/v1/search/", null));
    expect(url.searchParams.get("q")).toBe(URLSCAN_QUERY);
    expect(url.searchParams.get("q")).not.toContain("verdicts");
    expect(url.searchParams.get("size")).toBe(String(URLSCAN_PAGE_SIZE));
  });

  it("every request the module sends carries the verdict-free query", async () => {
    const fetchMock = vi.fn(async () => page([result(1)]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await urlscanio.ingest(CTX(makeEnv().env));
    for (const call of fetchMock.mock.calls as unknown as Array<[string]>) {
      expect(decodeURIComponent(String(call[0]))).not.toContain("verdicts");
    }
  });

  it("a 403 on the search fails the pull with a plan-restriction error and inserts nothing", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      message: "'verdicts.urlscan.score' is not a documented search field or is not available on your plan.",
      status: 403,
    }), { status: 403 })) as unknown as typeof fetch;
    const h = makeEnv();
    await expect(urlscanio.ingest(CTX(h.env))).rejects.toThrow(/HTTP 403 .*plan restriction.*not available on your plan/);
    expect(h.inserted).toHaveLength(0);
  });

  it.each([
    ["HTTP 429", () => new Response("slow down", { status: 429 }), /HTTP 429/],
    ["non-JSON", () => new Response("<html>"), /not JSON/],
    ["no results array", () => new Response(JSON.stringify({ message: "x" })), /no results array/],
  ])("%s on the first page fails the pull", async (_l, make, msg) => {
    globalThis.fetch = vi.fn(async () => (make as () => Response)()) as unknown as typeof fetch;
    await expect(urlscanio.ingest(CTX(makeEnv().env))).rejects.toThrow(msg);
  });

  it("maps results at the conservative no-verdict severity / confidence", async () => {
    globalThis.fetch = vi.fn(async () => page([
      result(1, ["@ecarlesi", "threat", "phishing"]),
      result(2, ["aitm", "malicious"]),
      result(3, ["malicious", "malware"]),
      result(4, ["malicious"], { task: { url: "ftp://bad.test/x", uuid: "x" }, page: {} }), // not http(s)
    ])) as unknown as typeof fetch;
    const h = makeEnv();
    const r = await urlscanio.ingest(CTX(h.env));
    expect(r).toMatchObject({ itemsFetched: 3, itemsNew: 3, itemsDuplicate: 0, itemsError: 0 });
    expect(r.warning).toMatch(/1 result\(s\) without a usable URL/);
    const byUrl = new Map(h.inserted.map((a) => [a[COL_URL], a]));
    const one = byUrl.get("https://shop-example1.test/")!;
    expect(one[COL_SOURCE]).toBe("urlscanio");
    expect(one[COL_TYPE]).toBe("phishing");
    expect(one[COL_DOMAIN]).toBe("shop-example1.test");
    expect(one[COL_IP]).toBe("172.67.149.88");
    expect(one[COL_ASN]).toBe("AS13335");
    expect(one[COL_SEVERITY]).toBe("medium");
    expect(one[COL_CONFIDENCE]).toBe(URLSCAN_CONFIDENCE);
    expect(URLSCAN_CONFIDENCE).toBeLessThanOrEqual(60);
    expect(String(one[COL_ID])).toMatch(/^thr-urlscanio-[0-9a-f]{16}$/);
    expect(byUrl.get("https://shop-example2.test/")![COL_TYPE]).toBe("credential_harvesting");
    expect(byUrl.get("https://shop-example3.test/")![COL_TYPE]).toBe("malware_distribution");
  });

  it("a repeated window is all duplicates; an empty window is an empty success", async () => {
    globalThis.fetch = vi.fn(async () => page([result(1), result(2)])) as unknown as typeof fetch;
    const h = makeEnv();
    await urlscanio.ingest(CTX(h.env));
    expect(await urlscanio.ingest(CTX(h.env))).toMatchObject({ itemsNew: 0, itemsDuplicate: 2 });
    globalThis.fetch = vi.fn(async () => page([])) as unknown as typeof fetch;
    expect(await urlscanio.ingest(CTX(h.env))).toEqual({ itemsFetched: 0, itemsNew: 0, itemsDuplicate: 0, itemsError: 0 });
  });

  it("follows search_after while pages are full, up to the page cap", async () => {
    const urls: string[] = [];
    let n = 0;
    globalThis.fetch = vi.fn(async (u: string) => {
      urls.push(u);
      const start = n * URLSCAN_PAGE_SIZE;
      n++;
      return page(Array.from({ length: URLSCAN_PAGE_SIZE }, (_, i) => result(start + i)));
    }) as unknown as typeof fetch;
    const h = makeEnv();
    const r = await urlscanio.ingest(CTX(h.env));
    expect(urls).toHaveLength(URLSCAN_MAX_PAGES);
    expect(new URL(urls[0]!).searchParams.get("search_after")).toBeNull();
    const last = result(URLSCAN_PAGE_SIZE - 1);
    expect(new URL(urls[1]!).searchParams.get("search_after")).toBe(last.sort.join(","));
    expect(r.itemsNew).toBe(URLSCAN_PAGE_SIZE * URLSCAN_MAX_PAGES);
    expect(r.warning).toMatch(/page cap hit \(5 full pages of 100\)/);
  });

  it("a short last page is not a cap hit", async () => {
    globalThis.fetch = vi.fn(async () => page([result(1)])) as unknown as typeof fetch;
    const r = await urlscanio.ingest(CTX(makeEnv().env));
    expect(r.warning).toBeUndefined();
  });

  it("a later page failing keeps the rows already collected and warns", async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n++;
      if (n === 1) return page(Array.from({ length: URLSCAN_PAGE_SIZE }, (_, i) => result(i)));
      return new Response("gone", { status: 503 });
    }) as unknown as typeof fetch;
    const r = await urlscanio.ingest(CTX(makeEnv().env));
    expect(r.itemsNew).toBe(URLSCAN_PAGE_SIZE);
    expect(r.warning).toMatch(/stopped at page 2: urlscan\.io HTTP 503/);
  });

  it("sends URLSCAN_API_KEY as API-Key when set", async () => {
    const fetchMock = vi.fn(async (_u: string, _init?: RequestInit) => page([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await urlscanio.ingest(CTX(makeEnv({ URLSCAN_API_KEY: "k-test" }).env));
    const init = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(init.headers["API-Key"]).toBe("k-test");
  });

  it("parseUrlscanResult / pickThreatType edge cases", () => {
    expect(parseUrlscanResult(null)).toBeNull();
    expect(parseUrlscanResult({ task: { url: "https://nodot/" }, page: { domain: "nodot" } })).toBeNull();
    const row = parseUrlscanResult(result(9, ["phishing"], { _id: "not-a-uuid", task: { url: "https://a.test/" } }))!;
    expect(JSON.parse(row.ioc_value as string)).toEqual({
      url: "https://a.test/", urlscan_id: null, screenshot: null, landing_domain: "shop-example9.test",
    });
    expect(pickThreatType(undefined)).toBe("phishing");
    expect(pickThreatType(["brand-abuse", "malicious"])).toBe("impersonation");
    expect(pickThreatType(["brand-abuse", "phishing"])).toBe("phishing");
  });

  it("a redirect to another domain: domain from task.url, page geo dropped, landing kept only as context", () => {
    const row = parseUrlscanResult(result(1, ["phishing"], {
      task: { url: "https://evil-login.test/x", uuid: "01a25df6-d369-75fe-8ffa-000000000001" },
      page: { url: "https://www.microsoft.com/", domain: "www.microsoft.com", ip: "20.70.246.20", asn: "AS8075", country: "US" },
    }))!;
    expect(row.malicious_url).toBe("https://evil-login.test/x");
    expect(row.malicious_domain).toBe("evil-login.test");
    expect(row.ip_address).toBeNull();
    expect(row.asn).toBeNull();
    expect(row.country_code).toBeNull();
    expect(JSON.parse(row.ioc_value as string).landing_domain).toBe("www.microsoft.com");
    // Nothing from page.* lands in a threat column.
    expect(JSON.stringify({ ...row, ioc_value: null })).not.toContain("microsoft");
  });

  it("same host modulo case / leading www. keeps page geo", () => {
    const row = parseUrlscanResult(result(1, ["phishing"], {
      task: { url: "https://Shop-Example1.test/a", uuid: "x" },
      page: { domain: "WWW.shop-example1.test", ip: "198.51.100.7", asn: "64500", country: "de" },
    }))!;
    expect(row.malicious_domain).toBe("shop-example1.test");
    expect(row).toMatchObject({ ip_address: "198.51.100.7", asn: "AS64500", country_code: "DE" });
    expect(JSON.parse(row.ioc_value as string).landing_domain).toBeNull();
  });

  it("no task.url → skipped (page.url is never used as the threat URL)", () => {
    expect(parseUrlscanResult({ task: {}, page: { url: "https://x.test/", domain: "x.test" } })).toBeNull();
  });

  it("a submission of a trusted official domain is skipped; untrusted possible-owner matches are kept", async () => {
    globalThis.fetch = vi.fn(async () => page([
      result(1, ["phishing"], { task: { url: "https://www.microsoft.com/en-us", uuid: "a" }, page: { domain: "www.microsoft.com" } }),
      result(2, ["phishing"], { task: { url: "https://login.microsoft.com/x", uuid: "b" }, page: { domain: "login.microsoft.com" } }),
      result(3, ["phishing"], { task: { url: "https://shop-example3.test/", uuid: "c" }, page: { domain: "shop-example3.test" } }),
      result(4, ["phishing"], { task: { url: "https://maybe-owner.com/", uuid: "d" }, page: { domain: "maybe-owner.com" } }),
    ])) as unknown as typeof fetch;
    const h = makeEnv({}, { rows: [
      { domain: "microsoft.com", brand_id: "b_ms", brand_name: "Microsoft", source: "canonical_domain", trusted: 1 },
      { domain: "maybe-owner.com", brand_id: "b_x", brand_name: "X", source: "canonical_domain", trusted: 0 },
    ] });
    const r = await urlscanio.ingest(CTX(h.env));
    const urls = h.inserted.map((a) => a[COL_URL]);
    expect(urls.sort()).toEqual(["https://maybe-owner.com/", "https://shop-example3.test/"]);
    expect(r.itemsNew).toBe(2);
    expect(r.warning).toMatch(/2 submission\(s\) of a trusted official domain skipped/);
    // Indexed lookup, bound parameters ≤ 99 per statement.
    expect(h.sqls.filter((q) => /FROM brand_safe_domains/.test(q)).length).toBeGreaterThanOrEqual(1);
  });

  it("the official-domain lookup fails open (nothing skipped) with a warning", async () => {
    globalThis.fetch = vi.fn(async () => page([
      result(1, ["phishing"], { task: { url: "https://www.microsoft.com/", uuid: "a" }, page: { domain: "www.microsoft.com" } }),
    ])) as unknown as typeof fetch;
    const h = makeEnv({}, { fail: true });
    const r = await urlscanio.ingest(CTX(h.env));
    expect(r.itemsNew).toBe(1);
    expect(r.warning).toMatch(/official-domain lookup failed, nothing skipped/);
  });

  it("dropTrustedOfficialDomains binds ≤ 99 parameters per statement on a full pull", async () => {
    const binds: number[] = [];
    const db = {
      prepare: (_sql: string) => ({
        bind: (...a: unknown[]) => { binds.push(a.length); return { all: async () => ({ results: [] }) }; },
      }),
    };
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: `t${i}`, source_feed: "urlscanio", threat_type: "phishing" as const,
      malicious_url: `https://a${i}.b${i}.example${i}.test/`, malicious_domain: `a${i}.b${i}.example${i}.test`,
    }));
    const out = await dropTrustedOfficialDomains(db as unknown as D1Database, rows);
    expect(out.kept).toHaveLength(500);
    expect(Math.max(...binds)).toBeLessThanOrEqual(99);
  });
});
