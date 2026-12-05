/**
 * App-store classifier v2 (shadow) — the alert-precision rules of
 * 2026-12-02: name vs description lures, nominative / companion (S2n), the
 * widened event rule (S2d), the own-label seller cap (S2o), the S3h context
 * gate, genericness v2 (dictionary, dispersion, dominance), the watchlist
 * hygiene S0, and the server-derived search terms.
 *
 * Acceptance sets: the analyst's 146 hand-labelled alert-tier rows
 * (test/fixtures/app-store-v2-alerts-labelled.ts, 3 genuine fakes in 146
 * before this change) and a synthetic impostor set
 * (test/fixtures/app-store-v2-impostors.ts) that must keep alerting.
 */
import { describe, it, expect } from "vitest";
import {
  APP_V2_ALERT_CLASSIFICATIONS,
  DISPERSION_MIN_CATEGORIES,
  DISPERSION_MIN_DEVELOPERS,
  DISPERSION_MIN_DEVELOPERS_WEAK,
  DISPERSION_MIN_CATEGORIES_WEAK,
  EMPTY_LISTING_STATS,
  SECTOR_CONTEXT_TERMS,
  classifyAppV2,
  sellerIsDeveloper,
  computeBrandListingStatsV2,
  digitFoldFor,
  genericnessV2,
  isAppStoreEligibleBrand,
  isCommonEnglishWord,
  lexicalClass,
  matchingSkeleton,
  prepareAppStoreBrandV2,
  type AppClassifyV2Context,
  type AppListingV2,
  type AppStoreBrandV2,
  type BrandListingStatsV2,
  type PreparedAppStoreBrandV2,
} from "../src/lib/app-store-classifier-v2";
import {
  allowedAppStoreSearchTerms,
  appStoreSearchTerms,
  brandNameGroupKey,
  genericContextTerm,
  groupAppStoreSchedules,
  primaryBrandOf,
  type AppStoreScheduleMember,
} from "../src/lib/app-store-search-terms";
import { EN_COMMON_WORDS_COUNT, EN_COMMON_WORDS_PACKED } from "../src/data/app-store-lexicon-en";
import { ALERT_LABELLED_BRANDS, ALERT_LABELLED_NOW_MS, ALERT_LABELLED_ROWS, type AlertLabelledRow } from "./fixtures/app-store-v2-alerts-labelled";
import { IMPOSTOR_CASES, IMPOSTOR_NOW_MS } from "./fixtures/app-store-v2-impostors";
import { PROD19_NOW_MS, PROD19_ROWS, type Prod19Row } from "./fixtures/app-store-v2-prod19-labelled";
import { PROD12_NOW_MS, PROD12_ROWS, type Prod12Row } from "./fixtures/app-store-v2-prod12-labelled";

const alertTier = new Set<string>(APP_V2_ALERT_CLASSIFICATIONS);
const DAY = 86_400_000;
const NOW = ALERT_LABELLED_NOW_MS;

// ─── The 146 labelled alert-tier rows ───────────────────────────

function classifyLabelled(row: AlertLabelledRow, opts: { withoutWatchlistHygiene?: boolean } = {}) {
  const b = ALERT_LABELLED_BRANDS[row.brand_id]!;
  const brand: AppStoreBrandV2 = {
    name: b.name, canonical_domain: b.canonical_domain, aliases: b.aliases, brand_keywords: b.brand_keywords,
    official_apps: b.official_apps, sector: b.sector, source: opts.withoutWatchlistHygiene ? null : b.source,
    tranco_rank: b.tranco_rank,
  };
  return classifyAppV2(prepareAppStoreBrandV2(brand, new Set(), b.stats), {
    store: "ios", app_id: row.app_id, bundle_id: row.bundle_id, app_name: row.app_name, developer_name: row.developer_name,
    developer_id: row.developer_id, seller_url: row.seller_url, rating_count: row.rating_count, release_date: row.release_date,
    description: row.description, categories: row.categories,
  }, { publishers: new Map(), trustedSellerDomains: new Set(), nowMs: NOW });
}

const bucket = (c: string) => (alertTier.has(c) ? "ALERT" : c === "suspicious" ? "REVIEW" : c === "suppressed" ? "SUPPRESSED" : "CLEAR");

describe("the analyst's 146 labelled alert-tier rows (prod 2026-12-02)", () => {
  it("has the 146 rows (3 F, 3 O, 85 U, 36 N, 17 P, 2 Q), every one alert-tier before this change", () => {
    const by: Record<string, number> = {};
    for (const r of ALERT_LABELLED_ROWS) by[r.label] = (by[r.label] ?? 0) + 1;
    expect(ALERT_LABELLED_ROWS).toHaveLength(146);
    expect(by).toEqual({ F: 3, O: 3, U: 85, N: 36, P: 17, Q: 2 });
    expect(ALERT_LABELLED_ROWS.every((r) => /HIGH|CRITICAL/.test(r.prod_v2))).toBe(true);
  });

  it("alerts on 4 rows, all 3 fakes; the hygiene S0 never hides the exact-name Statista fake", () => {
    const alerts = ALERT_LABELLED_ROWS.filter((r) => alertTier.has(classifyLabelled(r).classification));
    expect(alerts.map((r) => `${r.label} ${r.app_name} / ${r.developer_name}`).sort()).toEqual([
      "F Aave Pro / Aave Autoteenindus OU",
      "F Statista / IMPERIOPAY LTD",
      "F new balance store / Ahmed kouza",
      // Round 5 FN1: the exact name on a recycled build (bundle
      // com.WTS.WheelmarkTreasureSpoor), new, unrated, unanchored. The
      // analyst labelled it unclear (Q) but wants it alerting.
      "Q NorthernTrust / THE CANADIAN MENTAL HEALTH ASSOCIATION OTTAWA BRANCH",
      // No longer alerting (round 5): "Shein Orders" and "Social Security
      // Retirement" (R5: legal disclaimer + reseller / guide description) and
      // "Deutsche Bank Institute" (R3: Education / News for a bank) are review.
    ]);
    const capOf = (name: string) => classifyLabelled(ALERT_LABELLED_ROWS.find((r) => r.app_name === name)!).evidence.precision_cap;
    expect(capOf("Shein Orders")).toBe("informational_disclaimer");
    expect(capOf("Social Security Retirement")).toBe("informational_disclaimer");
    expect(capOf("Deutsche Bank Institute")).toBe("category_mismatch");
    const nt = classifyLabelled(ALERT_LABELLED_ROWS.find((r) => r.app_name === "NorthernTrust")!);
    expect([nt.classification, nt.severity, nt.rule, nt.evidence.bundle_mismatch]).toEqual(["impersonation", "HIGH", "S3c", true]);
    const statista = ALERT_LABELLED_ROWS.find((r) => r.label === "F" && r.app_name === "Statista")!;
    const v = classifyLabelled(statista);
    expect([v.classification, v.severity, v.rule]).toEqual(["impersonation", "CRITICAL", "S3c"]);
    expect(v.evidence).toMatchObject({ ineligible_reason: "tranco_unprofiled", hygiene_override: true });
    // The same alerts with or without the hygiene label.
    const without = ALERT_LABELLED_ROWS.filter((r) => alertTier.has(classifyLabelled(r, { withoutWatchlistHygiene: true }).classification));
    expect(without.map((r) => r.id8)).toEqual(alerts.map((r) => r.id8));
  });

  it("confusion matrix (label × bucket)", () => {
    const cm: Record<string, number> = {};
    for (const r of ALERT_LABELLED_ROWS) {
      const k = `${r.label} ${bucket(classifyLabelled(r).classification)}`;
      cm[k] = (cm[k] ?? 0) + 1;
    }
    expect(cm).toEqual({
      "F ALERT": 3,
      "O REVIEW": 2, "O SUPPRESSED": 1,
      "U CLEAR": 9, "U REVIEW": 63, "U SUPPRESSED": 13,
      "N CLEAR": 9, "N REVIEW": 25, "N SUPPRESSED": 2,
      "P CLEAR": 2, "P REVIEW": 15,
      "Q ALERT": 1, "Q REVIEW": 1,
    });
  });
});

// ─── Synthetic impostors ────────────────────────────────────────

describe("synthetic impostors keep alerting", () => {
  const run = (c: (typeof IMPOSTOR_CASES)[number]) => {
    const prepared = prepareAppStoreBrandV2(c.brand, c.generic ? new Set([c.brand.name.toLowerCase()]) : new Set(),
      { ...EMPTY_LISTING_STATS, ...c.stats });
    return classifyAppV2(prepared, {
      store: "ios", app_id: "x", bundle_id: c.bundle_id ?? null, app_name: c.app_name, developer_name: c.developer_name, developer_id: "d",
      seller_url: c.seller_url ?? null, rating_count: c.rating_count ?? 0,
      release_date: new Date(IMPOSTOR_NOW_MS - (c.release_days ?? 30) * DAY).toISOString(), description: c.description ?? null,
      categories: c.categories ?? null,
    }, { publishers: new Map(), trustedSellerDomains: new Set(), nowMs: IMPOSTOR_NOW_MS });
  };

  it(">= 30 cases across generic and distinctive brands; all but the documented gaps alert", () => {
    expect(IMPOSTOR_CASES.length).toBeGreaterThanOrEqual(30);
    const alerting = IMPOSTOR_CASES.filter((c) => alertTier.has(run(c).classification));
    // Round 5's third documented gap (R3 on an exact name in an implausible
    // category) is closed: R3 no longer caps an exact-name squat.
    const gaps = IMPOSTOR_CASES.filter((c) => c.known_gap).length;
    expect(gaps).toBe(2);
    expect(alerting.length).toBe(IMPOSTOR_CASES.length - gaps);
    // Every case with a plausible (or neutral) category keeps alerting.
    expect(IMPOSTOR_CASES.filter((c) => c.categories && !c.known_gap).length).toBeGreaterThanOrEqual(15);
    expect(IMPOSTOR_CASES.filter((c) => run(c).evidence.generic_brand).length).toBeGreaterThanOrEqual(8);
  });

  for (const c of IMPOSTOR_CASES) {
    it(`${c.brand.name} / "${c.app_name}" by "${c.developer_name}" → ${c.rule}${c.known_gap ? " (known gap: review)" : ""}`, () => {
      const v = run(c);
      expect(v.rule).toBe(c.rule);
      expect(v.classification).toBe(c.known_gap ? "suspicious" : "impersonation");
    });
  }
});

// ─── Rules ──────────────────────────────────────────────────────

const B = (name: string, domain: string, extra: Partial<AppStoreBrandV2> = {}): AppStoreBrandV2 =>
  ({ name, canonical_domain: domain, aliases: [], brand_keywords: [], official_apps: [], ...extra });
const L = (app_name: string, developer_name: string, over: Partial<AppListingV2> = {}): AppListingV2 => ({
  store: "ios", app_id: "1", bundle_id: null, app_name, developer_name, developer_id: "d1", seller_url: null,
  rating_count: 0, release_date: new Date(NOW - 30 * DAY).toISOString(), ...over,
});
const ctx = (over: Partial<AppClassifyV2Context> = {}): AppClassifyV2Context =>
  ({ publishers: new Map(), trustedSellerDomains: new Set(), nowMs: NOW, ...over });
const v = (brand: AppStoreBrandV2 | PreparedAppStoreBrandV2, listing: AppListingV2, c: AppClassifyV2Context = ctx()) => {
  const r = classifyAppV2(brand, listing, c);
  return [r.classification, r.severity, r.rule].join(" ");
};
const old = { release_date: new Date(NOW - 1500 * DAY).toISOString(), rating_count: 5000 };
const PAYPAL = B("PayPal", "paypal.com", { sector: "fintech" });
const AZURE = B("Azure", "azure.com", { sector: "tech" });

describe("S2n nominative / companion", () => {
  it("exam / certification prep", () => {
    expect(v(AZURE, L("AZ-900 Azure Fundamentals", "Davy Raitt", { release_date: new Date(NOW - 700 * DAY).toISOString() }))).toBe("third_party LOW S2n");
    expect(v(B("Boeing", "boeing.com"), L("Boeing 737 Tech Question Bank", "NexCode Systems LLC"))).toBe("suspicious MEDIUM S2n"); // brand-led, new: floor
    expect(v(B("Nvidia", "nvidia.com"), L("NVIDIA AI Infrastructure Exam", "EXAMCERT PTY LTD", old))).toBe("third_party LOW S2n");
    expect(classifyAppV2(AZURE, L("Azure Mastery", "Chris Harris", { description: "Practice exams for every Azure certification" }), ctx()).evidence.nominative)
      .toBeUndefined(); // the description alone is not exam prep
  });

  it("a companion noun next to the brand (within two words), never in a transactional name", () => {
    expect(v(B("Roku", "roku.com"), L("Roku TV Remote : TV Remote", "Naomi Walker", old))).toBe("third_party LOW S2n");
    expect(v(B("Docker", "docker.com"), L("Docker Monitor", "Appleberry Innovation Sdn Bhd", old))).toBe("third_party LOW S2n");
    expect(v(B("Twitch", "twitch.tv"), L("Twitch Deck Clash", "Zeeshan Sikandar", old))).toBe("third_party LOW S2n");
    // New + low-rated from an uncorroborated publisher: a companion noun is
    // self-declared, so no downgrade — the S3h gate decides (no context → review) …
    expect(v(B("Docker", "docker.com"), L("Docker Monitor", "Appleberry Innovation Sdn Bhd"))).toBe("suspicious MEDIUM S3h");
    // … and with context it alerts; a corroborated publisher keeps the downgrade.
    const coinbase = B("Coinbase", "coinbase.com", { sector: "crypto" });
    expect(v(coinbase, L("Coinbase Tracker", "Sam Lee", { description: "Follow bitcoin prices" }))).toBe("impersonation HIGH S3h");
    expect(v(coinbase, L("Coinbase Tracker", "Sam Lee", { description: "Follow bitcoin prices" }), ctx({ publishers: new Map([["d1", { listings: 2, anchored: true }]]) })))
      .toBe("third_party LOW S2n");
    // "for <brand>" gets the same gate (an S2n path: the name carries a transactional word, so S2b does not take it).
    expect(classifyAppV2(PAYPAL, L("Pay for PayPal", "Sam Lee", old), ctx()).evidence.nominative).toBe("for_brand");
    expect(classifyAppV2(PAYPAL, L("Pay for PayPal", "Sam Lee"), ctx()).rule).not.toBe("S2n");
    // live / bank / banking / trading / exchange / wallet are never companion names.
    for (const app of ["Ledger Live Manager", "Coinbase Exchange Tracker", "Coinbase Trading Notes", "Chase Bank Widget", "Chase Banking Tips"]) {
      expect(classifyAppV2(B(app.split(" ")[0]!, "x.com"), L(app, "Jane Doe", old), ctx()).rule, app).not.toBe("S2n");
    }
    for (const app of ["PayPal Account Monitor", "PayPal Card Tracker", "PayPal Rewards Tracker", "PayPal Official Guide"]) {
      expect(classifyAppV2(PAYPAL, L(app, "Jane Doe"), ctx()).rule, app).not.toBe("S2n");
    }
    expect(classifyAppV2(PAYPAL, L("PayPal Wallet Manager", "Jane Doe"), ctx()).rule).toBe("S2c"); // a name lure first
    expect(classifyAppV2(PAYPAL, L("Remote Jobs Daily PayPal Cash", "Jane Doe"), ctx()).rule).not.toBe("S2n"); // > 2 words away
  });

  it("a description disclaimer (established or corroborated listings only); a description credential keeps it at review; crypto seed phrases are exempt", () => {
    const tesla = B("Tesla", "tesla.com", { sector: "automotive" });
    expect(v(tesla, L("Tesla Owners Hub", "ufuk catalca", { ...old, description: "An unofficial app for Tesla drivers" }))).toBe("third_party LOW S2n");
    expect(v(tesla, L("Tesla Hub", "ufuk catalca", { ...old, description: "Not affiliated with Tesla, Inc." }))).toBe("third_party LOW S2n");
    expect(v(tesla, L("Tesla Hub", "ufuk catalca", { ...old, description: "Not affiliated with Tesla. Log in with your Tesla password" }))).toBe("suspicious MEDIUM S2n");
    const aave = B("Aave", "aave.com", { sector: "crypto" });
    const seed = { description: "Unofficial Aave tracker: enter your seed phrase to sync your positions and collateral" };
    expect(classifyAppV2(aave, L("Aave Positions", "Jane Doe", seed), ctx()).rule).not.toBe("S2n");
    expect(v(aave, L("Aave Positions", "Jane Doe", seed))).toBe("impersonation HIGH S3h");
    // Never for the exact name.
    expect(v(PAYPAL, L("PayPal", "Jane Doe", { description: "Unofficial" }))).toBe("impersonation CRITICAL S3c");
    // New + low-rated: a self-declared disclaimer does not downgrade.
    const ledger = B("Ledger", "ledger.com", { sector: "crypto" });
    expect(v(ledger, L("Ledger Live Manager", "Sam Lee", { description: "Unofficial companion: track your crypto tokens" }))).toBe("impersonation HIGH S3h");
    expect(v(B("Coinbase", "coinbase.com", { sector: "crypto" }), L("Coinbase Trader", "Sam Lee", { description: "An unofficial app to buy bitcoin" })))
      .toBe("impersonation HIGH S3h");
    expect(v(tesla, L("Tesla Hub", "ufuk catalca", { description: "Not affiliated with Tesla, Inc." }))).toBe("suspicious MEDIUM S3h");
  });
});

describe("S2d events, S2o own-label seller", () => {
  it("an organisation's event / programme app; new and unrated needs corroboration", () => {
    const mozilla = B("Mozilla", "mozilla.org", { sector: "tech" });
    expect(v(mozilla, L("Mozilla Festival", "Accelevents, Inc.", { release_date: new Date(NOW - 900 * DAY).toISOString() }))).toBe("third_party LOW S2d");
    expect(v(mozilla, L("Mozilla Festival", "Accelevents, Inc."), ctx({ publishers: new Map([["d1", { listings: 2, anchored: true }]]) })))
      .toBe("third_party LOW S2d");
    expect(v(mozilla, L("Mozilla Festival", "Accelevents, Inc."))).toBe("suspicious MEDIUM S3h");
    for (const w of ["2026", "Institute", "Convention", "Awards", "FYC", "Alumni", "Summit"]) {
      expect(v(B("Chubb", "chubb.com"), L(`Chubb ${w}`, "Event Org Ltd", old)), w).toBe("third_party LOW S2d");
    }
    expect(v(B("Chubb", "chubb.com"), L("Chubb Summit", "Jane Doe", old))).not.toBe("third_party LOW S2d"); // individual
  });

  it("an organisation selling from the brand's own label (any TLD): review; a new, low-rated one needs corroboration", () => {
    const kroger = B("Kroger", "kroger.com", { sector: "retail" });
    const aged = { release_date: new Date(NOW - 900 * DAY).toISOString(), rating_count: 12 };
    expect(v(kroger, L("Kroger Wellness Shop", "Patchboard, LLC", { seller_url: "https://www.kroger.com/f/x", description: "shopping deals and coupons", ...aged })))
      .toBe("suspicious MEDIUM S2o");
    expect(v(kroger, L("Kroger Wellness Shop", "Patchboard, LLC", { seller_url: "https://kroger.de/", description: "shopping deals", ...aged }))).toBe("suspicious MEDIUM S2o");
    // New + low-rated: S2o needs a corroborated publisher, so the tiers decide —
    // but since round 5 (R2) a seller on the brand's EXACT registrable domain
    // from an organisation, not the exact name, no lure, is capped at S2o; a
    // seller on another TLD of the label still reaches the tiers.
    expect(v(kroger, L("Kroger Wellness Shop", "Patchboard, LLC", { seller_url: "https://www.kroger.com/f/x", description: "shopping deals and coupons" })))
      .toBe("suspicious MEDIUM S2o");
    expect(v(kroger, L("Kroger Wellness Shop", "Patchboard, LLC", { seller_url: "https://kroger.de/", description: "shopping deals and coupons" })))
      .toBe("impersonation HIGH S3h");
    expect(v(kroger, L("Kroger Wellness Shop", "Patchboard, LLC", { seller_url: "https://kroger.de/", description: "shopping deals and coupons" }),
      ctx({ publishers: new Map([["d1", { listings: 2, anchored: true }]]) }))).toBe("suspicious MEDIUM S2o");
    // The exact name from a brand-like company on a lookalike TLD of the brand's label.
    expect(v(PAYPAL, L("PayPal", "Pay Holdings Ltd", { seller_url: "https://paypal.xyz/", rating_count: 3, release_date: new Date(NOW - 10 * DAY).toISOString() })))
      .toBe("impersonation CRITICAL S3c");
    // An ESTABLISHED organisation on the brand's label keeps S2o, exact name or not.
    expect(v(PAYPAL, L("PayPal", "Pay Holdings Ltd", { seller_url: "https://paypal.xyz/", ...aged }))).toBe("suspicious MEDIUM S2o");
    // A ccTLD on the brand's label never makes an unanchored, unestablished exact name regional.
    expect(v(PAYPAL, L("PayPal", "Pay Holdings Ltd", { seller_url: "https://paypal.de/", rating_count: 3, release_date: new Date(NOW - 10 * DAY).toISOString() })))
      .toBe("impersonation CRITICAL S3c");
    expect(classifyAppV2(PAYPAL, L("PayPal", "Pay Holdings Ltd", { seller_url: "https://paypal.de/", rating_count: 3 }), ctx()).evidence.regional).toBe(false);
    expect(v(PAYPAL, L("PayPal", "Pay Holdings Ltd", { seller_url: "https://paypal.de/", rating_count: 3 }),
      ctx({ publishers: new Map([["d1", { listings: 2, anchored: true }]]) }))).toBe("suspicious MEDIUM S2o");
    // Corroborated ownership still wins (S1b), and a name lure is not capped.
    expect(v(kroger, L("Kroger Pay", "Kroger Co", { seller_url: "https://www.kroger.com/", ...old }))).toBe("legitimate LOW S1b");
    expect(v(kroger, L("Kroger Free Coupons", "Patchboard, LLC", { seller_url: "https://www.kroger.com/" }))).toBe("impersonation HIGH S2c");
  });
});

describe("review round 3: regional cap, S2b gate", () => {
  const coinbase = B("Coinbase", "coinbase.com", { sector: "crypto" });
  it("a ccTLD seller on the brand's own label buys the regional cap only for an anchored or established publisher, at every tier", () => {
    const fresh = { seller_url: "https://coinbase.cm/", rating_count: 3, release_date: new Date(NOW - 10 * DAY).toISOString() };
    expect(v(coinbase, L("Coinbase Free Bitcoin", "Coin Holdings Ltd", fresh))).toBe("impersonation HIGH S2c");
    expect(classifyAppV2(coinbase, L("Coinbase Free Bitcoin", "Coin Holdings Ltd", fresh), ctx()).evidence.regional).toBe(false);
    // Anchored: regional (and the alert tier caps at review anyway).
    const anchored = ctx({ publishers: new Map([["d1", { listings: 2, anchored: true }]]) });
    expect(classifyAppV2(coinbase, L("Coinbase Free Bitcoin", "Coin Holdings Ltd", fresh), anchored).evidence.regional).toBe(true);
    expect(v(coinbase, L("Coinbase Free Bitcoin", "Coin Holdings Ltd", fresh), anchored)).toBe("suspicious MEDIUM S2c");
    // Statista Kenya from statista.co.ke by an unanchored company: no regional cap; without context
    // the S3h gate keeps it at review, with context it alerts.
    const st = B("Statista", "statista.com");
    const stKenya = { seller_url: "https://statista.co.ke/", release_date: new Date(NOW - 60 * DAY).toISOString() };
    expect(v(st, L("Statista Kenya", "IMPERIOPAY LTD", stKenya))).toBe("suspicious MEDIUM S3h");
    expect(v(st, L("Statista Kenya", "IMPERIOPAY LTD", { ...stKenya, description: "Data from statista.com" }))).toBe("impersonation HIGH S3h");
  });

  it("S2b (\"for <brand>\", learn, guide, news …) needs a corroborated publisher on a new, low-rated listing", () => {
    expect(v(coinbase, L("Tracker for Coinbase", "Sam Lee"))).toBe("suspicious MEDIUM S3h");
    expect(v(coinbase, L("Tracker for Coinbase", "Sam Lee", old))).toBe("third_party LOW S2b");
    expect(v(coinbase, L("Tracker for Coinbase", "Sam Lee"), ctx({ publishers: new Map([["d1", { listings: 1, anchored: true }]]) })))
      .toBe("third_party LOW S2b");
    expect(v(B("Php", "php.net"), L("Learn PHP Offline", "Shahbaz Khan", old))).toBe("third_party LOW S2b");
  });
});

describe("S3h context gate", () => {
  it("distinctive: brand-led + one sector term, the canonical domain or an individual's 'official app' claim", () => {
    const app = (description: string, dev = "Jane Doe") => v(PAYPAL, L("PayPal Cash", dev, { release_date: new Date(NOW - 200 * DAY).toISOString(), description }));
    expect(app("")).toBe("suspicious MEDIUM S3h");
    expect(app("Send money worldwide")).toBe("impersonation HIGH S3h");
    expect(app("Visit paypal.com")).toBe("impersonation HIGH S3h");
    expect(app("The official app for cash")).toBe("impersonation HIGH S3h");
    expect(app("The official app for cash", "Cash Apps Ltd")).toBe("suspicious MEDIUM S3h"); // an organisation's claim is not context
    // Not brand-led: never HIGH.
    expect(v(PAYPAL, L("Cash for PayPal Users", "Jane Doe", { description: "Send money" }))).not.toMatch(/^impersonation/);
    // S3c stays CRITICAL without context for a distinctive brand.
    expect(v(PAYPAL, L("PayPal", "Jane Doe"))).toBe("impersonation CRITICAL S3c");
  });

  it("generic: brand-led + >= 3 sector terms (or domain / official claim); else review, or unrelated when not brand-led", () => {
    const chase = prepareAppStoreBrandV2(B("Chase", "chase.com", { sector: "banking" }), new Set(),
      { ...EMPTY_LISTING_STATS, dispersionDevelopers: 6, dispersionCategories: 4 });
    expect(chase.genericReason).toBe("lexical");
    const vc = (l: AppListingV2) => { const r = classifyAppV2(chase, l, ctx()); return [r.classification, r.severity, r.rule].join(" "); };
    expect(vc(L("Chase", "Jane Doe", { description: "Online banking" }))).toBe("suspicious MEDIUM S3g");
    expect(vc(L("Chase", "Jane Doe", { description: "Online banking, savings and a credit card" }))).toBe("impersonation CRITICAL S3c");
    expect(vc(L("Chase Money", "Jane Doe", { release_date: new Date(NOW - 200 * DAY).toISOString(), description: "Visit chase.com" })))
      .toBe("impersonation HIGH S3h");
    expect(vc(L("Paper Chase Game", "Jane Doe", { description: "Online banking, savings and a credit card" }))).toBe("unrelated LOW S3g");
  });

  it("sector term lists are whole words / phrases of the description", () => {
    expect(SECTOR_CONTEXT_TERMS.banking).toContain("credit card");
    expect(SECTOR_CONTEXT_TERMS.banking).not.toContain("card");
    const r = classifyAppV2(PAYPAL, L("PayPal Cards", "Jane Doe", { description: "Tap any card to flip it. Transfer files." }), ctx());
    expect(r.evidence.sector_terms).toBe(0);
  });
});

// ─── Genericness v2 ─────────────────────────────────────────────

describe("genericness v2", () => {
  it("bundled lexicon: lowercase SCOWL <= 50 words, plain plurals, no proper nouns", () => {
    expect(EN_COMMON_WORDS_PACKED.length).toBeLessThan(250_000);
    expect(EN_COMMON_WORDS_COUNT).toBeGreaterThan(25_000);
    for (const w of ["compound", "crave", "checkpoint", "archive", "slate", "blur", "optimism", "telegraph", "windows", "travelers", "Lemonade"]) {
      expect(isCommonEnglishWord(w), w).toBe(true);
    }
    for (const w of ["paypal", "nexo", "aave", "monzo", "statista", "jupiter", "nissan", "kraken", "europa", "a11y", ""]) {
      expect(isCommonEnglishWord(w), w).toBe(false);
    }
    expect(lexicalClass("compound")).toBe("word");
    expect(lexicalClass("absa")).toBe("short");
    expect(lexicalClass("new balance")).toBe("phrase");
    expect(lexicalClass("state street")).toBe("phrase");
    expect(lexicalClass("deutsche bank")).toBeNull();
  });

  const stats = (over: Partial<BrandListingStatsV2>): BrandListingStatsV2 => ({ ...EMPTY_LISTING_STATS, ...over });
  it("dispersion: >= 8 developers across >= 5 categories; a word, a short core or a common phrase >= 5 across >= 3", () => {
    expect([DISPERSION_MIN_DEVELOPERS, DISPERSION_MIN_CATEGORIES, DISPERSION_MIN_DEVELOPERS_WEAK, DISPERSION_MIN_CATEGORIES_WEAK]).toEqual([8, 5, 5, 3]);
    const g = (name: string, s: Partial<BrandListingStatsV2>, extra: Partial<AppStoreBrandV2> = {}) =>
      genericnessV2(B(name, "x.com", extra), new Set(), stats(s));
    expect(g("Nexo", { dispersionDevelopers: 8, dispersionCategories: 5 })).toMatchObject({ generic: true, reason: "short_dispersion" });
    expect(g("Zentrix", { dispersionDevelopers: 8, dispersionCategories: 5 })).toMatchObject({ generic: true, reason: "dispersion" });
    expect(g("Zentrix", { dispersionDevelopers: 8, dispersionCategories: 4 })).toMatchObject({ generic: false });
    expect(g("Zentrix", { dispersionDevelopers: 7, dispersionCategories: 9 })).toMatchObject({ generic: false });
    expect(g("Aave", { dispersionDevelopers: 4, dispersionCategories: 4 })).toMatchObject({ generic: false });
    expect(g("Aave", { dispersionDevelopers: 5, dispersionCategories: 3 })).toMatchObject({ generic: true, reason: "short_dispersion" });
    expect(g("Aave", { dispersionDevelopers: 9 })).toMatchObject({ generic: false }); // a short core needs a category spread too
    expect(g("New Balance", { dispersionDevelopers: 5, dispersionCategories: 3 })).toMatchObject({ generic: true, reason: "phrase_dispersion" });
    expect(g("New Balance", { dispersionDevelopers: 4, dispersionCategories: 3 })).toMatchObject({ generic: false });
    // A dictionary word alone is never generic; with dispersion it is.
    for (const w of ["Compound", "Chase", "Target", "Visa", "Apple"]) {
      if (w === "Target") continue; // curated list
      expect(g(w, {}), w).toMatchObject({ generic: false });
    }
    expect(g("Compound", { dispersionDevelopers: 5, dispersionCategories: 3 })).toMatchObject({ generic: true, reason: "lexical" });
    expect(g("Compound", { dispersionDevelopers: 5, dispersionCategories: 2 })).toMatchObject({ generic: false });
    expect(g("Shell", {})).toMatchObject({ generic: true, reason: "curated" });
  });

  it("dominance: official_apps / an old 50K-rating owned listing beat every list; a Tranco rank <= 20,000 beats the data and dictionary signals only", () => {
    expect(genericnessV2(B("Shell", "shell.com"), new Set(), stats({ dominant: true }))).toMatchObject({ generic: false, dominant: true });
    expect(genericnessV2(B("Compound", "compound.finance", { official_apps: [{ app_id: "1" }] }))).toMatchObject({ generic: false, dominant: true });
    expect(genericnessV2(B("Zentrix", "z.com"), new Set(["zentrix"]), stats({ dominant: true }))).toMatchObject({ generic: false });
    const wordy = stats({ dispersionDevelopers: 9, dispersionCategories: 6 });
    expect(genericnessV2(B("Chase", "chase.com", { tranco_rank: 900 }), new Set(), wordy)).toMatchObject({ generic: false, dominant: true });
    expect(genericnessV2(B("Chase", "chase.com", { tranco_rank: 20_001 }), new Set(), wordy)).toMatchObject({ generic: true });
    expect(genericnessV2(B("Zentrix", "z.com", { tranco_rank: 50 }), new Set(["zentrix"]))).toMatchObject({ generic: false, dominant: true });
    // The curated lists stand (sentry.io ranks ~95, but "Sentry Insurance" is another company).
    expect(genericnessV2(B("Sentry", "sentry.io", { tranco_rank: 95 }))).toMatchObject({ generic: true, reason: "curated" });
    // "Chase" exact name from "Chase Mobile LLC", new and low-rated: alerts (S3u), never S1e unrelated.
    expect(v(B("Chase", "chase.com", { sector: "banking" }), L("Chase", "Chase Mobile LLC", { rating_count: 3, release_date: new Date(NOW - 10 * DAY).toISOString() })))
      .toBe("impersonation HIGH S3u");
    expect(v(B("Chase", "chase.com", { sector: "banking", tranco_rank: 900 }), L("Chase", "Chase Mobile LLC", { rating_count: 3, release_date: new Date(NOW - 10 * DAY).toISOString() })))
      .toBe("impersonation HIGH S3u");
  });

  it("listing stats: dominance and ownership need a strict developer; anchored and nominative names do not disperse", () => {
    const brand = B("Zentrix", "zentrix.com");
    const g = (developer_name: string, apps: string[], category = "Games", old_max_ratings = 0, developer_id: string | null = developer_name) =>
      ({ developer_id, developer_name, category, aged_app_names: apps, old_max_ratings });
    const s = computeBrandListingStatsV2(brand, [
      g("Zentrix Inc.", ["Zentrix"], "Finance", 80_000),
      g("Zentrix Fan Club", ["Zentrix Pro"], "Games", 90_000),
      g("A", ["Zentrix Run"], "Games"), g("A", ["Zentrix Run Plus"], "Music"),
      g("B", ["Zentrix Remote"]), g("C", ["Skins for Zentrix"]), g("D", ["Free Zentrix Coins"]),
      g("E", ["Zentrix Beats"], "Music"), g("F", ["Zentrix Trips"], "Travel", 0, "anchored"),
    ], new Set(["anchored"]));
    expect(s).toEqual({ dispersionDevelopers: 3, dispersionCategories: 2, dominant: true, ownedListing: true });
  });

  it("generic only raises the bar: a generic brand is never suppressed, and a name lure still alerts", () => {
    const compound = prepareAppStoreBrandV2(B("Compound", "compound.finance", { sector: "crypto" }), new Set(),
      stats({ dispersionDevelopers: 6, dispersionCategories: 4 }));
    expect(compound.generic).toBe(true);
    expect(classifyAppV2(compound, L("Compound Interest Calculator", "Jane Doe"), ctx()).classification).not.toBe("suppressed");
    expect(classifyAppV2(compound, L("Compound Airdrop", "Jane Doe"), ctx()).rule).toBe("S2c");
    expect(classifyAppV2(compound, L("Compound Airdrop", "Jane Doe"), ctx()).classification).toBe("impersonation");
  });
});

describe("S0 watchlist hygiene (shadow label only)", () => {
  it("a Tranco brand with no sector, no official apps and no owned listing is ineligible", () => {
    const pangle = { name: "Pangle", canonical_domain: "pangle.io", source: "tranco", sector: null, official_apps: [] };
    expect(isAppStoreEligibleBrand(pangle)).toEqual({ eligible: false, reason: "tranco_unprofiled" });
    expect(isAppStoreEligibleBrand({ ...pangle, sector: "tech" }).eligible).toBe(true);
    expect(isAppStoreEligibleBrand({ ...pangle, official_apps: [{ app_id: "1" }] }).eligible).toBe(true);
    expect(isAppStoreEligibleBrand(pangle, { ...EMPTY_LISTING_STATS, ownedListing: true }).eligible).toBe(true);
    expect(isAppStoreEligibleBrand({ ...pangle, source: "curated" }).eligible).toBe(true);
    expect(isAppStoreEligibleBrand({ ...pangle, source: null }).eligible).toBe(true);
  });

  it("never suppresses an exact-name S3c or a CRITICAL; suppresses everything else", () => {
    const pangle = B("Pangle", "pangle.io", { source: "tranco", sector: null });
    const r = (app: string, dev: string, over: Partial<AppListingV2> = {}) => classifyAppV2(pangle, L(app, dev, over), ctx());
    expect([r("Pangle", "Jane Doe").classification, r("Pangle", "Jane Doe").severity, r("Pangle", "Jane Doe").rule]).toEqual(["impersonation", "CRITICAL", "S3c"]);
    expect(r("Pangle", "Jane Doe").evidence).toMatchObject({ ineligible_reason: "tranco_unprofiled", hygiene_override: true });
    expect(r("Pangle Login", "Jane Doe").severity).toBe("CRITICAL"); // exact-name form + name lure → CRITICAL S2c
    expect(r("Pangle", "Jane Doe", { seller_url: "https://pangle.cn/" }).rule).toBe("S3c"); // regional cap: S3c kept at review
    for (const [app, dev] of [["Pangle - A Snail Pedometer", "SEUNGYONG HONG"], ["Pangle Promo Codes", "Jane Doe"], ["Pangle Pangle", "Chanhee Kang"]]) {
      const v = r(app!, dev!, { release_date: new Date(NOW - 200 * DAY).toISOString() });
      expect([v.classification, v.rule], app).toEqual(["suppressed", "S0"]);
    }
    // Hard ineligibility (curated / infrastructure) is never overridden.
    expect(classifyAppV2(B("Static", "static.microsoft"), L("Static", "Jane Doe"), ctx()).rule).toBe("S0");
  });
});

// ─── Search terms ───────────────────────────────────────────────

describe("server-derived search terms", () => {
  const wordy = { ...EMPTY_LISTING_STATS, dispersionDevelopers: 6, dispersionCategories: 4 };
  const terms = (b: AppStoreBrandV2, s = wordy) => appStoreSearchTerms(prepareAppStoreBrandV2(b, new Set(), s));

  it("every brand keeps its bare name; a generic one adds at most one context term", () => {
    expect(terms(PAYPAL)).toEqual(["PayPal"]);
    expect(terms(B("Compound", "compound.finance", { sector: "crypto" }))).toEqual(["Compound", "Compound crypto"]);
    expect(terms(B("Compound", "compound.finance", { sector: "crypto" }), EMPTY_LISTING_STATS)).toEqual(["Compound"]); // a word alone: not generic
    expect(terms(B("State Street", "statestreet.com", { sector: "banking" }))).toEqual(["State Street", "State Street bank"]);
    expect(terms(B("Jupiter", "jup.ag", { sector: "crypto" }))).toEqual(["Jupiter"]); // distinctive
    expect(genericContextTerm(B("Jupiter", "jup.ag", { sector: "crypto" }))).toBe("Jupiter crypto"); // sector word first
    expect(genericContextTerm(B("Jupiter", "jup.ag"))).toBe("jup"); // else a domain label that is not the name
    expect(genericContextTerm(B("Regions Bank", "regions.com", { sector: "banking" }))).toBeNull();
    expect(genericContextTerm(B("Checkpoint", "checkpoint.com"))).toBeNull();
    expect(terms(B("Checkpoint", "checkpoint.com"))).toEqual(["Checkpoint"]);
    expect(terms(B("Crave", "crave.ca", { sector: "entertainment" }))).toEqual(["Crave"]);
    // Curated generic: still the bare name first.
    expect(terms(B("Citizens Bank", "citizensbank.com", { sector: "banking" }))).toEqual(["Citizens Bank"]); // label = name, "bank" in it
    expect(terms(B("Nationwide", "nationwide.com", { sector: "insurance" }))).toEqual(["Nationwide", "Nationwide insurance"]);
    // A dominant brand searches its name only, even when the word is ordinary.
    expect(terms(B("Compound", "compound.finance", { sector: "crypto", official_apps: [{ app_id: "1" }] }))).toEqual(["Compound"]);
    expect(terms(B("Chase", "chase.com", { sector: "banking", tranco_rank: 900 }))).toEqual(["Chase"]);
  });

  it("the ingest's allowed set is exactly what /due hands out (the bare name is always in it)", () => {
    const compound = prepareAppStoreBrandV2(B("Compound", "compound.finance", { sector: "crypto" }), new Set(), wordy);
    expect(allowedAppStoreSearchTerms(compound)).toEqual(new Set(["Compound", "Compound crypto"]));
    const paypal = prepareAppStoreBrandV2(PAYPAL);
    expect(allowedAppStoreSearchTerms(paypal)).toEqual(new Set(["PayPal"]));
    expect(allowedAppStoreSearchTerms(paypal).has("PayPal payments")).toBe(false); // the generic term of a distinctive brand is NOT allowed
  });

  it("same-name groups: customer, then monitored, then the best Tranco rank, then id", () => {
    expect(brandNameGroupKey(" Mozilla ")).toBe(brandNameGroupKey("mozilla"));
    const rows = [
      { id: "b", tier: "tracked", tranco_rank: 1 },
      { id: "c", tier: "monitored", tranco_rank: 300 },
      { id: "a", tier: "monitored", tranco_rank: 90 },
      { id: "d", tier: "monitored", tranco_rank: null },
    ];
    expect(primaryBrandOf(rows).id).toBe("a");
    expect(primaryBrandOf([...rows, { id: "z", tier: "customer", tranco_rank: null }]).id).toBe("z");
    expect(primaryBrandOf([{ id: "y", tier: "monitored", tranco_rank: null }, { id: "x", tier: "monitored", tranco_rank: null }]).id).toBe("x");
  });

  it("group keys are Unicode-aware (SQLite lower / trim are ASCII-only)", () => {
    expect(brandNameGroupKey("ÖBB")).toBe(brandNameGroupKey("öbb"));
    expect(brandNameGroupKey("Škoda\u00a0Auto ")).toBe(brandNameGroupKey("škoda auto"));
    expect(brandNameGroupKey("ＡＢＣ")).toBe("abc");
  });

  it("only trusted, unclaimed rows group; everything else is searched alone", () => {
    const m = (id: string, name: string, groupable: boolean, extra: Partial<AppStoreScheduleMember> = {}): AppStoreScheduleMember =>
      ({ id, name, tier: "monitored", tranco_rank: null, due: true, groupable, ...extra });
    const groups = groupAppStoreSchedules([
      m("brand_mozilla_org", "Mozilla", true, { tranco_rank: 91 }),
      m("brand_mozilla_com", "mozilla", true, { tier: "tracked", tranco_rank: 284 }),
      m("brand_aaa_mozilla", "Mozilla", false), // e.g. created by the anonymous public monitor: sorts first by id
      m("brand_org_mozilla", "Mozilla", false), // claimed by an org: keeps its own search
    ]);
    expect(groups.get("brand_mozilla_org")!.map((x) => x.id).sort()).toEqual(["brand_mozilla_com", "brand_mozilla_org"]);
    expect(primaryBrandOf(groups.get("brand_mozilla_com")!).id).toBe("brand_mozilla_org");
    expect(groups.get("brand_aaa_mozilla")!.map((x) => x.id)).toEqual(["brand_aaa_mozilla"]);
    expect(groups.get("brand_org_mozilla")!.map((x) => x.id)).toEqual(["brand_org_mozilla"]);
  });
});

// ─── Round 5 (2026-12-02): the 19 prod rows still alerting ──────

function classifyProd19(row: Prod19Row) {
  const { stats, ...b } = row.brand;
  return classifyAppV2(prepareAppStoreBrandV2({ ...b, official_apps: [] }, new Set(), stats), {
    store: "ios", app_id: row.id8, bundle_id: row.bundle_id, app_name: row.app_name, developer_name: row.developer_name,
    developer_id: row.developer_id, seller_url: row.seller_url, rating_count: row.rating_count, release_date: row.release_date,
    description: row.description, categories: row.categories,
  }, { publishers: new Map(), trustedSellerDomains: new Set(), nowMs: PROD19_NOW_MS });
}

describe("round 5: the analyst's 19 prod rows v2 still rated impersonation", () => {
  it("has the 19 rows (3 F, 7 U, 3 N, 6 P)", () => {
    const by: Record<string, number> = {};
    for (const r of PROD19_ROWS) by[r.label] = (by[r.label] ?? 0) + 1;
    expect(PROD19_ROWS).toHaveLength(19);
    expect(by).toEqual({ F: 3, U: 7, N: 3, P: 6 });
  });

  // Round 6 (2026-12-05, owner-approved): the round-5 "known residual false
  // positive" Chubb Home Snap is a vendor build (Smart Picture Technologies'
  // ai.plnar.* namespace) and is now held at review by R8 vendor_namespace —
  // the vendor-footprint follow-up the analyst's proposed_fix pointed at. The
  // generated fixture keeps the analyst's round-5 `expected`; the override
  // below records the round-6 verdict.
  const ROUND6_EXPECTED: Record<string, string> = { "Chubb Home Snap": "suspicious MEDIUM" };

  it("alerts on 3: the 3 fakes (Chubb, the round-5 residual vendor build, is review since round 6 R8)", () => {
    const alerts = PROD19_ROWS.filter((r) => alertTier.has(classifyProd19(r).classification));
    expect(alerts.map((r) => `${r.label} ${r.app_name}`).sort()).toEqual([
      "F Aave Pro", "F Statista", "F new balance store",
    ]);
  });

  it("every row gets the analyst's verdict, through the cap the analyst proposed", () => {
    const cap: Record<string, string | undefined> = {
      "Ali Baba Mediterranean Grill": "category_mismatch", "Chubb Home Snap": "vendor_namespace",
      "Coles for Business Credit": "own_domain_seller", "Deutsche Bank Institute": "category_mismatch",
      "new balance store": undefined, "Aave Pro": undefined, "AAVE LINGO": "category_mismatch",
      "Shein Orders": "informational_disclaimer", "Social Security Retirement": "informational_disclaimer",
      "State Street Grill To Go": "category_mismatch", "Statista": undefined, "AIG Medical Indemnity": "own_domain_seller",
      "TESLA HOME": "namesake_developer", "Grand Cru Travelers": "namesake_developer", "Tuta": "category_mismatch",
      "Vanguard Overwatch": "namesake_developer", "Allstate Health Solutions": "regulated_publisher",
      "Zelle to BTC": "bridge_name", "JioBlackRock - Trade & Invest": "namesake_developer",
    };
    for (const r of PROD19_ROWS) {
      const got = classifyProd19(r);
      const [cls, sev] = (ROUND6_EXPECTED[r.app_name] ?? r.expected).split(" ");
      expect(`${got.classification} ${got.severity}`, r.app_name).toBe(`${cls} ${sev}`);
      if (r.expected.includes("(S2o)")) expect(got.rule, r.app_name).toBe("S2o");
      expect(got.evidence.precision_cap, r.app_name).toBe(cap[r.app_name]);
    }
  });
});

// ─── Round 6 (2026-12-05): 12 more prod rows ────────────────────

function classifyProd12(row: Prod12Row) {
  return classifyAppV2(prepareAppStoreBrandV2(row.brand, new Set(), row.stats), row.listing,
    { publishers: new Map(), trustedSellerDomains: new Set(), nowMs: PROD12_NOW_MS });
}

describe("round 6: the analyst's 12 prod rows", () => {
  it("has the 12 rows (3 F, 6 U, 3 P), every one alert-tier before round 6", () => {
    const by: Record<string, number> = {};
    for (const r of PROD12_ROWS) by[r.label] = (by[r.label] ?? 0) + 1;
    expect(PROD12_ROWS).toHaveLength(12);
    expect(by).toEqual({ F: 3, U: 6, P: 3 });
    for (const r of PROD12_ROWS) expect(r.before, r.listing.app_name ?? "").toMatch(/^impersonation (HIGH|CRITICAL) S3/);
  });

  it("alerts on 6: the 3 fakes and 3 documented residual false positives", () => {
    const alerts = PROD12_ROWS.filter((r) => alertTier.has(classifyProd12(r).classification));
    expect(alerts.map((r) => `${r.label} ${r.listing.app_name}`).sort()).toEqual([
      "F Aave Pro", "F NorthernTrust", "F new balance store",
      // The exact name from a new, unrated individual: indistinguishable
      // from a squat without the language of the description. The exact-name
      // tier is never relaxed by "popular_lexical" (Gusto, a food app).
      "U DZEN", "U Gusto",
      // A crypto brand never gets "popular_lexical": a household-finance
      // "Ledger:" tracker with finance context stays S3h.
      "U Ledger: Net Worth Tracker",
    ]);
  });

  it("every row gets the expected verdict through the round-6 fix named for it", () => {
    const want: Record<string, [string | undefined, string | null]> = {
      "Chubb Home Snap": ["vendor_namespace", null], "Gap Middle East": ["vendor_namespace", null],
      "Intesa Sanpaolo Bank mToken": ["regulated_publisher", null],
      "Ledger: Net Worth Tracker": [undefined, null], "Gusto": [undefined, "popular_lexical"],
    };
    for (const r of PROD12_ROWS) {
      const got = classifyProd12(r);
      const name = r.listing.app_name ?? "";
      expect(`${got.classification} ${got.severity}`, name).toBe(r.expected);
      if (want[name]) {
        expect(got.evidence.precision_cap, name).toBe(want[name]![0]);
        expect(got.evidence.generic_reason, name).toBe(want[name]![1]);
      }
    }
    // Fix 1 (organisation markers) and fix 3 (own name repeats the domain).
    const byName = (n: string) => classifyProd12(PROD12_ROWS.find((r) => r.listing.app_name === n)!);
    expect(byName("DWP Global Summit 2025").evidence.individual_publisher).toBe(false);
    expect(byName("UBC Mobile").evidence.individual_publisher).toBe(false);
    expect(byName("Lido Fi").evidence.context).toBe(false);
    // Gusto keeps "popular_lexical" but the exact name is judged as distinctive.
    expect([byName("Gusto").rule, byName("Gusto").evidence.generic_brand]).toEqual(["S3c", false]);
  });
});

describe("round 6 rules", () => {
  const LEDGER = B("Ledger", "ledger.com", { sector: "crypto", tranco_rank: 7936 });
  const GUSTO = B("Gusto", "gusto.com", { sector: "tech", tranco_rank: 16020 });
  const SPREAD = { ...EMPTY_LISTING_STATS, dispersionDevelopers: 39, dispersionCategories: 5 };

  it("popular_lexical: a popular dictionary word with strong dispersion, rank 1,000–20,000, not money / crypto", () => {
    expect(genericnessV2(GUSTO, new Set(), SPREAD).reason).toBe("popular_lexical");
    // Rank below the floor (Chase 900) stays dominant; weak dispersion too.
    expect(genericnessV2(B("Chase", "chase.com", { tranco_rank: 900 }), new Set(), SPREAD))
      .toMatchObject({ generic: false, dominant: true });
    expect(genericnessV2(GUSTO, new Set(), { ...SPREAD, dispersionDevelopers: 7 })).toMatchObject({ generic: false, dominant: true });
    expect(genericnessV2(GUSTO, new Set(), { ...SPREAD, dispersionCategories: 4 })).toMatchObject({ generic: false, dominant: true });
    // Never in a money / crypto sector.
    for (const sector of ["crypto", "banking", "finance", "fintech", "payments"]) {
      expect(genericnessV2({ ...LEDGER, sector }, new Set(), SPREAD), sector).toMatchObject({ generic: false, dominant: true });
    }
    // Not a dictionary word: rank wins.
    expect(genericnessV2(B("Kraken", "kraken.com", { tranco_rank: 5000 }), new Set(), SPREAD).generic).toBe(false);
    // Owned evidence still wins.
    expect(genericnessV2({ ...GUSTO, official_apps: [{ platform: "ios", app_id: "1" }] }, new Set(), SPREAD).dominant).toBe(true);
  });

  it("popular_lexical relaxes only a non-exact name: the exact-name tier, FN1 and ownership are untouched", () => {
    const gusto = prepareAppStoreBrandV2(GUSTO, new Set(), SPREAD);
    expect(gusto.genericReason).toBe("popular_lexical");
    expect(v(gusto, L("Gusto", "Jane Doe"))).toBe("impersonation CRITICAL S3c"); // exact name, no context
    expect(v(gusto, L("Gusto", "Acme Ltd", { bundle_id: "com.acme.foo", release_date: new Date(NOW - 200 * DAY).toISOString() })))
      .toBe("impersonation HIGH S3c"); // FN1
    expect(v(gusto, L("Gusto Kitchen", "Jane Doe"))).toBe("suspicious MEDIUM S3g"); // non-exact, no context
    // A non-exact name needs the generic context bar (>= 3 "tech" sector
    // terms): payroll words are not tech terms, so review …
    expect(v(gusto, L("Gusto Payroll", "Jane Doe", { description: "Run payroll, HR and benefits for your small business employees." })))
      .toBe("suspicious MEDIUM S3g");
    // … and a lure in the name alerts whatever the context.
    expect(v(gusto, L("Gusto Payroll Login", "Jane Doe"))).toBe("impersonation HIGH S2c");
    expect(gusto.ownershipPhrases).toContain("gusto"); // "Gusto Inc" stays a strict match
    expect(v(gusto, L("Gusto Wallet", "Gusto Inc"))).toBe("suspicious MEDIUM S1u");
  });

  it("popular_lexical never enables S1e: the brand-word developer goes on to S3e / S3u", () => {
    // Prudential's own app from "Prudential Financial" (not a strict match):
    // third_party S3e, never cleared as an unrelated namesake (S1e).
    const pru = prepareAppStoreBrandV2(B("Prudential", "prudential.com", { sector: "insurance", tranco_rank: 3000 }), new Set(), SPREAD);
    expect(pru.genericReason).toBe("popular_lexical");
    expect(v(pru, L("Prudential", "Prudential Financial Inc", old))).toBe("third_party LOW S3e");
    // A new, brand-led listing from a brand-word developer with context still alerts.
    const ledger = prepareAppStoreBrandV2(LEDGER, new Set(), SPREAD);
    expect(v(ledger, L("Ledger Sync", "Ledger Group Ltd",
      { description: "Buy bitcoin and ethereum, staking and trading on the exchange." }))).toBe("impersonation HIGH S3u");
  });

  it("R8 vendor_namespace: org, not exact, no lure, the brand only after a namespace without it", () => {
    const chubb = B("Chubb", "chubb.com", { sector: "insurance", tranco_rank: 16594 });
    const desc = { description: "File an insurance claim, check your coverage and pay your premium." };
    const aged = new Date(NOW - 200 * DAY).toISOString();
    const at = (bundle_id: string, name = "Chubb Home Claims", dev = "Smart Picture Technologies Inc.", release_date = aged) =>
      classifyAppV2(chubb, L(name, dev, { ...desc, bundle_id, release_date }), ctx());
    expect(at("ai.plnar.ChubbSnap").evidence.precision_cap).toBe("vendor_namespace");
    expect(at("ai.plnar.ChubbSnap").classification).toBe("suspicious");
    expect(at("ai.plnar.chubb_snap").evidence.precision_cap).toBe("vendor_namespace");
    expect(at("ai.plnar.chubb").evidence.precision_cap).toBe("vendor_namespace");
    // Whole words only: "chubbhome" (one lowercase word) is not the brand.
    expect(at("com.claimsapps.chubbhome").classification).toBe("impersonation");
    // <= 90 days old: an own-account impostor build, not a vendor build.
    expect(at("ai.plnar.ChubbSnap", undefined, undefined, new Date(NOW - 20 * DAY).toISOString()).classification).toBe("impersonation");
    expect(at("ai.plnar.ChubbSnap", undefined, undefined, "").evidence.precision_cap).toBeUndefined();
    expect(at("com.chubb.homeclaims").classification).toBe("impersonation"); // namespace claims the brand
    expect(at("chubb.plnar.snap").classification).toBe("impersonation"); // brand before the namespace
    expect(at("com.plnar").classification).toBe("impersonation"); // < 3 parts
    expect(at("com.ab.chubbsnap").classification).toBe("impersonation"); // namespace < 3 characters
    expect(at("com.plnar.homeclaims").classification).toBe("impersonation"); // brand not in the bundle
    expect(at("ai.plnar.ChubbSnap", "Chubb Login").rule).toBe("S2c"); // a lure
    expect(at("ai.plnar.ChubbSnap", "Chubb Home Claims", "Jane Doe").evidence.precision_cap).toBeUndefined(); // individual
  });

  it("the canonical domain is context only as a literal, dot-preserving token", () => {
    const aave = B("Aave", "aave.com", { sector: "crypto" });
    const ctxOf = (name: string, description: string) => classifyAppV2(aave, L(name, "Jane Doe", { description }), ctx()).evidence.context;
    expect(ctxOf("Aave.com Lending", "Visit aave.com for more.")).toBe(true); // in the name too: still context
    expect(ctxOf("Aave Lending", "Visit www.aave.com.")).toBe(true);
    expect(ctxOf("Aave Lending", "Aave com is a recipe app.")).toBe(false);
    expect(ctxOf("Aave Lending", "See myaave.com or aave.com-recipes.example.")).toBe(false);
  });

  it("banca / banco / banque count as a bank (R7); the wider organisation markers", () => {
    const intesa = B("Intesa Sanpaolo", "intesasanpaolo.com", { sector: "banking", tranco_rank: 20540 });
    const d = { description: "Online banking: check your bank account and pay your credit card." };
    for (const dev of ["Banca Comerciala EXIMBANK S.A.", "Banco Exemplo S.A.", "Banque Exemple SA"]) {
      expect(classifyAppV2(intesa, L("Intesa Sanpaolo mToken", dev, d), ctx()).evidence.precision_cap, dev).toBe("regulated_publisher");
    }
    for (const dev of ["Global e-Sustainability Initiative", "Uniao Brasileira de Compositores", "União Brasileira",
      "Royal Society", "Instituto Nacional", "Associação Exemplo", "Asociación Exemplo", "World Health Organization"]) {
      expect(classifyAppV2(PAYPAL, L("PayPal Helper", dev), ctx()).evidence.individual_publisher, dev).toBe(false);
    }
  });
});

describe("round 5 rules", () => {
  const OUTLOOK = B("Outlook", "outlook.com", { sector: "tech" });
  const LINKEDIN = B("LinkedIn", "linkedin.com", { sector: "tech" });

  it("capital I: the name is matched with and without the fold", () => {
    expect(v(LINKEDIN, L("LinkedIn", "John Smith"))).toBe("impersonation CRITICAL S3c");
    expect(v(LINKEDIN, L("LinkedIn Login", "John Smith"))).toBe("impersonation CRITICAL S2c");
    expect(v(B("BitInfo", "bitinfo.com"), L("BitInfo Wallet", "John Smith"))).toBe("impersonation CRITICAL S2c");
    expect(v(LINKEDIN, L("LinkedIn", "LinkedIn Tools"))).toBe("impersonation HIGH S3u"); // developer side too
    expect(v(PAYPAL, L("PayPaI", "John Smith"))).toBe("impersonation CRITICAL S3c"); // the fold still works
    expect(matchingSkeleton("LinkedIn", ["linkedin"])).toBe("linkedin");
    expect(matchingSkeleton("PayPaI", ["paypal"])).toBe("paypal");
    expect(matchingSkeleton("Mail AI", ["paypal"])).toBe("mail ai"); // no lowercase letter before the I: no fold
    expect(matchingSkeleton("ChatGPT MaiI", ["paypal"])).toBe("chatgpt mail"); // neither matches: the folded form
  });

  it("leading digits fold unless the core contains that digit", () => {
    expect(digitFoldFor("outlook")).toEqual({ one: true, zero: true });
    expect(digitFoldFor("linkedin")).toEqual({ one: true, zero: true });
    expect(digitFoldFor("1password")).toEqual({ one: false, zero: true });
    expect(v(OUTLOOK, L("0utlook Mail Login", "Jane Doe"))).toBe("impersonation HIGH S2c");
    expect(v(LINKEDIN, L("1inkedIn Login", "Jane Doe"))).toBe("impersonation CRITICAL S2c");
    expect(v(B("Oracle", "oracle.com"), L("0racle Cloud", "Jane Doe"))).toBe("suspicious MEDIUM S3g");
    expect(v(B("Opera", "opera.com"), L("0pera GX", "Jane Doe"))).toBe("suspicious MEDIUM S3g");
    const onePw = B("1Password", "1password.com");
    expect(v(onePw, L("1Password Login", "Jane Doe"))).toBe("impersonation CRITICAL S2c");
    expect(v(onePw, L("lPassword", "Jane Doe"))).toBe("unrelated LOW S2a");
    expect(v(B("Ally", "ally.com"), L("A11y", "Jane Doe"))).toBe("unrelated LOW S2a");
    expect(v(B("Google", "google.com"), L("G00gle Login", "Jane Doe"))).toBe("unrelated LOW S2a");
    expect(v(OUTLOOK, L("00utlook", "Jane Doe"))).toBe("unrelated LOW S2a"); // one digit per word only
  });

  it("legal forms: these publishers are organisations and their suffix is stripped", () => {
    const ev = (dev: string) => classifyAppV2(PAYPAL, L("Something Else", dev), ctx()).evidence;
    for (const [dev, stripped] of [
      ["GRAND CRU TRAVELERS SL", "grand cru travelers"], ["Tesla Stropkov, akciova spolocnost", "tesla stropkov"],
      ["Jio Blackrock Broking Private Limited", "jio blackrock broking"], ["Acme Pvt Ltd", "acme"],
      ["Acme s.r.o.", "acme"], ["Acme a.s.", "acme"], ["Acme Kft.", "acme"], ["Acme d.o.o.", "acme"], ["Acme OOO", "acme"],
      ["Acme LLP", "acme"], ["Acme Ltda", "acme"], ["Acme SARL", "acme"], ["Acme Sdn Bhd", "acme"],
    ] as const) {
      expect(ev(dev).individual_publisher, dev).toBe(false);
      expect(ev(dev).developer_stripped, dev).toBe(stripped);
    }
    expect(ev("Jane Doe").individual_publisher).toBe(true);
  });

  it("R1: a brand-named developer alerts only brand-led with the exact name, context, a lure or app words", () => {
    const tesla = B("Tesla", "tesla.com", { sector: "automotive" });
    const cap = (app: string, dev: string) => classifyAppV2(tesla, L(app, dev), ctx()).evidence.precision_cap;
    expect(v(tesla, L("TESLA HOME", "Tesla Stropkov, akciova spolocnost"))).toBe("suspicious MEDIUM S3u");
    expect(cap("TESLA HOME", "Tesla Stropkov, akciova spolocnost")).toBe("namesake_developer");
    expect(v(tesla, L("Tesla", "Tesla Stropkov, akciova spolocnost"))).toBe("impersonation HIGH S3u"); // exact name
    expect(v(tesla, L("Tesla Charge Login", "Tesla Stropkov"))).toBe("impersonation HIGH S3u"); // name lure
    expect(v(tesla, L("Tesla Home", "Tesla Apps LLC"))).toBe("impersonation HIGH S3u"); // app words only
    expect(v(tesla, L("Tesla Home", "Tesla Games Ltd"))).toBe("impersonation HIGH S3u");
    expect(v(tesla, L("Home for Tesla Owners", "Tesla Apps LLC"))).toBe("suspicious MEDIUM S3u"); // not brand-led
    expect(v(PAYPAL, L("PayPal Cash", "PayPal Wallet Tools", { description: "Send money from your bank account." })))
      .toBe("impersonation HIGH S3u");
    // A genuine capital I in the brand ("LinkedIn") is not folded to l in the
    // leftover developer words; a lookalike one ("PayPaI") still is.
    const linkedin = B("LinkedIn", "linkedin.com", { sector: "tech" });
    const fresh = { rating_count: 3, release_date: new Date(NOW - 12 * DAY).toISOString() };
    expect(v(linkedin, L("LinkedIn Jobs Finder", "LinkedIn Mobile Tools", fresh))).toBe("impersonation HIGH S3u");
    expect(v(linkedin, L("LinkedIn Jobs Finder", "LinkedIn Mobile Tools LLC", fresh))).toBe("impersonation HIGH S3u");
    expect(v(PAYPAL, L("PayPal Jobs Finder", "PayPal Mobile Tools", fresh))).toBe("impersonation HIGH S3u");
    expect(v(PAYPAL, L("PayPal Jobs Finder", "PayPaI Mobile Tools", fresh))).toBe("impersonation HIGH S3u");
    expect(classifyAppV2(linkedin, L("LinkedIn Jobs Finder", "LinkedIn Recruiting Partners", fresh), ctx()).evidence.precision_cap)
      .toBe("namesake_developer");
  });

  it("R2: an organisation selling from the brand's exact registrable domain is S2o; not the exact name, an individual or a lure", () => {
    const coles = B("Coles", "coles.com.au", { sector: "retail" });
    const card = { seller_url: "https://businesscredit.coles.com.au/", description: "Shop and pay with your card at checkout." };
    expect(v(coles, L("Coles Business Credit", "ARCHA PTY. LTD.", card))).toBe("suspicious MEDIUM S2o");
    expect(classifyAppV2(coles, L("Coles Business Credit", "ARCHA PTY. LTD.", card), ctx()).evidence.precision_cap).toBe("own_domain_seller");
    expect(v(coles, L("Coles Business Credit", "Jane Doe", card))).toBe("impersonation HIGH S3h");
    expect(v(coles, L("Coles", "ARCHA PTY. LTD.", card))).toBe("impersonation CRITICAL S3c");
    expect(v(coles, L("Coles Free Vouchers", "ARCHA PTY. LTD.", card))).toBe("impersonation HIGH S2c");
    expect(v(coles, L("Coles Business Credit", "ARCHA PTY. LTD.", { ...card, seller_url: "https://coles.shop/" })))
      .toBe("impersonation HIGH S3h"); // the label on another TLD is not the brand's domain
  });

  it("R3: every category implausible for the sector caps at review; plausible / neutral / lure / domain do not", () => {
    const ali = B("Alibaba", "alibaba.com", { sector: "ecommerce" });
    const grill = (categories: AppListingV2["categories"], description = "Order online, checkout and coupons.") =>
      classifyAppV2(ali, L("Alibaba Grill", "Grill House Inc", { categories, description }), ctx());
    const s = (r: ReturnType<typeof grill>) => `${r.classification} ${r.severity} ${r.rule}`;
    expect(s(grill(["Food & Drink"]))).toBe("suspicious MEDIUM S3h");
    expect(grill(["Food & Drink"]).evidence.precision_cap).toBe("category_mismatch");
    expect(s(grill('["Food & Drink"]'))).toBe("suspicious MEDIUM S3h"); // stored JSON text
    expect(s(grill(["Shopping"]))).toBe("impersonation HIGH S3h");
    expect(s(grill(["Food & Drink", "Lifestyle"]))).toBe("impersonation HIGH S3h"); // neutral category
    expect(s(grill([]))).toBe("impersonation HIGH S3h");
    expect(s(grill(null))).toBe("impersonation HIGH S3h");
    expect(s(grill("not json"))).toBe("impersonation HIGH S3h");
    expect(s(grill(["Food & Drink"], "Order on alibaba.com with checkout and coupons."))).toBe("impersonation HIGH S3h");
    expect(v(ali, L("Alibaba Login", "Jane Doe", { categories: ["Food & Drink"] }))).toBe("impersonation CRITICAL S2c");
    // A sector without a plausible-category list never caps.
    expect(v(B("Netflix", "netflix.com", { sector: "entertainment" }), L("Netflix", "Jane Doe", { categories: ["Food & Drink"] })))
      .toBe("impersonation CRITICAL S3c");
  });

  it("R3 exempts an exact-name squat: an individual unless the seller site is their own, or a new + low-rated organisation with no seller site", () => {
    const coinbase = B("Coinbase", "coinbase.com", { sector: "crypto" });
    const games = { categories: ["Games"], rating_count: 3, release_date: new Date(NOW - 12 * DAY).toISOString() };
    const capOf = (dev: string, over: Partial<AppListingV2> = {}) =>
      classifyAppV2(coinbase, L("Coinbase", dev, { ...games, ...over }), ctx()).evidence.precision_cap;
    expect(v(coinbase, L("Coinbase", "John Smith", games))).toBe("impersonation CRITICAL S3c");
    expect(v(coinbase, L("Coinbase", "Crypto Apps LLC", games))).toBe("impersonation CRITICAL S3c");
    // An individual is exempt however old or well rated …
    expect(capOf("John Smith", { rating_count: 5000, release_date: new Date(NOW - 900 * DAY).toISOString() })).toBeUndefined();
    // … an organisation only while new and low-rated with no seller site
    // (an older or well-rated one never reaches the alert tier anyway).
    expect(capOf("Crypto Apps LLC", { seller_url: "https://coinbase-games.example" })).toBe("category_mismatch");
    expect(v(coinbase, L("Coinbase", "Crypto Apps LLC", { ...games, seller_url: "https://coinbase-games.example" })))
      .toBe("suspicious MEDIUM S3c");
    expect(v(coinbase, L("Coinbase", "Crypto Apps LLC", { ...games, release_date: new Date(NOW - 120 * DAY).toISOString() })))
      .not.toMatch(/^impersonation/);
    // Any publisher naming its own seller website is the namesake business R3 is for,
    // an individual included: "Tuta" by "Tuta Hire" (tutahire.com, a courier app).
    const tuta = B("Tuta", "tuta.com", { sector: "tech" });
    const hire = { categories: ["Travel"], rating_count: 0, release_date: new Date(NOW - 27 * DAY).toISOString(), seller_url: "https://tutahire.com" };
    expect(v(tuta, L("Tuta", "Tuta Hire", hire))).toBe("suspicious MEDIUM S3u");
    expect(classifyAppV2(tuta, L("Tuta", "Tuta Hire", hire), ctx()).evidence.precision_cap).toBe("category_mismatch");
    // An individual's seller site lifts the exemption only when it is their OWN (the
    // label spells the developer name); a brand-carrying domain never does.
    expect(v(coinbase, L("Coinbase", "John Smith", { ...games, seller_url: "https://coinbase-games.example" }))).toBe("impersonation CRITICAL S3c");
    expect(capOf("John Smith", { seller_url: "https://johnsmith.dev" })).toBe("category_mismatch");
    expect(v(coinbase, L("Coinbase", "Coinbase Fan", { ...games, seller_url: "https://coinbasefanclub.example" }))).toMatch(/^impersonation/);
    expect(sellerIsDeveloper("tutahire.com", "tuta hire", ["tuta"])).toBe(true);
    expect(sellerIsDeveloper("coinbasegames.example", "coinbase games studio", ["coinbase"])).toBe(false);
    expect(sellerIsDeveloper("smithapps.com", "smith apps studio", ["coinbase"])).toBe(true);
    expect(sellerIsDeveloper("abc.com", "abc", [])).toBe(false); // < 4 characters
    expect(sellerIsDeveloper(null, "john smith", [])).toBe(false);
    expect(v(tuta, L("Tuta", "Tuta Hire", { ...hire, seller_url: null }))).toMatch(/^impersonation/);
    // A non-exact name is still capped.
    const quest = { ...games, description: "Buy bitcoin and crypto in your wallet." };
    expect(v(coinbase, L("Coinbase Quest", "John Smith", { ...quest, categories: [] }))).toMatch(/^impersonation/);
    expect(classifyAppV2(coinbase, L("Coinbase Quest", "John Smith", quest), ctx()).evidence.precision_cap).toBe("category_mismatch");
  });

  it("R5: a legal disclaimer in an informational / reseller description caps a non-exact name", () => {
    const shein = B("Shein", "shein.com", { sector: "ecommerce" });
    const reseller = "We place the order on SHEIN for you and ship it home. Not affiliated with, endorsed by, or sponsored by SHEIN. Fashion and clothing.";
    expect(v(shein, L("Shein Orders", "Adel Rawass", { description: reseller }))).toBe("suspicious MEDIUM S3h");
    expect(classifyAppV2(shein, L("Shein Orders", "Adel Rawass", { description: reseller }), ctx()).evidence.precision_cap)
      .toBe("informational_disclaimer");
    // The disclaimer alone, or the informational word alone, is not enough.
    expect(v(shein, L("Shein Orders", "Adel Rawass", { description: "Not affiliated with SHEIN. Fashion and clothing deals." })))
      .toBe("impersonation HIGH S3h");
    expect(v(shein, L("Shein Orders", "Adel Rawass", { description: "Your guide to fashion and clothing deals." })))
      .toBe("impersonation HIGH S3h");
    expect(v(shein, L("Shein", "Adel Rawass", { description: reseller }))).toBe("impersonation CRITICAL S3c"); // exact name
  });

  it("R6: a bridge name without a lure caps at review", () => {
    const zelle = B("Zelle", "zellepay.com", { sector: "banking" });
    const d = { description: "Send money from your bank account." };
    expect(v(zelle, L("Zelle to BTC", "Kerber Association", d))).toBe("suspicious MEDIUM S3h");
    expect(classifyAppV2(zelle, L("Zelle to BTC", "Kerber Association", d), ctx()).evidence.precision_cap).toBe("bridge_name");
    expect(v(zelle, L("Cash 2 Zelle", "Jane Doe", d))).toBe("suspicious MEDIUM S3h");
    expect(v(zelle, L("Zelle to BTC Free", "Kerber Association", d))).toBe("impersonation HIGH S2c");
    expect(v(zelle, L("Zelle Transfer to Bank", "Jane Doe", d))).toBe("impersonation HIGH S3h");
  });

  it("R7: a licensed firm of the brand's own sector caps a non-exact name (raw developer name)", () => {
    const allstate = B("Allstate", "allstate.com", { sector: "insurance" });
    const d = { description: "Check your insurance coverage and file a claim." };
    expect(v(allstate, L("Allstate Health Solutions", "National Health Insurance Company", d))).toBe("suspicious MEDIUM S3h");
    expect(classifyAppV2(allstate, L("Allstate Health Solutions", "National Health Insurance Company", d), ctx()).evidence.precision_cap)
      .toBe("regulated_publisher");
    expect(v(allstate, L("Allstate Health Solutions", "Health Apps Inc", d))).toBe("impersonation HIGH S3h");
    expect(v(allstate, L("Allstate", "National Health Insurance Company", d))).toBe("impersonation CRITICAL S3c");
    const monzo = B("Monzo", "monzo.com", { sector: "banking" });
    const b = { description: "Mobile banking and savings." };
    expect(v(monzo, L("Monzo Savings", "First Community Bank", b))).toBe("suspicious MEDIUM S3h");
    expect(v(monzo, L("Monzo Savings", "Acme Securities Ltd", b))).toBe("suspicious MEDIUM S3h");
    expect(v(monzo, L("Monzo Savings Login", "First Community Bank", b))).toBe("impersonation HIGH S2c");
    // Not for another sector's licensed firm.
    expect(v(B("Chubb", "chubb.com", { sector: "insurance" }), L("Chubb Claims", "First Community Bank", d))).toBe("impersonation HIGH S3h");
  });

  it("FN1: the exact name on a bundle naming neither the brand nor the app alerts HIGH (S3c), then R3", () => {
    const nt = B("Northern Trust", "northerntrust.com", { sector: "banking" });
    const squat = { bundle_id: "com.WTS.WheelmarkTreasureSpoor", release_date: new Date(NOW - 200 * DAY).toISOString(),
      description: "Expense recording, periodic scheduling and event organization." };
    const r = classifyAppV2(nt, L("NorthernTrust", "Some Association", squat), ctx());
    expect([r.classification, r.severity, r.rule, r.evidence.bundle_mismatch]).toEqual(["impersonation", "HIGH", "S3c", true]);
    expect(v(nt, L("NorthernTrust", "Some Association", { ...squat, bundle_id: "com.northerntrust.mobile" }))).toBe("suspicious MEDIUM S3h");
    expect(v(nt, L("NorthernTrust", "Some Association", { ...squat, bundle_id: null }))).toBe("suspicious MEDIUM S3h");
    expect(v(nt, L("NorthernTrust", "Some Association", { ...squat, rating_count: 500 }))).toBe("third_party LOW S3t");
    expect(v(nt, L("NorthernTrust", "Some Association", { ...squat, release_date: new Date(NOW - 900 * DAY).toISOString() })))
      .not.toMatch(/^impersonation/);
    expect(v(nt, L("NorthernTrust", "Some Association", squat), ctx({ publishers: new Map([["d1", { listings: 1, anchored: true }]]) })))
      .not.toMatch(/^impersonation/);
    // A strictly matching developer stays at S1u review (an agency-built first app).
    expect(v(nt, L("Northern Trust", "Northern Trust Corporation", squat))).toBe("suspicious MEDIUM S1u");
    // Not a non-exact name, and not a generic brand (it still needs a lure or context).
    expect(v(nt, L("NorthernTrust Expenses", "Some Association", squat))).toBe("suspicious MEDIUM S3h");
    expect(v(B("Citizens Bank", "citizensbank.com", { sector: "banking" }), L("Citizens Bank", "Some Association", squat)))
      .toBe("suspicious MEDIUM S3g");
    // R3 runs after FN1.
    const games = classifyAppV2(nt, L("NorthernTrust", "Some Association", { ...squat, categories: ["Games"] }), ctx());
    expect([games.classification, games.rule, games.evidence.precision_cap]).toEqual(["suspicious", "S3c", "category_mismatch"]);
  });
});
