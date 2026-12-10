import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BEACON_CACHE_POSITIVE_TTL_S,
  BEACON_INVALIDATION_TTL_S,
  BeaconRequestLimiter,
  CLONE_HOST_DAILY_CAP,
  CLONE_HOSTS_DAY_COUNT_SQL,
  cloneBeaconInvalidationKvKey,
  cloneHostDailyCapReached,
  isBrandOfficialHost,
  loadBrandOfficialRows,
  preclassifyBeaconHit,
  type BrandOfficialRow,
  BENIGN_PROXY_HOSTS,
  CLONE_BEACON_HITS_PURGE_MAX_BATCHES,
  CLONE_BEACON_HITS_PURGE_SQL,
  CLONE_BEACON_HITS_UPSERT_SQL,
  CLONE_BEACON_HOST_CLAIM_SQL,
  COALESCE_FLUSH_INTERVAL_MS,
  COALESCE_IDLE_FORGET_MS,
  CloneBeaconHitCoalescer,
  VISITOR_BUCKET_CAP,
  classifyBeaconHit,
  cloneBeaconHitsCutoffDay,
  cloneBeaconHitsPurgeStmt,
  cloneBeaconHitsUpsertStmt,
  cloneBeaconHostClaimStmt,
  cloneBeaconKvKey,
  extractRequestHost,
  extractRequestHosts,
  generateBeaconToken,
  verifyBeaconToken,
  BEACON_TOKEN_LENGTH,
  CLONE_BEACON_HITS_CAPPED_UPSERT_SQL,
  CLONE_BEACON_HITS_DAILY_HOST_CAP,
  CLONE_BEACON_HITS_DAILY_HOST_CEILING,
  HITS_RESERVED_HOSTS,
  hostMatchesAllowlist,
  invalidateCloneBeaconCache,
  isLikelyBrowserImageFetch,
  lookupCloneBeacon,
  parseAllowedHosts,
  parseBeaconPath,
  purgeExpiredCloneBeaconHits,
  resetCloneBeaconLookupCache,
  visitorBucketHash,
  visitorBucketPrefix,
} from "../src/lib/clone-beacon";
import { deriveSubkey } from "../src/lib/contact-rate";
import { splitStatements } from "./migration-schema";
import { d1FromSqlite, fakeKv, hasSqlite, openMigratedDb, type SqliteDb } from "./sqlite-d1-harness";

// Shape-valid (22 base64url + 24 hex = 46 chars); the MAC is not checked by
// the library helpers below, only by verifyBeaconToken / the route.
const TOKEN = "AbCdEfGhIjKlMnOpQrStUv0123456789abcdef01234567";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

function req(headers: Record<string, string>): Request {
  return new Request("https://averrow.com/r/x.gif", { headers });
}

/** Counts every bound parameter a statement carries. */
function recordingDb(): { db: Pick<D1Database, "prepare">; calls: Array<{ sql: string; binds: unknown[] }> } {
  const calls: Array<{ sql: string; binds: unknown[] }> = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => {
        calls.push({ sql, binds });
        return { run: async () => ({ meta: { changes: 0 } }) } as unknown as D1PreparedStatement;
      },
    }),
  } as unknown as Pick<D1Database, "prepare">;
  return { db, calls };
}
const placeholders = (sql: string) => (sql.match(/\?/g) ?? []).length;

describe("tokens and paths", () => {
  const SECRET = { JWT_SECRET: "test-secret-0123456789abcdef0123456789" };

  it("generates self-authenticating tokens (22 base64url + 24 hex MAC) that parse back and verify", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const t = await generateBeaconToken(SECRET);
      expect(t).toMatch(/^[A-Za-z0-9_-]{22}[0-9a-f]{24}$/);
      expect(t).toHaveLength(BEACON_TOKEN_LENGTH);
      expect(parseBeaconPath(`/r/${t}.gif`)).toBe(t);
      expect(await verifyBeaconToken(SECRET, t)).toBe(true);
      seen.add(t);
    }
    expect(seen.size).toBe(50);
  });

  it("rejects a token whose MAC does not match (tampered random part or MAC, other secret, no secret)", async () => {
    const t = await generateBeaconToken(SECRET);
    const flip = (c: string, alt: string) => (c === alt[0] ? alt[1]! : alt[0]!);
    const badMac = t.slice(0, -1) + flip(t.slice(-1), "0f");
    const badRandom = flip(t[0]!, "Ab") + t.slice(1);
    expect(await verifyBeaconToken(SECRET, badMac)).toBe(false);
    expect(await verifyBeaconToken(SECRET, badRandom)).toBe(false);
    expect(await verifyBeaconToken({ JWT_SECRET: "another-secret-value-0123456789" }, t)).toBe(false);
    expect(await verifyBeaconToken({ JWT_SECRET: "" }, t)).toBe(false);
    expect(await verifyBeaconToken(SECRET, "short")).toBe(false);
    expect(await verifyBeaconToken(SECRET, TOKEN)).toBe(false); // shape-valid, MAC wrong
  });

  it("fails closed without JWT_SECRET: no token can be generated", async () => {
    await expect(generateBeaconToken({ JWT_SECRET: "" })).rejects.toThrow(/JWT_SECRET/);
  });

  it.each([
    [`/r/${TOKEN}.gif`, TOKEN],
    [`/r/${TOKEN.slice(0, 45)}.gif`, null], // too short
    [`/r/${TOKEN}0.gif`, null], // too long
    [`/r/${"a".repeat(64)}.gif`, null], // old free-length shape
    [`/r/${TOKEN.slice(0, 22)}.gif`, null], // random part only
    [`/r/${TOKEN.slice(0, 22)}${"A".repeat(24)}.gif`, null], // MAC part must be lowercase hex
    [`/r/${TOKEN}.png`, null],
    [`/r/${TOKEN}`, null],
    [`/r/${TOKEN}.gif/extra`, null],
    [`/x/${TOKEN}.gif`, null],
    [`/r/AbCdEfGhIjKlMnOpQrSt+v0123456789abcdef01234567.gif`, null], // '+' not base64url
    [`/r/AbCdEfGhIjKlMnOpQrSt%2F0123456789abcdef01234567.gif`, null],
    [`/r/../${TOKEN}.gif`, null],
    [`/r/${TOKEN}.gif?x=1`, null],
  ])("parseBeaconPath(%s) → %s", (path, expected) => {
    expect(parseBeaconPath(path)).toBe(expected);
  });
});

describe("extractRequestHost", () => {
  it("prefers the Referer over the Origin", () => {
    expect(extractRequestHost(req({ Referer: "https://clone.example.net/login?a=1", Origin: "https://other.example.org" }))).toBe("clone.example.net");
  });
  it("extractRequestHosts keeps the www. form for display, strips it for matching", () => {
    expect(extractRequestHosts(req({ Referer: "https://WWW.Clone.Example:8443/login" }))).toEqual({ host: "clone.example", displayHost: "www.clone.example" });
    expect(extractRequestHosts(req({ Origin: "https://www.clone.example" }))).toEqual({ host: "clone.example", displayHost: "www.clone.example" });
    expect(extractRequestHosts(req({ Referer: "https://login.clone.example/" }))).toEqual({ host: "login.clone.example", displayHost: "login.clone.example" });
    expect(extractRequestHosts(req({}))).toEqual({ host: "", displayHost: "" });
  });

  it("falls back to the Origin when there is no Referer", () => {
    expect(extractRequestHost(req({ Origin: "https://other.example.org" }))).toBe("other.example.org");
  });
  it("falls back to the Origin when the Referer is unusable", () => {
    expect(extractRequestHost(req({ Referer: "not a url", Origin: "https://other.example.org" }))).toBe("other.example.org");
    expect(extractRequestHost(req({ Referer: "file:///tmp/x.html", Origin: "https://other.example.org" }))).toBe("other.example.org");
  });
  it("normalises case, port, trailing dot and www.", () => {
    expect(extractRequestHost(req({ Referer: "https://WWW.Clone.Example.NET.:8443/p" }))).toBe("clone.example.net");
  });
  it("keeps IP literals and localhost", () => {
    expect(extractRequestHost(req({ Referer: "http://192.168.1.10:3000/" }))).toBe("192.168.1.10");
    expect(extractRequestHost(req({ Referer: "http://[::1]:8080/" }))).toBe("::1");
    expect(extractRequestHost(req({ Referer: "http://localhost:5173/login" }))).toBe("localhost");
    expect(extractRequestHost(req({ Referer: "http://app.localhost/" }))).toBe("localhost");
  });
  it("returns '' for no header, Origin: null, or a non-http scheme", () => {
    expect(extractRequestHost(req({}))).toBe("");
    expect(extractRequestHost(req({ Origin: "null" }))).toBe("");
    expect(extractRequestHost(req({ Referer: "chrome-extension://abc/x.html" }))).toBe("");
  });
});

describe("isLikelyBrowserImageFetch", () => {
  it("accepts Chrome and Firefox image / style loads", () => {
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "image", "User-Agent": CHROME_UA }))).toBe(true);
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "style", "User-Agent": FIREFOX_UA }))).toBe(true);
  });
  it("accepts a headless browser render (a scanner rendering a clone)", () => {
    const headless = CHROME_UA.replace("Chrome/", "HeadlessChrome/");
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "image", "User-Agent": headless }))).toBe(true);
  });
  it("rejects curl / python / crawlers, even with a forged Sec-Fetch-Dest", () => {
    for (const ua of ["curl/8.5.0", "python-requests/2.32", "Wget/1.21", "Go-http-client/2.0",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0)",
      "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2)"]) {
      expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "image", "User-Agent": ua }))).toBe(false);
    }
  });
  it("does not reject phone UAs that merely contain 'bot' (Cubot)", () => {
    const cubot = "Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG 7 Build/RP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "image", "User-Agent": cubot }))).toBe(true);
  });
  it("rejects a missing or wrong Sec-Fetch-Dest and a missing UA", () => {
    expect(isLikelyBrowserImageFetch(req({ "User-Agent": CHROME_UA }))).toBe(false);
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "document", "User-Agent": CHROME_UA }))).toBe(false);
    expect(isLikelyBrowserImageFetch(req({ "Sec-Fetch-Dest": "image" }))).toBe(false);
  });
});

describe("classifyBeaconHit", () => {
  const BRAND = "brand_acme";
  const rows: BrandOfficialRow[] = [
    { domain: "acme.com", source: "canonical_domain" },
    { domain: "acme-login.net", source: "safe_domain" },
    { domain: "*.acme-cdn.net", source: "safe_domain" },
    { domain: "sites.google.com", source: "safe_domain" },
    { domain: "acme.github.io", source: "safe_domain" },
    { domain: "vercel.app", source: "safe_domain" },
  ];
  const classify = (host: string, allowedHosts: string[] = [], officialRows: BrandOfficialRow[] | null = rows) =>
    classifyBeaconHit({ host, brandId: BRAND, officialRows, allowedHosts });

  it.each([
    ["", "no_referrer"],
    ["acme.com", "official"],
    ["login.acme.com", "official"],
    ["www.acme.com", "official"],
    ["acme-login.net", "official"],
    ["eu.acme-cdn.net", "official"],
    ["acme-cdn.net", "clone"], // a wildcard covers strict subdomains only
    ["acme.github.io", "official"], // exact match under shared hosting
    ["evil.acme.github.io", "clone"], // no subdomain trust under shared hosting
    ["evil.vercel.app", "clone"], // key IS shared hosting: exact only
    // Path-hosted user content: official only on an exact brand row (a brand
    // that IS such a host); subdomains never.
    ["sites.google.com", "official"],
    ["evil.sites.google.com", "clone"],
    ["docs.google.com", "clone"],
    ["acme-login.example.net", "clone"],
    ["example.translate.goog", "benign_proxy"],
    ["webcache.googleusercontent.com", "benign_proxy"],
    ["web.archive.org", "benign_proxy"],
    ["archive.ph", "benign_proxy"],
    ["cc.bingj.com", "benign_proxy"],
    ["averrow.com", "benign_proxy"],
    ["staging.trustradar.ca", "benign_proxy"],
    ["cleerox.workers.dev", "benign_proxy"],
    ["averrow-mcp.cleerox.workers.dev", "benign_proxy"],
    ["evil.workers.dev", "clone"],
    ["localhost", "ignored"],
    ["127.0.0.1", "ignored"],
    ["10.0.0.5", "ignored"],
    ["192.168.1.10", "ignored"],
    ["8.8.8.8", "ignored"], // public IP literals too
    ["::1", "ignored"],
    ["fd00::1", "ignored"],
    ["2606:4700:4700::1111", "ignored"],
    ["intranet", "ignored"],
    ["printer.local", "ignored"],
  ])("%s → %s", (host, expected) => {
    expect(classify(host)).toBe(expected);
  });

  it("a failed lookup is 'unknown', never 'clone' (and never official)", () => {
    expect(classify("acme-login.example.net", [], null)).toBe("unknown");
    expect(classify("acme.com", [], null)).toBe("unknown");
    // ...but hosts decided without the lookup keep their kind.
    expect(classify("web.archive.org", [], null)).toBe("benign_proxy");
    expect(classify("8.8.8.8", [], null)).toBe("ignored");
    expect(classify("", [], null)).toBe("no_referrer");
  });

  it("preclassify answers null only when the lookup is needed", () => {
    expect(preclassifyBeaconHit("clone.example.net", [])).toBeNull();
    expect(preclassifyBeaconHit("partner.example.net", ["example.net"])).toBe("allowlisted");
    expect(preclassifyBeaconHit("1.2.3.4", [])).toBe("ignored");
  });

  it("official uses the beacon's OWN brand rows only (empty rows → clone)", () => {
    expect(classify("acme.com", [], [])).toBe("clone");
    expect(isBrandOfficialHost("login.acme.com", BRAND, [{ domain: "acme.com", source: "canonical_domain" }])).toBe(true);
  });

  it("allowlist covers the host and its subdomains", () => {
    expect(classify("partner.example.net", ["example.net"])).toBe("allowlisted");
    expect(classify("example.net", ["example.net"])).toBe("allowlisted");
    expect(classify("notexample.net", ["example.net"])).toBe("clone");
  });

  it("a shared-hosting or public suffix in the allowlist matches only itself", () => {
    expect(classify("evil.vercel.app", ["vercel.app"])).toBe("clone");
    expect(classify("acme.vercel.app", ["acme.vercel.app"])).toBe("allowlisted");
    expect(hostMatchesAllowlist("x.co.uk", ["co.uk"])).toBe(false);
  });

  it("BENIGN_PROXY_HOSTS includes our own hosts", () => {
    for (const h of ["averrow.com", "averrow.ca", "trustradar.ca", "lrxradar.com", "cleerox.workers.dev", "translate.goog"]) {
      expect(BENIGN_PROXY_HOSTS.has(h)).toBe(true);
    }
  });
});

describe("loadBrandOfficialRows bind cap", () => {
  it("keeps every statement under D1's 100-bind limit for a very deep host", async () => {
    const host = `${Array.from({ length: 120 }, () => "a").join(".")}.evil.com`;
    const bindCounts: number[] = [];
    const db = {
      prepare: (_sql: string) => ({
        bind: (...args: unknown[]) => {
          bindCounts.push(args.length);
          return { all: async () => ({ results: [] }) };
        },
      }),
    } as unknown as Pick<D1Database, "prepare">;
    await loadBrandOfficialRows(db, "b1", host);
    expect(bindCounts.length).toBeGreaterThan(1);
    expect(Math.max(...bindCounts)).toBeLessThanOrEqual(100);
  });
});

describe.skipIf(!hasSqlite())("loadBrandOfficialRows", () => {
  it("returns only the beacon brand's matching rows (safe, wildcard, canonical)", async () => {
    const raw = openMigratedDb();
    raw.exec(`INSERT INTO brands (id, name, canonical_domain) VALUES ('b1','Acme','acme.com'), ('b2','Other','other.com')`);
    raw.exec(`INSERT INTO brand_safe_domains (brand_id, domain, source) VALUES ('b1','*.acme-cdn.net','manual'), ('b2','login.acme.com','manual'), ('b1','unrelated.org','manual')`);
    const d1 = d1FromSqlite(raw);
    const r1 = await loadBrandOfficialRows(d1, "b1", "login.acme.com");
    expect(r1).toEqual([{ domain: "acme.com", source: "canonical_domain" }]);
    const r2 = await loadBrandOfficialRows(d1, "b1", "eu.acme-cdn.net");
    expect(r2).toEqual([{ domain: "*.acme-cdn.net", source: "safe_domain" }]);
    expect(await loadBrandOfficialRows(d1, "b1", "unrelated.example")).toEqual([]);
  });
});

describe("parseAllowedHosts", () => {
  it("normalises (punycode, no *. / www.) and drops junk", () => {
    expect(parseAllowedHosts(JSON.stringify(["*.Example.NET", "https://www.foo.com/x", 5, "", "foo.com", "münchen.de", "<x>.com", "10.0.0.1"])))
      .toEqual(["example.net", "foo.com", "xn--mnchen-3ya.de"]);
    expect(parseAllowedHosts("not json")).toEqual([]);
    expect(parseAllowedHosts('{"a":1}')).toEqual([]);
    expect(parseAllowedHosts(null)).toEqual([]);
  });

  it("an IDN allowlist entry matches the browser's punycode Referer", () => {
    const allowed = parseAllowedHosts(JSON.stringify(["münchen.de"]));
    const host = extractRequestHost(req({ Referer: "https://login.münchen.de/" }));
    expect(host).toBe("login.xn--mnchen-3ya.de");
    expect(classifyBeaconHit({ host, brandId: "b", officialRows: [], allowedHosts: allowed })).toBe("allowlisted");
  });
});

describe("CloneBeaconHitCoalescer", () => {
  const hit = (bucket: string | null = null, host = "clone.example.net") => ({ beaconId: TOKEN, host, day: "2026-12-10", kind: "clone" as const, bucket });
  const T0 = Date.parse("2026-12-10T12:00:00Z");

  it("first hit of a key is due at once, then every 60 s", () => {
    const c = new CloneBeaconHitCoalescer();
    expect(c.add(hit("b1"), T0)).toEqual({ accepted: true, due: true });
    const first = c.drain(T0);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ hits: 1, visitorBuckets: 1, firstSeen: "2026-12-10 12:00:00", lastSeen: "2026-12-10 12:00:00" });

    expect(c.add(hit("b1"), T0 + 10_000).due).toBe(false);
    expect(c.add(hit("b2"), T0 + 20_000).due).toBe(false);
    expect(c.add(hit(null), T0 + 59_999).due).toBe(false);
    expect(c.drain(T0 + 59_999)).toEqual([]);
    expect(c.add(hit("b2"), T0 + COALESCE_FLUSH_INTERVAL_MS).due).toBe(true);

    const second = c.drain(T0 + COALESCE_FLUSH_INTERVAL_MS);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ hits: 4, visitorBuckets: 1, firstSeen: "2026-12-10 12:00:10", lastSeen: "2026-12-10 12:01:00" });
  });

  it("keys are separated by kind and day; force drains AND evicts", () => {
    const c = new CloneBeaconHitCoalescer();
    c.add(hit(), T0);
    c.add({ ...hit(), kind: "official" }, T0);
    c.add({ ...hit(), day: "2026-12-11" }, T0);
    expect(c.size).toBe(3);
    expect(c.drain(T0)).toHaveLength(3);
    c.add(hit(), T0 + 1000);
    expect(c.drain(T0 + 1000)).toEqual([]);
    expect(c.drain(T0 + 1000, { force: true })).toHaveLength(1);
    expect(c.size).toBe(0);
    expect(c.hostCount(TOKEN)).toBe(0);
  });

  it("rejects new keys past maxKeys (never admits), existing keys still count", () => {
    const c = new CloneBeaconHitCoalescer({ maxKeys: 2 });
    expect(c.add(hit(null, "a.example"), T0).accepted).toBe(true);
    expect(c.add({ ...hit(null, "b.example"), beaconId: "other_beacon_token_xx" }, T0).accepted).toBe(true);
    expect(c.add(hit(null, "c.example"), T0)).toEqual({ accepted: false, due: false });
    expect(c.size).toBe(2);
    expect(c.add(hit(null, "a.example"), T0 + 1).accepted).toBe(true);
  });

  it("caps distinct hosts per beacon", () => {
    const c = new CloneBeaconHitCoalescer({ maxHostsPerBeacon: 2 });
    expect(c.add(hit(null, "a.example"), T0).accepted).toBe(true);
    expect(c.add({ ...hit(null, "a.example"), kind: "official" }, T0).accepted).toBe(true); // same host, other kind
    expect(c.add(hit(null, "b.example"), T0).accepted).toBe(true);
    expect(c.add(hit(null, "c.example"), T0).accepted).toBe(false);
    expect(c.add({ ...hit(null, "c.example"), beaconId: "other_beacon_token_xx" }, T0).accepted).toBe(true);
    expect(c.hostCount(TOKEN)).toBe(2);
    c.drain(T0, { force: true });
    expect(c.add(hit(null, "c.example"), T0 + 1).accepted).toBe(true);
  });

  it("forgets idle keys", () => {
    const c = new CloneBeaconHitCoalescer();
    c.add(hit(), T0);
    c.drain(T0);
    c.drain(T0 + COALESCE_IDLE_FORGET_MS);
    expect(c.size).toBe(0);
  });
});

describe("BeaconRequestLimiter", () => {
  const T0 = 1_000_000;
  it("token bucket per /24 and /48, refilling over time", () => {
    const l = new BeaconRequestLimiter({ capacity: 3, refillPerMinute: 60 });
    expect([1, 2, 3].map(() => l.allow("203.0.113.5", T0))).toEqual([true, true, true]);
    expect(l.allow("203.0.113.99", T0)).toBe(false); // same /24
    expect(l.allow("203.0.114.1", T0)).toBe(true); // other /24
    expect(l.allow("203.0.113.5", T0 + 1000)).toBe(true); // 1 token per second
    expect(l.allow("203.0.113.5", T0 + 1000)).toBe(false);
    expect([1, 2, 3].map(() => l.allow("2001:db8:1:aaaa::1", T0))).toEqual([true, true, true]);
    expect(l.allow("2001:db8:1:bbbb::2", T0)).toBe(false); // same /48
  });
  it("bounds its memory", () => {
    const l = new BeaconRequestLimiter({ maxEntries: 10 });
    for (let i = 0; i < 50; i++) l.allow(`10.0.${i}.1`, T0);
    expect(l.size).toBe(10);
  });
});

describe("statement builders", () => {
  it("hits upsert binds exactly its placeholders and never rewrites kind", () => {
    const { db, calls } = recordingDb();
    cloneBeaconHitsUpsertStmt(db, {
      beaconId: TOKEN, host: "h", day: "2026-12-10", kind: "clone", hits: 3,
      firstSeen: "2026-12-10 00:00:00", lastSeen: "2026-12-10 00:01:00", visitorBuckets: 2,
    });
    expect(calls[0]!.sql).toBe(CLONE_BEACON_HITS_CAPPED_UPSERT_SQL);
    expect(calls[0]!.binds).toHaveLength(placeholders(CLONE_BEACON_HITS_CAPPED_UPSERT_SQL));
    // Reserved hosts take the plain upsert (never folded).
    for (const host of ["", "(non-public)", "(other)"]) {
      cloneBeaconHitsUpsertStmt(db, {
        beaconId: TOKEN, host, day: "2026-12-10", kind: "no_referrer", hits: 1,
        firstSeen: "2026-12-10 00:00:00", lastSeen: "2026-12-10 00:00:00", visitorBuckets: 0,
      });
      const c = calls[calls.length - 1]!;
      expect(c.sql).toBe(CLONE_BEACON_HITS_UPSERT_SQL);
      expect(c.binds).toHaveLength(placeholders(CLONE_BEACON_HITS_UPSERT_SQL));
    }
    for (const sql of [CLONE_BEACON_HITS_UPSERT_SQL, CLONE_BEACON_HITS_CAPPED_UPSERT_SQL]) {
      expect(sql).toContain("ON CONFLICT(beacon_id, host, day, kind)");
      expect(sql).not.toMatch(/kind\s*=\s*excluded\.kind/);
    }
  });

  it("host claim binds exactly its placeholders, with the day bounds of first_seen", () => {
    const { db, calls } = recordingDb();
    cloneBeaconHostClaimStmt(db, { orgId: 1, brandId: "b", host: "h", beaconId: TOKEN, firstSeen: "2026-12-10 05:00:00" });
    expect(calls[0]!.binds).toHaveLength(placeholders(CLONE_BEACON_HOST_CLAIM_SQL));
    expect(calls[0]!.binds[5]).toBe("h"); // display_host defaults to host
    expect(calls[0]!.binds.slice(6)).toEqual([TOKEN, "2026-12-10 00:00:00", "2026-12-11 00:00:00", CLONE_HOST_DAILY_CAP, CLONE_HOST_DAILY_CAP]);
    expect(placeholders(CLONE_HOSTS_DAY_COUNT_SQL)).toBe(4);
    cloneBeaconHostClaimStmt(db, {
      orgId: 1, brandId: "b", host: "h", displayHost: "www.h", beaconId: TOKEN, firstSeen: "2026-12-10 05:00:00",
    });
    expect(calls[1]!.sql).toBe(CLONE_BEACON_HOST_CLAIM_SQL);
    expect(calls[1]!.binds[5]).toBe("www.h");
  });

  it("there is no visitor-bucket 'corroborated' budget any more (round 2, forgeable)", async () => {
    const lib = await import("../src/lib/clone-beacon");
    for (const name of ["CLONE_BEACON_HOST_CORROBORATED_CLAIM_SQL", "CLONE_HOST_CORROBORATED_EXTRA", "CORROBORATION_MIN_BUCKETS", "cloneHostCorroborated"]) {
      expect(name in lib).toBe(false);
    }
  });

  it("capped hits upsert binds the owner for the claimed-host exemption, the reserved hosts, and the per-kind cap", () => {
    const { db, calls } = recordingDb();
    const d = {
      beaconId: TOKEN, host: "h", day: "2026-12-10", kind: "clone" as const, hits: 1,
      firstSeen: "2026-12-10 00:00:00", lastSeen: "2026-12-10 00:00:00", visitorBuckets: 0,
      owner: { orgId: 7, brandId: "b1", label: null },
    };
    cloneBeaconHitsUpsertStmt(db, d);
    expect(calls[0]!.binds).toHaveLength(23);
    expect(calls[0]!.binds.slice(4, 7)).toEqual([7, "b1", "h"]);
    expect(calls[0]!.binds.slice(9, 14)).toEqual([...HITS_RESERVED_HOSTS, CLONE_BEACON_HITS_DAILY_HOST_CAP, CLONE_BEACON_HITS_DAILY_HOST_CAP]);
    cloneBeaconHitsUpsertStmt(db, { ...d, owner: undefined, kind: "official" });
    expect(calls[1]!.binds.slice(4, 7)).toEqual([null, null, "h"]);
    expect(calls[1]!.binds.slice(12, 14)).toEqual([CLONE_BEACON_HITS_DAILY_HOST_CEILING, CLONE_BEACON_HITS_DAILY_HOST_CEILING]);
  });

  it("purge binds (cutoff day, batch) and the cutoff is 180 days back", () => {
    const { db, calls } = recordingDb();
    cloneBeaconHitsPurgeStmt(db, "2026-06-13", 500);
    expect(calls[0]!.binds).toEqual(["2026-06-13", 500]);
    expect(placeholders(CLONE_BEACON_HITS_PURGE_SQL)).toBe(2);
    expect(cloneBeaconHitsCutoffDay("2026-12-10T05:00:00Z")).toBe("2026-06-13");
  });

  it("purge loops while full batches come back, bounded", async () => {
    const changes = [500, 500, 12];
    const db = {
      prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: changes.shift() ?? 0 } }) }) }),
    } as unknown as Pick<D1Database, "prepare">;
    expect(await purgeExpiredCloneBeaconHits(db, "2026-12-10T00:00:00Z", 500)).toEqual({ deleted: 1012, batches: 3, more: false });

    const always = {
      prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 10 } }) }) }),
    } as unknown as Pick<D1Database, "prepare">;
    expect(await purgeExpiredCloneBeaconHits(always, "2026-12-10T00:00:00Z", 10)).toEqual({
      deleted: 10 * CLONE_BEACON_HITS_PURGE_MAX_BATCHES, batches: CLONE_BEACON_HITS_PURGE_MAX_BATCHES, more: true,
    });
  });
});

describe("visitor buckets", () => {
  it("buckets IPv4 by /24 and IPv6 by /48", () => {
    expect(visitorBucketPrefix("203.0.113.77")).toBe("203.0.113.0/24");
    expect(visitorBucketPrefix("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::/48");
    expect(visitorBucketPrefix("2001:0db8:abcd::")).toBe("2001:db8:abcd::/48");
    expect(visitorBucketPrefix("::ffff:203.0.113.9")).toBe("203.0.113.0/24");
    expect(visitorBucketPrefix("::ffff:cb00:7109")).toBe("203.0.113.0/24");
    expect(visitorBucketPrefix("nonsense")).toBeNull();
    expect(visitorBucketPrefix("999.1.1.1")).toBeNull();
  });

  it("hashes are per-/24, per-day, salted and never contain the IP", async () => {
    const env = { JWT_SECRET: "s1" };
    const a = await visitorBucketHash(env, "203.0.113.1", "2026-12-10");
    const b = await visitorBucketHash(env, "203.0.113.200", "2026-12-10");
    const c = await visitorBucketHash(env, "203.0.114.1", "2026-12-10");
    const d = await visitorBucketHash(env, "203.0.113.1", "2026-12-11");
    const e = await visitorBucketHash({ JWT_SECRET: "s2" }, "203.0.113.1", "2026-12-10");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).toBe(b);
    expect(new Set([a, c, d, e]).size).toBe(4);
    expect(await visitorBucketHash(env, "junk", "2026-12-10")).toBeNull();
  });

  it("fails closed without JWT_SECRET", async () => {
    expect(await visitorBucketHash({ JWT_SECRET: "" }, "203.0.113.1", "2026-12-10")).toBeNull();
  });

  it("deriveSubkey requires an averrow: label", async () => {
    await expect(deriveSubkey({ JWT_SECRET: "s" }, "clone-beacon")).rejects.toThrow(/averrow:/);
    expect(await deriveSubkey({ JWT_SECRET: "" }, "averrow:x")).toBeNull();
    expect(await deriveSubkey({ JWT_SECRET: "s" }, "averrow:x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("lookupCloneBeacon", () => {
  beforeEach(() => resetCloneBeaconLookupCache());

  const LIVE = { id: TOKEN, org_id: 7, brand_id: "b1", label: "Main login", allowed_hosts_json: '["partner.example.net"]', revoked_at: null };

  function countingDb(row: () => Record<string, unknown> | null, gate?: () => Promise<void>) {
    let reads = 0;
    const db = {
      prepare: () => ({ bind: () => ({ first: async () => { reads++; const r = row(); if (gate) await gate(); return r; } }) }),
    } as unknown as Pick<D1Database, "prepare">;
    return { db, reads: () => reads };
  }
  function ttlKv() {
    const kv = fakeKv();
    const puts: Array<{ key: string; ttl: number }> = [];
    const put = kv.put.bind(kv);
    (kv as unknown as { put: KVNamespace["put"] }).put = (async (k: string, v: string, o?: { expirationTtl?: number }) => {
      puts.push({ key: k, ttl: o?.expirationTtl ?? -1 });
      await put(k, v);
    }) as KVNamespace["put"];
    return { kv, puts };
  }

  it("malformed tokens never touch KV or D1", async () => {
    const { db, reads } = countingDb(() => null);
    const { kv, puts } = ttlKv();
    expect(await lookupCloneBeacon({ kv, db }, "short")).toBeNull();
    expect(reads()).toBe(0);
    expect(puts).toEqual([]);
  });

  it("unknown token: one D1 read, cached in the isolate only — never written to KV", async () => {
    const { db, reads } = countingDb(() => null);
    const { kv, puts } = ttlKv();
    const deps = { kv, db };
    const results = await Promise.all([lookupCloneBeacon(deps, TOKEN), lookupCloneBeacon(deps, TOKEN)]);
    expect(results).toEqual([null, null]);
    expect(await lookupCloneBeacon(deps, TOKEN)).toBeNull();
    expect(reads()).toBe(1);
    expect(puts).toEqual([]);
    expect(kv.store.size).toBe(0);
  });

  it("live beacon: positive-cached 5 min with a parsed allowlist; another isolate is served by KV", async () => {
    const live = countingDb(() => LIVE);
    const { kv, puts } = ttlKv();
    expect(await lookupCloneBeacon({ kv, db: live.db }, TOKEN)).toEqual({
      id: TOKEN, org_id: 7, brand_id: "b1", allowed_hosts: ["partner.example.net"], label: "Main login",
    });
    expect(puts).toEqual([{ key: cloneBeaconKvKey(TOKEN), ttl: BEACON_CACHE_POSITIVE_TTL_S }]);
    resetCloneBeaconLookupCache();
    // The label rides in the KV-cached record: no re-read.
    expect((await lookupCloneBeacon({ kv, db: live.db }, TOKEN))?.label).toBe("Main login");
    expect(live.reads()).toBe(1);
  });

  it("a revoked beacon reads as unknown and writes nothing to KV", async () => {
    const revoked = countingDb(() => ({ ...LIVE, revoked_at: "2026-12-01 00:00:00" }));
    const { kv, puts } = ttlKv();
    expect(await lookupCloneBeacon({ kv, db: revoked.db }, TOKEN)).toBeNull();
    expect(puts).toEqual([]);
  });

  it("revocation race: a positive entry from a D1 read that started before the invalidation is never trusted", async () => {
    let revokedNow = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = true;
    const db = countingDb(() => (revokedNow ? { ...LIVE, revoked_at: "2026-12-10 00:00:00" } : LIVE), async () => { if (gated) await gate; });
    const { kv, puts } = ttlKv();
    let now = 1_000_000;
    const deps = { kv, db: db.db, nowMs: () => now };

    // Lookup starts its D1 read (row still live) at t=1_000_000 ...
    const racing = lookupCloneBeacon(deps, TOKEN);
    for (let i = 0; i < 20 && db.reads() === 0; i++) await Promise.resolve();
    expect(db.reads()).toBe(1);
    // ... the beacon is revoked and invalidated while the read is in flight ...
    now += 50;
    revokedNow = true;
    expect(await invalidateCloneBeaconCache(kv, TOKEN, now)).toBe(true);
    // ... then the stale read completes and writes its positive entry anyway.
    release();
    gated = false;
    expect(await racing).not.toBeNull();
    expect(kv.store.has(cloneBeaconKvKey(TOKEN))).toBe(true);
    expect(puts.find((p) => p.key === cloneBeaconInvalidationKvKey(TOKEN))?.ttl).toBe(BEACON_INVALIDATION_TTL_S);

    // Another isolate ignores the stale entry, re-reads D1 and sees the revoke.
    resetCloneBeaconLookupCache();
    now += 1000;
    expect(await lookupCloneBeacon(deps, TOKEN)).toBeNull();
    expect(db.reads()).toBe(2);
  });

  it("an entry read AFTER an invalidation (allowlist edit) is trusted again", async () => {
    const live = countingDb(() => LIVE);
    const kv = fakeKv();
    let now = 2_000_000;
    const deps = { kv, db: live.db, nowMs: () => now };
    await invalidateCloneBeaconCache(kv, TOKEN, now);
    now += 10;
    expect(await lookupCloneBeacon(deps, TOKEN)).not.toBeNull();
    resetCloneBeaconLookupCache();
    expect(await lookupCloneBeacon(deps, TOKEN)).not.toBeNull();
    expect(live.reads()).toBe(1);
  });

  it("memo expiry re-reads KV, and the same isolate never re-writes a KV key within 1.1 s", async () => {
    const live = countingDb(() => LIVE);
    const { kv, puts } = ttlKv();
    let now = 1_000_000;
    const deps = { kv, db: live.db, nowMs: () => now };
    await lookupCloneBeacon(deps, TOKEN);
    kv.store.clear();
    now += 60_500;
    await lookupCloneBeacon(deps, TOKEN);
    expect(live.reads()).toBe(2);
    expect(puts).toHaveLength(2);
  });

  it("invalidate drops the KV entry and the memo", async () => {
    const live = countingDb(() => LIVE);
    const kv = fakeKv();
    await lookupCloneBeacon({ kv, db: live.db }, TOKEN);
    await invalidateCloneBeaconCache(kv, TOKEN);
    expect(kv.store.has(cloneBeaconKvKey(TOKEN))).toBe(false);
    await lookupCloneBeacon({ kv, db: live.db }, TOKEN);
    expect(live.reads()).toBe(2);
  });

  it("a KV outage falls through to D1", async () => {
    const live = countingDb(() => LIVE);
    const kv = {
      get: async () => { throw new Error("kv down"); },
      put: async () => { throw new Error("kv down"); },
      delete: async () => { throw new Error("kv down"); },
    } as unknown as KVNamespace;
    expect(await lookupCloneBeacon({ kv, db: live.db }, TOKEN)).not.toBeNull();
    expect(live.reads()).toBe(1);
    expect(await invalidateCloneBeaconCache(kv, TOKEN)).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("migration 0351_clone_beacons", () => {
  const FILE = "0351_clone_beacons.sql";
  const MIGRATION = readFileSync(resolve(__dirname, "..", "migrations", FILE), "utf8");

  beforeEach(() => resetCloneBeaconLookupCache());

  it("applies on top of every earlier migration and is idempotent", () => {
    const raw = openMigratedDb({ exclude: [FILE, "0352_clone_beacon_hardening.sql", "0353_clone_beacon_capture_state.sql", "0354_clone_beacon_overflow.sql", "0355_clone_beacon_recheck_rr.sql"] });
    for (const stmt of splitStatements(MIGRATION)) raw.exec(stmt);
    for (const stmt of splitStatements(MIGRATION)) raw.exec(stmt);
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'clone_beacon%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual(["clone_beacon_hits", "clone_beacon_hosts", "clone_beacons"]);
    const pk = (raw.prepare("PRAGMA table_info(clone_beacon_hits)").all() as Array<{ name: string; pk: number }>)
      .filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    expect(pk).toEqual(["beacon_id", "host", "day", "kind"]);
  });

  it("enforces the kind CHECK (incl. ignored / unknown)", () => {
    const raw = openMigratedDb();
    const ins = (kind: string) => raw.prepare(
      `INSERT INTO clone_beacon_hits (beacon_id, host, day, kind, hits, first_seen, last_seen) VALUES ('t','h','2026-12-10','${kind}',1,'x','x')`,
    ).run();
    expect(() => ins("bogus")).toThrow(/CHECK/i);
    expect(() => ins("ignored")).not.toThrow();
    expect(() => ins("unknown")).not.toThrow();
  });

  it("hits upsert accumulates per kind and caps visitor_buckets; purge deletes old days", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const base = { beaconId: TOKEN, host: "clone.example.net", day: "2026-12-10", kind: "clone" as const };
    await cloneBeaconHitsUpsertStmt(d1, { ...base, hits: 3, firstSeen: "2026-12-10 10:00:00", lastSeen: "2026-12-10 10:00:30", visitorBuckets: 2 }).run();
    await cloneBeaconHitsUpsertStmt(d1, { ...base, hits: 2, firstSeen: "2026-12-10 10:01:00", lastSeen: "2026-12-10 10:01:30", visitorBuckets: VISITOR_BUCKET_CAP }).run();
    await cloneBeaconHitsUpsertStmt(d1, { ...base, kind: "unknown", hits: 1, firstSeen: "2026-12-10 10:02:00", lastSeen: "2026-12-10 10:02:00", visitorBuckets: 1 }).run();
    const rows = raw.prepare("SELECT kind, hits, first_seen, last_seen, visitor_buckets FROM clone_beacon_hits ORDER BY kind").all();
    expect(rows).toEqual([
      { kind: "clone", hits: 5, first_seen: "2026-12-10 10:00:00", last_seen: "2026-12-10 10:01:30", visitor_buckets: VISITOR_BUCKET_CAP },
      { kind: "unknown", hits: 1, first_seen: "2026-12-10 10:02:00", last_seen: "2026-12-10 10:02:00", visitor_buckets: 1 },
    ]);

    await cloneBeaconHitsUpsertStmt(d1, { ...base, day: "2026-06-12", hits: 1, firstSeen: "2026-06-12 00:00:00", lastSeen: "2026-06-12 00:00:00", visitorBuckets: 0 }).run();
    await cloneBeaconHitsUpsertStmt(d1, { ...base, day: "2026-06-13", hits: 1, firstSeen: "2026-06-13 00:00:00", lastSeen: "2026-06-13 00:00:00", visitorBuckets: 0 }).run();
    const purged = await purgeExpiredCloneBeaconHits(d1, "2026-12-10T05:00:00Z", 500);
    expect(purged).toEqual({ deleted: 1, batches: 1, more: false });
    const days = (raw.prepare("SELECT DISTINCT day FROM clone_beacon_hits ORDER BY day").all() as Array<{ day: string }>).map((r) => r.day);
    expect(days).toEqual(["2026-06-13", "2026-12-10"]);
  });

  it("claim is first-writer-wins and enforces the per-beacon per-day new-host cap", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const claim = (host: string, firstSeen = "2026-12-10 10:00:00", dailyCap = 3) =>
      cloneBeaconHostClaimStmt(d1, { orgId: 7, brandId: "b1", host, beaconId: TOKEN, firstSeen, dailyCap }).run();
    expect((await claim("a.example")).meta.changes).toBe(1);
    expect((await claim("a.example", "2026-12-10 11:00:00")).meta.changes).toBe(0); // already claimed
    expect((await claim("b.example")).meta.changes).toBe(1);
    expect((await claim("c.example")).meta.changes).toBe(1);
    expect(await cloneHostDailyCapReached(d1, TOKEN, "2026-12-10", 3)).toBe(true);
    expect((await claim("d.example")).meta.changes).toBe(0); // cap reached for the day
    expect((await claim("d.example", "2026-12-11 00:00:05")).meta.changes).toBe(1); // next day
    expect(await cloneHostDailyCapReached(d1, TOKEN, "2026-12-11", 3)).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("migration 0352_clone_beacon_hardening", () => {
  beforeEach(() => resetCloneBeaconLookupCache());

  it("adds display_host and the beacon-day-host index (additive); no realert columns", () => {
    const raw = openMigratedDb();
    const cols = (raw.prepare("PRAGMA table_info(clone_beacon_hosts)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["display_host", "alert_id", "first_seen"]));
    expect(cols).not.toContain("realerted_at");
    expect(cols).not.toContain("realert_alert_id");
    const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_clone_beacon_hits_beacon_day_host'").all();
    expect(idx).toHaveLength(1);
    const sql = readFileSync(resolve(__dirname, "..", "migrations", "0352_clone_beacon_hardening.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER\s+COLUMN/i);
    expect(sql).not.toMatch(/realert/);
  });

  it("per-beacon per-day distinct-host cap: hosts past the cap fold into (other); known hosts keep counting", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const up = (host: string, hostCap: number, day = "2026-12-10", kind: "clone" | "official" = "clone") =>
      cloneBeaconHitsUpsertStmt(d1, {
        beaconId: TOKEN, host, day, kind, hits: 1,
        firstSeen: `${day} 10:00:00`, lastSeen: `${day} 10:00:00`, visitorBuckets: 1,
      }, hostCap).run();
    await up("a.example", 2);
    await up("b.example", 2);
    await up("c.example", 2); // third distinct host → folded
    await up("d.example", 2); // folded too
    await up("a.example", 2, "2026-12-10", "official"); // known host, other kind: kept
    await up("c.example", 2, "2026-12-11"); // a new day starts fresh
    const rows = raw.prepare("SELECT host, day, kind, hits FROM clone_beacon_hits ORDER BY day, host, kind").all();
    expect(rows).toEqual([
      { host: "(other)", day: "2026-12-10", kind: "clone", hits: 2 },
      { host: "a.example", day: "2026-12-10", kind: "clone", hits: 1 },
      { host: "a.example", day: "2026-12-10", kind: "official", hits: 1 },
      { host: "b.example", day: "2026-12-10", kind: "clone", hits: 1 },
      { host: "c.example", day: "2026-12-11", kind: "clone", hits: 1 },
    ]);
    expect(CLONE_BEACON_HITS_DAILY_HOST_CAP).toBe(200);
  });

  it("the cap check is index-bounded (no table scan)", () => {
    const raw = openMigratedDb();
    const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${CLONE_BEACON_HITS_CAPPED_UPSERT_SQL}`)
      .all(TOKEN, TOKEN, "h", "2026-12-10", 7, "b1", "h", TOKEN, "2026-12-10", "", "(non-public)", "(other)", 200, 200, "h", "2026-12-10", "clone", 1, "x", "x", 1, 1000, 1000) as Array<{ detail: string }>)
      .map((r) => r.detail).join("\n");
    expect(plan).not.toMatch(/SCAN clone_beacon_hits(?! USING)/);
    expect(plan).not.toMatch(/SCAN clone_beacon_hosts(?! USING)/);
    expect(plan).toMatch(/idx_clone_beacon_hits_beacon_day_host/);
  });

  it("reserved hosts never count toward the distinct-host cap", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const day = "2026-12-10";
    const up = (host: string, kind: "clone" | "no_referrer" | "ignored" = "clone") =>
      cloneBeaconHitsUpsertStmt(d1, {
        beaconId: TOKEN, host, day, kind, hits: 1, firstSeen: `${day} 10:00:00`, lastSeen: `${day} 10:00:00`, visitorBuckets: 0,
      }, 2).run();
    await up("", "no_referrer");
    await up("(non-public)", "ignored");
    await up("a.example");
    await up("b.example"); // 2 real hosts: the reserved rows above did not use the cap
    await up("c.example"); // folded
    await up("d.example"); // folded; the (other) row itself is not counted either
    const hosts = (raw.prepare("SELECT host FROM clone_beacon_hits WHERE kind = 'clone' ORDER BY host").all() as Array<{ host: string }>).map((r) => r.host);
    expect(hosts).toEqual(["(other)", "a.example", "b.example"]);
  });

  it("official / allowlisted hosts never fold below the storage ceiling", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const day = "2026-12-10";
    const up = (host: string, kind: "clone" | "official" | "allowlisted") =>
      cloneBeaconHitsUpsertStmt(d1, {
        beaconId: TOKEN, host, day, kind, hits: 1, firstSeen: `${day} 10:00:00`, lastSeen: `${day} 10:00:00`, visitorBuckets: 0,
      }, 1).run();
    await up("forged1.example", "clone");
    await up("forged2.example", "clone"); // folded at cap 1
    await up("login.acme.com", "official");
    await up("partner.example", "allowlisted");
    const rows = raw.prepare("SELECT host, kind FROM clone_beacon_hits ORDER BY host").all();
    expect(rows).toEqual([
      { host: "(other)", kind: "clone" },
      { host: "forged1.example", kind: "clone" },
      { host: "login.acme.com", kind: "official" },
      { host: "partner.example", kind: "allowlisted" },
    ]);
    expect(CLONE_BEACON_HITS_DAILY_HOST_CEILING).toBe(1000);
  });

  it("a host already claimed for the beacon's org + brand never folds", async () => {
    const raw = openMigratedDb();
    const d1 = d1FromSqlite(raw);
    const day = "2026-12-10";
    await cloneBeaconHostClaimStmt(d1, { orgId: 7, brandId: "b1", host: "real-clone.example", beaconId: TOKEN, firstSeen: `${day} 09:00:00` }).run();
    const up = (host: string, owner?: { orgId: number; brandId: string; label: null }) =>
      cloneBeaconHitsUpsertStmt(d1, {
        beaconId: TOKEN, host, day, kind: "clone", hits: 1, firstSeen: `${day} 10:00:00`, lastSeen: `${day} 10:00:00`, visitorBuckets: 0, owner,
      }, 1).run();
    const owner = { orgId: 7, brandId: "b1", label: null };
    await up("forged.example", owner); // fills the cap
    await up("real-clone.example", owner); // claimed: kept
    await up("real-clone.example", { orgId: 8, brandId: "b1", label: null }); // other org: not claimed for it, but today's row already exists (PK seek) → kept
    await up("other.example", owner); // folded
    const hosts = (raw.prepare("SELECT host, hits FROM clone_beacon_hits ORDER BY host").all());
    expect(hosts).toEqual([
      { host: "(other)", hits: 1 },
      { host: "forged.example", hits: 1 },
      { host: "real-clone.example", hits: 2 },
    ]);
  });
});

describe.skipIf(!hasSqlite())("migration 0353_clone_beacon_capture_state", () => {
  it("adds capture_id / last_recapture_at / login_notified_capture_id and two partial indexes (additive)", () => {
    const raw = openMigratedDb();
    const cols = (raw.prepare("PRAGMA table_info(clone_beacon_hosts)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["capture_id", "last_recapture_at", "login_notified_capture_id"]));
    const idx = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'clone_beacon_hosts' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(["idx_clone_beacon_hosts_beacon_recapture", "idx_clone_beacon_hosts_capture"]));
    const sql = readFileSync(resolve(__dirname, "..", "migrations", "0353_clone_beacon_capture_state.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER\s+COLUMN/i);
    // Idempotent indexes; the ADD COLUMNs run once (migration runner).
    for (const stmt of splitStatements(sql).filter((x) => /CREATE INDEX/i.test(x))) raw.exec(stmt);
  });
});

describe.skipIf(!hasSqlite())("migration 0354_clone_beacon_overflow", () => {
  it("adds the overflow reservoir tables and the capture / day indexes (additive, idempotent)", () => {
    const raw = openMigratedDb();
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'clone_beacon_overflow%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual(["clone_beacon_overflow", "clone_beacon_overflow_seen"]);
    const idx = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_clone_beacon_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining([
      "idx_clone_beacon_overflow_capture", "idx_clone_beacon_overflow_day", "idx_clone_beacon_overflow_seen_day",
    ]));
    // The global re-check index was superseded by 0355's per-beacon one.
    expect(idx).not.toContain("idx_clone_beacon_hosts_recheck");
    const sql = readFileSync(resolve(__dirname, "..", "migrations", "0354_clone_beacon_overflow.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER\s+COLUMN/i);
    for (const stmt of splitStatements(sql)) raw.exec(stmt);
  });
});

describe.skipIf(!hasSqlite())("migration 0355_clone_beacon_recheck_rr", () => {
  it("adds the per-beacon re-check key index, the rescue_pending partial index and the rescue_attempts / rescue_last_attempt_at columns (additive, idempotent indexes)", () => {
    const raw = openMigratedDb();
    const idx = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_clone_beacon_hosts_beacon_recheck_key'").get() as { sql: string } | undefined;
    expect(idx?.sql).toMatch(/beacon_id,\s*COALESCE\(last_recapture_at,\s*first_seen\),\s*host/);
    expect(idx?.sql).toMatch(/WHERE alert_id IS NOT NULL/);
    const cols = raw.prepare("PRAGMA table_info(clone_beacon_overflow)").all() as Array<{ name: string; dflt_value: string | null; notnull: number }>;
    const ra = cols.find((c) => c.name === "rescue_attempts");
    expect(ra).toMatchObject({ dflt_value: "0", notnull: 1 });
    expect(cols.map((c) => c.name)).toContain("rescue_last_attempt_at");
    const pidx = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_clone_beacon_overflow_rescue_pending'").get() as { sql: string } | undefined;
    expect(pidx?.sql).toMatch(/WHERE outcome = 'rescue_pending'/);
    const sql = readFileSync(resolve(__dirname, "..", "migrations", "0355_clone_beacon_recheck_rr.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER\s+COLUMN/i);
    for (const stmt of splitStatements(sql).filter((x) => /CREATE INDEX/i.test(x))) raw.exec(stmt);
  });
});

describe("CloneBeaconHitCoalescer — flush every due key", () => {
  const T0 = Date.parse("2026-12-10T10:00:00Z");
  const h = (host: string) => ({ beaconId: TOKEN, host, day: "2026-12-10", kind: "clone" as const, bucket: null });

  it("a later hit on ANY key drains the tail of an idle key (not only its own key)", () => {
    const c = new CloneBeaconHitCoalescer();
    c.add(h("a.example"), T0);
    expect(c.drain(T0).map((d) => d.host)).toEqual(["a.example"]);
    c.add(h("a.example"), T0 + 1_000); // burst tail, then a.example goes quiet
    c.add(h("b.example"), T0 + COALESCE_FLUSH_INTERVAL_MS + 5);
    const out = c.drain(T0 + COALESCE_FLUSH_INTERVAL_MS + 5);
    expect(out.map((d) => [d.host, d.hits]).sort()).toEqual([["a.example", 1], ["b.example", 1]]);
  });

  it("max bounds one drain; the rest stay pending and due", () => {
    const c = new CloneBeaconHitCoalescer();
    for (const x of ["a", "b", "c"]) c.add(h(`${x}.example`), T0);
    expect(c.drain(T0, { max: 2 })).toHaveLength(2);
    expect(c.drain(T0, { max: 2 }).map((d) => d.host)).toEqual(["c.example"]);
  });

  it("carries the owner onto the delta", () => {
    const c = new CloneBeaconHitCoalescer();
    c.add({ ...h("a.example"), owner: { orgId: 7, brandId: "b1", label: "L" } }, T0);
    expect(c.drain(T0)[0]!.owner).toEqual({ orgId: 7, brandId: "b1", label: "L" });
  });
});
