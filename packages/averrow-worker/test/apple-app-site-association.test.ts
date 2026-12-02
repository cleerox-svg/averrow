/**
 * Apple App Site Association lookup (lib/apple-app-site-association.ts):
 * parsing, bundle matching, the SSRF-guarded fetch (https only, no
 * redirects, size cap) and the KV cache.
 */

import { describe, it, expect } from "vitest";
import {
  AASA_MAX_BYTES,
  AASA_TTL_FAIL_S,
  AASA_TTL_OK_S,
  aasaAppIds,
  aasaRedirectTarget,
  aasaUrls,
  lookupAasa,
  matchAasaAppId,
  parseCachedAasa,
  type AasaDeps,
} from "../src/lib/apple-app-site-association";

const DOC = {
  applinks: {
    apps: [],
    details: [
      { appID: "ABCDE12345.com.acme.main", paths: ["*"] },
      { appIDs: ["ABCDE12345.com.acme.pay", 7, null], components: [] },
      "junk",
    ],
  },
  webcredentials: { apps: ["ABCDE12345.com.acme.login"] },
  activitycontinuation: { apps: ["ABCDE12345.com.acme.handoff"] },
  appclips: { apps: ["ABCDE12345.com.acme.clip"] },
};

describe("AASA parsing + matching", () => {
  it("collects appID / appIDs / webcredentials / activitycontinuation entries only", () => {
    expect(aasaAppIds(DOC)).toEqual([
      "ABCDE12345.com.acme.main", "ABCDE12345.com.acme.pay", "ABCDE12345.com.acme.login", "ABCDE12345.com.acme.handoff",
    ]);
    expect(aasaAppIds(null)).toEqual([]);
    expect(aasaAppIds([1, 2])).toEqual([]);
    expect(aasaAppIds({ applinks: { details: "x" } })).toEqual([]);
  });

  it("matches <TEAMID>.<bundle> for any team id, bundle case-insensitively", () => {
    const ids = aasaAppIds(DOC);
    expect(matchAasaAppId(ids, "com.acme.main")).toBe("ABCDE12345.com.acme.main");
    expect(matchAasaAppId(ids, "COM.ACME.PAY")).toBe("ABCDE12345.com.acme.pay");
    expect(matchAasaAppId(ids, "com.acme")).toBeNull();
    expect(matchAasaAppId(ids, "acme.main")).toBeNull();
    // The team id must be an Apple team id: 10 upper-case letters / digits.
    expect(matchAasaAppId(["com.acme.main"], "acme.main")).toBeNull();
    expect(matchAasaAppId(["abcde12345.com.acme.main", "ABCDE1234.com.acme.main", "ABCDE123456.com.acme.main"], "com.acme.main")).toBeNull();
    expect(matchAasaAppId([".com.acme.main"], "com.acme.main")).toBeNull();
    expect(matchAasaAppId(ids, null)).toBeNull();
    expect(matchAasaAppId(ids, "")).toBeNull();
  });

  it("tries only the canonical host: /.well-known, then the root path; refuses a bad canonical", () => {
    expect(aasaUrls("WWW.Acme.com.")).toEqual([
      "https://acme.com/.well-known/apple-app-site-association",
      "https://acme.com/apple-app-site-association",
    ]);
    expect(aasaUrls("localhost")).toEqual([]);
    expect(aasaUrls("acme.com/../x?y")).toEqual(aasaUrls("acme.com"));
    expect(aasaUrls("ac me.com")).toEqual([]);
  });
});

function kv(): { store: Map<string, string>; ttl: Map<string, number>; get: (k: string) => Promise<string | null>; put: (k: string, v: string, o?: { expirationTtl?: number }) => Promise<void> } {
  const store = new Map<string, string>();
  const ttl = new Map<string, number>();
  return {
    store, ttl,
    get: async (k) => store.get(k) ?? null,
    put: async (k, v, o) => { store.set(k, v); ttl.set(k, o?.expirationTtl ?? 0); },
  };
}

function deps(responder: (url: string, init: RequestInit) => Response | Promise<Response>, over: Partial<AasaDeps> = {}) {
  const calls: Array<{ url: string; redirect: unknown }> = [];
  const d: AasaDeps = {
    resolve: async () => ["93.184.216.34"],
    fetchImpl: async (url, init) => { calls.push({ url, redirect: init.redirect }); return responder(url, init); },
    cache: null,
    ...over,
  };
  return { d, calls };
}

describe("lookupAasa", () => {
  it("fetches the first URL that answers 200 JSON, never following redirects; drains a non-200 body", async () => {
    let cancelled = 0;
    const redirectBody = new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
    const { d, calls } = deps((url) => url.endsWith("/.well-known/apple-app-site-association")
      ? new Response(redirectBody, { status: 301, headers: { location: "https://evil.example/aasa" } })
      : new Response(JSON.stringify(DOC), { status: 200 }));
    const r = await lookupAasa("acme.com", d);
    expect(r).toMatchObject({ ok: true, url: "https://acme.com/apple-app-site-association" });
    expect(calls.map((c) => c.url)).toEqual([
      "https://acme.com/.well-known/apple-app-site-association",
      "https://acme.com/apple-app-site-association",
    ]);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(cancelled).toBe(1);
  });

  it("a host resolving to a private address is never fetched", async () => {
    const { d, calls } = deps(() => new Response(JSON.stringify(DOC)), { resolve: async () => ["10.0.0.5"] });
    const r = await lookupAasa("acme.com", d);
    expect(r.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("rejects oversize, non-JSON and failed responses", async () => {
    const big = "x".repeat(AASA_MAX_BYTES + 10);
    for (const body of [big, "not json"]) {
      const { d } = deps(() => new Response(body, { status: 200 }));
      expect((await lookupAasa("acme.com", d)).ok).toBe(false);
    }
    const { d: declared } = deps(() => new Response("{}", { status: 200, headers: { "content-length": String(AASA_MAX_BYTES + 1) } }));
    expect((await lookupAasa("acme.com", declared)).ok).toBe(false);
    const { d: throws } = deps(() => { throw new Error("timeout"); });
    expect(await lookupAasa("acme.com", throws)).toEqual({ ok: false, reason: "fetch_error,fetch_error" });
  });

  it("caches a success for 24 h and a failure for 6 h; a cached result skips the network", async () => {
    const cache = kv();
    const ok = deps(() => new Response(JSON.stringify(DOC), { status: 200 }), { cache });
    await lookupAasa("acme.com", ok.d);
    expect(cache.ttl.get("aasa:v1:acme.com")).toBe(AASA_TTL_OK_S);
    const again = deps(() => { throw new Error("should not fetch"); }, { cache });
    expect((await lookupAasa("www.acme.com", again.d)).ok).toBe(true);
    expect(again.calls).toEqual([]);

    const cache2 = kv();
    const fail = deps(() => new Response("", { status: 404 }), { cache: cache2 });
    expect((await lookupAasa("beta.com", fail.d)).ok).toBe(false);
    expect(cache2.ttl.get("aasa:v1:beta.com")).toBe(AASA_TTL_FAIL_S);
  });

  it("never caches a transient failure (network error, unresolvable / blocked host, 403, 5xx, redirect)", async () => {
    const cases: Array<Partial<AasaDeps> & { respond: () => Response }> = [
      { respond: () => { throw new Error("timeout"); } },
      { respond: () => new Response("", { status: 503 }) },
      { respond: () => new Response("", { status: 403 }) },
      { respond: () => new Response(null, { status: 301, headers: { location: "https://x.example/" } }) },
      { respond: () => new Response("", { status: 404 }), resolve: async () => [] },
      { respond: () => new Response("", { status: 404 }), resolve: async () => ["127.0.0.1"] },
    ];
    for (const c of cases) {
      const cache = kv();
      const { d } = deps(c.respond, { cache, ...(c.resolve ? { resolve: c.resolve } : {}) });
      expect((await lookupAasa("acme.com", d)).ok).toBe(false);
      expect(cache.store.size).toBe(0);
    }
    // One 404 and one 503: not definitive either.
    const cache = kv();
    const { d } = deps((url) => new Response("", { status: url.includes("well-known") ? 404 : 503 }), { cache });
    await lookupAasa("acme.com", d);
    expect(cache.store.size).toBe(0);
  });

  it("a cached value with the wrong shape is ignored and refetched", async () => {
    expect(parseCachedAasa("not json")).toBeNull();
    expect(parseCachedAasa(JSON.stringify({ ok: true, appIds: "x", url: "u" }))).toBeNull();
    expect(parseCachedAasa(JSON.stringify({ ok: true, appIds: [1], url: "u" }))).toBeNull();
    expect(parseCachedAasa(JSON.stringify({ ok: "yes" }))).toBeNull();
    expect(parseCachedAasa(JSON.stringify({ ok: false, reason: "http_404" }))).toEqual({ ok: false, reason: "http_404" });
    const cache = kv();
    cache.store.set("aasa:v1:acme.com", JSON.stringify({ ok: true, appIds: [{ evil: 1 }], url: "u" }));
    const { d, calls } = deps(() => new Response(JSON.stringify(DOC), { status: 200 }), { cache });
    const r = await lookupAasa("acme.com", d);
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe("AASA redirect: one canonical -> www hop", () => {
  const WK = "https://acme.com/.well-known/apple-app-site-association";
  const ROOT = "https://acme.com/apple-app-site-association";

  it("aasaRedirectTarget accepts only https www.<canonical> + an AASA path", () => {
    expect(aasaRedirectTarget(WK, "https://www.acme.com/.well-known/apple-app-site-association", "acme.com"))
      .toBe("https://www.acme.com/.well-known/apple-app-site-association");
    expect(aasaRedirectTarget(ROOT, "https://www.acme.com/apple-app-site-association", "acme.com"))
      .toBe("https://www.acme.com/apple-app-site-association");
    // Either AASA path is fine; a fragment is dropped.
    expect(aasaRedirectTarget(WK, "https://WWW.ACME.COM/apple-app-site-association#x", "acme.com"))
      .toBe("https://www.acme.com/apple-app-site-association");
    for (const loc of [
      "http://www.acme.com/.well-known/apple-app-site-association", // scheme
      "https://evil.example/.well-known/apple-app-site-association", // host
      "https://acme.com.evil.example/.well-known/apple-app-site-association",
      "https://app.acme.com/.well-known/apple-app-site-association", // other subdomain
      "https://www.www.acme.com/.well-known/apple-app-site-association",
      "https://www.acme.com./.well-known/apple-app-site-association",
      "https://www.acme.com/", // path
      "https://www.acme.com/.well-known/apple-app-site-association.json",
      "https://www.acme.com/.well-known/apple-app-site-association?x=1", // query
      "https://user:pw@www.acme.com/.well-known/apple-app-site-association", // userinfo
      "https://www.acme.com:8443/.well-known/apple-app-site-association", // port
      "/.well-known/apple-app-site-association", // relative = same (non-www) host
      "",
      null,
    ]) {
      expect(aasaRedirectTarget(WK, loc, "acme.com")).toBeNull();
    }
  });

  it("follows an allowed hop and records which URL served the file", async () => {
    const cache = kv();
    const { d, calls } = deps((url) => url.startsWith("https://acme.com/")
      ? new Response(null, { status: 301, headers: { location: "https://www.acme.com/.well-known/apple-app-site-association" } })
      : new Response(JSON.stringify(DOC), { status: 200 }), { cache });
    const r = await lookupAasa("acme.com", d);
    expect(r).toMatchObject({
      ok: true,
      url: "https://www.acme.com/.well-known/apple-app-site-association",
      redirectedFrom: WK,
    });
    expect(calls.map((c) => c.url)).toEqual([WK, "https://www.acme.com/.well-known/apple-app-site-association"]);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    // Same caching rule: a parsed file is cached for 24 h (with its source URL).
    expect(cache.ttl.get("aasa:v1:acme.com")).toBe(AASA_TTL_OK_S);
    expect(parseCachedAasa(cache.store.get("aasa:v1:acme.com")!)).toMatchObject({ redirectedFrom: WK });
  });

  it("refuses a redirect to another host, path or scheme (never fetched)", async () => {
    for (const loc of [
      "https://evil.example/.well-known/apple-app-site-association",
      "https://www.acme.com/other",
      "http://www.acme.com/.well-known/apple-app-site-association",
    ]) {
      const { d, calls } = deps((url) => url.startsWith("https://acme.com/")
        ? new Response(null, { status: 302, headers: { location: loc } })
        : new Response(JSON.stringify(DOC), { status: 200 }));
      expect(await lookupAasa("acme.com", d)).toEqual({ ok: false, reason: "redirect_refused,redirect_refused" });
      expect(calls.map((c) => c.url)).toEqual([WK, ROOT]);
    }
  });

  it("never follows a second hop", async () => {
    const cache = kv();
    const { d, calls } = deps((url) => url.startsWith("https://acme.com/")
      ? new Response(null, { status: 301, headers: { location: url.replace("https://acme.com", "https://www.acme.com") } })
      : new Response(null, { status: 301, headers: { location: "https://cdn.acme.com/aasa.json" } }));
    expect(await lookupAasa("acme.com", d)).toEqual({ ok: false, reason: "redirect_second_hop,redirect_second_hop" });
    expect(calls.map((c) => c.url)).toEqual([
      WK, "https://www.acme.com/.well-known/apple-app-site-association",
      ROOT, "https://www.acme.com/apple-app-site-association",
    ]);
    expect(cache.store.size).toBe(0);
  });

  it("runs the SSRF guard on the www host before fetching it", async () => {
    const cache = kv();
    const { d, calls } = deps(
      () => new Response(null, { status: 301, headers: { location: "https://www.acme.com/.well-known/apple-app-site-association" } }),
      { cache, resolve: async (host) => (host === "www.acme.com" ? ["169.254.169.254"] : ["93.184.216.34"]) },
    );
    const r = await lookupAasa("acme.com", d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/^www_blocked: /u);
    expect(calls.map((c) => c.url)).toEqual([WK, ROOT]);
    expect(cache.store.size).toBe(0);
  });

  it("a www target answering 404 on both paths is a definitive no-file (6 h)", async () => {
    const cache = kv();
    const { d } = deps((url) => url.startsWith("https://acme.com/")
      ? new Response(null, { status: 308, headers: { location: url.replace("https://acme.com", "https://www.acme.com") } })
      : new Response("", { status: 404 }), { cache });
    expect(await lookupAasa("acme.com", d)).toEqual({ ok: false, reason: "www_http_404,www_http_404" });
    expect(cache.ttl.get("aasa:v1:acme.com")).toBe(AASA_TTL_FAIL_S);
  });
});
