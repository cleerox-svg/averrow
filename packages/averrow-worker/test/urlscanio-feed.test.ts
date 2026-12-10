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
  URLSCAN_CAP_GAP_MINUTES, parseUrlscanResult, pickThreatType, buildSearchUrl, dropBrandOwnedHosts,
  sanitizeSubmittedUrl, brandOwnedMatch, shouldSkipAsBrandOwned, keepParamName, redactPathSegment,
  BRAND_LOOKUP_RETRIES, isOffRoot,
} from "../src/feeds/urlscanio";
import type { OfficialDomainRow } from "../src/lib/safeDomains";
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

interface OfficialRow {
  domain: string; brand_id: string; brand_name: string | null; source: string; trusted: number; brand_claimed?: number;
}

function makeEnv(extra: Record<string, unknown> = {}, official: { rows?: OfficialRow[]; fail?: boolean | string } = {}) {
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
        if (official.fail) throw new Error(typeof official.fail === "string" ? official.fail : "no such table: brand_safe_domains");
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

/** Set a result's task.time (the cap-gap check reads it). */
function at<T extends { task: Record<string, unknown> }>(r: T, ms: number): T {
  return { ...r, task: { ...r.task, time: new Date(ms).toISOString() } };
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

  it("follows search_after while pages are full, up to the page cap; warns when the newest 500 span < 70 min", async () => {
    const urls: string[] = [];
    let n = 0;
    const now = Date.now();
    globalThis.fetch = vi.fn(async (u: string) => {
      urls.push(u);
      const start = n * URLSCAN_PAGE_SIZE;
      n++;
      // One result per 5 s: the oldest of 500 is ~42 min old → real loss.
      return page(Array.from({ length: URLSCAN_PAGE_SIZE }, (_, i) => at(result(start + i), now - (start + i) * 5_000)));
    }) as unknown as typeof fetch;
    const h = makeEnv();
    const r = await urlscanio.ingest(CTX(h.env));
    expect(urls).toHaveLength(URLSCAN_MAX_PAGES);
    expect(new URL(urls[0]!).searchParams.get("search_after")).toBeNull();
    const last = result(URLSCAN_PAGE_SIZE - 1);
    expect(new URL(urls[1]!).searchParams.get("search_after")).toBe(last.sort.join(","));
    expect(r.itemsNew).toBe(URLSCAN_PAGE_SIZE * URLSCAN_MAX_PAGES);
    expect(r.warning).toMatch(/page cap hit \(5 full pages of 100\) and the oldest read result is under 70 min old/);
  });

  it("a hit cap whose oldest result is older than the gap threshold is expected and does not warn", async () => {
    let n = 0;
    const now = Date.now();
    globalThis.fetch = vi.fn(async () => {
      const start = n * URLSCAN_PAGE_SIZE;
      n++;
      // One result per 10 s: the oldest of 500 is ~83 min old.
      return page(Array.from({ length: URLSCAN_PAGE_SIZE }, (_, i) => at(result(start + i), now - (start + i) * 10_000)));
    }) as unknown as typeof fetch;
    const r = await urlscanio.ingest(CTX(makeEnv().env));
    expect(r.itemsNew).toBe(URLSCAN_PAGE_SIZE * URLSCAN_MAX_PAGES);
    expect(URLSCAN_CAP_GAP_MINUTES).toBe(70);
    expect(r.warning).toBeUndefined();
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

  it("skips owned hosts (trusted or claimed) and keeps unclaimed untrusted brands and user content", async () => {
    const sub = (i: number, url: string) => result(i, ["phishing"], { task: { url, uuid: `u${i}` }, page: {} });
    globalThis.fetch = vi.fn(async () => page([
      sub(1, "https://www.microsoft.com/en-us"),            // trusted canonical, exact (www.)
      sub(2, "https://login.microsoft.com/x"),              // trusted canonical, subdomain
      sub(3, "https://acme.com/login"),                     // public_assess brand CLAIMED by an org: exact
      sub(4, "https://portal.acme.com/login"),              // ... and a subdomain
      sub(5, "https://x.acme-safe.test/"),                  // manual (trusted) *. safe-domain row
      sub(6, "https://assessed.test/login"),                // public_assess brand, unclaimed
      sub(7, "https://icloudflnd.info/verify"),             // NULL-source analyst brand, unclaimed
      sub(8, "https://cloudfare.com/"),                     // Tranco typosquat brand, unclaimed
      sub(9, "https://sites.google.com/view/acme-login"),   // user content under google.com
      sub(10, "https://www.dropbox.com/s/abc/acme.html"),   // path-hosted apex, non-root path
      sub(11, "https://www.dropbox.com/"),                  // path-hosted apex ROOT → the vendor's
      sub(12, "https://acme.myshopify.com/login"),          // shared hosting, EXACT manual safe domain
      sub(13, "https://other.myshopify.com/login"),         // shared hosting, another tenant
      sub(14, "https://shop-example14.test/"),              // nobody's
    ])) as unknown as typeof fetch;
    const canon = (domain: string, trusted: number, brand_claimed = 0): OfficialRow =>
      ({ domain, brand_id: `b_${domain}`, brand_name: domain, source: "canonical_domain", trusted, brand_claimed });
    const safe = (domain: string, trusted: number): OfficialRow =>
      ({ domain, brand_id: `b_${domain}`, brand_name: domain, source: "safe_domain", trusted, brand_claimed: 0 });
    const h = makeEnv({}, { rows: [
      canon("microsoft.com", 1),
      canon("acme.com", 0, 1),
      safe("*.acme-safe.test", 1),
      canon("assessed.test", 0),
      canon("icloudflnd.info", 0),
      canon("cloudfare.com", 0),
      canon("google.com", 1),
      canon("dropbox.com", 1),
      safe("acme.myshopify.com", 1),
      canon("myshopify.com", 1),
    ] });
    const r = await urlscanio.ingest(CTX(h.env));
    expect(h.inserted.map((a) => a[COL_URL]).sort()).toEqual([
      "https://assessed.test/login",
      "https://cloudfare.com/",
      "https://icloudflnd.info/verify",
      "https://other.myshopify.com/login",
      "https://shop-example14.test/",
      "https://sites.google.com/view/acme-login",
      "https://www.dropbox.com/s/abc/acme.html",
    ]);
    expect(r.warning).toMatch(/7 submission\(s\) of a brand's own domain skipped/);
  });

  it("brandOwnedMatch / shouldSkipAsBrandOwned rules", () => {
    const row = (domain: string, o: Partial<OfficialDomainRow> = {}): OfficialDomainRow =>
      ({ domain, brand_id: "b", brand_name: null, source: "canonical_domain", trusted: 0, brand_claimed: 0, ...o });
    // Wildcard: strict subdomains only.
    expect(brandOwnedMatch("a.acme.test", [row("*.acme.test", { trusted: 1 })])).toEqual({ domain: "acme.test", exact: false });
    expect(brandOwnedMatch("acme.test", [row("*.acme.test", { trusted: 1 })])).toBeNull();
    // Neither trusted nor claimed → never owned (whatever the source).
    expect(brandOwnedMatch("evil.test", [row("evil.test")])).toBeNull();
    expect(brandOwnedMatch("evil.test", [row("evil.test", { brand_claimed: 1 })])?.exact).toBe(true);
    // Path-hosted apexes: root skipped, content kept, including under a subdomain.
    const dbx = [row("dropbox.com", { trusted: 1 }), row("typeform.com", { trusted: 1 })];
    expect(shouldSkipAsBrandOwned("dropbox.com", "https://dropbox.com/", dbx)).toBe(true);
    expect(shouldSkipAsBrandOwned("dropbox.com", "https://dropbox.com/s/abc", dbx)).toBe(false);
    expect(shouldSkipAsBrandOwned("acme.typeform.com", "https://acme.typeform.com/to/x", dbx)).toBe(false);
    expect(shouldSkipAsBrandOwned("acme.typeform.com", "https://acme.typeform.com/", dbx)).toBe(true);
    // Vendor apex on shared hosting: exact match still skipped.
    const okta = [row("okta.com", { trusted: 1 })];
    expect(shouldSkipAsBrandOwned("www.okta.com", "https://www.okta.com/login", okta)).toBe(true);
    expect(shouldSkipAsBrandOwned("acme.okta.com", "https://acme.okta.com/login", okta)).toBe(false);
  });

  it("path-hosted shared hosts that are trusted canonicals: user content off the root is kept, the root is skipped", () => {
    const row = (domain: string, o: Partial<OfficialDomainRow> = {}): OfficialDomainRow =>
      ({ domain, brand_id: `b_${domain}`, brand_name: null, source: "canonical_domain", trusted: 1, brand_claimed: 0, ...o });
    const rows = [row("drive.google.com"), row("onedrive.live.com"), row("1drv.ms"), row("forms.gle")];
    const keep = [
      ["drive.google.com", "https://drive.google.com/file/d/1AbC/view"],
      ["forms.gle", "https://forms.gle/AbCd1234"],
      ["1drv.ms", "https://1drv.ms/u/s!AbCdEf"],
      ["onedrive.live.com", "https://onedrive.live.com/?cid="],  // query-only counts as off-root
    ] as const;
    for (const [h, u] of keep) expect(shouldSkipAsBrandOwned(h, u, rows), u).toBe(false);
    expect(shouldSkipAsBrandOwned("drive.google.com", "https://drive.google.com/", rows)).toBe(true);
    expect(shouldSkipAsBrandOwned("onedrive.live.com", "https://onedrive.live.com", rows)).toBe(true);
    expect(isOffRoot("https://onedrive.live.com/?cid=")).toBe(true);
    expect(isOffRoot("https://onedrive.live.com/")).toBe(false);
    expect(isOffRoot("https://onedrive.live.com/#x")).toBe(false);
  });

  it("end to end: the four prod-shaped user-content URLs survive sanitizing and the guard", async () => {
    const sub = (i: number, url: string) => result(i, ["phishing"], { task: { url, uuid: `u${i}` }, page: {} });
    globalThis.fetch = vi.fn(async () => page([
      sub(1, "https://drive.google.com/file/d/1AbCdEfGh/view?usp=sharing"),
      sub(2, "https://forms.gle/AbCd1234"),
      sub(3, "https://1drv.ms/u/s!AbCdEf"),
      sub(4, "https://onedrive.live.com/?cid=ABC123&id=XYZ"),
      sub(5, "https://drive.google.com/"),
    ])) as unknown as typeof fetch;
    const canon = (domain: string): OfficialRow =>
      ({ domain, brand_id: `b_${domain}`, brand_name: domain, source: "canonical_domain", trusted: 1, brand_claimed: 0 });
    const h = makeEnv({}, { rows: ["drive.google.com", "onedrive.live.com", "1drv.ms", "forms.gle"].map(canon) });
    const r = await urlscanio.ingest(CTX(h.env));
    expect(h.inserted.map((a) => a[COL_DOMAIN]).sort()).toEqual(["1drv.ms", "drive.google.com", "forms.gle", "onedrive.live.com"]);
    expect(h.inserted.map((a) => a[COL_URL])).not.toContain("https://drive.google.com/");
    expect(r.warning).toMatch(/1 submission\(s\) of a brand's own domain skipped/);
  });

  it("the brand-domain lookup FAILS CLOSED: the pull fails and nothing is inserted", async () => {
    globalThis.fetch = vi.fn(async () => page([
      result(1, ["phishing"], { task: { url: "https://www.microsoft.com/", uuid: "a" }, page: { domain: "www.microsoft.com" } }),
    ])) as unknown as typeof fetch;
    const h = makeEnv({}, { fail: true });
    await expect(urlscanio.ingest(CTX(h.env))).rejects.toThrow(/brand-domain lookup failed — pull aborted, nothing inserted/);
    expect(h.inserted).toHaveLength(0);
  });

  it("retries a transient (overloaded) lookup BRAND_LOOKUP_RETRIES times with the overload backoff, then throws", async () => {
    let calls = 0;
    const db = {
      prepare: () => ({ bind: () => ({ all: async () => { calls++; throw new Error("D1 DB is overloaded. Too many requests queued."); } }) }),
    };
    const sleeps: number[] = [];
    const rows = [{ id: "t", source_feed: "urlscanio", threat_type: "phishing" as const, malicious_url: "https://a.test/", malicious_domain: "a.test" }];
    await expect(dropBrandOwnedHosts(db as unknown as D1Database, rows, { sleep: async (ms) => { sleeps.push(ms); } }))
      .rejects.toThrow(/pull aborted/);
    expect(calls).toBe(BRAND_LOOKUP_RETRIES + 1);
    expect(sleeps).toHaveLength(BRAND_LOOKUP_RETRIES);
    expect(sleeps[0]).toBeGreaterThanOrEqual(3_000);
    // A transient error that clears is not a failure.
    let n = 0;
    const flaky = {
      prepare: () => ({ bind: () => ({ all: async () => {
        if (n++ === 0) throw new Error("D1 DB is overloaded. Too many requests queued.");
        return { results: [] };
      } }) }),
    };
    expect((await dropBrandOwnedHosts(flaky as unknown as D1Database, rows, { sleep: async () => {} })).kept).toHaveLength(1);
  });

  it("sanitizes the submitted URL: no userinfo / fragment; safe param names only; e-mail and token path segments redacted", () => {
    expect(sanitizeSubmittedUrl("https://user:pa55@Evil-Login.test./a/b?email=victim@x.test&t=abc&flag#frag")).toEqual({
      url: "https://evil-login.test/a/b?email=&t=&flag=", host: "evil-login.test",
    });
    expect(sanitizeSubmittedUrl("javascript:alert(1)")).toBeNull();
    // Param names: identifier-shaped only; token-looking or odd names dropped entirely.
    expect(keepParamName("utm_source")).toBe(true);
    expect(keepParamName("aGVsbG8gd29ybGQ2MDQ")).toBe(false);
    expect(keepParamName("victim@corp.test")).toBe(false);
    expect(keepParamName("1abc")).toBe(false);
    expect(keepParamName("a".repeat(34))).toBe(false);
    expect(sanitizeSubmittedUrl("https://e.test/x?aGVsbG8gd29ybGQ2MDQ=1&victim%40corp.test=&id=7")!.url).toBe("https://e.test/x?id=");
    // Path segments.
    expect(redactPathSegment("victim@corp.test")).toBe("[redacted]");
    expect(redactPathSegment("victim%40corp.test")).toBe("[redacted]");
    expect(redactPathSegment("eyJhbGciOiJIUzI1NiJ9xYz12")).toBe("[redacted]");
    expect(redactPathSegment("0123456789abcdef0123456789abcdef")).toBe("[redacted]");
    expect(redactPathSegment("my-long-article-title-here-2024")).toBe("my-long-article-title-here-2024");
    expect(redactPathSegment("login")).toBe("login");
    expect(sanitizeSubmittedUrl("https://evil.test/u/victim@corp.test/eyJhbGciOiJIUzI1NiJ9xYz12/login")!.url)
      .toBe("https://evil.test/u/[redacted]/[redacted]/login");
    const row = parseUrlscanResult(result(1, ["phishing"], {
      task: { url: "https://bob:secret@evil-login.test./x?email=victim%40corp.test#step2", uuid: "01a25df6-d369-75fe-8ffa-000000000001" },
      page: { domain: "evil-login.test", ip: "198.51.100.7" },
    }))!;
    expect(row.malicious_url).toBe("https://evil-login.test/x?email=");
    expect(row.malicious_domain).toBe("evil-login.test");
    expect(row.ip_address).toBe("198.51.100.7");
    expect(JSON.stringify(row)).not.toMatch(/victim|secret|bob|step2/);
  });

  it("dropBrandOwnedHosts binds ≤ 99 parameters per statement on a full pull", async () => {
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
    const out = await dropBrandOwnedHosts(db as unknown as D1Database, rows);
    expect(out.kept).toHaveLength(500);
    expect(Math.max(...binds)).toBeLessThanOrEqual(99);
  });
});
