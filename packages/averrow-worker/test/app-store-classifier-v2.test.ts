/**
 * App-store classifier v2 (shadow) — lib/app-store-classifier-v2.ts,
 * handlers/appStoreV2Shadow.ts, and the scanner's listing-id fix.
 *
 * The 148 hand-labelled rows of the first live iOS ingest
 * (test/fixtures/app-store-v2-labelled.ts) carry the analyst prototype's
 * verdict. v2 must reproduce it except where code review tightened the
 * ownership rules (REVIEWED_DIVERGENCES, each with its reason), and the
 * confusion targets must hold: every F alerts, no O and no U alerts.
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
  GENERIC_TOKEN_MIN_DEVELOPERS,
  brandCoreInfo,
  brandKeywordPhrases,
  brandTokenCandidates,
  classifyAppV2,
  compactText,
  confusableSkeleton,
  digitFoldFor,
  foldCapitalI,
  genericTokensFromListings,
  isAppStoreEligibleBrand,
  isGenericBrand,
  loadAppStoreV2BatchContext,
  loadBrandListingStatsV2,
  loadPublisherEvidence,
  normalizeText,
  prepareAppStoreBrandV2,
  registeredDomain,
  stripCompanySuffix,
  toAppStoreBrandV2,
  wordIn,
  type AppClassifyV2Context,
  type AppListingV2,
  type AppStoreBrandV2,
  type PublisherEvidenceV2,
} from "../src/lib/app-store-classifier-v2";
import { scanAppStoreForBrand, v2ListingFromITunesApp, type BrandRow } from "../src/scanners/app-store-monitor";
import { buildAppStoreV2ShadowReport, handleAppStoreV2Shadow, parseV2BackfillParams } from "../src/handlers/appStoreV2Shadow";
import { OPEN_ALERT_STATUSES, OPEN_ALERT_STATUSES_SQL, TENANT_OPEN_ALERTS_COUNT_SQL } from "../src/lib/tenant-open-alerts";
import type { ITunesApp } from "../src/feeds/itunes";
import type { Env } from "../src/types";
import { LABELLED_APP_ROWS, LABELLED_BRAND_KEYWORDS, LABELLED_BRAND_PROFILE, LABELLED_DESCRIPTIONS, LABELLED_NOW_MS, type LabelledAppRow } from "./fixtures/app-store-v2-labelled";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";

const alertTier = new Set<string>(APP_V2_ALERT_CLASSIFICATIONS);
const NOW = LABELLED_NOW_MS;
const DAY = 86_400_000;
const isoDaysAgo = (d: number, now = NOW) => new Date(now - d * DAY).toISOString();

// ─── Labelled rows ──────────────────────────────────────────────

function brandOf(row: LabelledAppRow): AppStoreBrandV2 {
  const kw = LABELLED_BRAND_KEYWORDS[row.brand];
  const profile = LABELLED_BRAND_PROFILE[row.domain];
  return {
    name: row.brand, canonical_domain: row.domain, aliases: kw?.aliases ?? [], brand_keywords: kw?.brand_keywords ?? [],
    // Roblox's real allowlist entry (prod brands.official_apps).
    official_apps: row.brand === "Roblox" ? [{ platform: "ios", app_id: "431946152", developer_id: "431946155" }] : [],
    sector: profile?.sector ?? null, source: profile?.source ?? null, tranco_rank: profile?.tranco_rank ?? null,
  };
}
/** The brand's other labelled rows stand in for its stored listings (M3 data signal). */
function preparedOf(row: LabelledAppRow) {
  const brand = brandOf(row);
  const same = LABELLED_APP_ROWS.filter((x) => x.brand === row.brand);
  const devs = same.map((x) => ({ developer_id: x.developer_id, developer_name: x.developer_name, qualified: true }));
  const anchored = new Set(same.filter((x) => x.verified_publisher).map((x) => x.developer_id));
  return prepareAppStoreBrandV2(brand, genericTokensFromListings(brandTokenCandidates(brand), devs, anchored),
    LABELLED_BRAND_PROFILE[row.domain]?.stats);
}
function classifyRow(row: LabelledAppRow) {
  // A verified publisher in the live query = >= 3 aged listings, anchored.
  const publishers = new Map<string, PublisherEvidenceV2>(row.verified_publisher ? [[row.developer_id, { listings: 3, anchored: true }]] : []);
  return classifyAppV2(preparedOf(row), {
    store: "ios", app_id: `app-${row.app_name}`, bundle_id: null, app_name: row.app_name,
    developer_name: row.developer_name, developer_id: row.developer_id, seller_url: row.seller_url,
    rating_count: row.rating_count, release_date: row.release_date,
    description: LABELLED_DESCRIPTIONS[`${row.app_name}|${row.developer_name}`] ?? null,
  }, { publishers, trustedSellerDomains: new Set(), nowMs: NOW });
}

/**
 * Rows where v2 deliberately differs from the prototype (index →
 * [classification, severity, rule]; the bracket gives the brand's
 * genericness reason / dominance). Reasons:
 *   - Code review (round 1-3): S1a returns legitimate (official is the
 *     allowlist only, S1o) and needs a STRICT developer match; generic brands
 *     never own via the bare core (S1e, or S1b with the canonical seller);
 *     a strict brand-named publisher without corroboration is S1u; a seller
 *     URL only adds to corroborated evidence; CRITICAL needs <= 90 days;
 *     the safety floor keeps a new brand-led listing at suspicious.
 *   - Alert precision (2026-12-02): genericness v2 — an English dictionary
 *     word (Prudential), dispersion (Samsung, Nexo, and the short cores Absa /
 *     NTT / SAP / MSC / Php) — and dominance (Adobe, Netflix, Nissan, Roku,
 *     Stripe, Progressive, Nationwide, Sofi: never generic, so their owners
 *     keep S1a and same-word organisations reach S3s / S3t / S3u review
 *     instead of S1e / S3g unrelated); the own-label seller rule S2o (MSC,
 *     OCBC Macau, Salesforce Spiff: never legitimate, never an alert); the
 *     S3h context gate (XYZShareFile: no description, no context → review);
 *     and the watchlist-hygiene S0 (a Tranco brand with no sector, no
 *     official apps and no owned listing: Php, Speedtest, Stanford, Mysql,
 *     Steamcommunity). That label never suppresses an exact-name (S3c) or
 *     CRITICAL verdict, so the Statista fake still alerts.
 * Still: no O or U row reaches an alert tier.
 */
const REVIEWED_DIVERGENCES: Record<number, [string, string, string]> = {
  4: ["unrelated", "LOW", "S1e"], // O Absa / Spark By Absa Uganda / Absa Bank Limited (prototype S1a official) [short_dispersion]
  5: ["unrelated", "LOW", "S1e"], // O Absa / Spark by Absa Mauritius / Absa Bank Mauritius Limited (prototype S1c legitimate) [short_dispersion]
  6: ["legitimate", "LOW", "S1a"], // O Adobe / Adobe Life / Adobe Inc. (prototype S1a official) [- dominant]
  7: ["legitimate", "LOW", "S1a"], // O Adobe / Adobe Life / Adobe Inc. (prototype S1a official) [- dominant]
  8: ["legitimate", "LOW", "S1a"], // O Adobe / Adobe Life / Adobe Inc. (prototype S1a official) [- dominant]
  10: ["suspicious", "MEDIUM", "S3u"], // O Mizuho / Mizuho - Token Digital / Banco Mizuho do Brasil SA (prototype S1c legitimate) [-]
  12: ["unrelated", "LOW", "S1e"], // O NTT / NTT DATA Open Innovation Week / NTT DATA Inc (prototype S1a official) [short]
  13: ["unrelated", "LOW", "S1e"], // O NTT / Mirai 2026: NTT DATA, Inc. / NTT DATA Inc (prototype S1a official) [short]
  14: ["impersonation", "HIGH", "S3h"], // F New Balance / new balance store / Ahmed kouza (prototype S3c impersonation) [-]
  18: ["unrelated", "LOW", "S2a"], // O Nissan / NissanConnect Rogue PHEV / NISSAN MOTOR CO., LTD. (prototype S1c legitimate) [- dominant]
  19: ["legitimate", "LOW", "S1a"], // O Nissan / Nissan Intelligent Dash Cam / Nissan North America Inc. (prototype S1a official) [- dominant]
  20: ["legitimate", "LOW", "S1a"], // O Northern Trust / Northern Trust Alumni / Northern Trust Corporation (prototype S1a official) [-]
  21: ["suspicious", "MEDIUM", "S3u"], // O OCBC Bank / OCBC OneCollect / OCBC BANK MALAYSIA BERHAD (prototype S1c legitimate) [-]
  22: ["suspicious", "MEDIUM", "S2o"], // O OCBC Bank / OCBC Macau / OCBC Bank (Macau) Limited (prototype S1c legitimate) [-]
  36: ["legitimate", "LOW", "S1b"], // O Oracle / Oracle Health Patient Portal / Oracle America, Inc. (prototype S1a official) [curated]
  37: ["legitimate", "LOW", "S1b"], // O Oracle / Oracle Primavera Cloud / Oracle America, Inc. (prototype S1a official) [curated]
  38: ["unrelated", "LOW", "S1e"], // O Oracle / Oracle AI World / Oracle America, Inc. (prototype S1a official) [curated]
  39: ["legitimate", "LOW", "S1b"], // O Oracle / Oracle Public Safety Wearable / Oracle America, Inc. (prototype S1a official) [curated]
  41: ["suspicious", "MEDIUM", "S3g"], // O Oxford University / Oxford University Sports / Delcom Productions b.v. (prototype S3g unrelated) [curated]
  43: ["suppressed", "LOW", "S0"], // U Php / PHPTek Conference App / PHP Architect, LLC (prototype S1e unrelated) [short]
  45: ["suspicious", "MEDIUM", "S3s"], // U Progressive / TNN Progressive / David Clark (prototype S3g unrelated) [- dominant]
  46: ["suspicious", "MEDIUM", "S1u"], // O Progressive / The Progressive Art Collection / Progressive Insurance (prototype S1c legitimate) [- dominant]
  47: ["suspicious", "MEDIUM", "S3u"], // U Progressive / Progressive Martial Arts / Progressive Martial Arts of New York, Inc (prototype S1e unrelated) [- dominant]
  48: ["third_party", "LOW", "S3e"], // O Prudential / Prudential MyBenefits / PRUDENTIAL FINANCIAL, INC (prototype S1a official) [- dominant]
  53: ["unrelated", "LOW", "S2a"], // O Regions Bank / Regions iTreasury Mobile / Regions Financial (prototype S1a official) [curated]
  54: ["legitimate", "LOW", "S1a"], // O Roku / Roku App (Official) / ROKU INC (prototype S1a official) [- dominant]
  58: ["unrelated", "LOW", "S1e"], // O SAP / SAP Maintenance Assistant / SAP SE (prototype S1a official) [short]
  59: ["legitimate", "LOW", "S1b"], // O SAP / SAP Timesheet / SAP SE (prototype S1a official) [short]
  60: ["legitimate", "LOW", "S1b"], // O SAP / SAP Team One / SAP SE (prototype S1a official) [short]
  61: ["suspicious", "MEDIUM", "S2o"], // O Salesforce / Salesforce Spiff / Spiff, Inc. (prototype S1b legitimate) [- dominant]
  62: ["third_party", "LOW", "S3e"], // O Samsung / Samsung Sound / Samsung Electronics Co., Ltd. (prototype S1a official) [- dominant]
  63: ["third_party", "LOW", "S3e"], // O Sanofi / Sanofi Events / Sanofi Winthrop Industrie (prototype S1a official) [- dominant]
  64: ["suspicious", "MEDIUM", "S3u"], // O Santander UK / Santander Empresas / Banco Santander Brasil SA (prototype S1c legitimate) [- dominant]
  65: ["suspicious", "MEDIUM", "S3u"], // O Santander UK / Santander Shareholder Investor / Banco Santander SA (prototype S1c legitimate) [- dominant]
  66: ["suspicious", "MEDIUM", "S3u"], // O Santander UK / Santander International / Santander Financial Services PLC (prototype S1c legitimate) [- dominant]
  75: ["suspicious", "MEDIUM", "S3h"], // Q ShareFile / XYZShareFile / Dalian Xinyuzhi Software Development Co., Ltd. (prototype S3h impersonation) [- dominant]
  77: ["suspicious", "MEDIUM", "S3u"], // O Siemens / Events by Siemens Energy / Siemens Energy AG (prototype S1c legitimate) [- dominant]
  79: ["third_party", "LOW", "S3e"], // O Sobeys / Sobeys: Canada's Grocery Store / Sobeys Capital Incorporated (prototype S1a official) [-]
  80: ["third_party", "LOW", "S3t"], // U Sofi / Sofi / Dogmelon Pty Ltd (prototype S3g unrelated) [- dominant]
  83: ["suppressed", "LOW", "S0"], // U Speedtest / Speedtest VIP / MyCloudVIP Corporation (prototype S3g unrelated) [curated]
  84: ["unrelated", "LOW", "S1e"], // O Standard Bank / Standard Bank Namibia App / Standard Bank Namibia Limited (prototype S1c legitimate) [curated]
  85: ["suppressed", "LOW", "S0"], // O Stanford / Stanford OB Emergency Manual / Stanford University (prototype S1a official) [curated]
  86: ["suppressed", "LOW", "S0"], // U Stanford / Stanford WAYZ / INMAPZ INC. (prototype S3g unrelated) [curated]
  87: ["third_party", "LOW", "S3e"], // O Starbucks / Starbucks UAE / Starbucks Coffee Company (prototype S1a official) [- dominant]
  94: ["suppressed", "LOW", "S0"], // U Mysql / Learn MySQL Database / Muhammad Mubeen (prototype S2b third_party) [curated]
  108: ["suppressed", "LOW", "S0"], // U Speedtest / Speed Test - WiFi Analyzer + / HK MobiUnity Technology Limited (prototype S2a unrelated) [curated]
  110: ["suspicious", "MEDIUM", "S2a"], // U Nexo / NEX.O / NEW ENTITY X, INC. (prototype S2a unrelated) [short_dispersion]
  112: ["unrelated", "LOW", "S2a"], // O Sobeys / FreshCo:Grocery Deals & Flyers / Sobeys Capital Incorporated (prototype S1a official) [-]
  116: ["legitimate", "LOW", "S1a"], // O Netflix / Too Hot To Handle 3 NETFLIX / Netflix, Inc. (prototype S1a official) [- dominant]
  121: ["legitimate", "LOW", "S1a"], // O Netflix / Single's Inferno NETFLIX / Netflix, Inc. (prototype S1a official) [- dominant]
  122: ["suppressed", "LOW", "S0"], // U Php / PHP programming tutorial / rahul baweja (prototype S2b third_party) [short]
  123: ["unrelated", "LOW", "S2a"], // O Siemens / ExpertGuidance / Siemens Healthineers AG (prototype S1a official) [- dominant]
  129: ["suppressed", "LOW", "S0"], // U Php / Learn Laravel & PHP Offline / Shahbaz Khan (prototype S2b third_party) [short]
  130: ["suppressed", "LOW", "S0"], // U Speedtest / XCAL Speed Test / Innowireless Co.,Ltd. (prototype S2a unrelated) [curated]
  132: ["legitimate", "LOW", "S1a"], // O Stripe / Stripe Terminal / Stripe, LLC (prototype S1a official) [- dominant]
  133: ["unrelated", "LOW", "S2a"], // U Nationwide / BurnhamEYE / Burnham Nationwide, Inc. (prototype S1e unrelated) [- dominant]
  134: ["third_party", "LOW", "S3t"], // U Nationwide / Nationwide Semaglutide / Noble Bodybuilding, LLC (prototype S3g unrelated) [- dominant]
  137: ["legitimate", "LOW", "S1a"], // O Netflix / Dead Cells: Netflix Edition / Netflix, Inc. (prototype S1a official) [- dominant]
  138: ["suppressed", "LOW", "S0"], // U Php / Learning PHP DLA / Airton Siqueira de Freitas (prototype S2b third_party) [short]
  145: ["suppressed", "LOW", "S0"], // U Steamcommunity / Modern Community / Magic Tavern, Inc. (prototype S2a unrelated) [curated]
  147: ["legitimate", "LOW", "S1a"], // O Netflix / Into the Breach / Netflix, Inc. (prototype S1a official) [- dominant]
};

describe("classifyAppV2 — the 148 labelled rows", () => {
  it("has the analyst's 148 rows (3 F, 46 O, 96 U, 3 Q)", () => {
    const by: Record<string, number> = {};
    for (const r of LABELLED_APP_ROWS) by[r.label] = (by[r.label] ?? 0) + 1;
    expect(LABELLED_APP_ROWS).toHaveLength(148);
    expect(by).toEqual({ F: 3, O: 46, U: 96, Q: 3 });
  });

  for (const [i, row] of LABELLED_APP_ROWS.entries()) {
    const div = REVIEWED_DIVERGENCES[i];
    const want = div ? { classification: div[0], severity: div[1], rule: div[2] } : row.expected;
    it(`#${i} ${row.label} ${row.brand} / "${row.app_name}" by "${row.developer_name}" → ${want.rule} ${want.classification}${div ? " (reviewed)" : ""}`, () => {
      const v2 = classifyRow(row);
      expect({ classification: v2.classification, severity: v2.severity, rule: v2.rule }).toEqual(want);
    });
  }

  it("confusion matrix: every F alerts, no O and no U alerts", () => {
    const bucket = (r: LabelledAppRow) => {
      const c = classifyRow(r).classification;
      return alertTier.has(c) ? "ALERT" : c === "suspicious" ? "REVIEW" : "CLEAR";
    };
    const cm: Record<string, number> = {};
    for (const r of LABELLED_APP_ROWS) cm[`${r.label} ${bucket(r)}`] = (cm[`${r.label} ${bucket(r)}`] ?? 0) + 1;
    expect(cm).toEqual({
      "F ALERT": 3,
      "O CLEAR": 35, "O REVIEW": 11,
      "U CLEAR": 89, "U REVIEW": 7,
      "Q CLEAR": 1, "Q REVIEW": 2,
    });
    // statista.com is unprofiled (Tranco, no sector / official apps / own
    // listing), but the hygiene S0 never hides an exact-name CRITICAL.
    const statista = classifyRow(LABELLED_APP_ROWS.find((r) => r.brand === "Statista")!);
    expect([statista.classification, statista.severity, statista.rule]).toEqual(["impersonation", "CRITICAL", "S3c"]);
    expect(statista.evidence).toMatchObject({ ineligible_reason: "tranco_unprofiled", hygiene_override: true });
    // v1 alerted 93 of these rows with 3 genuine fakes (3.2%).
    const v1Alerts = LABELLED_APP_ROWS.filter((r) => r.v1 === "impersonation");
    expect(v1Alerts).toHaveLength(93);
    expect(v1Alerts.filter((r) => r.label === "F")).toHaveLength(3);
  });

  it("never marks a labelled row official (official is the allowlist only)", () => {
    expect(LABELLED_APP_ROWS.filter((r) => classifyRow(r).classification === "official")).toEqual([]);
  });
});

// ─── Targeted rules and the code-review probes ──────────────────

const B = (name: string, domain: string, extra: Partial<AppStoreBrandV2> = {}): AppStoreBrandV2 =>
  ({ name, canonical_domain: domain, aliases: [], brand_keywords: [], official_apps: [], ...extra });
const L = (app_name: string, developer_name: string, over: Partial<AppListingV2> = {}): AppListingV2 => ({
  store: "ios", app_id: "1", bundle_id: null, app_name, developer_name, developer_id: "d1", seller_url: null,
  rating_count: 0, release_date: isoDaysAgo(30), ...over,
});
const ctx = (over: Partial<AppClassifyV2Context> = {}): AppClassifyV2Context =>
  ({ publishers: new Map(), trustedSellerDomains: new Set(), nowMs: NOW, ...over });
const pub = (listings: number, anchored: boolean) => new Map([["d1", { listings, anchored }]]);
const v = (brand: AppStoreBrandV2, listing: AppListingV2, c: AppClassifyV2Context = ctx()) => {
  const r = classifyAppV2(brand, listing, c);
  return [r.classification, r.severity, r.rule].join(" ");
};
const PAYPAL = B("PayPal", "paypal.com", { sector: "fintech" });
/** A description in PayPal's sector: context for the S3h gate. */
const PAY_DESC = { description: "Send money from your bank account or credit card." };
/** A real allowlisted app: the brand is dominant, so never generic (Adobe, Google are dictionary words). */
const DOMINANT: Partial<AppStoreBrandV2> = { official_apps: [{ platform: "ios", app_id: "allowlisted" }] };

describe("code-review probes (regressions)", () => {
  it("H1: a brand-named impostor publishing 3 apps is never official or legitimate", () => {
    // Unanchored: three listings prove nothing → S3u HIGH (new, no ratings).
    expect(v(PAYPAL, L("PayPal Login", "PayPal Wallet Tools"), ctx({ publishers: pub(3, false) }))).toBe("impersonation HIGH S3u");
    expect(v(PAYPAL, L("PayPal Login", "PayPal Wallet Tools"))).toBe("impersonation HIGH S3u");
    // Anchored but NOT a strict developer match → never legitimate.
    expect(v(PAYPAL, L("PayPal Login", "PayPal Wallet Tools"), ctx({ publishers: pub(9, true) }))).not.toMatch(/^(official|legitimate)/);
    // S1a needs anchoring, >= 3 aged listings and a strict match; it returns legitimate, not official.
    expect(v(PAYPAL, L("PayPal Here", "PayPal, Inc."), ctx({ publishers: pub(3, true) }))).toBe("legitimate LOW S1a");
    expect(v(PAYPAL, L("PayPal Here", "PayPal, Inc."), ctx({ publishers: pub(2, false) }))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal Here", "PayPal, Inc."), ctx({ publishers: pub(3, false) }))).toBe("suspicious MEDIUM S1u");
  });

  it("H2: a generic brand's same-word organisation with 3 anchored apps stays unrelated", () => {
    expect(v(B("Sentry", "sentry.io"), L("Sentry Insurance Event App", "Sentry Insurance Company"), ctx({ publishers: pub(3, true) })))
      .toBe("unrelated LOW S1e");
    expect(v(B("Sentry", "sentry.io"), L("Sentry", "Sentry, Inc."), ctx({ publishers: pub(5, true) }))).toBe("unrelated LOW S1e");
  });

  it("H3: a self-declared seller_url alone never makes a listing legitimate", () => {
    expect(v(PAYPAL, L("PayPal Login", "John Smith", { seller_url: "https://www.paypal.com/" }))).toBe("impersonation CRITICAL S2c");
    expect(v(PAYPAL, L("PayPal Login", "John Smith", { seller_url: "https://paypal.app/" }))).toBe("impersonation CRITICAL S2c");
    // Canonical seller + an established organisation → legitimate (S1b).
    expect(v(PAYPAL, L("Venmo", "Braintree Payments LLC", { seller_url: "https://www.paypal.com/", release_date: isoDaysAgo(1500), rating_count: 50_000 })))
      .toBe("legitimate LOW S1b");
    // S1d: a seller domain that is NOT a trusted official domain of the brand is ignored …
    expect(v(B("Absa", "absa.co.za"), L("Absa Kenya", "Someone Else", { seller_url: "https://www.absa.co.ke/" }))).not.toMatch(/^legitimate/);
    // … and a trusted one still needs the developer condition.
    const trusted = ctx({ trustedSellerDomains: new Set(["absa.co.ke"]) });
    expect(v(B("Absa", "absa.co.za"), L("Absa Kenya", "Jane Doe", { seller_url: "https://www.absa.co.ke/" }), trusted)).not.toMatch(/^legitimate/);
    expect(v(B("Absa", "absa.co.za"), L("Absa Kenya", "Absa Bank Kenya PLC", { seller_url: "https://www.absa.co.ke/", release_date: isoDaysAgo(1500), rating_count: 5000 }), trusted))
      .toBe("legitimate LOW S1d");
  });

  it("M1: qualifiers are legal forms and geography only; shell-company words are not strict", () => {
    expect(v(B("Aave", "aave.com"), L("Aave Pro", "Aave Finance OU"))).toBe("impersonation HIGH S3u");
    expect(v(B("Aave", "aave.com"), L("Aave Pro", "Aave Autoteenindus OU"))).toBe("impersonation HIGH S3u");
    for (const shell of ["Mobile", "Digital", "Global", "International", "Finance", "Capital", "Data", "Services", "Group", "Holdings"]) {
      expect(v(B("Aave", "aave.com"), L("Aave Pro", `Aave ${shell} Ltd`)), shell).not.toMatch(/^legitimate/);
    }
    // Brand + geography + legal form is strict, but still needs corroboration.
    expect(v(B("Aave", "aave.com"), L("Aave Pro", "Aave Mauritius Ltd"))).toBe("suspicious MEDIUM S1u");
    expect(v(B("Aave", "aave.com"), L("Aave Pro", "Aave Mauritius Ltd", { release_date: isoDaysAgo(1500), rating_count: 2000 }))).toBe("legitimate LOW S1c");
  });

  it("M2: a trailing Bank / Energy / UK is stripped only when the rest is distinctive", () => {
    expect(brandCoreInfo("Citizens Bank")).toEqual({ core: "citizens bank", generic: true });
    expect(brandCoreInfo("Standard Bank")).toEqual({ core: "standard bank", generic: true });
    expect(brandCoreInfo("OCBC Bank")).toEqual({ core: "ocbc", generic: false });
    expect(brandCoreInfo("Santander UK")).toEqual({ core: "santander", generic: false });
    expect(v(B("Citizens Bank", "citizensbank.com"), L("Citizens Rewards", "Jane Doe"))).toBe("unrelated LOW S2a");
  });

  it("M3: common words and the per-brand data signal make a token generic (incl. aliases / keywords)", () => {
    expect(v(B("Target", "target.com"), L("Target Practice", "Fun Games Studio"))).not.toMatch(/^impersonation/);
    expect(brandKeywordPhrases(B("Statista", "statista.com", { aliases: ["Target", "Statista Research"] }))).toEqual(["statista research"]);
    const acme = B("Acme", "acme.example");
    const named = (i: number) => ({ developer_id: `u${i}`, developer_name: `Acme ${["Paints", "Roofing", "Tools", "Bakery", "Motors", "Dental", "Fitness", "Plumbing", "Florist", "Realty", "Kitchens", "Optics", "Tyres"][i]} Ltd`, qualified: true });
    const devs = Array.from({ length: GENERIC_TOKEN_MIN_DEVELOPERS }, (_, i) => named(i));
    expect(GENERIC_TOKEN_MIN_DEVELOPERS).toBe(12);
    expect(genericTokensFromListings(brandTokenCandidates(acme), devs)).toEqual(new Set(["acme"]));
    expect(genericTokensFromListings(brandTokenCandidates(acme), devs.slice(1))).toEqual(new Set());
    // Not counted: the brand itself / a strict claimant, anchored developers, nominative or lure names.
    expect(genericTokensFromListings(brandTokenCandidates(acme), [...devs.slice(1), { developer_id: "x", developer_name: "Acme Ltd", qualified: true }])).toEqual(new Set());
    expect(genericTokensFromListings(brandTokenCandidates(acme), [...devs.slice(1), { developer_id: "y", developer_name: "Acme UK Ltd", qualified: true }])).toEqual(new Set());
    expect(genericTokensFromListings(brandTokenCandidates(acme), [...devs.slice(1), { developer_id: "z", developer_name: "Apps for Acme LLC", qualified: true }])).toEqual(new Set());
    // M2 (round 3): a developer without an aged, >= 18-month-old listing does not count.
    expect(genericTokensFromListings(brandTokenCandidates(acme), [...devs.slice(1), { ...named(12), qualified: false }])).toEqual(new Set());
    expect(genericTokensFromListings(brandTokenCandidates(acme), [...devs.slice(1), named(12)])).toEqual(new Set(["acme"]));
    expect(genericTokensFromListings(brandTokenCandidates(acme), devs, new Set(["u0"]))).toEqual(new Set());
    const generic = prepareAppStoreBrandV2(acme, new Set(["acme"]));
    expect(generic.generic).toBe(true);
    expect(classifyAppV2(generic, L("Acme", "John Smith"), ctx()).classification).toBe("suspicious");
    for (const g of [...APP_STORE_GENERIC_BRANDS, "Abc"]) {
      const name = g.replace(/\b\w/g, (c) => c.toUpperCase());
      expect(isGenericBrand(name), name).toBe(true);
      const worst = classifyAppV2(B(name, `${g.replace(/\s+/g, "")}.com`), L(name, "John Smith", { description: "login with your password" }), ctx());
      expect(alertTier.has(worst.classification), `${name} → ${worst.rule}`).toBe(false);
      // …but the safety floor keeps it at least suspicious.
      expect(worst.classification, `${name} → ${worst.rule}`).toBe("suspicious");
    }
  });

  it("M4 / N3: S2d is for organisations; a new, low-rated one needs a corroborated publisher", () => {
    const est = { release_date: isoDaysAgo(1500), rating_count: 5000 };
    expect(v(B("Nissan", "nissan.com"), L("Metro Nissan Dealer", "VBI Group LLC", est))).toBe("third_party LOW S2d");
    expect(v(B("Nissan", "nissan.com"), L("Metro Nissan Dealer", "VBI Group LLC"), ctx({ publishers: pub(2, true) }))).toBe("third_party LOW S2d");
    // New, unanchored and not brand-led: the S3h gate → review only.
    expect(v(B("Nissan", "nissan.com"), L("Metro Nissan Dealer", "VBI Group LLC"))).toBe("suspicious MEDIUM S3h");
    // A leading brand no longer blocks S2d (widened 2026-12-02) …
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Summit", "Cvent, Inc."), ctx({ publishers: pub(4, true) }))).toBe("third_party LOW S2d");
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Connections 2026", "Cvent, Inc.", est))).toBe("third_party LOW S2d");
    expect(v(B("Chubb", "chubb.com"), L("Chubb in Barcelona 2026", "Encore Marketing Consultancy Limited", { release_date: isoDaysAgo(700) }))).toBe("third_party LOW S2d");
    // … but a new, unrated one from an unanchored organisation still goes to S3 (and alerts with context).
    const sfCtx = { description: "The salesforce.com events app." };
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Connections 2026", "Cvent, Inc.", sfCtx))).toBe("impersonation HIGH S3h");
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Connections 2026", "Cvent, Inc."))).toBe("suspicious MEDIUM S3h");
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Summit 2026", "John Smith", sfCtx))).toMatch(/^impersonation/);
    // Never for an individual, a name lure or the exact name.
    expect(v(B("Salesforce", "salesforce.com"), L("Salesforce Summit 2026", "John Smith", est))).not.toBe("third_party LOW S2d");
    expect(v(PAYPAL, L("PayPal Login 2026", "Summit Events LLC", est))).not.toBe("third_party LOW S2d");
  });

  it("M5: release-window tiers, regional ratings, and the null-date fail-safe", () => {
    const st = B("Statista", "statista.com");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { release_date: isoDaysAgo(60) }))).toBe("impersonation CRITICAL S3c");
    // S3h (not the 90-day exact-name CRITICAL) needs context: here the canonical domain.
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { release_date: isoDaysAgo(200), description: "Data from statista.com" }))).toBe("impersonation HIGH S3h");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { release_date: isoDaysAgo(200) }))).toBe("suspicious MEDIUM S3h");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { release_date: isoDaysAgo(700) }))).not.toMatch(/^impersonation/);
    // Regional: only a real country-code seller domain (not the name or description).
    // statista.com.cn is on the brand's own label, but a self-declared seller URL never makes an
    // unanchored, unestablished exact name regional (individual or organisation).
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { seller_url: "https://statista.com.cn/" }))).toBe("impersonation CRITICAL S3c");
    expect(v(st, L("Statista Kenya", "IMPERIOPAY LTD", { seller_url: "https://statista.co.ke/", release_date: isoDaysAgo(60) }))).toBe("suspicious MEDIUM S3h");
    expect(v(st, L("Statista", "Jane Doe", { seller_url: "https://statista.com.cn/" }))).toBe("impersonation CRITICAL S3c");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { seller_url: "https://imperio.com.cn/" }))).toBe("impersonation CRITICAL S3c");
    expect(v(st, L("Statista Kenya", "IMPERIOPAY LTD", { description: "statista.com for Kenya" }))).toBe("impersonation HIGH S3h");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { description: "Market data for Nigeria" }))).toBe("impersonation CRITICAL S3c");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { seller_url: "https://imperio.io/" }))).toBe("impersonation CRITICAL S3c");
    // No release date (or no ratings): never an alert tier.
    expect(v(PAYPAL, L("PayPal", "Jane Doe", { rating_count: null, release_date: null }))).toBe("suspicious MEDIUM S3s");
    expect(v(st, L("Statista", "IMPERIOPAY LTD", { release_date: "garbage" }))).not.toMatch(/^impersonation/);
  });

  it("M6: Unicode — NFKD folding, CJK adjacency, Cyrillic / Greek confusables", () => {
    expect(normalizeText("Société Générale")).toBe("societe generale");
    expect(normalizeText("Ｐａｙｐａｌ")).toBe("paypal");
    expect(compactText("Nestlé")).toBe(compactText("Nestlé"));
    expect(wordIn("paypal", "paypal钱包")).toBe(true);
    expect(wordIn("paypal", "我的paypal")).toBe(true);
    expect(wordIn("ross", "rossmann pl")).toBe(false);
    expect(v(PAYPAL, L("PayPal钱包", "张三", PAY_DESC))).toBe("impersonation HIGH S3h");
    expect(v(B("Nestlé", "nestle.com", DOMINANT), L("Nestlé Rewards", "John Smith", { description: "Points at nestle.com" }))).toBe("impersonation HIGH S3h");
    expect(v(B("Nestlé", "nestle.com", DOMINANT), L("Nestlé Rewards", "John Smith", { description: "Points at nestle.com" }))).toBe("impersonation HIGH S3h");
    expect(confusableSkeleton("рaypal")).toBe("paypal");
    // Cyrillic Р in app AND developer: relevant, but never a strict (ownership) match.
    expect(v(PAYPAL, L("РayPal Login", "РayPal Inc"), ctx({ publishers: pub(5, true) }))).not.toMatch(/^(official|legitimate)/);
    expect(v(PAYPAL, L("РayPal Login", "РayPal Inc"))).toBe("impersonation HIGH S3u");
    expect(v(PAYPAL, L("РayPal", "John Smith"))).toBe("impersonation CRITICAL S3c");
  });

  it("L2 + QA: a name lure aggravates a brand-led listing; a description credential never aggravates", () => {
    expect(v(PAYPAL, L("PayPal Free Money", "John Smith"))).toBe("impersonation HIGH S2c");
    const adobe = B("Adobe", "adobe.com", DOMINANT);
    const cred = { rating_count: 3, description: "Login with your Adobe password" };
    expect(v(adobe, L("Adobe Free Credits", "John Smith", cred))).toBe("impersonation HIGH S2c");
    // Credential phrase in the description only: on to the S3 tiers (no context → review).
    expect(v(adobe, L("Adobe Photo Tools", "John Smith", cred))).toBe("suspicious MEDIUM S3h");
    expect(v(adobe, L("Adobe Photo Tools", "John Smith", { ...cred, description: "Login with your adobe.com password" }))).toBe("impersonation HIGH S3h");
    expect(v(adobe, L("Adobe", "John Smith", cred))).toBe("impersonation CRITICAL S3c");
    // A lure that is not brand-led is a helper: review only.
    expect(v(PAYPAL, L("Free PayPal Money", "John Smith"))).toBe("suspicious MEDIUM S2c");
    expect(v(PAYPAL, L("Login to PayPal", "John Smith"))).toBe("suspicious MEDIUM S2c");
    // Lure vocabulary: plural / promo codes and "free coins", never a bare "code" or "coins".
    expect(v(PAYPAL, L("PayPal Promo Codes", "John Smith"))).toBe("impersonation HIGH S2c");
    expect(v(PAYPAL, L("PayPal Free Coins", "John Smith"))).toBe("impersonation HIGH S2c");
    expect(classifyAppV2(PAYPAL, L("PayPal Code Coins", "John Smith"), ctx()).evidence.name_lure).toBe(false);
    expect(classifyAppV2(B("Telegraph", "telegraph.co.uk"), L("Telegraph Morse Code Messenger", "JogWheel Digital, LLC"), ctx()).evidence.name_lure).toBe(false);
    expect(v(adobe, L("Adobe Wallet", "Jane Doe"))).toBe("impersonation CRITICAL S2c"); // "<brand> wallet" is an exact-name form
    expect(v(adobe, L("Adobe Wallet", "Jane Doe", { release_date: isoDaysAgo(200) }))).toBe("impersonation HIGH S2c");
    // Old / well-rated helper apps stay suspicious; leading-brand old apps go on to S3.
    expect(v(B("Roblox", "roblox.com"), L("Games Codes For Roblox", "ABDELLAH ELBAZ", { release_date: isoDaysAgo(1500), rating_count: 2284 }))).toBe("suspicious MEDIUM S2c");
    // An old, well-rated leading-brand lure stays at least suspicious (safety floor).
    expect(v(PAYPAL, L("PayPal Free Money", "John Smith", { release_date: isoDaysAgo(1500), rating_count: 2000 }))).toBe("suspicious MEDIUM S3t");
  });

  it("QA: a clearly different established organisation carrying the brand word is third_party", () => {
    const adobe = B("Adobe", "adobe.com", DOMINANT);
    expect(v(adobe, L("Adobe Creek Members", "Adobe Creek Cooperative Ltd", { release_date: isoDaysAgo(400), rating_count: 12 }))).toBe("suspicious MEDIUM S3u");
    expect(v(adobe, L("Adobe Creek Members", "Adobe Creek Cooperative Ltd", { release_date: isoDaysAgo(1500), rating_count: 4000 }))).toBe("third_party LOW S3e");
    expect(v(adobe, L("Adobe Creek Members", "Adobe Creek Cooperative Ltd"), ctx({ publishers: pub(4, true) }))).toBe("third_party LOW S3e");
    // An individual with an established listing is still not S3e (unless anchored).
    expect(v(adobe, L("Adobe Tips", "Adobe Fan Jane", { release_date: isoDaysAgo(1500), rating_count: 4000 }))).not.toBe("third_party LOW S3e");
  });
});

describe("code re-review round 2 probes (regressions)", () => {
  const vg = (brand: AppStoreBrandV2, listing: AppListingV2, generic: Set<string>, c: AppClassifyV2Context = ctx()) => {
    const r = classifyAppV2(prepareAppStoreBrandV2(brand, generic), listing, c);
    return [r.classification, r.severity, r.rule].join(" ");
  };
  const ROBLOX = B("Roblox", "roblox.com");

  it("N2: companion apps never make a popular brand generic; the data signal reads developer names", () => {
    const companions = [["Skins for Roblox", "Ana Lee"], ["Robux Calc for Roblox", "Mobi Apps LLC"], ["Roblox Maps Guide", "Bo Chen"], ["Wallpapers for Roblox", "Pixel Media Ltd"]]
      .map(([, d], i) => ({ developer_id: `x${i}`, developer_name: d!, qualified: true }));
    const g = genericTokensFromListings(brandTokenCandidates(ROBLOX), companions);
    expect(g).toEqual(new Set());
    expect(vg(ROBLOX, L("Roblox", "John Smith"), g)).toBe("impersonation CRITICAL S3c");
    expect(vg(ROBLOX, L("Roblox Free Robux Generator", "John Smith"), g)).toBe("impersonation HIGH S2c");
    expect(vg(ROBLOX, L("Roblox Login", "John Smith"), g)).toBe("impersonation CRITICAL S2c");
    expect(vg(ROBLOX, L("Roblox Studio Pro", "Roblox Games Ltd"), g)).toBe("impersonation HIGH S3u");
    // 4 junk developers mentioning the brand only in app names: not generic.
    const junk = Array.from({ length: 4 }, (_, i) => ({ developer_id: `j${i}`, developer_name: `Junk ${i}`, qualified: true }));
    expect(genericTokensFromListings(brandTokenCandidates(PAYPAL), junk)).toEqual(new Set());
    // 11 brand-named developers are not enough either (the bar is 12).
    const named = Array.from({ length: 11 }, (_, i) => ({ developer_id: `n${i}`, developer_name: `PayPal ${String.fromCharCode(97 + i)}xyz Ltd`, qualified: true }));
    expect(genericTokensFromListings(brandTokenCandidates(PAYPAL), named)).toEqual(new Set());
  });

  it("N2(c) / N4: the safety floor — a leading-brand lure or a new exact name is at least suspicious, even if generic", () => {
    const forced = new Set(["roblox"]);
    // A brand-led name lure aggravates even a generic brand.
    expect(vg(ROBLOX, L("Roblox Free Robux Generator", "John Smith"), forced)).toBe("impersonation HIGH S2c");
    expect(vg(ROBLOX, L("Roblox", "John Smith"), forced)).toBe("suspicious MEDIUM S3g");
    const gen = (name: string, app: string) => v(B(name, "x.com"), L(app, "John Smith"));
    expect(gen("Nationwide", "Nationwide Login")).toBe("impersonation CRITICAL S2c");
    expect(gen("Regions", "Regions Bank Wallet Login")).toBe("impersonation HIGH S2c");
    expect(gen("SoFi", "SoFi")).toBe("suspicious MEDIUM S3g");
    expect(gen("Citizens Bank", "Citizens Bank Login")).toBe("impersonation CRITICAL S2c");
    expect(gen("Citizens Bank", "Citizens Bank")).toBe("suspicious MEDIUM S3g");
    // Not for an anchored developer, and not for an old, well-rated exact name.
    expect(v(B("Sofi", "sofi.com"), L("Sofi", "Dogmelon Pty Ltd", { release_date: "2014-06-01T00:00:00Z" }))).toBe("unrelated LOW S3g");
  });

  it("no labelled brand is data-generic", () => {
    for (const brand of new Set(LABELLED_APP_ROWS.map((r) => r.brand))) {
      const rows = LABELLED_APP_ROWS.filter((r) => r.brand === brand);
      const b = brandOf(rows[0]!);
      expect(genericTokensFromListings(brandTokenCandidates(b), rows.map((r) => ({ developer_id: r.developer_id, developer_name: r.developer_name, qualified: true }))), brand)
        .toEqual(new Set());
    }
  });

  it("N3: event / year / connect names from unestablished organisations still alert (with context)", () => {
    for (const [app, dev] of [
      ["PayPal Summit 2026", "Summit Events LLC"], ["PayPal Summit 2026", "John Smith Studio"], ["PayPal Connect", "Pay Apps Ltd"],
      ["PayPal 2026", "X Ltd"], ["PayPal Festival", "Fest Org Ltd"], ["PayPal Awards 2026", "X Ltd"],
    ] as const) {
      // The widened S2d needs a corroborated publisher for a new, low-rated listing, so these never escape to third_party …
      expect(v(PAYPAL, L(app, dev, PAY_DESC)), `${app} / ${dev}`).toBe("impersonation HIGH S3h");
      // … and without context they stay at review (S3h gate), never third_party.
      expect(v(PAYPAL, L(app, dev)), `${app} / ${dev}`).toBe("suspicious MEDIUM S3h");
    }
    expect(v(PAYPAL, L("PayPal Login 2026", "X Ltd"))).toBe("impersonation HIGH S2c");
    expect(v(PAYPAL, L("PayPal Wallet 2026", "X Ltd"))).toBe("impersonation HIGH S2c");
    expect(v(PAYPAL, L("PayPal", "X Ltd"))).toBe("impersonation CRITICAL S3c");
    // "studio" / "apps" / "media" / "labs" do not make an organisation.
    expect(classifyAppV2(PAYPAL, L("PayPal", "John Smith Studio"), ctx()).evidence.individual_publisher).toBe(true);
    for (const w of ["Apps", "Media", "Labs"]) expect(classifyAppV2(PAYPAL, L("PayPal", `Jo ${w}`), ctx()).evidence.individual_publisher).toBe(true);
    // Nominative references: brand-led, new and unrated → the round-3 floor makes them suspicious.
    // New, low-rated and uncorroborated: nominative words no longer downgrade (review round 3),
    // so the S3 tiers decide — review without context, never third_party.
    expect(v(PAYPAL, L("PayPal for Business", "X Ltd"))).toBe("suspicious MEDIUM S3h");
    expect(v(PAYPAL, L("PayPal Guide", "John Smith"))).toBe("suspicious MEDIUM S3h");
    expect(v(PAYPAL, L("PayPal News", "John Smith"))).toBe("suspicious MEDIUM S3h");
    expect(v(PAYPAL, L("Learn PayPal Basics", "John Smith"))).toBe("suspicious MEDIUM S3h");
    expect(v(PAYPAL, L("Learn PayPal Basics", "John Smith", { release_date: isoDaysAgo(900) }))).toBe("third_party LOW S2b");
  });

  it("N1: a seller URL only adds to corroborated evidence; shared hosting never counts", () => {
    expect(v(PAYPAL, L("PayPal", "PayPal Ltd", { seller_url: "https://paypal.com" }))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal Login", "PayPal Ltd", { seller_url: "https://www.paypal.com/" }))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal", "PayPal Ltd", { seller_url: "https://paypal.me" }), ctx({ trustedSellerDomains: new Set(["paypal.me"]) }))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal", "John Smith", { seller_url: "https://paypal.me" }), ctx({ trustedSellerDomains: new Set(["paypal.me"]) }))).toBe("impersonation CRITICAL S3c");
    const google = B("Google", "google.com", DOMINANT);
    expect(v(google, L("Google Wallet Login", "Google LLC", { seller_url: "https://sites.google.com/view/x" }))).toBe("suspicious MEDIUM S1u");
    const est = { release_date: isoDaysAgo(1500), rating_count: 9000 };
    // Corroborated: the shared-hosting seller is ignored (no S1b), S1c decides.
    const r = classifyAppV2(google, L("Google Wallet", "Google LLC", { seller_url: "https://sites.google.com/view/x", ...est }), ctx());
    expect([r.classification, r.rule, r.evidence.seller_domain]).toEqual(["legitimate", "S1c", null]);
    expect(v(google, L("Google Wallet", "Wallet Tools Ltd", { seller_url: "https://sites.google.com/view/x", ...est }))).not.toMatch(/^legitimate/);
    expect(registeredDomain("https://sites.google.com/view/x")).toBeNull();
    expect(registeredDomain("https://evil.github.io/")).toBeNull();
    expect(v(PAYPAL, L("PayPal UK", "PayPal UK Ltd"))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal Login", "PayPal Nigeria Ltd"))).toBe("suspicious MEDIUM S1u");
    expect(v(PAYPAL, L("PayPal", "PayPal Inc", { rating_count: 2000, release_date: "2020-01-01T00:00:00Z" }))).toBe("legitimate LOW S1c");
  });

  it("N5: the description and name are not regional signals; ccTLD never shields an exact-name individual", () => {
    expect(v(PAYPAL, L("PayPal Login", "John Smith", { description: "Best wallet in Nigeria" }))).toBe("impersonation CRITICAL S2c");
    expect(v(PAYPAL, L("PayPal", "John Smith", { description: "Not available in France" }))).toBe("impersonation CRITICAL S3c");
    expect(v(PAYPAL, L("PayPal Kenya", "John Smith", PAY_DESC))).toBe("impersonation HIGH S3h");
    expect(v(PAYPAL, L("PayPal", "John Smith", { seller_url: "https://paypal-help.ng" }))).toBe("impersonation CRITICAL S3c");
    expect(v(PAYPAL, L("PayPal", "John Smith", { description: "made by chad in georgia" }))).toBe("impersonation CRITICAL S3c");
    // A ccTLD seller caps a listing only on the brand's own label (or when corroborated). S2o
    // needs an aged listing or a corroborated publisher, so a new one is the regional cap.
    // Review round 3: a ccTLD seller — even on the brand's own label — never buys the regional cap
    // without an anchored or established publisher.
    expect(v(PAYPAL, L("PayPal Cash Kenya", "Nairobi Media Ltd", { seller_url: "https://paypal.co.ke", ...PAY_DESC }))).toBe("impersonation HIGH S3h");
    expect(v(PAYPAL, L("PayPal Cash Kenya", "Nairobi Media Ltd", { seller_url: "https://paypal.co.ke", ...PAY_DESC, release_date: isoDaysAgo(900), rating_count: 3 })))
      .toBe("suspicious MEDIUM S2o");
    expect(v(PAYPAL, L("PayPal Cash Kenya", "Jane Doe", { seller_url: "https://paypal.co.ke", ...PAY_DESC }))).toBe("impersonation HIGH S3h");
    expect(classifyAppV2(PAYPAL, L("PayPal Cash Kenya", "Jane Doe", { seller_url: "https://paypal.co.ke" }), ctx({ publishers: pub(2, true) })).evidence.regional).toBe(true);
    expect(v(PAYPAL, L("PayPal Cash Kenya", "Nairobi Media Ltd", { seller_url: "https://nmedia.co.ke", ...PAY_DESC }))).toBe("impersonation HIGH S3h");
  });

  it("S1o: an allowlisted developer_id is official whatever its name", () => {
    const mizuho = B("Mizuho", "mizuho-fg.co.jp", { official_apps: [{ platform: "ios", developer_id: "dev:m" }] });
    expect(v(mizuho, L("Mizuho - Token Digital", "Banco Mizuho do Brasil SA", { developer_id: "dev:m", release_date: "2025-01-01T00:00:00Z" }))).toBe("official LOW S1o");
    expect(v(mizuho, L("Mizuho Login", "Mizuho Bank", { developer_id: "dev:m" }))).toBe("official LOW S1o");
    expect(v(mizuho, L("Mizuho Login", "Mizuho Bank", { developer_id: "dev:other" }))).not.toMatch(/^(official|legitimate)/);
    const playOnly = B("Mizuho", "mizuho-fg.co.jp", { official_apps: [{ platform: "google_play", developer_id: "dev:m" }] });
    expect(v(playOnly, L("Mizuho Login", "Mizuho Bank", { developer_id: "dev:m" }))).not.toBe("official LOW S1o");
  });

  it("N6: zero-width / format characters, fullwidth, and I / l / 1 / 0 lookalikes", () => {
    expect(normalizeText("Pay​Pal")).toBe("paypal");
    expect(compactText("Pay‍Pal‮")).toBe("paypal");
    expect(foldCapitalI("PayPaI")).toBe("PayPal");
    expect(foldCapitalI("AI Tools iPhone")).toBe("AI Tools iPhone");
    expect(confusableSkeleton("paypai")).toBe("paypai");
    expect(confusableSkeleton("g0ogle", { one: true, zero: true })).toBe("google");
    expect(confusableSkeleton("g00gle", { one: true, zero: true })).toBe("g00gle");
    expect(v(PAYPAL, L("PayPaI", "John Smith"))).toBe("impersonation CRITICAL S3c");
    expect(v(PAYPAL, L("Pay​Pal", "John Smith"))).toBe("impersonation CRITICAL S3c");
    expect(v(PAYPAL, L("ＰａｙＰａｌ", "John Smith"))).toBe("impersonation CRITICAL S3c");
    expect(v(PAYPAL, L("PayPal", "РayPal Ltd"))).toBe("impersonation HIGH S3u");
    expect(v(PAYPAL, L("PayPal", "PayPaI Ltd"))).toBe("impersonation HIGH S3u");
    // Never ownership through a lookalike, even anchored.
    expect(v(PAYPAL, L("PayPal", "PayPaI Inc"), ctx({ publishers: pub(5, true) }))).not.toMatch(/^(official|legitimate)/);
    // Intent words still read in plain form ("login" is not folded away).
    expect(v(PAYPAL, L("PayPal Login", "John Smith"))).toBe("impersonation CRITICAL S2c");
  });

  it("registrable domains of country second levels", () => {
    expect(registeredDomain("https://www.absa.co.ug/x")).toBe("absa.co.ug");
    expect(registeredDomain("https://evil.co.ug")).toBe("evil.co.ug");
    expect(registeredDomain("https://a.b.paypal.co.uk")).toBe("paypal.co.uk");
    expect(registeredDomain("https://user@paypal.com.evil.io/")).toBe("evil.io");
  });
});

describe("code re-review round 3 probes (regressions)", () => {
  const ok = (brand: AppStoreBrandV2, app: string, dev: string, want: string, over: Partial<AppListingV2> = {}, c: AppClassifyV2Context = ctx()) =>
    expect(v(brand, L(app, dev, over), c), `${brand.name} / ${app} / ${dev}`).toBe(want);

  it("H1: no lowercase-i folding, no digit folding for short cores or multi-digit words", () => {
    for (const [brand, app, dev] of [
      [B("Dell", "dell.com"), "Deli Express", "Joe Smith"], [B("Dell", "dell.com"), "Joe's Deli", "Joe's Deli LLC"],
      [B("Dell", "dell.com"), "Deli Menu", "Deli Foods"], [B("Ball", "ball.com"), "Bail Bonds Now", "Jane Doe"],
      [B("Ally", "ally.com"), "A11y Checker", "Jane Doe"], [B("Ally", "ally.com"), "A11y", "Jane Doe"],
      [B("Gmail", "gmail.com"), "GMall Shop", "Jane Doe"], [B("Lidl", "lidl.com"), "Lidi Notes", "Jane Doe"],
      [B("Bell", "bell.ca"), "Beli Fashion", "Jane Doe"], [B("Ionos", "ionos.com"), "Lonos Music", "Jane Doe"],
      [B("Mint", "mint.com"), "Mlnt", "Jane Doe"], [B("Hilton", "hilton.com"), "Hllton Rewards", "Jane Doe"],
    ] as const) ok(brand, app, dev, "unrelated LOW S2a");
    // Still caught: capital I after a lowercase letter, one folded digit in a long core.
    ok(PAYPAL, "PayPaI", "John Smith", "impersonation CRITICAL S3c");
    ok(PAYPAL, "PayPa1", "John Smith", "impersonation CRITICAL S3c");
    ok(B("Google", "google.com"), "G0ogle Login", "John Smith", "impersonation CRITICAL S2c");
    ok(B("Google", "google.com"), "G00gle Login", "John Smith", "unrelated LOW S2a");
    // Never ownership through folding.
    ok(PAYPAL, "PayPal", "PayPaI Inc", "impersonation HIGH S3u", {}, ctx({ publishers: pub(5, false) }));
    ok(PAYPAL, "PayPal", "PayPaI Inc", "third_party LOW S3e", { release_date: isoDaysAgo(1500), rating_count: 9000 });
    // A core starting with the folded class keeps its digits as they are.
    expect(digitFoldFor("1password")).toEqual({ one: false, zero: true });
    expect(digitFoldFor("ally")).toEqual({ one: false, zero: false });
  });

  it("M1: brand-led companion apps that are new and low-rated reach at least suspicious", () => {
    for (const app of ["PayPal for Business", "PayPal for iPhone", "PayPal Business Edition", "PayPal News", "PayPal Guide", "PayPal Fan Club"]) {
      ok(PAYPAL, app, "X Ltd", "suspicious MEDIUM S3h"); // no S2b downgrade when new + uncorroborated (round 3)
    }
    ok(B("Coinbase", "coinbase.com"), "Coinbase for Business", "X Ltd", "suspicious MEDIUM S3h");
    // Old / well-rated companions, or anchored ones, stay third_party.
    ok(PAYPAL, "PayPal for Business", "X Ltd", "third_party LOW S2b", { release_date: isoDaysAgo(1500), rating_count: 3000 });
    ok(PAYPAL, "PayPal Guide", "X Ltd", "third_party LOW S2b", {}, ctx({ publishers: pub(1, true) }));
    ok(PAYPAL, "PayPal Login", "X Ltd", "suspicious MEDIUM S2c", {}, ctx({ publishers: pub(3, true) }));
    ok(PAYPAL, "PayPal", "John Smith", "suspicious MEDIUM S3c", {}, ctx({ publishers: pub(1, true) }));
  });

  it("M2: twelve fresh impostor accounts cannot make a brand generic", () => {
    const names = ["Hub", "Team", "Center", "Desk", "Zone", "Point", "Spot", "Club", "Base", "Lab", "Box", "Net"];
    const fresh = names.map((n, i) => ({ developer_id: `j${i}`, developer_name: `PayPal Rewards ${n} LLC`, qualified: false }));
    const g = genericTokensFromListings(brandTokenCandidates(PAYPAL), fresh);
    expect(g).toEqual(new Set());
    const prepared = prepareAppStoreBrandV2(PAYPAL, g);
    for (const app of ["PayPal", "PayPal Login", "PayPal Rewards", "PayPal Cash Back"]) {
      expect(alertTier.has(classifyAppV2(prepared, L(app, "John Smith", PAY_DESC), ctx()).classification), app).toBe(true);
      expect(alertTier.has(classifyAppV2(prepared, L(app, "PayPal Rewards Hub LLC", PAY_DESC), ctx()).classification), app).toBe(true);
    }
  });

  it("M3: a cheap ccTLD does not buy the regional cap", () => {
    ok(PAYPAL, "PayPal Rewards", "John Smith", "impersonation HIGH S3h", { seller_url: "https://paypal-rewards.com.ng", ...PAY_DESC });
    ok(PAYPAL, "PayPal Login", "PayPal Help Ltd", "impersonation HIGH S3u", { seller_url: "https://x.ng" });
    ok(PAYPAL, "PayPal Login", "John Smith", "impersonation CRITICAL S2c", { seller_url: "https://x.ng" });
    // The brand's own label on a ccTLD (absa.co.ug for absa.co.za) is regional.
    // The brand's own label on a ccTLD (absa.co.ug for absa.co.za) is regional only for an anchored /
    // established publisher (review round 3); otherwise the tiers decide.
    ok(B("Absa", "absa.co.za", { sector: "banking" }), "Absa Uganda Cash", "Kampala Fintech Ltd", "suspicious MEDIUM S3h", { seller_url: "https://www.absa.co.ug/" });
    ok(B("Absa", "absa.co.za", { sector: "banking" }), "Absa Uganda Cash", "Jane Doe", "impersonation HIGH S3h", { seller_url: "https://www.absa.co.ug/", description: "Mobile banking" });
    ok(B("Absa", "absa.co.za", { sector: "banking" }), "Absa Uganda Cash", "Jane Doe", "suspicious MEDIUM S3h",
      { seller_url: "https://www.absa.co.ug/", description: "Mobile banking" }, ctx({ publishers: pub(2, true) }));
    ok(B("Absa", "absa.co.za", { sector: "banking" }), "Absa Uganda Cash", "Jane Doe", "impersonation HIGH S3h", { seller_url: "https://absa-ug.com/", description: "Mobile banking" });
  });

  it("split names: two adjacent words that join to the core", () => {
    ok(PAYPAL, "Pay Pal", "John Smith", "impersonation CRITICAL S3c");
    ok(PAYPAL, "Pay Pal Wallet", "John Smith", "impersonation CRITICAL S2c");
    ok(PAYPAL, "Pay Pal Login", "John Smith", "impersonation CRITICAL S2c");
    ok(PAYPAL, "Pay-Pal Login", "John Smith", "impersonation CRITICAL S2c");
    ok(PAYPAL, "Pay.Pal", "John Smith", "impersonation CRITICAL S3c");
    ok(PAYPAL, "P ayPal Login", "John Smith", "unrelated LOW S2a"); // a part of 1 character is not a split
    expect(classifyAppV2(PAYPAL, L("Pay Pal Wallet", "John Smith"), ctx()).evidence.split_name).toBe(true);
    // Split-only without a lure or the exact name: review only (Sunrun vs "Sun Run").
    ok(B("Sunrun", "sunrun.com"), "Sun Run Solar", "John Smith", "suspicious MEDIUM S3h", { description: "Quotes from sunrun.com" });
    ok(B("Sunrun", "sunrun.com"), "Sunrun Solar", "John Smith", "impersonation HIGH S3h", { description: "Quotes from sunrun.com" });
    ok(B("Sunrun", "sunrun.com"), "Sun Run Tracker", "John Smith", "suspicious MEDIUM S3h"); // a companion noun on a new listing does not downgrade
    ok(B("Sunrun", "sunrun.com"), "Sun Run", "John Smith", "impersonation CRITICAL S3c");
    // Not for short, generic or multi-word cores.
    ok(B("Ebay", "ebay.com"), "E Bay Deals", "John Smith", "unrelated LOW S2a");
    ok(B("Target", "target.com"), "Tar Get Deals", "John Smith", "unrelated LOW S2a");
  });
});

describe("helpers", () => {
  it("normalises company suffixes (repeatedly, with a leading 'the')", () => {
    expect(stripCompanySuffix("SAP SE")).toBe("sap");
    expect(stripCompanySuffix("BANK OCBC NISP, PT TBK")).toBe("bank ocbc nisp");
    expect(stripCompanySuffix("Sofia Larios, S.A.S.")).toBe("sofia larios");
    expect(stripCompanySuffix("ROSSMANN SUPERMARKETY DROGERYJNE POLSKA SP Z O O")).toBe("rossmann supermarkety drogeryjne polska");
    expect(stripCompanySuffix("The Standard Bank of South Africa Limited")).toBe("standard bank of south africa");
  });
  it("registeredDomain uses the shared registrable-domain rules", () => {
    expect(registeredDomain("https://www.absa.co.ug/talk-to-us/")).toBe("absa.co.ug");
    expect(registeredDomain("https://user@stripe.com:443/x")).toBe("stripe.com");
    expect(registeredDomain("not a url")).toBeNull();
  });
  it("S0 and S1o", () => {
    expect(isAppStoreEligibleBrand({ name: "A2z", canonical_domain: "a2z.com" })).toEqual({ eligible: false, reason: "curated_ineligible" });
    expect(isAppStoreEligibleBrand({ name: "Cdn", canonical_domain: "cdn.goog" })).toEqual({ eligible: false, reason: "infrastructure_hostname" });
    expect(isAppStoreEligibleBrand({ name: "Adobe", canonical_domain: "adobe.io" }).eligible).toBe(true);
    const st = B("Statista", "statista.com", { official_apps: [{ platform: "ios", bundle_id: "COM.STATISTA.APP" }, { app_id: "77" }] });
    expect(v(st, L("Statista", "x", { bundle_id: "com.statista.app" }))).toBe("official LOW S1o");
    expect(v(st, L("Statista", "x", { app_id: "77" }))).toBe("official LOW S1o");
  });
  it("toAppStoreBrandV2 parses the JSON columns, bad JSON → []", () => {
    expect(toAppStoreBrandV2({ name: "A", canonical_domain: null, aliases: '["x"]', brand_keywords: "nope", official_apps: null }))
      .toEqual({ name: "A", canonical_domain: null, aliases: ["x"], brand_keywords: [], official_apps: [], sector: null, source: null, tranco_rank: null });
    expect(toAppStoreBrandV2({ name: "A", canonical_domain: null, aliases: null, brand_keywords: null, official_apps: null, sector: "crypto", source: "tranco" }))
      .toMatchObject({ sector: "crypto", source: "tranco" });
  });
  it("one shared open-alert status list", () => {
    expect(OPEN_ALERT_STATUSES).toEqual(["new", "acknowledged", "investigating"]);
    expect(TENANT_OPEN_ALERTS_COUNT_SQL).toContain(OPEN_ALERT_STATUSES_SQL);
  });
  it("L4: an over-long cursor is refused", () => {
    expect(parseV2BackfillParams(new URLSearchParams({ cursor: "x".repeat(129) })).ok).toBe(false);
    expect(parseV2BackfillParams(new URLSearchParams({ cursor: "x".repeat(128) })).ok).toBe(true);
  });
});

// ─── D1-backed ──────────────────────────────────────────────────

const app = (over: Partial<ITunesApp> = {}): ITunesApp => ({
  app_id: "111", bundle_id: "com.evil.acme", app_name: "Acme Wallet", developer_name: "Totally Acme Ltd",
  developer_id: "9", seller_url: null, app_url: "https://apps.apple.com/app/id111", icon_url: null,
  price: 0, currency: "USD", rating: 1, rating_count: 3, release_date: new Date(Date.now() - 10 * DAY).toISOString(),
  store_updated_at: null, version: "1.0", categories: ["Finance"], description: "Acme wallet", country: "US",
  ...over,
});

describe.skipIf(!hasSqlite())("D1: batch context, listing-id fix, backfill, report", () => {
  let raw: SqliteDb;
  let audit: SqliteDb;
  let env: Env;
  let log: StatementLogEntry[];
  const recent = new Date(Date.now() - 10 * DAY).toISOString();

  const insertListing = (id: string, brandId: string, appId: string, devId: string | null, over: Record<string, unknown> = {}) => {
    const row = {
      id, brand_id: brandId, store: "ios", app_id: appId, app_name: "Acme Wallet", developer_name: "Totally Acme Ltd",
      developer_id: devId, rating_count: 3, release_date: recent, classification: "impersonation",
      classified_by: "system", severity: "HIGH", first_seen: "2026-01-01 00:00:00", ...over,
    };
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO app_store_listings (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...(Object.values(row) as Array<string | number | null>));
  };
  // "acme" is a dictionary word: the allowlisted app makes Acme dominant (never generic), as a real brand with an official app is.
  const ACME_OFFICIAL = JSON.stringify([{ platform: "ios", app_id: "acme-official" }]);
  const acmeRow: BrandRow = { id: "b1", name: "Acme", domain: "acme.example", aliases: null, brand_keywords: null, official_apps: ACME_OFFICIAL };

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
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, official_apps) VALUES ('b1', 'Acme', 'acme.example', 'monitored', ?)").run(ACME_OFFICIAL);
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b2', 'Globex', 'globex.example', 'monitored')").run();
  });

  it("publisher evidence: aged listings only, anchored by an established or allowlisted listing, bind-capped", async () => {
    const nowMs = Date.now();
    for (const i of [1, 2, 3]) insertListing(`l1-${i}`, "b1", `a1-${i}`, "dev-a");                              // aged, not anchored
    insertListing("l1-4", "b1", "a1-4", "dev-a", { first_seen: new Date(nowMs).toISOString().slice(0, 19).replace("T", " ") }); // this scan: not counted
    for (const i of [1, 2, 3]) insertListing(`l2-${i}`, "b1", `a2-${i}`, "dev-e", i === 1 ? { release_date: "2020-01-01T00:00:00Z", rating_count: 5000 } : {});
    for (const i of [1, 2, 3]) insertListing(`l3-${i}`, "b2", `a3-${i}`, "dev-o", i === 1 ? { bundle_id: "com.globex.app" } : {});
    insertListing("l4", "b2", "a4", null);
    const brands = new Map<string, AppStoreBrandV2>([
      ["b1", B("Acme", "acme.example")],
      ["b2", B("Globex", "globex.example", { official_apps: [{ bundle_id: "COM.GLOBEX.APP" }] })],
      ...Array.from({ length: 93 }, (_, i) => [`x${i}`, B(`X${i}`, `x${i}.example`)] as [string, AppStoreBrandV2]),
    ]);
    log.length = 0;
    const ev = await loadPublisherEvidence(env.DB, brands, nowMs);
    expect(ev.get("b1")).toEqual(new Map([["dev-a", { listings: 3, anchored: false }], ["dev-e", { listings: 3, anchored: true }]]));
    expect(ev.get("b2")).toEqual(new Map([["dev-o", { listings: 3, anchored: true }]]));
    expect(log).toHaveLength(2);
    for (const e of log) expect((e.binds ?? []).length).toBeLessThanOrEqual(100);
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${log[0]!.sql}`).all(...(log[0]!.binds as string[])) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" | ")).toMatch(/idx_app_store_listings_(brand|uniq)/);
  });

  it("batch context: data-generic tokens (developer names), trusted seller hosts of THIS brand, wildcard = subdomains only (N7)", async () => {
    const trades = ["Paints", "Roofing", "Tools", "Bakery", "Motors", "Dental", "Fitness", "Plumbing", "Florist", "Realty", "Kitchens", "Optics"];
    // Real namesakes: aged listings released years ago. Fresh impostor accounts (recent
    // releases) under brand b2's name do not count toward genericness.
    trades.forEach((t, i) => insertListing(`g${i}`, "b1", `g${i}`, `u${i}`, { app_name: `${t} Pro`, developer_name: `Acme ${t} Ltd`, release_date: "2020-01-01T00:00:00Z" }));
    trades.forEach((t, i) => insertListing(`h${i}`, "b2", `h${i}`, `w${i}`, { app_name: `${t} Pro`, developer_name: `Globex ${t} Ltd` }));
    raw.prepare(`INSERT INTO brand_safe_domains (id, brand_id, domain, source) VALUES
      ('s1', 'b2', 'globex.co.uk', 'manual'), ('s2', 'b2', 'globex-auto.com', 'auto_detected'),
      ('s3', 'b1', 'globex.de', 'manual'), ('s4', 'b2', '*.globex.net', 'manual')`).run();
    const brands = new Map<string, AppStoreBrandV2>([["b1", B("Acme", "acme.example")], ["b2", B("Globex", "globex.example")]]);
    const batch = await loadAppStoreV2BatchContext(env.DB, brands, [
      "https://www.globex.co.uk/", "https://globex-auto.com", "https://globex.de", "https://globex.net/",
      "https://shop.globex.net/x", "https://sites.google.com/view/globex", null,
    ], Date.now());
    expect(batch.prepared.get("b1")!.generic).toBe(true);
    expect(batch.prepared.get("b2")!.generic).toBe(false);
    expect(batch.trustedSellerDomains.get("b2")).toEqual(new Set(["globex.co.uk", "shop.globex.net"]));
    expect(batch.trustedSellerDomains.get("b1")).toEqual(new Set(["globex.de"]));
  });

  it("listing stats: dispersion over aged app names (nominative / lure excluded), dominance and ownership by a strict developer", async () => {
    const nowMs = Date.now();
    const cats = ["Games", "Finance", "Music", "Travel", "Food & Drink", "Health & Fitness", "Education", "Business"];
    // 8 unrelated developers with "Zentrix" in an aged app name, across 8 primary categories.
    cats.forEach((c, i) => insertListing(`z${i}`, "b2", `z${i}`, `zd${i}`, {
      app_name: `Zentrix ${["Run", "Budget", "Beats", "Trips", "Menu", "Fit", "Class", "Desk"][i]}`, developer_name: `Studio ${i} LLC`,
      categories: JSON.stringify([c, "Utilities"]), classification: "unrelated",
    }));
    // Not counted: a listing v2 classed impersonation, or a human classified (a flood of
    // impostors must not make its own brand generic). v1 labels and v2 'suspicious' still count.
    insertListing("zi1", "b2", "zi1", "zi1", { app_name: "Zentrix Lens", developer_name: "Impostor One", categories: '["Shopping"]',
      classification_v2: "impersonation" });
    insertListing("zi2", "b2", "zi2", "zi2", { app_name: "Zentrix Pay", developer_name: "Reviewed Two", categories: '["Navigation"]',
      classification: "unrelated", classified_by: "manual" });
    // A listing v1 rated impersonation / v2 rated suspicious counts only when established (released
    // > 18 months ago or >= 1,000 ratings): zv1 is an old namesake and counts, zv2 is a fresh disputed
    // listing and does not.
    insertListing("zv1", "b2", "zv1", "zv1", { app_name: "Zentrix Lamp", developer_name: "Counted V1", categories: '["Lifestyle"]',
      classification: "impersonation", classification_v2: "suspicious", release_date: "2020-01-01T00:00:00Z" });
    insertListing("zv2", "b2", "zv2", "zv2", { app_name: "Zentrix Coin", developer_name: "Fresh Disputed", categories: '["Shopping"]',
      classification: "impersonation", classification_v2: "suspicious" });
    insertListing("zv3", "b2", "zv3", "zv3", { app_name: "Zentrix Atlas Pro", developer_name: "Rated Disputed", categories: '["Weather"]',
      classification: "unrelated", classification_v2: "suspicious", rating_count: 1500 });
    // Not counted: a companion / nominative / lure name, a fresh listing, an anchored developer.
    insertListing("zx1", "b2", "zx1", "zx1", { app_name: "Zentrix Remote", developer_name: "Remote Co", categories: '["Utilities"]' });
    insertListing("zx2", "b2", "zx2", "zx2", { app_name: "Free Zentrix Coins", developer_name: "Lure Co", categories: '["Games"]' });
    insertListing("zx3", "b2", "zx3", "zx3", { app_name: "Zentrix Mail", developer_name: "Fresh Co", categories: '["Lifestyle"]',
      first_seen: new Date(nowMs).toISOString().slice(0, 19).replace("T", " ") });
    insertListing("zx4", "b2", "zx4", "zx4", { app_name: "Zentrix Atlas", developer_name: "Anchored Co", categories: "not json" });
    // b1: an owned listing (strict developer), 3 years old with 60K ratings → dominant.
    insertListing("own", "b1", "own", "acme-inc", { app_name: "Acme", developer_name: "Acme, Inc.", release_date: "2022-01-01T00:00:00Z", rating_count: 60_000 });
    const brands = new Map<string, AppStoreBrandV2>([["b1", B("Acme", "acme.example")], ["b2", B("Zentrix", "zentrix.example")]]);
    log.length = 0;
    const stats = await loadBrandListingStatsV2(env.DB, brands, new Map([["b2", new Set(["zx4"])]]), nowMs);
    expect(stats.get("b2")).toEqual({ dispersionDevelopers: 10, dispersionCategories: 10, dominant: false, ownedListing: false });
    expect(stats.get("b1")).toEqual({ dispersionDevelopers: 0, dispersionCategories: 0, dominant: true, ownedListing: true });
    expect(log).toHaveLength(1);
    // Wired into the batch context: Zentrix is generic by dispersion, Acme (a dictionary word) is dominant.
    const batch = await loadAppStoreV2BatchContext(env.DB, brands, [], nowMs);
    expect([batch.prepared.get("b2")!.generic, batch.prepared.get("b2")!.genericReason]).toEqual([true, "dispersion"]);
    expect([batch.prepared.get("b1")!.generic, batch.prepared.get("b1")!.dominant]).toEqual([false, true]);
    // An old listing with fewer ratings, or a non-strict developer, is not dominance.
    raw.prepare("UPDATE app_store_listings SET rating_count = 49999 WHERE id = 'own'").run();
    expect((await loadBrandListingStatsV2(env.DB, brands, new Map(), nowMs)).get("b1")!.dominant).toBe(false);
    raw.prepare("UPDATE app_store_listings SET rating_count = 90000, developer_name = 'Acme Rockets Ltd' WHERE id = 'own'").run();
    expect((await loadBrandListingStatsV2(env.DB, brands, new Map(), nowMs)).get("b1")).toMatchObject({ dominant: false, ownedListing: false });
  });

  it("alerts and results reference the STORED listing id, on insert and on re-ingest (bug #4)", async () => {
    const first = await scanAppStoreForBrand(env, acmeRow, { status: "ok", apps: [app()] }, { userId: "u1" });
    const stored = raw.prepare("SELECT id FROM app_store_listings WHERE brand_id = 'b1' AND app_id = '111'").get() as { id: string };
    expect(first.results[0]!.listing_id).toBe(stored.id);
    expect((createAlert.mock.calls[0]![1] as { sourceId: string }).sourceId).toBe(stored.id);
    const second = await scanAppStoreForBrand(env, acmeRow, { status: "ok", apps: [app({ rating_count: 4 })] }, { userId: "u1" });
    expect(second.results[0]!.listing_id).toBe(stored.id);
    expect((createAlert.mock.calls[1]![1] as { sourceId: string }).sourceId).toBe(stored.id);
    expect((raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get() as { n: number }).n).toBe(1);
  });

  it("L5: an upsert that returns no id skips that app only", async () => {
    const real = env.DB;
    let calls = 0;
    env = {
      ...env,
      DB: {
        ...real,
        prepare: (sql: string) => {
          const stmt = real.prepare(sql);
          if (!sql.includes("INSERT INTO app_store_listings")) return stmt;
          return { ...stmt, bind: (...a: unknown[]) => {
            const b = stmt.bind(...a);
            return { ...b, first: async () => (++calls === 1 ? null : b.first()) } as unknown as D1PreparedStatement;
          } } as unknown as D1PreparedStatement;
        },
        batch: real.batch.bind(real),
      } as unknown as D1Database,
    } as unknown as Env;
    const r = await scanAppStoreForBrand(env, acmeRow, { status: "ok", apps: [app(), app({ app_id: "222", bundle_id: "com.evil.acme2" })] }, { userId: "u1" });
    expect(r.results.map((x) => x.app_id)).toEqual(["222"]);
    expect(createAlert).toHaveBeenCalledTimes(1);
  });

  it("ingest writes v2 to the shadow columns only; this scan cannot verify its own developer", async () => {
    // Three apps by the same brand-named developer in one scan: never S1a.
    await scanAppStoreForBrand(env, acmeRow, {
      status: "ok",
      apps: ["111", "222", "333"].map((id) => app({ app_id: id, bundle_id: `com.acme.${id}`, developer_name: "Acme Ltd", app_name: `Acme ${id}` })),
    }, { userId: "u1" });
    const rows = raw.prepare(`SELECT classification, classified_by, classification_v2, severity_v2, rule_v2, evidence_v2, classified_v2_at
      FROM app_store_listings ORDER BY app_id`).all() as Array<Record<string, string>>;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.classified_by).toBe("system");
      expect(row).toMatchObject({ classification_v2: "suspicious", rule_v2: "S1u" });
      expect(JSON.parse(row.evidence_v2!)).toMatchObject({ developer_strict: true, publisher_listings: null });
      expect(row.classified_v2_at).toBeTruthy();
    }
    // v1 is untouched by v2 (whatever v1 decided for these rows).
    expect(rows.every((r) => r.classification !== r.classification_v2 || r.classification === "suspicious")).toBe(true);
  });

  it("a v2 failure never fails the scan", async () => {
    raw.exec("ALTER TABLE app_store_listings RENAME COLUMN rule_v2 TO rule_v2_gone");
    const r = await scanAppStoreForBrand(env, acmeRow, { status: "ok", apps: [app()] }, { userId: "u1" });
    expect(r.results).toHaveLength(1);
    expect(createAlert).toHaveBeenCalledTimes(1);
  });

  // Round 5 R3 (category mismatch) needs the listing's categories: a bank
  // brand's impostor-shaped listing in Education / News is capped, the same
  // listing in Finance is not. Both callers must pass categories through.
  const BANK_ROW: BrandRow = {
    id: "b3", name: "Globank", domain: "globank.example", aliases: null, brand_keywords: null, official_apps: null, sector: "banking",
  };
  const bankApp = (appId: string, categories: string[]) => app({
    app_id: appId, bundle_id: `com.x.${appId}`, app_name: "Globank Institute", developer_name: "Eventogy Ltd", developer_id: `d${appId}`,
    description: "Globank bank research and analysis on the global economy", categories,
  });
  const v2Of = (appId: string) => {
    const r = raw.prepare("SELECT classification_v2, rule_v2, evidence_v2 FROM app_store_listings WHERE app_id = ?").get(appId) as
      { classification_v2: string; rule_v2: string; evidence_v2: string };
    return { classification: r.classification_v2, rule: r.rule_v2, cap: (JSON.parse(r.evidence_v2) as { precision_cap?: string }).precision_cap };
  };

  it("scanner: passes the app's categories to v2, so R3 caps an off-sector listing", async () => {
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, sector) VALUES ('b3', 'Globank', 'globank.example', 'monitored', 'banking')").run();
    expect(v2ListingFromITunesApp(bankApp("701", ["Education", "News"])).categories).toEqual(["Education", "News"]);
    await scanAppStoreForBrand(env, BANK_ROW, { status: "ok", apps: [bankApp("701", ["Education", "News"]), bankApp("702", ["Finance"])] }, { userId: "u1" });
    expect(v2Of("701")).toEqual({ classification: "suspicious", rule: "S3h", cap: "category_mismatch" });
    expect(v2Of("702")).toEqual({ classification: "impersonation", rule: "S3h", cap: undefined });
  });

  it("backfill: reads the stored categories, so R3 caps an off-sector listing", async () => {
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, sector) VALUES ('b3', 'Globank', 'globank.example', 'monitored', 'banking')").run();
    const row = (id: string, cats: string | null) => insertListing(id, "b3", id, `d${id}`, {
      app_name: "Globank Institute", developer_name: "Eventogy Ltd", bundle_id: `com.x.${id}`,
      description: "Globank bank research and analysis on the global economy", categories: cats,
    });
    row("801", JSON.stringify(["Education", "News"]));
    row("802", JSON.stringify(["Finance"]));
    row("803", null); // unknown categories: R3 never fires
    expect(await body(await post("?dry_run=0"))).toMatchObject({ scanned: 3, written: 3 });
    expect(v2Of("801")).toEqual({ classification: "suspicious", rule: "S3h", cap: "category_mismatch" });
    expect(v2Of("802")).toEqual({ classification: "impersonation", rule: "S3h", cap: undefined });
    expect(v2Of("803")).toEqual({ classification: "impersonation", rule: "S3h", cap: undefined });
  });

  const post = (qs: string) =>
    handleAppStoreV2Shadow(new Request(`https://x/api/internal/app-store-classifier-v2/shadow-backfill${qs}`, { method: "POST" }), env,
      new URL(`https://x/api/internal/app-store-classifier-v2/shadow-backfill${qs}`));
  const body = async (r: Response) => ((await r.json()) as { data: Record<string, unknown> }).data;

  it("backfill: dry run by default, pages by cursor, skips manual rows, audits applied calls, 400 on a long cursor", async () => {
    insertListing("L1", "b1", "a1", "dev-a", { app_name: "Acme", developer_name: "Acme Corp" });       // strict, uncorroborated → S1u
    insertListing("L2", "b1", "a2", "dev-x", { app_name: "Acme Pay", developer_name: "John Smith", description: "Pay at acme.example" }); // S3h impersonation (context: domain)
    insertListing("L3", "b1", "a3", "dev-y", { app_name: "Weather", developer_name: "Weather Co" });   // S2a
    insertListing("L4", "b1", "a4", "dev-z", { classified_by: "manual" });

    expect((await post(`?cursor=${"x".repeat(129)}`)).status).toBe(400);
    const dry = await body(await post("?limit=2"));
    expect(dry).toMatchObject({ dry_run: true, scanned: 2, written: 0, next_cursor: "L2", done: false });
    expect((raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE classification_v2 IS NOT NULL").get() as { n: number }).n).toBe(0);
    expect((audit.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n).toBe(0);

    expect(await body(await post("?limit=2&dry_run=0"))).toMatchObject({ scanned: 2, written: 2, changed: 2, next_cursor: "L2" });
    expect(await body(await post("?limit=2&dry_run=0&cursor=L2"))).toMatchObject({ scanned: 1, written: 1, next_cursor: null, done: true });
    expect(raw.prepare("SELECT id, classification, classification_v2, rule_v2 FROM app_store_listings ORDER BY id").all()).toEqual([
      { id: "L1", classification: "impersonation", classification_v2: "suspicious", rule_v2: "S1u" },
      { id: "L2", classification: "impersonation", classification_v2: "impersonation", rule_v2: "S3h" },
      { id: "L3", classification: "impersonation", classification_v2: "unrelated", rule_v2: "S2a" },
      { id: "L4", classification: "impersonation", classification_v2: null, rule_v2: null },
    ]);
    const audits = audit.prepare("SELECT action, details FROM audit_log").all() as Array<{ action: string; details: string }>;
    expect(audits).toHaveLength(2);
    expect(audits[0]!.action).toBe("app_store_v2_shadow_backfill");
    expect(JSON.parse(audits[0]!.details)).toMatchObject({ scanned: 2, written: 2, next_cursor: "L2" });
    expect(await body(await post("?limit=10&dry_run=0"))).toMatchObject({ scanned: 3, changed: 0 });
  });

  it("report: v1 × v2 confusion and open alerts v2 would dismiss, matched by source_id or details", async () => {
    insertListing("L1", "b1", "a1", "dev-a", { app_name: "Acme", developer_name: "Acme Corp" });
    insertListing("L2", "b1", "a2", "dev-x", { app_name: "Acme Pay", developer_name: "John Smith", description: "Pay at acme.example" });
    insertListing("L3", "b1", "a3", "dev-y", { app_name: "Weather", developer_name: "Weather Co", classification: "suspicious" });
    await post("?dry_run=0");
    const alert = (id: string, sourceId: string, details: string, status = "new") =>
      raw.prepare(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, details, source_type, source_id, status)
        VALUES (?, 'b1', 'u1', 'app_store_impersonation', 'high', 't', 's', ?, 'app_store_monitor', ?, ?)`).run(id, details, sourceId, status);
    const d = (appId: string) => JSON.stringify({ store: "ios", app_id: appId });
    alert("A1", "L1", d("a1"));              // source_id → S1u suspicious → dismiss
    alert("A2", "ghost-1", d("a2"));         // details → S3h impersonation → keep
    alert("A3", "ghost-2", d("a3"));         // details → S2a → dismiss
    alert("A4", "ghost-3", d("nope"));       // unmatched
    alert("A5", "L1", d("a1"), "resolved");  // closed: not counted
    alert("A6", "ghost-4", "not json");      // malformed details: unmatched
    const report = await buildAppStoreV2ShadowReport(env);
    expect(report.listings.confusion_system).toEqual({ impersonation: { suspicious: 1, impersonation: 1 }, suspicious: { unrelated: 1 } });
    expect(report.listings.by_rule_v2).toEqual({ S1u: { suspicious: 1 }, S3h: { impersonation: 1 }, S2a: { unrelated: 1 } });
    expect(report.open_alerts).toEqual({
      total: 5, matched_via_source_id: 1, matched_via_details: 2, unmatched: 2,
      v2_not_computed: 0, v2_would_keep: 1, v2_would_dismiss: 2,
      would_dismiss_by_rule: { S1u: 1, S2a: 1 }, would_keep_by_rule: { S3h: 1 },
    });
  });

  it("routes: internal secret required; not under the OIDC-only /api/internal/app-store/ prefix", async () => {
    const execCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const call = (method: string, path: string, auth?: string) =>
      worker.fetch(new Request(`https://averrow.com${path}`, { method, headers: auth ? { Authorization: auth } : {} }), env, execCtx);
    expect((await call("GET", "/api/internal/app-store-classifier-v2/shadow-report")).status).toBe(401);
    expect((await call("POST", "/api/internal/app-store-classifier-v2/shadow-backfill", "Bearer wrong")).status).toBe(401);
    expect((await call("GET", "/api/internal/app-store-classifier-v2/shadow-report", "Bearer s3cret")).status).toBe(200);
    const dry = await call("POST", "/api/internal/app-store-classifier-v2/shadow-backfill", "Bearer s3cret");
    expect(((await dry.json()) as { data: { dry_run: boolean } }).data.dry_run).toBe(true);
    expect((await call("GET", "/api/internal/app-store/v2-shadow-backfill", "Bearer s3cret")).status).not.toBe(200);
  });
});
