// Web Risk Lookup (uris.search) client, quotas and the google_safe_browsing
// feed. The quota counter is the real D1 UPSERT (api_quota_counters,
// migration 0338) run on node:sqlite with the schema derived from migrations/.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

vi.mock("../src/lib/google-service-account", () => ({
  hasServiceAccount: vi.fn(),
  getGoogleAccessToken: vi.fn(),
  invalidateGoogleAccessToken: vi.fn(),
}));
// The contact scan's RDAP age check — not under test here.
vi.mock("../src/lib/whois", () => ({ rdapLookup: async () => null }));

import {
  webRiskLookupMonthlyCap, webRiskLookupContactDailyCap,
  WEB_RISK_LOOKUP_MONTHLY_CAP_DEFAULT, WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_DEFAULT,
  MONTH_BUCKET, CONTACT_DAY_BUCKET, monthPeriod, dayPeriod,
  mapSearchResponse, reserveLookups, webRiskLookup, webRiskLookupsRemaining, withGsbVerdict,
  hoursInUtcMonth, hoursLeftInUtcMonth, daysLeftInUtcMonth, webRiskAllowancePace, readWebRiskAllowancePace,
  readWebRiskAllowancePaceOrThrow, readWebRiskAllowanceStatus, readWebRiskAllowanceStatusOrThrow,
  SYSTEMIC_REJECT_MIN_CALLS } from "../src/lib/web-risk-lookup";
import {
  checkGoogleSafeBrowsing, google_safe_browsing, gsbRunTarget, GSB_RUN_TARGET_MAX, GSB_FEED_LOOKUP_BUDGET_MS,
  GSB_UPDATE_BATCH_SIZE,
} from "../src/feeds/googleSafeBrowsing";
import { notifyContactSubmission, contactNotifyKey } from "../src/lib/contact-notify";
import { hasServiceAccount, getGoogleAccessToken, invalidateGoogleAccessToken } from "../src/lib/google-service-account";
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import type { Env } from "../src/types";
import type { FeedContext } from "../src/feeds/types";

const mockHasSA = vi.mocked(hasServiceAccount);
const mockToken = vi.mocked(getGoogleAccessToken);
const mockInvalidate = vi.mocked(invalidateGoogleAccessToken);

// ─── fakes ───────────────────────────────────────────────────────────

interface FakeKv { data: Map<string, string>; puts: string[] }

function fakeKv(seed: Record<string, string> = {}): FakeKv {
  return { data: new Map(Object.entries(seed)), puts: [] };
}

function kvBinding(kv: FakeKv) {
  return {
    get: async (key: string) => kv.data.get(key) ?? null,
    put: async (key: string, value: string) => { kv.puts.push(key); kv.data.set(key, value); },
    delete: async (key: string) => { kv.data.delete(key); },
  };
}

interface ThreatRow { id: string; malicious_url: string | null; malicious_domain: string | null }

/**
 * env.DB: statements on api_quota_counters (and the contact tables) run on
 * real SQLite; the feed's threats statements hit an in-memory fake that
 * records UPDATEs. `failQuota` makes every quota statement throw.
 */
function makeDb(raw: SqliteDb, rows: ThreatRow[] = [], opts: { failQuota?: boolean } = {}) {
  const real = d1FromSqlite(raw);
  const updates: { sql: string; binds: unknown[] }[] = [];
  const batchSizes: number[] = [];
  const selectBinds: unknown[][] = [];
  let selects = 0;
  const fakeStmt = (sql: string, binds: unknown[]) => ({
    all: async () => { selects++; selectBinds.push(binds); return { results: rows }; },
    run: async () => { updates.push({ sql, binds }); return { meta: { changes: 1 } }; },
    first: async () => ({ signals: 0 }),
  });
  const prepare = (sql: string) => {
    if (sql.includes("api_quota_counters")) {
      if (opts.failQuota) {
        const boom = async () => { throw new Error("D1 overloaded"); };
        const s = { bind: () => s, run: boom, first: boom, all: boom };
        return s;
      }
      return real.prepare(sql);
    }
    if (/contact_rate|lookalike_domains|feed_configs|FROM threats\s+WHERE\s+(\+?status)/.test(sql)) return real.prepare(sql);
    return { ...fakeStmt(sql, []), bind: (...binds: unknown[]) => fakeStmt(sql, binds) };
  };
  // The feed's write tail: statements run in order, one batch per round trip.
  const batch = async (stmts: Array<{ run: () => Promise<unknown> }>) => {
    batchSizes.push(stmts.length);
    const out: unknown[] = [];
    for (const st of stmts) out.push({ ...(await st.run() as object), results: [] });
    return out;
  };
  return { db: { prepare, batch } as unknown as D1Database, updates, selects: () => selects, selectBinds, batchSizes };
}

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const fetchedUrls = (): string[] => fetchMock.mock.calls.map((c) => String(c[0]));
const webRiskCalls = (): string[] => fetchedUrls().filter((u) => u.includes("googleapis.com"));

function listed(...threatTypes: string[]): Response {
  return new Response(JSON.stringify({ threat: { threatTypes, expireTime: "2026-12-01T00:00:00Z" } }), { status: 200 });
}
const notListed = (): Response => new Response("{}", { status: 200 });

let raw: SqliteDb;
let kv: FakeKv;

const used = (bucket = MONTH_BUCKET, period = monthPeriod(new Date())): number | null => {
  const r = raw.prepare("SELECT n FROM api_quota_counters WHERE bucket = ? AND period = ?").all(bucket, period) as Array<{ n: number }>;
  return r[0]?.n ?? null;
};
const setUsed = (n: number, bucket = MONTH_BUCKET, period = monthPeriod(new Date())): void => {
  raw.prepare(`INSERT INTO api_quota_counters (bucket, period, n) VALUES (?, ?, ?)
    ON CONFLICT(bucket, period) DO UPDATE SET n = excluded.n`).run(bucket, period, n);
};

function env(extra: Record<string, unknown> = {}, rows: ThreatRow[] = [], opts: { failQuota?: boolean } = {}) {
  const d = makeDb(raw, rows, opts);
  return { env: { CACHE: kvBinding(kv), DB: d.db, ...extra } as unknown as Env, ...d };
}

beforeEach(() => {
  mockHasSA.mockReset().mockReturnValue(true);
  mockToken.mockReset().mockResolvedValue({ access_token: "tok", project_id: "p" });
  mockInvalidate.mockReset().mockResolvedValue(undefined);
  fetchMock.mockReset().mockImplementation(async () => notListed());
  vi.stubGlobal("fetch", fetchMock);
  kv = fakeKv();
  if (hasSqlite()) raw = openDerivedDb(["api_quota_counters", "contact_rate", "threats", "lookalike_domains", "feed_configs"]);
});

afterEach(() => {
  // No test may ever reach the non-commercial v4 API or the Update API.
  for (const u of fetchedUrls()) {
    expect(u).not.toContain("safebrowsing.googleapis.com");
    expect(u).not.toContain("computeDiff");
    expect(u).not.toContain("hashes:search");
    if (u.includes("googleapis.com")) expect(u.startsWith("https://webrisk.googleapis.com/v1/uris:search?")).toBe(true);
  }
  vi.unstubAllGlobals();
});

// ─── cap parsing ─────────────────────────────────────────────────────

describe("cap overrides", () => {
  const e = (v: Record<string, string>) => v as unknown as Env;
  it("monthly: default 90,000, integer override, clamped to the 100,000 free tier", () => {
    expect(WEB_RISK_LOOKUP_MONTHLY_CAP_DEFAULT).toBe(90_000);
    expect(webRiskLookupMonthlyCap(e({}))).toBe(90_000);
    expect(webRiskLookupMonthlyCap(e({ WEB_RISK_LOOKUP_MONTHLY_CAP: "40" }))).toBe(40);
    expect(webRiskLookupMonthlyCap(e({ WEB_RISK_LOOKUP_MONTHLY_CAP: " 500 " }))).toBe(500);
    expect(webRiskLookupMonthlyCap(e({ WEB_RISK_LOOKUP_MONTHLY_CAP: "0" }))).toBe(0);
    expect(webRiskLookupMonthlyCap(e({ WEB_RISK_LOOKUP_MONTHLY_CAP: "250000" }))).toBe(100_000);
    for (const bad of ["-1", "1.5", "abc", "1e5"]) {
      expect(webRiskLookupMonthlyCap(e({ WEB_RISK_LOOKUP_MONTHLY_CAP: bad }))).toBe(90_000);
    }
  });

  it("contact daily: default 200, clamped to 1,000", () => {
    expect(WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_DEFAULT).toBe(200);
    expect(webRiskLookupContactDailyCap(e({}))).toBe(200);
    expect(webRiskLookupContactDailyCap(e({ WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "5" }))).toBe(5);
    expect(webRiskLookupContactDailyCap(e({ WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "50000" }))).toBe(1_000);
    expect(webRiskLookupContactDailyCap(e({ WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "x" }))).toBe(200);
  });

  it("periods are UTC month / day", () => {
    expect(monthPeriod(new Date("2026-11-30T23:59:59Z"))).toBe("2026-11");
    expect(dayPeriod(new Date("2026-12-01T00:00:00Z"))).toBe("2026-12-01");
  });
});

// ─── atomic counter ──────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("reserveLookups (D1 api_quota_counters)", () => {
  it("grants min(want, cap − n) and never more than the cap", async () => {
    const { env: en } = env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "10" });
    expect(await reserveLookups(en, 7)).toBe(7);
    expect(await reserveLookups(en, 7)).toBe(3);
    expect(await reserveLookups(en, 7)).toBe(0);
    expect(used()).toBe(10);
  });

  it("concurrent reservations together never exceed the cap", async () => {
    const { env: en } = env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "100" });
    const grants = await Promise.all(Array.from({ length: 50 }, () => reserveLookups(en, 3)));
    expect(grants.reduce((a, g) => a + (g ?? 0), 0)).toBe(100);
    expect(used()).toBe(100);
  });

  it("a cap lowered below n grants 0 and leaves n alone", async () => {
    setUsed(50);
    const { env: en } = env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "20" });
    expect(await reserveLookups(en, 5)).toBe(0);
    expect(used()).toBe(50);
  });

  it("contact reserves the daily bucket first, then the month", async () => {
    const { env: en } = env({ WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "4" });
    expect(await reserveLookups(en, 3, "contact")).toBe(3);
    expect(await reserveLookups(en, 3, "contact")).toBe(1);
    expect(await reserveLookups(en, 3, "contact")).toBe(0);
    expect(used(CONTACT_DAY_BUCKET, dayPeriod(new Date()))).toBe(4);
    expect(used()).toBe(4);
  });

  it("fails closed (null) on a D1 error", async () => {
    const { env: en } = env({}, [], { failQuota: true });
    expect(await reserveLookups(en, 5)).toBeNull();
    expect(await webRiskLookupsRemaining(en)).toBeNull();
  });
});

// ─── response mapping ────────────────────────────────────────────────

describe("mapSearchResponse", () => {
  it("maps {} to clean and a listed threat to its most severe type", () => {
    expect(mapSearchResponse({})).toEqual({ flagged: false, threatType: null, checked: true });
    expect(mapSearchResponse({ threat: { threatTypes: [] } })).toEqual({ flagged: false, threatType: null, checked: true });
    expect(mapSearchResponse({ threat: { threatTypes: ["SOCIAL_ENGINEERING"] } }))
      .toEqual({ flagged: true, threatType: "SOCIAL_ENGINEERING", checked: true });
    expect(mapSearchResponse({ threat: { threatTypes: ["UNWANTED_SOFTWARE", "MALWARE"] } }).threatType).toBe("MALWARE");
  });
});

// ─── checkGoogleSafeBrowsing / webRiskLookup ─────────────────────────

describe.skipIf(!hasSqlite())("checkGoogleSafeBrowsing via Web Risk", () => {
  it("sends one GET per URL to uris:search with a bearer token and the three threat types", async () => {
    fetchMock.mockImplementation(async (u) => (String(u).includes("bad.example") ? listed("SOCIAL_ENGINEERING") : notListed()));
    const r = await checkGoogleSafeBrowsing(["https://bad.example/a?x=1", "https://ok.example/"], env().env);
    expect(r).toEqual([
      { flagged: true, threatType: "SOCIAL_ENGINEERING", checked: true },
      { flagged: false, threatType: null, checked: true },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.searchParams.get("uri")).toBe("https://bad.example/a?x=1");
    expect(parsed.searchParams.getAll("threatTypes")).toEqual(["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"]);
    expect(init?.method).toBe("GET");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(used()).toBe(2);
    expect(kv.data.has("gsb:https://bad.example/a?x=1")).toBe(true);
  });

  it("returns checked=false on an HTTP error and does not cache it", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
    const r = await checkGoogleSafeBrowsing(["https://x.example/"], env().env);
    expect(r).toEqual([{ flagged: false, threatType: null, checked: false }]);
    expect(kv.data.has("gsb:https://x.example/")).toBe(false);
  });

  it("a 401/403 stops the run and drops the cached Google token", async () => {
    fetchMock.mockResolvedValue(new Response("denied", { status: 403 }));
    const urls = Array.from({ length: 30 }, (_, i) => `https://u${i}.example/`);
    const { verdicts, stats } = await webRiskLookup(env().env, urls);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4); // ≤ one in-flight wave
    expect(verdicts.every((x) => x.checked === false)).toBe(true);
    expect(stats.authFailed).toBe(true);
    expect(stats.deadlineSkipped).toBe(0);
    expect(mockInvalidate).toHaveBeenCalledWith(expect.anything(), "https://www.googleapis.com/auth/cloud-platform");
  });

  it("marks a 400 URI rejected, unless every call of a large run was rejected", async () => {
    fetchMock.mockImplementation(async (u) => (String(u).includes("weird") ? new Response("bad", { status: 400 }) : notListed()));
    const one = await webRiskLookup(env().env, ["https://weird.example/", "https://ok.example/"]);
    expect(one.verdicts[0]).toMatchObject({ checked: false, rejected: true });
    expect(one.verdicts[1]!.checked).toBe(true);

    fetchMock.mockResolvedValue(new Response("bad", { status: 400 }));
    const all = await webRiskLookup(env().env, Array.from({ length: 6 }, (_, i) => `https://w${i}.example/`));
    expect(all.stats.systemicReject).toBe(true);
    expect(all.verdicts.some((v) => v.rejected)).toBe(false);
  });

  it("a 404 is a wrong endpoint / project, not a per-URI answer: stops the run, stamps nothing", async () => {
    fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
    const r = await webRiskLookup(env().env, ["https://a.example/", "https://b.example/"]);
    expect(r.stats.authFailed).toBe(true);
    expect(r.verdicts.some((v) => v.rejected)).toBe(false);
  });

  it("withGsbVerdict: API rows show gsb_checked as 1 only when Google answered", () => {
    expect(withGsbVerdict({ id: "t", gsb_checked: 1 })).toEqual({ id: "t", gsb_checked: 1 });
    expect(withGsbVerdict({ id: "t", gsb_checked: 2 })).toEqual({ id: "t", gsb_checked: 0 }); // rejected ≠ clean
    expect(withGsbVerdict({ id: "t", gsb_checked: 0 })).toEqual({ id: "t", gsb_checked: 0 });
    expect(withGsbVerdict({ id: "t" })).toEqual({ id: "t" }); // no key → untouched
    expect(withGsbVerdict(null)).toBeNull();
  });

  it("de-duplicates URLs and reserves only what it calls", async () => {
    const r = await checkGoogleSafeBrowsing(["https://a.example/", "https://a.example/", "https://b.example/"], env().env);
    expect(r).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(used()).toBe(2);
  });

  it("answers cache hits without a call, a token, or a reservation", async () => {
    kv = fakeKv({ "gsb:https://a.example/": JSON.stringify({ flagged: true, threatType: "MALWARE", checked: true }) });
    const r = await checkGoogleSafeBrowsing(["https://a.example/"], env().env);
    expect(r).toEqual([{ flagged: true, threatType: "MALWARE", checked: true }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockToken).not.toHaveBeenCalled();
    expect(used()).toBeNull();
  });

  it("useCache:false neither reads nor writes the gsb: cache", async () => {
    kv = fakeKv({ "gsb:https://a.example/": JSON.stringify({ flagged: false, threatType: null, checked: true }) });
    fetchMock.mockResolvedValue(listed("MALWARE"));
    const r = await checkGoogleSafeBrowsing(["https://a.example/", "https://planted.example/"], env().env, { useCache: false, purpose: "contact" });
    expect(r[0]!.flagged).toBe(true);
    expect(kv.puts.filter((k) => k.startsWith("gsb:"))).toEqual([]);
    expect(kv.data.has("gsb:https://planted.example/")).toBe(false);
  });

  it("makes no call at the monthly cap", async () => {
    setUsed(90_000);
    const r = await checkGoogleSafeBrowsing(["https://a.example/"], env().env);
    expect(r).toEqual([{ flagged: false, threatType: null, checked: false }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls only up to the cap and leaves the rest unchecked", async () => {
    setUsed(9);
    const r = await checkGoogleSafeBrowsing(["https://a.example/", "https://b.example/", "https://c.example/"],
      env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "10" }).env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r.map((x) => x.checked)).toEqual([true, false, false]);
    expect(used()).toBe(10);
  });

  it("cap 0 makes no call and mints no token", async () => {
    const r = await checkGoogleSafeBrowsing(["https://a.example/"], env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "0" }).env);
    expect(r[0]!.checked).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockToken).not.toHaveBeenCalled();
  });

  it("fails closed when the counter cannot be reached", async () => {
    const r = await checkGoogleSafeBrowsing(["https://a.example/"], env({}, [], { failQuota: true }).env);
    expect(r[0]!.checked).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns checked=false without a token and reserves nothing", async () => {
    mockToken.mockResolvedValue(null);
    const { verdicts, stats } = await webRiskLookup(env().env, ["https://a.example/"]);
    expect(verdicts[0]!.checked).toBe(false);
    expect(stats.noToken).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(used()).toBeNull();
  });

  it("starts no call after the deadline and counts only those as deadline skips", async () => {
    const { verdicts, stats } = await webRiskLookup(env().env, ["https://a.example/", "https://b.example/"], { deadline: Date.now() - 1 });
    expect(verdicts.every((v) => !v.checked)).toBe(true);
    expect(stats.deadlineSkipped).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();

    setUsed(90_000 - 1);
    const capped = await webRiskLookup(env().env, ["https://c.example/", "https://d.example/"]);
    expect(capped.stats.capped).toBe(true);
    expect(capped.stats.deadlineSkipped).toBe(0);
  });
});

// ─── contact path: daily bucket survives notify refunds ──────────────

describe.skipIf(!hasSqlite())("contact-form lookups", () => {
  it("failed sends refund the notify slot but lookups stay bounded by the daily bucket", async () => {
    fetchMock.mockImplementation(async (u) =>
      String(u).includes("googleapis.com") ? notListed() : new Response(JSON.stringify({ message: "boom" }), { status: 500 }));
    const { env: en } = env({
      RESEND_API_KEY: "re_test",
      GOOGLE_SERVICE_ACCOUNT_JSON: "{}",
      WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "5",
    });
    for (let i = 0; i < 6; i++) {
      const status = await notifyContactSubmission(en, {
        id: `s${i}`, name: "V", email: "v@visitor.example", company: null, companySize: null, interest: null, domain: null,
        message: `see https://a${i}-visit.com/x https://b${i}-visit.com/y https://c${i}-visit.com/z`,
      });
      expect(status).toBe("failed");
    }
    const counter = raw.prepare("SELECT n FROM contact_rate WHERE key = ?").all(contactNotifyKey()) as Array<{ n: number }>;
    expect(counter[0]?.n ?? 0).toBe(0); // every slot refunded
    expect(webRiskCalls()).toHaveLength(5); // 18 links wanted, daily bucket allows 5
    expect(used(CONTACT_DAY_BUCKET, dayPeriod(new Date()))).toBe(5);
    expect(kv.puts.filter((k) => k.startsWith("gsb:"))).toEqual([]);
  });
});

// ─── the feed ────────────────────────────────────────────────────────

function feedCtx(en: Env): FeedContext {
  return { env: en, feedName: "google_safe_browsing", feedUrl: "" };
}

const ROWS: ThreatRow[] = [
  { id: "t1", malicious_url: "https://bad.example/login", malicious_domain: null },
  { id: "t2", malicious_url: null, malicious_domain: "ok.example" },
];

describe.skipIf(!hasSqlite())("google_safe_browsing feed", () => {
  it("marks flagged and clean rows when Web Risk answered, reserving the run in one statement", async () => {
    const { env: en, updates } = env({}, ROWS);
    fetchMock.mockImplementation(async (u) => (String(u).includes("bad.example") ? listed("MALWARE") : notListed()));
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res).toMatchObject({ itemsFetched: 2, itemsNew: 1, itemsDuplicate: 1, itemsError: 0 });
    const marked = updates.filter((u) => u.sql.includes("gsb_checked = 1"));
    expect(marked.map((u) => u.binds.at(-1))).toEqual(["t1", "t2"]);
    expect(marked[0]!.binds[0]).toBe("MALWARE");
    expect(used()).toBe(2);
  });

  it("stamps a rejected (400) URL gsb_checked = 2 and leaves transient errors at 0", async () => {
    const { env: en, updates } = env({}, ROWS);
    fetchMock.mockImplementation(async (u) =>
      String(u).includes("bad.example") ? new Response("bad", { status: 400 }) : new Response("err", { status: 503 }));
    await google_safe_browsing.ingest(feedCtx(en));
    expect(updates).toHaveLength(1);
    expect(updates[0]!.sql).toContain("gsb_checked = 2");
    expect(updates[0]!.sql).toContain("AND gsb_checked = 0");
    expect(updates[0]!.binds).toEqual(["t1"]);
  });

  it("never marks a row it could not check (HTTP 5xx), without throwing", async () => {
    const { env: en, updates } = env({}, ROWS);
    fetchMock.mockResolvedValue(new Response("err", { status: 503 }));
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(updates).toEqual([]);
    expect(res.itemsError).toBe(2);
  });

  it("throws on a 401/403 so the breaker fires", async () => {
    const { env: en, updates } = env({}, ROWS);
    fetchMock.mockResolvedValue(new Response("denied", { status: 401 }));
    await expect(google_safe_browsing.ingest(feedCtx(en))).rejects.toThrow(/401\/403/);
    expect(updates).toEqual([]);
  });

  it("throws when no token can be minted", async () => {
    mockToken.mockResolvedValue(null);
    const { env: en } = env({}, ROWS);
    await expect(google_safe_browsing.ingest(feedCtx(en))).rejects.toThrow(/access token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("at the cap: no SELECT, no call, nothing marked, no throw", async () => {
    setUsed(90_000);
    const { env: en, updates, selects } = env({}, ROWS);
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res.itemsFetched).toBe(0);
    expect(selects()).toBe(0);
    expect(updates).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("counter unreachable: fails closed, nothing marked, no throw", async () => {
    const { env: en, updates, selects } = env({}, ROWS, { failQuota: true });
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res.itemsFetched).toBe(0);
    expect(selects()).toBe(0);
    expect(updates).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cap reached mid-run: only answered rows are marked, no throw", async () => {
    setUsed(9);
    // Contact cap 0 → no contact reserve, so the 1 lookup left is spendable.
    const { env: en, updates } = env({ WEB_RISK_LOOKUP_MONTHLY_CAP: "10", WEB_RISK_LOOKUP_CONTACT_DAILY_CAP: "0" }, ROWS);
    await google_safe_browsing.ingest(feedCtx(en));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(updates.map((u) => u.binds.at(-1))).toEqual(["t1"]);
  });

  it("binds the paced run target as the SELECT LIMIT", async () => {
    const now = new Date("2026-12-11T13:07:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    let selectBinds: unknown[][];
    try {
      const e = env({}, ROWS);
      selectBinds = e.selectBinds;
      await google_safe_browsing.ingest(feedCtx(e.env));
    } finally {
      vi.useRealTimers();
    }
    const expected = gsbRunTarget(90_000, now, WEB_RISK_LOOKUP_CONTACT_DAILY_CAP_DEFAULT).target;
    expect(expected).toBe(Math.ceil((90_000 - 21 * 200) / 491));
    expect(selectBinds).toHaveLength(1);
    expect(selectBinds[0]).toEqual([expected]);
    expect(expected).toBeGreaterThan(0);
    expect(expected).toBeLessThanOrEqual(GSB_RUN_TARGET_MAX);
  });

  it("the contact reserve eating the rest of the month: no SELECT, no call, no throw", async () => {
    setUsed(90_000 - 5); // 5 left, far below days-left × 200
    const { env: en, updates, selects } = env({}, ROWS);
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res.itemsFetched).toBe(0);
    expect(selects()).toBe(0);
    expect(updates).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing without a service account", async () => {
    mockHasSA.mockReturnValue(false);
    const { env: en, selects } = env({}, ROWS);
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res.itemsFetched).toBe(0);
    expect(selects()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── static guards ───────────────────────────────────────────────────

const SRC = resolve(__dirname, "..", "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const srcFiles = walk(SRC)
  .filter((p) => /\.(ts|js)$/.test(p))
  .map((p) => ({ rel: relative(SRC, p).split("\\").join("/"), text: readFileSync(p, "utf8") }))
  .filter((f) => !f.rel.startsWith("feeds/_archive/")); // excluded from the build (tsconfig)

describe("static guards", () => {
  it("no live code references safebrowsing.googleapis.com/v4, threatLists:computeDiff or hashes:search", () => {
    const offenders = srcFiles
      .filter((f) => /safebrowsing\.googleapis\.com\/v4|:computeDiff|hashes:search|GOOGLE_SAFE_BROWSING_KEY\b(?!\?: string)/.test(
        f.text.replace(/^\s*(\/\/|\*).*$/gm, ""),
      ))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it("gsb_checked is never exposed or summed raw (2 = attempted, unanswerable, NOT clean)", () => {
    // identityDetections reads it as `row.gsb_checked === 1` — safe.
    const offenders = srcFiles
      .filter((f) => f.rel !== "handlers/identityDetections.ts")
      .filter((f) => /\bt\.gsb_checked\s*,|SUM\(\s*gsb_checked\s*\)/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});

// ─── monthly allowance pacing ────────────────────────────────────────

const at = (iso: string): Date => new Date(iso);

describe("UTC month calendar helpers", () => {
  it("hours in month: 31 / 30 / 28 / 29 days", () => {
    expect(hoursInUtcMonth(at("2026-12-11T13:07:00Z"))).toBe(744);
    expect(hoursInUtcMonth(at("2026-11-30T23:59:59Z"))).toBe(720);
    expect(hoursInUtcMonth(at("2026-02-01T00:00:00Z"))).toBe(672);
    expect(hoursInUtcMonth(at("2028-02-15T12:00:00Z"))).toBe(696);
  });

  it("hours left counts the current run; last hour of the month is 1", () => {
    expect(hoursLeftInUtcMonth(at("2026-12-11T13:07:00Z"))).toBe(491);
    expect(hoursLeftInUtcMonth(at("2026-12-31T23:07:00Z"))).toBe(1);
    expect(hoursLeftInUtcMonth(at("2026-12-31T23:59:59.999Z"))).toBe(1);
    expect(hoursLeftInUtcMonth(at("2027-01-01T00:07:00Z"))).toBe(744);
    expect(hoursLeftInUtcMonth(at("2026-02-01T00:07:00Z"))).toBe(672);
    expect(hoursLeftInUtcMonth(at("2026-02-28T23:07:00Z"))).toBe(1);
  });

  it("days left includes today", () => {
    expect(daysLeftInUtcMonth(at("2026-12-11T13:07:00Z"))).toBe(21);
    expect(daysLeftInUtcMonth(at("2026-12-31T23:07:00Z"))).toBe(1);
    expect(daysLeftInUtcMonth(at("2026-12-01T00:00:00Z"))).toBe(31);
    expect(daysLeftInUtcMonth(at("2026-02-01T00:07:00Z"))).toBe(28);
    expect(daysLeftInUtcMonth(at("2028-02-29T10:00:00Z"))).toBe(1);
    expect(daysLeftInUtcMonth(at("2026-11-30T10:00:00Z"))).toBe(1);
  });
});

describe("gsbRunTarget", () => {
  it("live 2026-12-11 13:07: ~68.5K left → ceil((68,561 − 21×200) / 491) = 132 per run", () => {
    const p = gsbRunTarget(68_561, at("2026-12-11T13:07:00Z"), 200);
    expect(p).toEqual({ target: Math.ceil((68_561 - 4_200) / 491), spendable: 64_361, contactReserve: 4_200, runsLeft: 491 });
    expect(p.target).toBe(132);
  });

  it("a fresh 31-day month: (90,000 − 31×200) / 744 ≈ 113", () => {
    expect(gsbRunTarget(90_000, at("2027-01-01T00:07:00Z"), 200).target).toBe(Math.ceil(83_800 / 744));
  });

  it("a fresh February: (90,000 − 28×200) / 672 ≈ 126", () => {
    expect(gsbRunTarget(90_000, at("2026-02-01T00:07:00Z"), 200).target).toBe(Math.ceil(84_400 / 672));
  });

  it("the last hour of the month spends what is left above the last day's reserve, up to the ceiling", () => {
    expect(gsbRunTarget(350, at("2026-12-31T23:07:00Z"), 200)).toMatchObject({ target: 150, runsLeft: 1, contactReserve: 200 });
    expect(gsbRunTarget(5_000, at("2026-12-31T23:07:00Z"), 200).target).toBe(GSB_RUN_TARGET_MAX);
  });

  it("clamps to the ceiling when a month was under-spent", () => {
    expect(gsbRunTarget(90_000, at("2026-12-28T00:07:00Z"), 200).target).toBe(GSB_RUN_TARGET_MAX);
  });

  it("remaining 0 → 0", () => {
    expect(gsbRunTarget(0, at("2026-12-11T13:07:00Z"), 200)).toMatchObject({ target: 0, spendable: 0, contactReserve: 0 });
  });

  it("the contact reserve eating everything → 0", () => {
    expect(gsbRunTarget(4_200, at("2026-12-11T13:07:00Z"), 200)).toMatchObject({ target: 0, spendable: 0, contactReserve: 4_200 });
    expect(gsbRunTarget(1, at("2026-12-31T23:07:00Z"), 200)).toMatchObject({ target: 0, contactReserve: 1 });
  });

  it("contact cap 0 → no reserve; any spendable lookup gives a target ≥ 1", () => {
    expect(gsbRunTarget(1, at("2026-12-01T00:07:00Z"), 0)).toMatchObject({ target: 1, contactReserve: 0, spendable: 1 });
  });

  it("never asks for more than is spendable, and the month's targets never exceed cap − reserve", () => {
    // Simulate a month in which every run spends its full target.
    let remaining = 90_000;
    let spent = 0;
    for (let h = 0; h < 744; h++) {
      const now = new Date(Date.UTC(2026, 11, 1, h, 7));
      const p = gsbRunTarget(remaining, now, 200);
      expect(p.target).toBeLessThanOrEqual(p.spendable);
      remaining -= p.target;
      spent += p.target;
    }
    expect(spent).toBeLessThanOrEqual(90_000 - 200);
    expect(spent).toBeGreaterThan(90_000 - 31 * 200 - 744);
  });

  it("normal pacing stays under the ceiling (31-, 30- and 28-day months, default caps)", () => {
    for (const iso of ["2027-01-01T00:07:00Z", "2026-11-01T00:07:00Z", "2026-02-01T00:07:00Z"]) {
      const t = gsbRunTarget(90_000, at(iso), 200).target;
      expect(t).toBeGreaterThanOrEqual(113);
      expect(t).toBeLessThan(GSB_RUN_TARGET_MAX);
    }
    expect(GSB_RUN_TARGET_MAX).toBe(250);
  });
});

describe("webRiskAllowancePace", () => {
  it("expected-by-now is the spendable allowance (cap − month's contact reserve) × elapsed fraction", () => {
    const p = webRiskAllowancePace(21_439, 90_000, 200, at("2026-12-11T13:00:00Z"));
    expect(p.hours_in_month).toBe(744);
    expect(p.hours_elapsed).toBe(253);
    expect(p.spendable_allowance).toBe(90_000 - 31 * 200);
    expect(p.expected_by_now).toBe(Math.round((90_000 - 31 * 200) * 253 / 744));
    expect(p.behind).toBe(false);
    expect(p.period).toBe("2026-12");
  });

  it("never behind inside the first 48 h", () => {
    expect(webRiskAllowancePace(0, 90_000, 200, at("2026-12-02T23:00:00Z")).behind).toBe(false);
    expect(webRiskAllowancePace(0, 90_000, 200, at("2026-12-03T00:00:00Z")).behind).toBe(true);
  });

  it("behind below 50% of expected, not at or above it", () => {
    const now = at("2026-12-11T13:00:00Z");
    const expected = webRiskAllowancePace(0, 90_000, 200, now).expected_by_now;
    expect(webRiskAllowancePace(Math.ceil(expected / 2), 90_000, 200, now).behind).toBe(false);
    expect(webRiskAllowancePace(Math.floor(expected / 2) - 1, 90_000, 200, now).behind).toBe(true);
  });

  it("a small cap at or below the contact reserve leaves nothing to spend: never behind", () => {
    // 1,000 cap, 31 days × 200 contact reserve → the feed's gsbRunTarget is 0 all month.
    const p = webRiskAllowancePace(0, 1_000, 200, at("2026-12-20T00:00:00Z"));
    expect(p.spendable_allowance).toBe(0);
    expect(p.expected_by_now).toBe(0);
    expect(p.pct_of_expected).toBeNull();
    expect(p.behind).toBe(false);
    expect(gsbRunTarget(1_000, at("2026-12-01T00:07:00Z"), 200).target).toBe(0);
  });

  it("a small cap above the reserve is measured against what the feed can spend", () => {
    // cap 10,000 − 6,200 reserve = 3,800 spendable; ~19 days in → ~2,300 expected.
    const now = at("2026-12-20T00:00:00Z");
    const p = webRiskAllowancePace(1_500, 10_000, 200, now);
    expect(p.spendable_allowance).toBe(3_800);
    expect(p.behind).toBe(false); // > 50% of 3,800 × 456/744, though < 50% of 10,000 × 456/744
    expect(1_500).toBeLessThan(0.5 * 10_000 * 456 / 744);
  });

  it("contact cap 0 → the whole cap is spendable", () => {
    expect(webRiskAllowancePace(0, 90_000, 0, at("2026-12-11T13:00:00Z")).spendable_allowance).toBe(90_000);
  });

  it("cap 0 is never behind and has no pct", () => {
    const p = webRiskAllowancePace(0, 0, 200, at("2026-12-20T00:00:00Z"));
    expect(p.behind).toBe(false);
    expect(p.pct_of_expected).toBeNull();
  });
});

describe.skipIf(!hasSqlite())("readWebRiskAllowancePace", () => {
  it("reads the month counter with one PK read; null when unreadable", async () => {
    setUsed(1_234);
    const { env: en } = env();
    expect(await readWebRiskAllowancePace(en)).toMatchObject({ used: 1_234, cap: 90_000 });
    const { env: broken } = env({}, [], { failQuota: true });
    expect(await readWebRiskAllowancePace(broken)).toBeNull();
  });

  it("the OrThrow reader throws on a D1 error and on a non-finite counter", async () => {
    const { env: broken } = env({}, [], { failQuota: true });
    await expect(readWebRiskAllowancePaceOrThrow(broken)).rejects.toThrow(/overloaded/);
    const weird = {
      CACHE: kvBinding(kv),
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: "12" }) }) }) },
    } as unknown as Env;
    await expect(readWebRiskAllowancePaceOrThrow(weird)).rejects.toThrow(/not a finite number/);
    expect(await readWebRiskAllowancePace(weird)).toBeNull();
  });
});

describe.skipIf(!hasSqlite())("allowance status gate", () => {
  const pauseFeed = (reason: string): void => {
    raw.prepare(`INSERT INTO feed_configs (feed_name, display_name, source_url, schedule_cron, enabled, paused_reason)
      VALUES ('google_safe_browsing', 'GSB', '', '*/30 * * * *', 0, ?)`).run(reason);
  };

  it("enabled with a service account → pace", async () => {
    setUsed(42);
    const { env: en } = env();
    expect(await readWebRiskAllowanceStatus(en)).toMatchObject({ disabled_reason: null, pace: { used: 42 } });
  });

  it("manually disabled → feed_manually_disabled, no pace (read from feed_configs, or passed in)", async () => {
    pauseFeed("manual:owner paused");
    const { env: en } = env();
    expect(await readWebRiskAllowanceStatus(en)).toEqual({ disabled_reason: "feed_manually_disabled", pace: null });
    expect(await readWebRiskAllowanceStatusOrThrow(en)).toEqual({ disabled_reason: "feed_manually_disabled", pace: null });
    const { env: en2 } = env();
    expect(await readWebRiskAllowanceStatus(en2, { feedManuallyDisabled: true }))
      .toEqual({ disabled_reason: "feed_manually_disabled", pace: null });
  });

  it("an auto-paused feed is still measured (only manual: pauses are deliberate)", async () => {
    pauseFeed("auto:consecutive_failures");
    const { env: en } = env();
    expect((await readWebRiskAllowanceStatus(en)).disabled_reason).toBeNull();
  });

  it("no service account → no_service_account, no pace", async () => {
    mockHasSA.mockReturnValue(false);
    const { env: en } = env();
    expect(await readWebRiskAllowanceStatus(en)).toEqual({ disabled_reason: "no_service_account", pace: null });
  });

  it("OrThrow surfaces a counter error; the safe reader gives pace null", async () => {
    const { env: broken } = env({}, [], { failQuota: true });
    await expect(readWebRiskAllowanceStatusOrThrow(broken)).rejects.toThrow(/overloaded/);
    expect(await readWebRiskAllowanceStatus(broken)).toEqual({ disabled_reason: null, pace: null });
  });
});

// ─── outage detection (M2) ───────────────────────────────────────────

const manyRows = (n: number): ThreatRow[] =>
  Array.from({ length: n }, (_, i) => ({ id: `r${i}`, malicious_url: `https://u${i}.example/`, malicious_domain: null }));

describe.skipIf(!hasSqlite())("feed outage: every call failed", () => {
  it(`throws when ≥ ${SYSTEMIC_REJECT_MIN_CALLS} calls all answered 5xx`, async () => {
    const { env: en, updates } = env({}, manyRows(SYSTEMIC_REJECT_MIN_CALLS));
    fetchMock.mockResolvedValue(new Response("err", { status: 503 }));
    await expect(google_safe_browsing.ingest(feedCtx(en))).rejects.toThrow(/every Web Risk call failed/);
    expect(updates).toEqual([]);
  });

  it("throws when every call failed at the network layer", async () => {
    const { env: en } = env({}, manyRows(6));
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(google_safe_browsing.ingest(feedCtx(en))).rejects.toThrow(/every Web Risk call failed/);
  });

  it("throws when a 429 stopped a run in which every call failed (even < 5 calls)", async () => {
    const { env: en } = env({}, manyRows(20));
    fetchMock.mockResolvedValue(new Response("slow down", { status: 429 }));
    await expect(google_safe_browsing.ingest(feedCtx(en))).rejects.toThrow(/rate-limited \(429\)/);
    const r = await webRiskLookup(env().env, ["https://a.example/"]);
    expect(r.stats).toMatchObject({ rateLimited: true, systemicError: true });
  });

  it("does not throw when at least one call succeeded", async () => {
    const { env: en, updates } = env({}, manyRows(6));
    fetchMock.mockImplementation(async (u) => (String(u).includes("u0.example") ? notListed() : new Response("e", { status: 503 })));
    const res = await google_safe_browsing.ingest(feedCtx(en));
    expect(res.itemsError).toBe(5);
    expect(updates.map((u) => u.binds.at(-1))).toEqual(["r0"]);
  });

  it("does not throw on < 5 failed calls without a 429 (transient)", async () => {
    const { env: en } = env({}, manyRows(SYSTEMIC_REJECT_MIN_CALLS - 1));
    fetchMock.mockResolvedValue(new Response("err", { status: 500 }));
    await expect(google_safe_browsing.ingest(feedCtx(en))).resolves.toMatchObject({ itemsError: SYSTEMIC_REJECT_MIN_CALLS - 1 });
  });

  it("an all-400 run stays systemicReject (its own message), not systemicError", async () => {
    const r = await webRiskLookup(env().env, manyRows(6).map((t) => t.malicious_url!));
    expect(r.stats.systemicReject).toBe(false); // fetch default: 200
    fetchMock.mockResolvedValue(new Response("bad", { status: 400 }));
    const r2 = await webRiskLookup(env().env, manyRows(6).map((t) => t.malicious_url!));
    expect(r2.stats).toMatchObject({ systemicReject: true, systemicError: false });
  });

  it("a quota stop is not a failure: no calls, no throw", async () => {
    setUsed(90_000);
    const { env: en } = env({}, manyRows(10));
    await expect(google_safe_browsing.ingest(feedCtx(en))).resolves.toMatchObject({ itemsFetched: 0 });
  });
});

// ─── post-lookup tail budget (M1) ────────────────────────────────────

describe.skipIf(!hasSqlite())("feed write tail at the ceiling", () => {
  it("batches the ceiling's UPDATEs (≤ GSB_UPDATE_BATCH_SIZE per batch, no per-row round trips)", async () => {
    const { env: en, updates, batchSizes } = env({}, manyRows(GSB_RUN_TARGET_MAX));
    // Force the paced target up to the ceiling: an under-spent month's last hour.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - 30 * 60_000));
    try {
      const res = await google_safe_browsing.ingest(feedCtx(en));
      expect(res.itemsFetched).toBe(GSB_RUN_TARGET_MAX);
    } finally {
      vi.useRealTimers();
    }
    expect(updates).toHaveLength(GSB_RUN_TARGET_MAX);
    expect(batchSizes).toHaveLength(Math.ceil(GSB_RUN_TARGET_MAX / GSB_UPDATE_BATCH_SIZE));
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(GSB_UPDATE_BATCH_SIZE);
    // ≤ 10 D1 round trips for the tail; KV puts are one parallel wave.
    expect(batchSizes.length).toBeLessThanOrEqual(10);
    expect(kv.puts.filter((k) => k.startsWith("gsb:"))).toHaveLength(GSB_RUN_TARGET_MAX);
  });

  it("a flagged threat's escalation UPDATE runs in the same batch, after its gsb UPDATE, with the guard", async () => {
    const { env: en, updates } = env({}, ROWS);
    fetchMock.mockImplementation(async (u) => (String(u).includes("bad.example") ? listed("MALWARE") : notListed()));
    await google_safe_browsing.ingest(feedCtx(en));
    expect(updates.map((u) => u.binds.at(-1))).toEqual(["t1", "t1", "t2"]);
    expect(updates[1]!.sql).toMatch(/SET severity = 'critical', confidence_score = 99/);
    expect(updates[1]!.sql).toMatch(/>= 3/);
    expect(updates[1]!.sql).toMatch(/RETURNING id/);
  });

  it("the lookup budget starts after the KV cache pass", async () => {
    // Each cache get advances the clock 1 s: 150 gets = 150 s > the 100 s
    // budget. A deadline started before the pass would make no call at all.
    const rows = manyRows(150);
    const { env: en, updates } = env({}, rows);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-31T23:30:00Z"));
    const slowKv = {
      ...kvBinding(kv),
      get: async () => { vi.setSystemTime(Date.now() + 1_000); return null; },
    };
    try {
      await google_safe_browsing.ingest(feedCtx({ ...en, CACHE: slowKv } as unknown as Env));
    } finally {
      vi.useRealTimers();
    }
    expect(150 * 1_000).toBeGreaterThan(GSB_FEED_LOOKUP_BUDGET_MS);
    expect(webRiskCalls()).toHaveLength(150);
    expect(updates).toHaveLength(150);
  });
});
