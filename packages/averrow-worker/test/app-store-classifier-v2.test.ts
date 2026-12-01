/**
 * App-store classifier v2 (shadow) — lib/app-store-classifier-v2.ts,
 * handlers/appStoreV2Shadow.ts, and the scanner's listing-id fix.
 *
 * The 148 hand-labelled rows of the first live iOS ingest are the spec
 * (test/fixtures/app-store-v2-labelled.ts): every row must reproduce the
 * analyst prototype's verdict and rule, and the confusion targets must
 * hold — every F in an alert tier, no O and no U in one.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {}, DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
vi.mock("../src/lib/brand-scoring", () => ({ computeBrandExposureScore: vi.fn(async () => undefined) }));
const createAlert = vi.fn(async (..._args: unknown[]) => `alert-${createAlert.mock.calls.length}`);
vi.mock("../src/lib/alerts", () => ({ createAlert: (...args: unknown[]) => createAlert(...args) }));

import worker from "../src/index";
import {
  APP_STORE_GENERIC_BRANDS,
  APP_V2_ALERT_CLASSIFICATIONS,
  brandKeywordPhrases,
  classifyAppV2,
  isAppStoreEligibleBrand,
  isGenericBrand,
  loadVerifiedPublisherCounts,
  registeredDomain,
  stripCompanySuffix,
  wordIn,
  type AppListingV2,
  type AppStoreBrandV2,
} from "../src/lib/app-store-classifier-v2";
import { scanAppStoreForBrand, type BrandRow } from "../src/scanners/app-store-monitor";
import { buildAppStoreV2ShadowReport, handleAppStoreV2Shadow } from "../src/handlers/appStoreV2Shadow";
import type { ITunesApp } from "../src/feeds/itunes";
import type { Env } from "../src/types";
import { LABELLED_APP_ROWS, LABELLED_BRAND_KEYWORDS, LABELLED_NOW_MS, type LabelledAppRow } from "./fixtures/app-store-v2-labelled";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";

const alertTier = new Set<string>(APP_V2_ALERT_CLASSIFICATIONS);

function brandOf(row: LabelledAppRow, extra: Partial<AppStoreBrandV2> = {}): AppStoreBrandV2 {
  const kw = LABELLED_BRAND_KEYWORDS[row.brand];
  return {
    name: row.brand,
    canonical_domain: row.domain,
    aliases: kw?.aliases ?? [],
    brand_keywords: kw?.brand_keywords ?? [],
    official_apps: [],
    ...extra,
  };
}
function listingOf(row: LabelledAppRow): AppListingV2 {
  return {
    store: "ios", app_id: `app-${row.app_name}`, bundle_id: null, app_name: row.app_name,
    developer_name: row.developer_name, developer_id: row.developer_id, seller_url: row.seller_url,
    rating_count: row.rating_count, release_date: row.release_date,
  };
}
function classifyRow(row: LabelledAppRow, brandExtra: Partial<AppStoreBrandV2> = {}) {
  const counts = new Map<string, number>(row.verified_publisher ? [[row.developer_id, 3]] : []);
  return classifyAppV2(brandOf(row, brandExtra), listingOf(row), { publisherListingCounts: counts, nowMs: LABELLED_NOW_MS });
}

describe("classifyAppV2 — the 148 labelled rows", () => {
  it("has the analyst's 148 rows (3 F, 46 O, 96 U, 3 Q)", () => {
    const by: Record<string, number> = {};
    for (const r of LABELLED_APP_ROWS) by[r.label] = (by[r.label] ?? 0) + 1;
    expect(LABELLED_APP_ROWS).toHaveLength(148);
    expect(by).toEqual({ F: 3, O: 46, U: 96, Q: 3 });
  });

  for (const [i, row] of LABELLED_APP_ROWS.entries()) {
    it(`#${i} ${row.brand} / "${row.app_name}" by "${row.developer_name}" → ${row.expected.rule} ${row.expected.classification}`, () => {
      const v2 = classifyRow(row);
      expect({ classification: v2.classification, severity: v2.severity, rule: v2.rule }).toEqual(row.expected);
    });
  }

  it("meets the confusion-matrix targets: every F alerts, no O and no U alerts", () => {
    const alerted = (r: LabelledAppRow) => alertTier.has(classifyRow(r).classification);
    expect(LABELLED_APP_ROWS.filter((r) => r.label === "F").every(alerted)).toBe(true);
    expect(LABELLED_APP_ROWS.filter((r) => r.label === "O" && alerted(r)).map((r) => r.app_name)).toEqual([]);
    expect(LABELLED_APP_ROWS.filter((r) => r.label === "U" && alerted(r)).map((r) => r.app_name)).toEqual([]);
    // v1 alerted 93 of these rows with 3 genuine fakes (3.2%); v2 alerts 4: 3 F + 1 Q (XYZShareFile).
    const v1Alerts = LABELLED_APP_ROWS.filter((r) => r.v1 === "impersonation");
    expect(v1Alerts.filter((r) => r.label === "F")).toHaveLength(3);
    expect(v1Alerts).toHaveLength(93);
    const v2Alerts = LABELLED_APP_ROWS.filter(alerted);
    expect(v2Alerts.map((r) => r.label).sort()).toEqual(["F", "F", "F", "Q"]);
  });

  it("covers every rule code the prototype exercises", () => {
    const rules = new Set(LABELLED_APP_ROWS.map((r) => classifyRow(r).rule));
    for (const rule of ["S0", "S1a", "S1b", "S1c", "S1e", "S2a", "S2b", "S2c", "S3c", "S3g", "S3h", "S3s", "S3t", "S3u"]) {
      expect(rules.has(rule as never), rule).toBe(true);
    }
  });

  it("records the evidence it decided on", () => {
    const statista = LABELLED_APP_ROWS.find((r) => r.app_name === "Statista")!;
    const v2 = classifyRow(statista);
    expect(v2).toMatchObject({ classification: "impersonation", severity: "CRITICAL", rule: "S3c" });
    expect(v2.evidence).toMatchObject({ brand_core: "statista", exact_name: true, new_release: true, low_ratings: true, generic_brand: false });
    expect(JSON.parse(JSON.stringify(v2.evidence))).toEqual(v2.evidence);
  });
});

describe("classifyAppV2 — targeted rules", () => {
  const now = LABELLED_NOW_MS;
  const base: AppListingV2 = {
    store: "ios", app_id: "1", bundle_id: "com.x.app", app_name: "", developer_name: null,
    developer_id: null, seller_url: null, rating_count: 0, release_date: "2026-10-01T00:00:00Z",
  };
  const brand = (name: string, domain: string, extra: Partial<AppStoreBrandV2> = {}): AppStoreBrandV2 =>
    ({ name, canonical_domain: domain, aliases: [], brand_keywords: [], official_apps: [], ...extra });
  const run = (b: AppStoreBrandV2, l: Partial<AppListingV2>, counts: Array<[string, number]> = []) =>
    classifyAppV2(b, { ...base, ...l }, { publisherListingCounts: new Map(counts), nowMs: now });

  it("normalises company suffixes (repeatedly, with a leading 'the')", () => {
    expect(stripCompanySuffix("SAP SE")).toBe("sap");
    expect(stripCompanySuffix("Adobe Inc.")).toBe("adobe");
    expect(stripCompanySuffix("BANK OCBC NISP, PT TBK")).toBe("bank ocbc nisp");
    expect(stripCompanySuffix("Sofia Larios, S.A.S.")).toBe("sofia larios");
    expect(stripCompanySuffix("ROSSMANN SUPERMARKETY DROGERYJNE POLSKA SP Z O O")).toBe("rossmann supermarkety drogeryjne polska");
    expect(stripCompanySuffix("The Standard Bank of South Africa Limited")).toBe("standard bank of south africa");
    expect(stripCompanySuffix("A2ZNEWS.COM, L.L.C.")).toBe("a2znews com");
  });

  it("matches whole words only, never raw substrings", () => {
    expect(wordIn("ross", "rossmann pl")).toBe(false);
    expect(wordIn("ross", "my ross med student portal")).toBe(true);
    expect(wordIn("palo alto networks", "palo alto networks inc")).toBe(true);
    expect(run(brand("Ross", "rossstores.com"), { app_name: "Rossmann PL", developer_name: "Someone" }).rule).toBe("S2a");
    expect(run(brand("Nist", "nist.gov"), { app_name: "Nistis: Fasting Timer", developer_name: "Little Theta LLC" }).rule).toBe("S2a");
    // Long distinctive cores still catch a run-together name ("XYZShareFile").
    expect(run(brand("ShareFile", "sharefile.com"), { app_name: "XYZShareFile", developer_name: "Dalian Co., Ltd." })).toMatchObject({ rule: "S3h", classification: "impersonation" });
  });

  it("treats the brand in the developer name as ownership, not impersonation", () => {
    expect(run(brand("Mizuho", "mizuho-fg.co.jp"), { app_name: "Mizuho - Token Digital", developer_name: "Banco Mizuho do Brasil SA" }))
      .toMatchObject({ classification: "legitimate", rule: "S1c" });
    // Brand word + a non-qualifier word: not strict ownership; new + low → HIGH (S3u).
    expect(run(brand("Aave", "aave.com"), { app_name: "Aave Pro", developer_name: "Aave Autoteenindus OU" }))
      .toMatchObject({ classification: "impersonation", severity: "HIGH", rule: "S3u" });
  });

  it("generic brands top out at suspicious, whatever the listing looks like", () => {
    for (const g of [...APP_STORE_GENERIC_BRANDS, "Abc"]) {
      const name = g.replace(/\b\w/g, (c) => c.toUpperCase());
      expect(isGenericBrand(name), name).toBe(true);
      const worst = run(brand(name, `${g.replace(/\s+/g, "")}.com`), {
        app_name: name, developer_name: "John Smith", rating_count: 0, release_date: "2026-11-20T00:00:00Z",
      });
      expect(alertTier.has(worst.classification), `${name} → ${worst.rule}`).toBe(false);
      expect(["suspicious", "unrelated", "third_party"]).toContain(worst.classification);
    }
  });

  it("never uses the canonical domain label or junk brand_keywords as match tokens", () => {
    // Domain label "schwab" alone is not a token for "Charles Schwab".
    expect(run(brand("Charles Schwab", "schwab.com"), { app_name: "Schwab Trader", developer_name: "John Smith" }).rule).toBe("S2a");
    const junk = brand("Statista", "statista.com", {
      brand_keywords: ["data", "statista login", "Statista Sign In", "charts", "x"],
      aliases: ["Office", "login", "abc"],
    });
    expect(brandKeywordPhrases(junk)).toEqual([]);
    expect(run(junk, { app_name: "Office Data Charts", developer_name: "Someone" }).rule).toBe("S2a");
    expect(brandKeywordPhrases(brand("Oracle", "oracle.com", { brand_keywords: ["oracle cloud", "oracle"], aliases: ["Big Red"] })))
      .toEqual(["big red", "oracle cloud"]);
  });

  it("S1a needs >= 3 listings AND a brand word in the developer name", () => {
    const b = brand("Netflix", "netflix.net");
    const l = { app_name: "Into the Breach", developer_name: "Netflix, Inc.", developer_id: "d1" };
    expect(run(b, l, [["d1", 3]]).rule).toBe("S1a");
    expect(run(b, l, [["d1", 2]]).rule).not.toBe("S1a");
    expect(run(b, { ...l, developer_name: "Subset Games" }, [["d1", 9]]).rule).not.toBe("S1a");
    expect(run(b, { ...l, developer_id: null }, [["d1", 9]]).rule).not.toBe("S1a");
  });

  it("S1o: an official_apps bundle id / app id is official", () => {
    const b = brand("Statista", "statista.com", { official_apps: [{ platform: "ios", bundle_id: "COM.STATISTA.APP" }, { app_id: "77" }] });
    expect(run(b, { app_name: "Statista", bundle_id: "com.statista.app" }).rule).toBe("S1o");
    expect(run(b, { app_name: "Statista", bundle_id: null, app_id: "77" }).rule).toBe("S1o");
    expect(run({ ...b, official_apps: [{ platform: "google_play", bundle_id: "com.statista.app" }] }, { app_name: "Statista", bundle_id: "com.statista.app" }).rule).toBe("S3c");
  });

  it("S1b / S1d read the seller URL's registered domain", () => {
    expect(registeredDomain("https://www.absa.co.ug/talk-to-us/")).toBe("absa.co.ug");
    expect(registeredDomain("https://stripe.com")).toBe("stripe.com");
    expect(registeredDomain("not a url")).toBeNull();
    expect(run(brand("Salesforce", "salesforce.com"), { app_name: "Salesforce Spiff", developer_name: "Spiff, Inc.", seller_url: "https://www.salesforce.com/" }).rule).toBe("S1b");
    expect(run(brand("Absa", "absa.co.za"), { app_name: "Absa Kenya", developer_name: "Someone Else", seller_url: "https://www.absa.co.ke/" }).rule).toBe("S1d");
  });

  it("S0: curated and infrastructure-hostname brands are not eligible", () => {
    expect(isAppStoreEligibleBrand({ name: "A2z", canonical_domain: "a2z.com" })).toEqual({ eligible: false, reason: "curated_ineligible" });
    expect(isAppStoreEligibleBrand({ name: "Cdn", canonical_domain: "cdn.goog" })).toEqual({ eligible: false, reason: "infrastructure_hostname" });
    expect(isAppStoreEligibleBrand({ name: "Adobe", canonical_domain: "adobe.io" }).eligible).toBe(true);
    expect(isAppStoreEligibleBrand({ name: "Netflix", canonical_domain: "netflix.net" }).eligible).toBe(true);
    expect(run(brand("Cdn", "cdn.goog"), { app_name: "Cdn", developer_name: "x" })).toMatchObject({ classification: "suppressed", rule: "S0" });
  });

  it("a missing release date or rating count is handled (not new; null ratings count as low)", () => {
    const b = brand("Statista", "statista.com");
    expect(run(b, { app_name: "Statista", developer_name: "IMPERIOPAY LTD", release_date: null }).classification).not.toBe("impersonation");
    expect(run(b, { app_name: "Statista", developer_name: "IMPERIOPAY LTD", rating_count: null }).rule).toBe("S3c");
    expect(run(b, { app_name: "Statista", developer_name: "IMPERIOPAY LTD", release_date: "garbage" }).classification).not.toBe("impersonation");
  });
});

// ─── D1-backed ──────────────────────────────────────────────────

const app = (over: Partial<ITunesApp> = {}): ITunesApp => ({
  app_id: "111", bundle_id: "com.evil.acme", app_name: "Acme Wallet", developer_name: "Totally Acme Ltd",
  developer_id: "9", seller_url: null, app_url: "https://apps.apple.com/app/id111", icon_url: null,
  price: 0, currency: "USD", rating: 1, rating_count: 3, release_date: "2026-11-01T00:00:00Z",
  store_updated_at: null, version: "1.0", categories: ["Finance"], description: "Acme wallet", country: "US",
  ...over,
});

describe.skipIf(!hasSqlite())("D1: publisher counts, listing-id fix, backfill, report", () => {
  let raw: SqliteDb;
  let audit: SqliteDb;
  let env: Env;
  let log: StatementLogEntry[];

  const insertListing = (id: string, brandId: string, appId: string, devId: string | null, over: Record<string, unknown> = {}) => {
    const row = {
      id, brand_id: brandId, store: "ios", app_id: appId, app_name: "Acme Wallet", developer_name: "Totally Acme Ltd",
      developer_id: devId, rating_count: 3, release_date: "2026-11-01T00:00:00Z", classification: "impersonation",
      classified_by: "system", severity: "HIGH", ...over,
    };
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO app_store_listings (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...(Object.values(row) as Array<string | number | null>));
  };

  beforeEach(async () => {
    createAlert.mockClear();
    raw = openMigratedDb();
    log = [];
    const { DatabaseSync } = await import("node:sqlite");
    audit = new DatabaseSync(":memory:") as unknown as SqliteDb;
    audit.exec(`CREATE TABLE audit_log (id TEXT PRIMARY KEY, timestamp TEXT DEFAULT (datetime('now')), user_id TEXT,
      action TEXT NOT NULL, resource_type TEXT, resource_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT,
      outcome TEXT NOT NULL DEFAULT 'success')`);
    env = {
      AVERROW_INTERNAL_SECRET: "s3cret", DB: d1FromSqlite(raw, { log }), AUDIT_DB: d1FromSqlite(audit),
      CACHE: fakeKv(), AI_MODE: "rules_only",
    } as unknown as Env;
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.example', 'monitored')").run();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b2', 'Globex', 'globex.example', 'monitored')").run();
  });

  it("loadVerifiedPublisherCounts: one grouped statement, >= 3 only, chunked under the bind cap", async () => {
    for (const i of [1, 2, 3]) insertListing(`l1-${i}`, "b1", `a1-${i}`, "dev-a");
    for (const i of [1, 2]) insertListing(`l2-${i}`, "b1", `a2-${i}`, "dev-b");
    for (const i of [1, 2, 3, 4]) insertListing(`l3-${i}`, "b2", `a3-${i}`, "dev-a");
    for (const i of [1, 2, 3]) insertListing(`l4-${i}`, "b2", `a4-${i}`, null);
    const ids = ["b1", "b2", ...Array.from({ length: 93 }, (_, i) => `x${i}`)];
    log.length = 0;
    const counts = await loadVerifiedPublisherCounts(env.DB, ids);
    expect(counts.get("b1")).toEqual(new Map([["dev-a", 3]]));
    expect(counts.get("b2")).toEqual(new Map([["dev-a", 4]]));
    expect(log).toHaveLength(2);
    for (const e of log) {
      expect(e.sql).toMatch(/GROUP BY brand_id, developer_id/);
      expect((e.binds ?? []).length).toBeLessThanOrEqual(100);
    }
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${log[0]!.sql}`).all(...(log[0]!.binds as string[])) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" | ")).toMatch(/idx_app_store_listings_(brand|uniq)/);
  });

  it("alerts and results reference the STORED listing id, on insert and on re-ingest (bug #4)", async () => {
    const brand: BrandRow = { id: "b1", name: "Acme", domain: "acme.example", aliases: null, brand_keywords: null, official_apps: null };
    const first = await scanAppStoreForBrand(env, brand, { status: "ok", apps: [app()] }, { userId: "u1" });
    const stored = raw.prepare("SELECT id FROM app_store_listings WHERE brand_id = 'b1' AND app_id = '111'").get() as { id: string };
    expect(first.results[0]!.listing_id).toBe(stored.id);
    expect(createAlert).toHaveBeenCalledTimes(1);
    expect((createAlert.mock.calls[0]![1] as { sourceId: string }).sourceId).toBe(stored.id);

    const second = await scanAppStoreForBrand(env, brand, { status: "ok", apps: [app({ rating_count: 4 })] }, { userId: "u1" });
    expect(second.results[0]!.listing_id).toBe(stored.id);
    expect(createAlert).toHaveBeenCalledTimes(2);
    expect((createAlert.mock.calls[1]![1] as { sourceId: string }).sourceId).toBe(stored.id);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get() as { n: number }).n).toBe(1);
  });

  it("ingest writes v2 to the shadow columns only; v1 still decides", async () => {
    const brand: BrandRow = { id: "b1", name: "Acme", domain: "acme.example", aliases: null, brand_keywords: null, official_apps: null };
    await scanAppStoreForBrand(env, brand, { status: "ok", apps: [app()] }, { userId: "u1" });
    const row = raw.prepare(`SELECT classification, severity, classified_by, classification_v2, severity_v2, rule_v2, evidence_v2, classified_v2_at
      FROM app_store_listings WHERE app_id = '111'`).get() as Record<string, string>;
    // v1: brand word in app + developer name → impersonation (the very bug v2 fixes).
    expect(row).toMatchObject({ classification: "impersonation", classified_by: "system" });
    // v2: "Totally Acme Ltd" — brand in an unverified developer name, new, 3 ratings → S3u HIGH.
    expect(row).toMatchObject({ classification_v2: "impersonation", severity_v2: "HIGH", rule_v2: "S3u" });
    expect(JSON.parse(row.evidence_v2!)).toMatchObject({ brand_core: "acme", developer_tokens: ["acme"] });
    expect(row.classified_v2_at).toBeTruthy();
  });

  it("a v2 failure never fails the scan", async () => {
    raw.exec("ALTER TABLE app_store_listings RENAME COLUMN rule_v2 TO rule_v2_gone");
    const brand: BrandRow = { id: "b1", name: "Acme", domain: "acme.example", aliases: null, brand_keywords: null, official_apps: null };
    const r = await scanAppStoreForBrand(env, brand, { status: "ok", apps: [app()] }, { userId: "u1" });
    expect(r.results).toHaveLength(1);
    expect(createAlert).toHaveBeenCalledTimes(1);
  });

  const post = (qs: string, auth = "Bearer s3cret") =>
    handleAppStoreV2Shadow(new Request(`https://x/api/internal/app-store-classifier-v2/shadow-backfill${qs}`, { method: "POST", headers: { Authorization: auth } }), env,
      new URL(`https://x/api/internal/app-store-classifier-v2/shadow-backfill${qs}`));
  const body = async (r: Response) => ((await r.json()) as { data: Record<string, unknown> }).data;

  it("backfill: dry run by default, pages by cursor, skips manual rows, audits applied calls", async () => {
    insertListing("L1", "b1", "a1", "dev-a", { app_name: "Acme", developer_name: "Acme Corp" });          // S1c legitimate
    insertListing("L2", "b1", "a2", "dev-x", { app_name: "Acme Pay", developer_name: "John Smith" });     // S3h impersonation
    insertListing("L3", "b1", "a3", "dev-y", { app_name: "Weather", developer_name: "Weather Co" });      // S2a
    insertListing("L4", "b1", "a4", "dev-z", { classified_by: "manual" });

    const dry = await body(await post("?limit=2"));
    expect(dry).toMatchObject({ dry_run: true, scanned: 2, written: 0, next_cursor: "L2", done: false });
    expect((raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE classification_v2 IS NOT NULL").get() as { n: number }).n).toBe(0);
    expect((audit.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n).toBe(0);

    const p1 = await body(await post("?limit=2&dry_run=0"));
    expect(p1).toMatchObject({ dry_run: false, scanned: 2, written: 2, changed: 2, next_cursor: "L2" });
    const p2 = await body(await post("?limit=2&dry_run=0&cursor=L2"));
    expect(p2).toMatchObject({ scanned: 1, written: 1, next_cursor: null, done: true });

    const v2 = raw.prepare("SELECT id, classification, classification_v2, rule_v2 FROM app_store_listings ORDER BY id").all() as Array<Record<string, string | null>>;
    expect(v2).toEqual([
      { id: "L1", classification: "impersonation", classification_v2: "legitimate", rule_v2: "S1c" },
      { id: "L2", classification: "impersonation", classification_v2: "impersonation", rule_v2: "S3h" },
      { id: "L3", classification: "impersonation", classification_v2: "unrelated", rule_v2: "S2a" },
      { id: "L4", classification: "impersonation", classification_v2: null, rule_v2: null },
    ]);
    const audits = audit.prepare("SELECT action, resource_type, details FROM audit_log").all() as Array<{ action: string; details: string }>;
    expect(audits).toHaveLength(2);
    expect(audits[0]!.action).toBe("app_store_v2_shadow_backfill");
    expect(JSON.parse(audits[0]!.details)).toMatchObject({ scanned: 2, written: 2, next_cursor: "L2" });

    // Idempotent: a re-run changes nothing.
    expect(await body(await post("?limit=10&dry_run=0"))).toMatchObject({ scanned: 3, changed: 0 });
  });

  it("report: v1 × v2 confusion and open alerts v2 would dismiss, matched by source_id or details", async () => {
    insertListing("L1", "b1", "a1", "dev-a", { app_name: "Acme", developer_name: "Acme Corp" });
    insertListing("L2", "b1", "a2", "dev-x", { app_name: "Acme Pay", developer_name: "John Smith" });
    insertListing("L3", "b1", "a3", "dev-y", { app_name: "Weather", developer_name: "Weather Co", classification: "suspicious" });
    await post("?dry_run=0");
    const alert = (id: string, sourceId: string, appId: string, status = "new") =>
      raw.prepare(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, details, source_type, source_id, status)
        VALUES (?, 'b1', 'u1', 'app_store_impersonation', 'high', 't', 's', ?, 'app_store_monitor', ?, ?)`)
        .run(id, JSON.stringify({ store: "ios", app_id: appId }), sourceId, status);
    alert("A1", "L1", "a1");                 // real source_id → v2 legitimate → dismiss (S1c)
    alert("A2", "ghost-uuid", "a2");         // orphan source_id → details → v2 impersonation → keep
    alert("A3", "ghost-2", "a3");            // orphan → details → S2a → dismiss
    alert("A4", "ghost-3", "nope");          // no listing at all
    alert("A5", "L1", "a1", "resolved");     // closed: not counted
    raw.prepare(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, details, source_type, source_id, status)
      VALUES ('A6', 'b1', 'u1', 'app_store_impersonation', 'high', 't', 's', 'not json', 'app_store_monitor', 'ghost-4', 'new')`).run();

    const report = await buildAppStoreV2ShadowReport(env);
    expect(report.listings.confusion_system).toEqual({
      impersonation: { legitimate: 1, impersonation: 1 },
      suspicious: { unrelated: 1 },
    });
    expect(report.listings.system_without_v2).toBe(0);
    expect(report.listings.by_rule_v2).toEqual({ S1c: { legitimate: 1 }, S3h: { impersonation: 1 }, S2a: { unrelated: 1 } });
    expect(report.open_alerts).toEqual({
      total: 5, matched_via_source_id: 1, matched_via_details: 2, unmatched: 2,
      v2_not_computed: 0, v2_would_keep: 1, v2_would_dismiss: 2,
      would_dismiss_by_rule: { S1c: 1, S2a: 1 }, would_keep_by_rule: { S3h: 1 },
    });
  });

  it("routes: internal secret required; not under the OIDC-only /api/internal/app-store/ prefix", async () => {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const call = (method: string, path: string, auth?: string) =>
      worker.fetch(new Request(`https://averrow.com${path}`, { method, headers: auth ? { Authorization: auth } : {} }), env, ctx);
    expect((await call("GET", "/api/internal/app-store-classifier-v2/shadow-report")).status).toBe(401);
    expect((await call("POST", "/api/internal/app-store-classifier-v2/shadow-backfill", "Bearer wrong")).status).toBe(401);
    const ok = await call("GET", "/api/internal/app-store-classifier-v2/shadow-report", "Bearer s3cret");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { success: boolean }).success).toBe(true);
    const dry = await call("POST", "/api/internal/app-store-classifier-v2/shadow-backfill", "Bearer s3cret");
    expect(((await dry.json()) as { data: { dry_run: boolean } }).data.dry_run).toBe(true);
    // The secret still does not open the OIDC-only search prefix.
    expect((await call("GET", "/api/internal/app-store/v2-shadow-backfill", "Bearer s3cret")).status).not.toBe(200);
  });
});
