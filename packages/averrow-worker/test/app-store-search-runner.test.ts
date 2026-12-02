/**
 * scripts/app-store-search.mjs — the GitHub Actions runner that does the
 * iTunes search the Worker can't. Pins its pacing, 429 retry, wall-time
 * budget, chunking, OIDC refresh, exit-code policy, and that what it sends
 * passes the Worker's own validator (caps mirrored).
 */
import { describe, it, expect, vi } from "vitest";
// @ts-expect-error — plain .mjs script without type declarations
import * as runner from "../../../scripts/app-store-search.mjs";
import { ITUNES_RAW_STRING_CAPS, ITUNES_RAW_MAX_GENRES, ITUNES_RAW_GENRE_MAX_CHARS } from "../src/feeds/itunes";
import { parseAppStoreIngestBody, APPSTORE_INGEST_MAX_APPS_PER_BRAND } from "../src/handlers/appStoreSearchIngest";
import { APPSTORE_DUE_MAX_LIMIT, APPSTORE_INGEST_MAX_BRANDS } from "../src/scanners/app-store-monitor";
import { MAX_APPSTORE_SEARCH_TERMS } from "../src/lib/app-store-search-terms";

type R = Record<string, unknown>;
const r = runner as unknown as {
  buildSearchUrl(t: string): string;
  projectApp(a: unknown): R | null;
  searchBrand(t: string, o: R): Promise<R>;
  runSearches(due: R[], o: R): Promise<{ searched: number; brands_searched: number; stopped_early: boolean; search_budget_hit: boolean; rate_limited: boolean; unreported: number }>;
  termsOf(entry: R): string[];
  MAX_TERMS_PER_BRAND: number;
  chunkResults(rs: R[], o?: R): R[][];
  makeTokenProvider(o: R): () => Promise<string>;
  main(o: R): Promise<number>;
  describeRefusal(res: Response, read: { body: unknown; raw: string }): string;
  STRING_CAPS: Record<string, number>;
  MAX_GENRES: number;
  GENRE_MAX_CHARS: number;
  MAX_APPS_PER_BRAND: number;
  MAX_BRANDS_PER_POST: number;
  RATE_LIMIT_WAIT_MS: number;
  SEARCH_PACING_MS: number;
  DEFAULT_DUE_LIMIT: number;
  MAX_DUE_LIMIT: number;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Virtual clock: sleep advances it. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, sleep: vi.fn(async (ms: number) => { t += ms; }), advance: (ms: number) => { t += ms; } };
}

describe("runner ↔ Worker contract", () => {
  it("caps mirror the Worker's", () => {
    expect(r.STRING_CAPS).toEqual(ITUNES_RAW_STRING_CAPS);
    expect(r.MAX_GENRES).toBe(ITUNES_RAW_MAX_GENRES);
    expect(r.GENRE_MAX_CHARS).toBe(ITUNES_RAW_GENRE_MAX_CHARS);
    expect(r.MAX_APPS_PER_BRAND).toBe(APPSTORE_INGEST_MAX_APPS_PER_BRAND);
    expect(r.MAX_BRANDS_PER_POST).toBeLessThanOrEqual(APPSTORE_INGEST_MAX_BRANDS);
    expect(r.MAX_DUE_LIMIT).toBe(APPSTORE_DUE_MAX_LIMIT);
    expect(r.DEFAULT_DUE_LIMIT).toBe(250);
    expect(r.MAX_TERMS_PER_BRAND).toBe(MAX_APPSTORE_SEARCH_TERMS);
  });

  it("posts the multi-term shape the Worker validates and merges", () => {
    const parsed = parseAppStoreIngestBody({
      run_id: "1.1",
      results: [{
        brand_id: "b",
        searches: [
          { term: "Compound crypto", status: "ok", apps: [{ trackId: 1, trackName: "A" }, { trackId: 2, trackName: "B" }] },
          { term: "compound", status: "ok", apps: [{ trackId: 2, trackName: "B" }, { trackId: 3, trackName: "C" }] },
        ],
      }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [res] = parsed.value.results;
    expect(res!.terms).toEqual(["Compound crypto", "compound"]);
    expect(res!.search.status === "ok" && res!.search.apps.map((a) => a.app_id)).toEqual(["1", "2", "3"]);
    // One term failing and one answering is a scan; both failing is a failed search.
    const mixed = parseAppStoreIngestBody({ run_id: "1.1", results: [{ brand_id: "b", searches: [
      { term: "x", status: "failed", http_status: 500, error: "boom" }, { term: "y", status: "ok", apps: [] },
    ] }] });
    expect(mixed.ok && mixed.value.results[0]!.search.status).toBe("ok");
    const failed = parseAppStoreIngestBody({ run_id: "1.1", results: [{ brand_id: "b", searches: [
      { term: "x", status: "failed", http_status: 500, error: "boom" }, { term: "y", status: "failed", error: "net" },
    ] }] });
    expect(failed.ok && failed.value.results[0]!.search).toEqual({ status: "failed", error: "boom", http_status: 500 });
    for (const bad of [
      { brand_id: "b", searches: [] },
      { brand_id: "b", searches: [{ term: "a", status: "ok", apps: [] }, { term: "b", status: "ok", apps: [] }, { term: "c", status: "ok", apps: [] }] },
      { brand_id: "b", searches: [{ term: "a", status: "ok", apps: [] }, { term: "a", status: "ok", apps: [] }] },
      { brand_id: "b", term: "a", searches: [{ term: "a", status: "ok", apps: [] }] },
    ]) expect(parseAppStoreIngestBody({ run_id: "1.1", results: [bad] }).ok, JSON.stringify(bad)).toBe(false);
  });

  it("reads `terms`, or the single `term` of an older Worker", () => {
    expect(r.termsOf({ brand_id: "b", term: "A" })).toEqual(["A"]);
    expect(r.termsOf({ brand_id: "b", term: "A", terms: ["A", "B", "A", "C"] })).toEqual(["A", "B"]);
    expect(r.termsOf({ brand_id: "b", terms: [7, ""] })).toEqual([]);
  });

  it("search URL uses the Worker's former parameters", () => {
    const u = new URL(r.buildSearchUrl("Acme & Co"));
    expect(u.origin + u.pathname).toBe("https://itunes.apple.com/search");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      term: "Acme & Co", media: "software", entity: "software,iPadSoftware", country: "US", limit: "50",
    });
  });

  it("projected oversize / mistyped raw apps pass the Worker validator", () => {
    const hostile = {
      trackId: 5, trackName: "n".repeat(900), description: "d".repeat(5000), sellerUrl: "u".repeat(5000),
      genres: Array.from({ length: 40 }, () => "g".repeat(300)).concat([7 as unknown as string]),
      price: "free", userRatingCount: -1, artistId: 1.5, extra: { deep: true },
    };
    const projected = r.projectApp(hostile)!;
    const parsed = parseAppStoreIngestBody({
      run_id: "1.1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [projected] }],
    });
    expect(parsed.ok).toBe(true);
    expect(projected).not.toHaveProperty("price");
    expect(projected).not.toHaveProperty("extra");
    expect(r.projectApp(null)).toBeNull();
  });
});

describe("searchBrand", () => {
  it("429 waits 60s and retries once, then records failed with the status", async () => {
    const c = clock();
    const fetchImpl = vi.fn(async () => new Response("Rate limit exceeded", { status: 429, statusText: "Too Many Requests" }));
    const res = await r.searchBrand("Acme", { fetchImpl, sleep: c.sleep });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(c.sleep).toHaveBeenCalledWith(r.RATE_LIMIT_WAIT_MS);
    expect(res).toEqual({ status: "failed", http_status: 429, error: "iTunes search failed: 429 Too Many Requests — Rate limit exceeded" });
  });

  it("429 then ok → ok", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => (++n === 1 ? new Response("", { status: 429 }) : json({ results: [{ trackId: 1, trackName: "A" }] })));
    const res = await r.searchBrand("Acme", { fetchImpl, sleep: clock().sleep });
    expect(res).toEqual({ status: "ok", apps: [{ trackId: 1, trackName: "A" }] });
  });

  it("other failures are not retried; network errors carry no http_status", async () => {
    const f403 = vi.fn(async () => new Response("no", { status: 403, statusText: "Forbidden" }));
    expect(await r.searchBrand("Acme", { fetchImpl: f403, sleep: clock().sleep })).toMatchObject({ status: "failed", http_status: 403 });
    expect(f403).toHaveBeenCalledTimes(1);
    const fnet = vi.fn(async () => { throw new TypeError("fetch failed"); });
    expect(await r.searchBrand("Acme", { fetchImpl: fnet, sleep: clock().sleep })).toEqual({ status: "failed", error: "fetch failed" });
  });

  it("caps apps at 60 per brand", async () => {
    const results = Array.from({ length: 80 }, (_, i) => ({ trackId: i + 1, trackName: `A${i}` }));
    const res = await r.searchBrand("Acme", { fetchImpl: async () => json({ results }), sleep: clock().sleep });
    expect((res.apps as unknown[]).length).toBe(60);
  });
});

describe("runSearches", () => {
  it("paces request starts ~3.2s apart and stops at the wall budget", async () => {
    const c = clock();
    const starts: number[] = [];
    const fetchImpl = vi.fn(async () => { starts.push(c.now()); c.advance(200); return json({ results: [] }); });
    const due = Array.from({ length: 10 }, (_, i) => ({ brand_id: `b${i}`, term: `T${i}` }));
    const seen: R[] = [];
    const out = await r.runSearches(due, {
      fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now(), maxWallMs: 10_000,
      onResult: async (x: R) => { seen.push(x); },
    });
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBe(r.SEARCH_PACING_MS);
    expect(out).toEqual({ searched: 4, brands_searched: 4, stopped_early: true, search_budget_hit: false, rate_limited: false, unreported: 0 }); // starts at 0, 3.2, 6.4, 9.6 s
    expect(seen[0]).toEqual({ brand_id: "b0", searches: [{ term: "T0", status: "ok", apps: [] }] });
  });

  it("searches every term of a brand, paced, and caps a run by SEARCHES (never part of a brand)", async () => {
    const c = clock();
    const terms: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => { terms.push(new URL(url).searchParams.get("term")!); c.advance(100); return json({ results: [] }); });
    const due = [
      { brand_id: "b0", term: "A", terms: ["A", "A bank"] },
      { brand_id: "b1", term: "B", terms: ["B"] },
      { brand_id: "b2", term: "C", terms: ["C", "c-label"] },
    ];
    const seen: R[] = [];
    const out = await r.runSearches(due, {
      fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now(), maxSearches: 4, onResult: async (x: R) => { seen.push(x); },
    });
    expect(terms).toEqual(["A", "A bank", "B"]);
    expect(out).toMatchObject({ searched: 3, brands_searched: 2, stopped_early: true, search_budget_hit: true });
    expect(seen.map((x) => (x.searches as R[]).map((s) => s.term))).toEqual([["A", "A bank"], ["B"]]);
  });
});

describe("runSearches rate limiting (L1)", () => {
  const due = (n: number) => Array.from({ length: n }, (_, i) => ({ brand_id: `b${i}`, term: `T${i}` }));

  it("3 consecutive post-retry 429s stop the run; the streak and the rest are not reported", async () => {
    const c = clock();
    const fetchImpl = vi.fn(async (url: string) =>
      new URL(url).searchParams.get("term") === "T0"
        ? json({ results: [] })
        : new Response("", { status: 429, statusText: "Too Many Requests" }));
    const seen: R[] = [];
    const out = await r.runSearches(due(10), {
      fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now(), onResult: async (x: R) => { seen.push(x); },
    });
    expect(out).toEqual({ searched: 4, brands_searched: 4, stopped_early: true, search_budget_hit: false, rate_limited: true, unreported: 3 });
    expect(seen.map((x) => x.brand_id)).toEqual(["b0"]);
  });

  it("a short 429 streak broken by a success is reported", async () => {
    const c = clock();
    const fetchImpl = vi.fn(async (url: string) =>
      ["T1", "T2"].includes(new URL(url).searchParams.get("term")!)
        ? new Response("", { status: 429 })
        : json({ results: [] }));
    const seen: R[] = [];
    const out = await r.runSearches(due(4), {
      fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now(), onResult: async (x: R) => { seen.push(x); },
    });
    expect(out.rate_limited).toBe(false);
    expect(seen.map((x) => `${x.brand_id}:${(x.searches as R[])[0]!.status}`)).toEqual(["b0:ok", "b1:failed", "b2:failed", "b3:ok"]);
  });

  it("a brand counts toward the streak only when EVERY term was rate-limited; partly answered brands are posted", async () => {
    const c = clock();
    // Every brand's second term is rate-limited, its bare name answers.
    const fetchImpl = vi.fn(async (url: string) =>
      new URL(url).searchParams.get("term")!.endsWith(" bank")
        ? new Response("", { status: 429, statusText: "Too Many Requests" })
        : json({ results: [{ trackId: 1, trackName: "A" }] }));
    const twoTerm = Array.from({ length: 5 }, (_, i) => ({ brand_id: `b${i}`, term: `T${i}`, terms: [`T${i}`, `T${i} bank`] }));
    const seen: R[] = [];
    const out = await r.runSearches(twoTerm, {
      fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now(), onResult: async (x: R) => { seen.push(x); },
    });
    expect(out).toMatchObject({ rate_limited: false, unreported: 0, brands_searched: 5 });
    expect(seen).toHaveLength(5);
    expect((seen[0]!.searches as R[]).map((s) => [s.term, s.status, s.http_status ?? null])).toEqual([["T0", "ok", null], ["T0 bank", "failed", 429]]);
    // The posted shape is accepted by the Worker (merged ok, partial failure kept).
    const parsed = parseAppStoreIngestBody({ run_id: "1.1", results: seen });
    expect(parsed.ok && parsed.value.results[0]!.search).toMatchObject({ status: "ok", partial_failure: { http_status: 429 } });

    // Every term rate-limited, three brands in a row: the runner stops and holds those three.
    const allLimited = vi.fn(async () => new Response("", { status: 429 }));
    const held: R[] = [];
    const stop = await r.runSearches(twoTerm, {
      fetchImpl: allLimited, sleep: c.sleep, now: c.now, startedAt: c.now(), onResult: async (x: R) => { held.push(x); },
    });
    expect(stop).toMatchObject({ rate_limited: true, unreported: 3 });
    expect(held).toEqual([]);
  });

  it("pacing counts from the retry request (end of the 60s wait), not the first attempt", async () => {
    const c = clock();
    const starts: Array<[string, number]> = [];
    let n = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      starts.push([new URL(url).searchParams.get("term")!, c.now()]);
      return ++n === 1 ? new Response("", { status: 429 }) : json({ results: [] });
    });
    await r.runSearches(due(2), { fetchImpl, sleep: c.sleep, now: c.now, startedAt: c.now() });
    // T0 at 0, its retry at 60 s, T1 a full pacing interval after the retry.
    expect(starts.map(([, t]) => t - starts[0]![1])).toEqual([0, r.RATE_LIMIT_WAIT_MS, r.RATE_LIMIT_WAIT_MS + r.SEARCH_PACING_MS]);
  });
});

describe("chunkResults", () => {
  it("splits by brand count and by bytes", () => {
    const rs = Array.from({ length: 60 }, (_, i) => ({ brand_id: `b${i}` }));
    expect(r.chunkResults(rs).map((c) => c.length)).toEqual([25, 25, 10]);
    const fat = Array.from({ length: 5 }, (_, i) => ({ brand_id: `b${i}`, pad: "x".repeat(400) }));
    expect(r.chunkResults(fat, { maxBrands: 25, maxBytes: 1000 }).map((c) => c.length)).toEqual([2, 2, 1]);
    expect(r.chunkResults([])).toEqual([]);
  });
});

describe("token provider", () => {
  it("requests the averrow audience and re-mints after 4 minutes", async () => {
    const c = clock();
    let n = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      expect(new URL(url).searchParams.get("audience")).toBe("averrow-app-store-search");
      return json({ value: `tok${++n}` });
    });
    const get = r.makeTokenProvider({
      env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.example/token?x=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "rt" },
      fetchImpl, now: c.now,
    });
    expect(await get()).toBe("tok1");
    c.advance(3 * 60_000);
    expect(await get()).toBe("tok1");
    c.advance(60_000);
    expect(await get()).toBe("tok2");
  });

  it("fails clearly without id-token permission", async () => {
    await expect(r.makeTokenProvider({ env: {}, fetchImpl: vi.fn() })()).rejects.toThrow(/id-token: write/);
  });
});

describe("main", () => {
  const env = {
    AVERROW_BASE_URL: "https://w.example/",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.example/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "rt",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "2",
  };
  function worker(opts: { due: R[]; ingestStatus?: number; itunesStatus?: number }) {
    const posts: R[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://gh.example/")) return json({ value: "oidc" });
      if (url.startsWith("https://itunes.apple.com/")) {
        return opts.itunesStatus ? new Response("", { status: opts.itunesStatus }) : json({ results: [] });
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer oidc");
      if (url === "https://w.example/api/internal/app-store/due?limit=250") return json({ success: true, data: { brands: opts.due } });
      if (url === "https://w.example/api/internal/app-store/ingest") {
        posts.push(JSON.parse(String(init?.body)) as R);
        const s = opts.ingestStatus ?? 200;
        return json(s === 200 ? { success: true, data: { agent_run_id: "r", status: "success" } } : { success: false, error: "nope" }, s);
      }
      throw new Error(`unexpected ${url}`);
    });
    return { fetchImpl, posts };
  }
  const due = (n: number) => Array.from({ length: n }, (_, i) => ({ brand_id: `b${i}`, term: `T${i}` }));
  const quiet = () => {};

  it("searches, posts chunks of 25 with the run id, exits 0", async () => {
    const w = worker({ due: due(30) });
    const c = clock();
    expect(await r.main({ env, fetchImpl: w.fetchImpl, sleep: c.sleep, now: c.now, log: quiet })).toBe(0);
    expect(w.posts.map((p) => (p.results as unknown[]).length)).toEqual([25, 5]);
    expect(w.posts[0]!.run_id).toBe("42.2");
    expect((w.posts[0]!.results as R[])[0]).toEqual({ brand_id: "b0", searches: [{ term: "T0", status: "ok", apps: [] }] });
    // Every post passes the Worker's validator.
    for (const p of w.posts) expect(parseAppStoreIngestBody(p).ok).toBe(true);
  });

  it("the search budget is APP_STORE_DUE_LIMIT searches, whatever the terms per brand", async () => {
    const two = Array.from({ length: 200 }, (_, i) => ({ brand_id: `b${i}`, term: `T${i}`, terms: [`T${i}`, `T${i} bank`] }));
    const w = worker({ due: two });
    const c = clock();
    expect(await r.main({ env, fetchImpl: w.fetchImpl, sleep: c.sleep, now: c.now, log: quiet })).toBe(0);
    const itunes = w.fetchImpl.mock.calls.filter(([u]) => String(u).startsWith("https://itunes.apple.com/"));
    expect(itunes).toHaveLength(250);
    expect(w.posts.flatMap((p) => p.results as R[])).toHaveLength(125);
  });

  it("a bad Apple day still exits 0: brand-level failures posted, a runner-level 429 streak not posted", async () => {
    const w500 = worker({ due: due(2), itunesStatus: 500 });
    let c = clock();
    expect(await r.main({ env, fetchImpl: w500.fetchImpl, sleep: c.sleep, now: c.now, log: quiet })).toBe(0);
    expect((w500.posts[0]!.results as R[]).every((x) => (x.searches as R[]).every((s) => s.status === "failed" && s.http_status === 500))).toBe(true);

    const w429 = worker({ due: due(5), itunesStatus: 429 });
    c = clock();
    expect(await r.main({ env, fetchImpl: w429.fetchImpl, sleep: c.sleep, now: c.now, log: quiet })).toBe(0);
    expect(w429.posts).toEqual([]);
  });

  it("nothing due → an empty heartbeat ingest", async () => {
    const w = worker({ due: [] });
    expect(await r.main({ env, fetchImpl: w.fetchImpl, sleep: clock().sleep, log: quiet })).toBe(0);
    expect(w.posts).toEqual([{ run_id: "42.2", results: [] }]);
  });

  it("the Worker rejecting an ingest → exit 1", async () => {
    const w = worker({ due: due(2), ingestStatus: 422 });
    const c = clock();
    expect(await r.main({ env, fetchImpl: w.fetchImpl, sleep: c.sleep, now: c.now, log: quiet })).toBe(1);
  });

  it("due refused → exit 1", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.startsWith("https://gh.example/") ? json({ value: "oidc" }) : json({ success: false, error: "Forbidden" }, 403));
    expect(await r.main({ env, fetchImpl, sleep: clock().sleep, log: quiet })).toBe(1);
  });

  it("logs the Worker's own error when the Worker refused", async () => {
    const lines: string[] = [];
    const fetchImpl = vi.fn(async (url: string) =>
      url.startsWith("https://gh.example/") ? json({ value: "oidc" }) : json({ success: false, error: "Forbidden: event not allowed" }, 403));
    expect(await r.main({ env, fetchImpl, sleep: clock().sleep, log: (l: string) => lines.push(l) })).toBe(1);
    expect(lines).toEqual(["due request refused: HTTP 403 Forbidden: event not allowed"]);
  });

  it("describes an edge refusal (not a Worker reply) by its headers and body, never the token", async () => {
    const lines: string[] = [];
    const page = "<!DOCTYPE html>\n<html><title>Attention Required! | Cloudflare</title></html>";
    const fetchImpl = vi.fn(async (url: string) =>
      url.startsWith("https://gh.example/")
        ? json({ value: "secret-oidc-token" })
        : new Response(page, { status: 403, headers: { "cf-mitigated": "challenge", "cf-ray": "abc-YYZ", server: "cloudflare", "content-type": "text/html" } }));
    expect(await r.main({ env, fetchImpl, sleep: clock().sleep, log: (l: string) => lines.push(l) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("HTTP 403 not a Worker reply");
    expect(lines[0]).toContain("cf-mitigated=challenge");
    expect(lines[0]).toContain("cf-ray=abc-YYZ");
    expect(lines[0]).toContain("server=cloudflare");
    expect(lines[0]).toContain("Attention Required! | Cloudflare");
    expect(lines[0]).not.toContain("secret-oidc-token");
  });

  it("caps the body snippet and handles an empty body", () => {
    const long = r.describeRefusal(new Response(null, { status: 403 }), { body: null, raw: "x".repeat(1000) });
    expect(long).toBe(`not a Worker reply [no diagnostic headers] body: ${"x".repeat(300)}`);
    expect(r.describeRefusal(new Response(null, { status: 403 }), { body: null, raw: "" })).toContain("body: (empty)");
  });

  it("an edge-refused ingest is reported with its headers too", async () => {
    const lines: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith("https://gh.example/")) return json({ value: "oidc" });
      if (url.startsWith("https://itunes.apple.com/")) return json({ results: [] });
      if (url.includes("/due")) return json({ success: true, data: { brands: due(1) } });
      return new Response("blocked", { status: 403, headers: { "cf-mitigated": "challenge" } });
    });
    const c = clock();
    expect(await r.main({ env, fetchImpl, sleep: c.sleep, now: c.now, log: (l: string) => lines.push(l) })).toBe(1);
    expect(lines).toContain("REJECTED ingest HTTP 403: not a Worker reply [cf-mitigated=challenge content-type=text/plain;charset=UTF-8] body: blocked");
  });
});
