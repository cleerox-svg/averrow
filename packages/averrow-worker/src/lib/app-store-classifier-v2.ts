/**
 * App-store real-vs-fake classifier, version 2 (SHADOW ONLY).
 *
 * Built from the threat-intel analysis of the first live iOS ingest
 * (2026-12-01, 148 hand-labelled rows, test/fixtures/app-store-v2-labelled.ts)
 * and hardened by code review. v1 (`classifyApp`,
 * scanners/app-store-monitor.ts) had 3.2% precision on alerted rows: it
 * treated the brand appearing in the DEVELOPER name as impersonation,
 * matched raw 3+ character substrings, and used the canonical domain label
 * and junk `brand_keywords` as match tokens.
 *
 * The bar for every ownership rule (S1*): it may never mark an impostor
 * official or legitimate. Developer names and seller URLs are
 * self-declared, so a brand-named publisher is only legitimate with
 * corroborating evidence; when unsure the listing falls to `suspicious`.
 *
 * `classifyAppV2` is pure (no D1, no clock). The cross-row evidence it
 * needs is precomputed once per batch by `loadAppStoreV2BatchContext`
 * (grouped, bind-capped queries) and passed in.
 *
 * v2 only writes the `*_v2` shadow columns on app_store_listings (migration
 * 0342). v1 still drives classification, alerts, triage and Sparrow.
 *
 * Rules, first match wins (codes are stable; stored in rule_v2):
 *
 *   S0   brand not eligible for app-store monitoring (incl. a Tranco-
 *        sourced brand with no sector, no official_apps and no owned
 *        listing — a shadow label only, schedules are untouched; that
 *        hygiene label never suppresses an exact-name S3c or CRITICAL
 *        verdict, which is returned with ineligible_reason set) → suppressed
 *   S1o  bundle id / app id / developer_id on the brand's official_apps
 *        (staff / customer-entered, trusted whatever the names say) → official
 *   S1a  verified publisher: >= 3 listings older than 7 days, ANCHORED
 *        (an allowlisted listing or an established one) AND a strict
 *        developer-name match                                  → legitimate
 *   S1b  seller_url on the canonical registrable domain AND corroborated
 *        (anchored publisher or established listing) AND (strict developer
 *        match OR an organisation)                              → legitimate
 *   S1d  seller host is a TRUSTED official domain of this brand (wildcard
 *        rows cover subdomains only) AND the same conditions   → legitimate
 *        A seller URL on shared hosting (sites.google.com, *.github.io …)
 *        never counts; without corroboration the seller URL is ignored.
 *   S1c  strict developer match (brand + legal form / geography only)
 *        corroborated by an anchored publisher or an established listing
 *                                                               → legitimate
 *   S1u  strict developer match without corroboration          → suspicious
 *   S1e  generic brand whose word is in the developer name: a different
 *        entity with the same word ("Sentry Credit Union")      → unrelated
 *        Not when the brand is generic only as "popular_lexical" (a popular
 *        dictionary word outside money / crypto sectors, round 6): the
 *        developer goes on to S3e / S3u; that reason also never relaxes the
 *        exact-name tier (S3c, FN1).
 *   S2a  no whole-word brand token in the app name             → unrelated
 *   S2c  lure word or credential phrase IN THE APP NAME: brand-led (the brand
 *        leads or is the exact name) + new + low-rated AGGRAVATES (HIGH /
 *        CRITICAL), generic brands included; not brand-led    → suspicious
 *        A credential phrase only in the DESCRIPTION never aggravates; it
 *        only keeps a nominative listing at suspicious (no third_party).
 *   S2b  nominative / fan / tutorial reference                 → third_party
 *   S2n  nominative / companion (not the exact name, no name lure): exam or
 *        certification prep, "for <brand>", a companion noun next to the
 *        brand ("Docker Monitor", "Roku TV Remote"), or a description
 *        disclaimer ("not affiliated with", "unofficial")      → third_party
 *        "for <brand>", a companion noun or a disclaimer on a new, low-rated
 *        listing needs a corroborated publisher. Not for a crypto brand whose description
 *        asks about seed / recovery phrases.
 *   S2d  event / programme app ("2026", festival, summit, awards …) by an
 *        organisation, no name lure, not the exact name; a new low-rated
 *        one also needs a corroborated publisher             → third_party
 *   S2o  seller on the brand's own label (any TLD) + an organisation, no
 *        name lure, and not new + low-rated unless the publisher is
 *        corroborated: never ownership, never an alert         → suspicious
 *   S3e  brand word in the developer name of an anchored publisher or of
 *        an organisation with an established listing (not strict, so not
 *        ownership; not an impostor pattern either)            → third_party
 *   S3u  brand word in an unverified developer name: released <= 90 days
 *        + low ratings → impersonation HIGH, else               → suspicious
 *   S3g  generic brand without context: brand-led + new + low ratings
 *        → suspicious, else                                     → unrelated
 *   S3c  exact brand name + released <= 90 days + low ratings  → CRITICAL
 *        (a generic brand also needs context, see below)
 *   S3h  brand-led + released <= 18 months + low ratings + CONTEXT → HIGH;
 *        without context or not brand-led                      → suspicious
 *   S3s  brand token + individual publisher + low ratings      → suspicious
 *   S3t  brand token, an organisation, not new                 → third_party
 *
 * Context (S3h, and S3c / S3h for a generic brand): >= 1 term of the
 * brand's sector (SECTOR_CONTEXT_TERMS, >= 3 for a generic brand) in the
 * description, the canonical domain in the description, or an "official
 * app" claim by an individual developer.
 *
 * A generic brand reaches an impersonation tier only through a brand-led
 * name lure (S2c) or brand-led + context (S3c / S3h). A regional
 * listing never counts low ratings as an aggravator — ratings come from the
 * US storefront only — so an alert-tier result is capped at `suspicious`.
 * Regional = a real country-code seller domain that is on the brand's own
 * label (absa.co.ug for absa.co.za) or from a corroborated publisher; never
 * the name or description, never an unanchored individual using the exact
 * brand name.
 *
 * Safety floor (every eligible brand, generic or not): a lure / credential
 * listing led by the brand, or an exact-name or brand-led listing that is
 * new and low-rated from an unanchored developer, is at least `suspicious`,
 * never `unrelated` / `third_party`.
 *
 * Round-5 precision caps (2026-12-02), applied after the rules and the
 * floors to an alert-tier verdict only, first match wins; each holds it at
 * suspicious MEDIUM and records evidence.precision_cap:
 *   FN1  (raises, runs first) the exact name, released <= 18 months, low
 *        ratings, unanchored, not a strict developer, not generic, and a
 *        bundle id that names neither the brand nor the app → S3c HIGH
 *        (evidence.bundle_mismatch); the caps below still apply
 *   R1   S3u alerts only brand-led AND (exact name, context, a name lure, or
 *        a developer that is the brand plus generic app / legal-form words)
 *   R2   seller on the brand's exact registrable domain + organisation, not
 *        the exact name, no name lure                         → S2o
 *   R3   every store category implausible for the sector
 *        (SECTOR_PLAUSIBLE_CATEGORIES; NEUTRAL_STORE_CATEGORIES never count),
 *        no name lure, the canonical domain not in the description (a
 *        literal, dot-preserving match since round 6)
 *   R5   not the exact name, no lure: a legal disclaimer ("not affiliated
 *        with") AND an informational / reseller word in the description
 *   R6   bridge name "<brand> to|2 <x>" / "<x> to|2 <brand>", not exact, no lure
 *   R7   publisher is a licensed firm of the brand's sector (insurance
 *        company; bank / credit union / broking / securities …), not an
 *        individual, not the exact name, no lure (round 6: banca / banco /
 *        banque count as bank)
 *   R8   organisation, not the exact name, no lure, released > 90 days ago,
 *        bundle id >= 3 parts whose namespace (2nd part) does not contain the
 *        brand and the brand is whole words of a later part
 *        ("com.chalhoub.gap", "ai.plnar.ChubbSnap")       → vendor_namespace
 * R3 needs the listing's categories (AppListingV2.categories); without them
 * it never fires. Both callers pass them: the scanner (iTunes genres,
 * v2ListingFromITunesApp) and the shadow backfill (stored JSON text).
 *
 * Matching: names are NFKD-folded with marks and format characters
 * stripped; brand tokens are matched in a skeleton form (Cyrillic / Greek
 * lookalikes; a capital I after a lowercase letter reads as l, but the
 * name is matched with and without that fold so "LinkedIn" still reads as
 * LinkedIn; a single digit in a word reads as l / o only for single-word
 * cores of >= 5 characters that do not contain that digit themselves;
 * lowercase i is never folded), next to CJK / Thai characters
 * too, and as a split name ("Pay Pal": two adjacent words joining to a
 * distinctive single-word core of >= 5 characters; a split-only match
 * without a lure word or the exact name is capped at suspicious).
 * Ownership (strict developer match) never uses the skeleton.
 *
 * Genericness (v2): a brand core is generic by the curated lists, the
 * developer-name data signal (M3), or data dispersion: >= 8 unrelated
 * developers carry the word in app names across >= 5 primary categories, or
 * >= 5 across >= 3 for an English dictionary word (SCOWL <= 50,
 * src/data/app-store-lexicon-en.ts), a <= 4-letter core or an all-common-
 * word phrase. A dictionary word alone is never generic. A DOMINANT brand
 * (official_apps, Tranco rank <= 20,000, or an owned listing >= 24 months
 * old with >= 50K ratings from a strictly matching developer) is never
 * generic.
 * Genericness only raises the evidence bar; it never suppresses a brand.
 */

import { EN_COMMON_WORDS_PACKED } from "../data/app-store-lexicon-en";
import { registrableDomain } from "./domain-utils";
import { TRUSTED_TRANCO_RANK_MAX, isUnderSharedHosting, loadOfficialDomainMatches, resolveOfficialDomain } from "./safeDomains";

// ─── Types ──────────────────────────────────────────────────────

export type AppClassificationV2 =
  | "suppressed"
  | "official"
  | "legitimate"
  | "unrelated"
  | "third_party"
  | "suspicious"
  | "impersonation";

export type AppSeverityV2 = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type AppRuleV2 =
  | "S0" | "S1o" | "S1a" | "S1b" | "S1d" | "S1c" | "S1u" | "S1e"
  | "S2a" | "S2b" | "S2c" | "S2n" | "S2d" | "S2o"
  | "S3e" | "S3u" | "S3g" | "S3c" | "S3h" | "S3s" | "S3t";

export const APP_RULES_V2: readonly AppRuleV2[] = [
  "S0", "S1o", "S1a", "S1b", "S1d", "S1c", "S1u", "S1e",
  "S2a", "S2b", "S2c", "S2n", "S2d", "S2o",
  "S3e", "S3u", "S3g", "S3c", "S3h", "S3s", "S3t",
];

/** Classifications that would raise an `app_store_impersonation` alert. */
export const APP_V2_ALERT_CLASSIFICATIONS: readonly AppClassificationV2[] = ["impersonation"];

/**
 * Whether the owner has promoted v2 from shadow to the live classifier.
 * While false, every path that ACTS on a v2 verdict (today: the alert
 * cleanup tool's `retriage` step, lib/app-store-alert-cleanup.ts) refuses.
 * Flip it in the same PR that promotes v2 — an owner decision, never a
 * runtime toggle. Every item of APP_STORE_V2_PROMOTION_CHECKLIST must be
 * met, with its evidence linked in that PR.
 */
export const APP_STORE_V2_PROMOTED: boolean = false;

/**
 * Criteria that must ALL hold before APP_STORE_V2_PROMOTED is flipped (and
 * with it the alert cleanup's `retriage` step, lib/app-store-alert-cleanup.ts,
 * is allowed to act on v2 verdicts). Documentation only: nothing reads this
 * at runtime, and flipping the gate stays an owner decision.
 */
export const APP_STORE_V2_PROMOTION_CHECKLIST: readonly string[] = [
  // Precision on fresh data, not the development fixtures.
  ">= 90% precision on >= 50 freshly labelled v2 alerts (listings v2 classifies `impersonation`, labelled by staff after the v2 build being promoted, none of them used to tune the rules)",
  // Recall floor on the known-bad corpus.
  "no fixture fake dropped: every known impersonation listing in the v2 test fixtures is still classified `impersonation` by the build being promoted",
] as const;

export interface OfficialAppV2 {
  platform?: string;
  app_id?: string;
  bundle_id?: string;
  developer_id?: string;
}

export interface AppStoreBrandV2 {
  name: string;
  canonical_domain: string | null;
  aliases: string[];
  brand_keywords: string[];
  official_apps: OfficialAppV2[];
  /** brands.sector (keys SECTOR_CONTEXT_TERMS); null / absent = no sector context. */
  sector?: string | null;
  /** brands.source ("tranco", "curated", "manual", …); only S0's watchlist-hygiene check reads it. */
  source?: string | null;
  /** brands.tranco_rank: <= DOMINANT_TRANCO_RANK_MAX makes the brand dominant (never generic). */
  tranco_rank?: number | null;
}

export interface AppListingV2 {
  store: string;
  app_id: string;
  bundle_id: string | null;
  app_name: string;
  developer_name: string | null;
  developer_id: string | null;
  seller_url: string | null;
  rating_count: number | null;
  release_date: string | null;
  description?: string | null;
  /**
   * Store categories, primary first (iTunes `genres`): an array, or the
   * stored JSON-array text. Absent / empty = unknown (R3 then never fires).
   */
  categories?: readonly string[] | string | null;
}

/** Aged-listing evidence for one developer of one brand (first_seen > 7 days ago). */
export interface PublisherEvidenceV2 {
  listings: number;
  /** One of its listings is on the allowlist, or it has an established listing. */
  anchored: boolean;
}

export interface AppClassifyV2Context {
  /** developer_id → aged evidence for THIS brand. */
  publishers: ReadonlyMap<string, PublisherEvidenceV2>;
  /** Seller hosts (lowercase, no "www.") that are a TRUSTED official domain of THIS brand. */
  trustedSellerDomains: ReadonlySet<string>;
  /** "Now" for the release-age tests, ms since epoch. */
  nowMs: number;
}

/** Brand-level data computed once per brand (see prepareAppStoreBrandV2). */
export interface PreparedAppStoreBrandV2 {
  kind: "prepared";
  brand: AppStoreBrandV2;
  core: string;
  generic: boolean;
  /** Why the core is generic (null when it is not); "dominant" = forced distinctive. */
  genericReason: GenericReasonV2 | null;
  /** Dominant brand (official_apps, or an old 50K-rating owned listing): never generic. */
  dominant: boolean;
  /** Tokens matched against app / developer names (skeleton form). */
  tokens: string[];
  /** Digit folding this brand allows in the skeleton. */
  digitFold: DigitFold;
  /** Phrases a developer name may strictly equal (plain form; excludes a generic core). */
  ownershipPhrases: string[];
  eligibility: { eligible: boolean; reason: string | null };
  canonical: string;
  canonicalRegistered: string | null;
  /** developer_ids declared on official_apps. */
  officialDeveloperIds: ReadonlySet<string>;
}

export interface AppEvidenceV2 {
  brand_core: string;
  generic_brand: boolean;
  generic_reason: GenericReasonV2 | null;
  app_tokens: string[];
  developer_tokens: string[];
  developer_strict: boolean;
  developer_stripped: string;
  seller_domain: string | null;
  publisher_listings: number | null;
  publisher_anchored: boolean;
  established_listing: boolean;
  rating_count: number | null;
  release_date: string | null;
  released_within_90d: boolean;
  released_within_18m: boolean;
  low_ratings: boolean;
  regional: boolean;
  exact_name: boolean;
  individual_publisher: boolean;
  /** A lure word or credential phrase in the app name OR a credential phrase in the description. */
  lure_or_credential: boolean;
  /** A lure word or credential phrase in the app NAME (the only one that aggravates). */
  name_lure: boolean;
  /** A credential phrase in the description (never aggravates; blocks a third_party downgrade). */
  description_credential: boolean;
  /** The brand leads the app name or is the exact name. */
  brand_led: boolean;
  /** Distinct sector context terms found in the description (SECTOR_CONTEXT_TERMS). */
  sector_terms: number;
  /** The canonical domain appears in the description. */
  canonical_in_description: boolean;
  /** An "official app" claim by an individual developer. */
  official_claim: boolean;
  /** The S3c / S3h context gate passed. */
  context: boolean;
  /** Seller on the brand's own registrable label (any TLD). */
  own_label_seller: boolean;
  /** Which nominative / companion signal matched (S2n). */
  nominative?: "exam" | "for_brand" | "companion" | "disclaimer";
  ineligible_reason?: string;
  /** The safety floor raised an unrelated / third_party verdict to suspicious. */
  safety_floor?: boolean;
  /** S0 watchlist hygiene applied, but the listing reached the exact-name tier / a CRITICAL, so it was kept. */
  hygiene_override?: boolean;
  /** The brand was matched only as two adjacent words ("Pay Pal"). */
  split_name?: boolean;
  /** FN1 raised an exact-name listing whose bundle id names neither the brand nor the app. */
  bundle_mismatch?: boolean;
  /** Which round-5 precision cap held an alert-tier verdict at suspicious. */
  precision_cap?: PrecisionCapV2;
}

/**
 * Round-5 precision caps (2026-12-02): each holds an alert-tier verdict at
 * `suspicious` MEDIUM; first match wins, in this order.
 */
export type PrecisionCapV2 =
  | "namesake_developer" // R1: the S3u developer is a distinct business that carries the brand word
  | "own_domain_seller" // R2: seller on the brand's exact registrable domain (rule becomes S2o)
  | "category_mismatch" // R3: every store category implausible for the brand's sector
  | "informational_disclaimer" // R5: legal disclaimer + informational / reseller description
  | "bridge_name" // R6: "<brand> to <x>" / "<x> to <brand>"
  | "regulated_publisher" // R7: the publisher is a licensed firm of the brand's own sector
  | "vendor_namespace"; // R8: an organisation's build under its own reverse-DNS namespace

export interface AppClassificationV2Result {
  classification: AppClassificationV2;
  severity: AppSeverityV2;
  rule: AppRuleV2;
  evidence: AppEvidenceV2;
}

// ─── Tunables (data, not logic) ─────────────────────────────────

/** CRITICAL (S3c) and S3u's HIGH need a release within this many days. */
export const CRITICAL_RELEASE_DAYS = 90;
/** HIGH (S3h, S2c) needs a release on/after the 1st of the month this many months ago. */
export const HIGH_RELEASE_MONTHS = 18;
/** Fewer ratings than this is "low" (US storefront ratings). */
export const LOW_RATING_COUNT = 50;
/** An established listing: released at least this many months ago … */
export const ESTABLISHED_MIN_AGE_MONTHS = 24;
/** … with at least this many ratings. */
export const ESTABLISHED_MIN_RATINGS = 1000;
/** S1a: a developer needs at least this many aged listings for the brand. */
export const VERIFIED_PUBLISHER_MIN_LISTINGS = 3;
/** S1a counts only listings first seen longer ago than this (a scan cannot verify itself). */
export const VERIFIED_PUBLISHER_MIN_AGE_DAYS = 7;
/**
 * Data-driven genericness (M3): a brand token is generic when at least this
 * many distinct unrelated developers carry it as a whole word in their OWN
 * name ("Sentry Credit Union", "Shell Lake State Bank"), in that brand's
 * stored listings. App names are not counted: companion apps ("Skins for
 * Roblox") are normal for popular brands. Excluded: anchored publishers,
 * developers that strictly match the brand, and nominative / lure-genre
 * developer names. Common words are already generic through the static
 * lists, so this signal only ever acts on a non-dictionary brand word, and
 * the bar is deliberately high: an attacker would need this many developer
 * accounts named after the brand to downgrade it.
 */
export const GENERIC_TOKEN_MIN_DEVELOPERS = 12;

/**
 * Data dispersion (genericness v2): a core is generic when at least this many
 * distinct unrelated developers (not anchored, not a strict match) carry it
 * as a whole word in an APP name of an aged listing (first seen > 7 days ago),
 * across at least DISPERSION_MIN_CATEGORIES primary store categories.
 * Nominative / companion / lure app names do not count: they prove the brand
 * is popular, not that its name is an ordinary word.
 */
export const DISPERSION_MIN_DEVELOPERS = 8;
export const DISPERSION_MIN_CATEGORIES = 5;
/**
 * A dictionary word, a short core (<= SHORT_CORE_MAX letters) or an
 * all-common-word phrase needs only this many developers across this many
 * categories. A dictionary word alone is never generic: "Chase", "Target",
 * "Apple" are words AND brands; only the data can say the word is in
 * ordinary use on the store.
 */
export const DISPERSION_MIN_DEVELOPERS_WEAK = 5;
export const DISPERSION_MIN_CATEGORIES_WEAK = 3;
/**
 * Round 6 "popular_lexical": a dictionary-word brand ranked between this and
 * DOMINANT_TRANCO_RANK_MAX is generic despite its rank when the strong
 * dispersion floor holds (Ledger, Gusto). Ranks above this floor (Chase, 900)
 * stay dominant.
 */
export const POPULAR_LEXICAL_RANK_MIN = 1_000;
/**
 * Sectors where a popular dictionary-word brand is never made generic: a
 * money / crypto lure there is the impostor's whole point ("Ledger").
 */
export const POPULAR_LEXICAL_EXCLUDED_SECTORS: ReadonlySet<string> = new Set(["crypto", "banking", "finance", "fintech", "payments"]);
export const SHORT_CORE_MAX = 4;
/** Dominance: a brand ranked this high on Tranco is a household name, never generic (the safe-domain trust cut-off). */
export const DOMINANT_TRANCO_RANK_MAX = TRUSTED_TRANCO_RANK_MAX;
/** Dominance: an owned listing at least this old … */
export const DOMINANT_MIN_AGE_MONTHS = 24;
/** … with at least this many ratings, from a strictly matching developer. */
export const DOMINANT_MIN_RATINGS = 50_000;

export type GenericReasonV2 =
  | "curated"
  | "short"
  | "developer_names"
  | "lexical"
  | "dispersion"
  | "short_dispersion"
  | "phrase_dispersion"
  | "popular_lexical";

/**
 * Description terms that put a listing in its brand's sector (the S3h /
 * generic S3c context gate), keyed by brands.sector. Only sectors whose
 * customers are phished for money or credentials have a list; other sectors
 * get context only from the canonical domain or an "official app" claim.
 * Terms are compared as whole words / phrases of the normalised description.
 */
export const SECTOR_CONTEXT_TERMS: Readonly<Record<string, readonly string[]>> = (() => {
  const crypto = [
    "crypto", "cryptocurrency", "bitcoin", "btc", "ethereum", "eth", "token", "tokens", "defi", "staking",
    "stake", "blockchain", "nft", "swap", "liquidity", "collateral", "lending", "yield", "coin", "coins",
    "usdt", "usdc", "web3", "dex", "exchange", "trading",
  ];
  // Phrases where a lone word is everyday English ("card" game, file
  // "transfer", "App Store").
  const finance = [
    "bank", "banking", "online banking", "mobile banking", "bank account", "account balance", "credit card",
    "debit card", "wire transfer", "money transfer", "send money", "loan", "loans", "mortgage", "savings",
    "deposit", "deposits", "iban", "atm", "routing number", "credit score", "overdraft", "brokerage",
  ];
  const insurance = [
    "insurance", "insurer", "insured", "policyholder", "claim", "claims", "premium", "premiums", "coverage",
    "deductible", "underwriting",
  ];
  const shopping = [
    "shop", "shopping", "online store", "cart", "checkout", "coupon", "coupons", "discount", "discounts",
    "deals", "sale", "sales", "fashion", "clothing", "apparel", "shoes", "grocery", "groceries",
    "free shipping", "orders",
  ];
  return {
    crypto, banking: finance, finance, fintech: finance, payments: finance,
    insurance, ecommerce: shopping, retail: shopping,
  };
})();

/**
 * R3: store categories a listing of the brand's sector plausibly carries
 * (iTunes genre names), keyed by brands.sector. A listing whose EVERY
 * category is neither plausible nor neutral (NEUTRAL_STORE_CATEGORIES) is
 * not the brand's app (a restaurant in Food & Drink for an e-commerce
 * brand). Sectors without a list never trigger R3.
 */
export const SECTOR_PLAUSIBLE_CATEGORIES: Readonly<Record<string, readonly string[]>> = (() => {
  const fin = ["Finance", "Business"];
  return {
    banking: fin, finance: fin, fintech: fin, payments: fin, crypto: fin,
    insurance: [...fin, "Medical", "Health & Fitness", "Navigation"],
    ecommerce: ["Shopping", "Finance"],
    retail: ["Shopping", "Finance", "Food & Drink"],
    tech: [
      "Productivity", "Utilities", "Business", "Social Networking", "Developer Tools", "Graphics & Design",
      "Photo & Video", "Entertainment",
    ],
    automotive: ["Navigation", "Travel", "Utilities"],
  };
})();

/** R3: categories any brand's app may carry (never a mismatch). */
export const NEUTRAL_STORE_CATEGORIES: ReadonlySet<string> = new Set(["Utilities", "Productivity", "Business", "Lifestyle"]);

/**
 * R1: words a brand-named developer account may add to the brand and still
 * read as the brand's own app account ("PayPal Wallet Tools"): anything
 * else is a distinct business ("Tesla Stropkov", "Vanguard Protection").
 */
const APPISH_DEVELOPER_WORDS: ReadonlySet<string> = new Set([
  "app", "apps", "mobile", "wallet", "wallets", "tools", "tool", "pay", "secure", "security", "official", "support",
  "digital", "online", "tech", "soft", "software", "studio", "studios", "dev", "labs", "lab", "services", "service",
  "solutions", "systems", "web", "net", "cloud", "global", "international", "hub", "plus", "pro", "vip",
  // Game-studio words: "Roblox Games Ltd" reads as the brand's own account.
  "game", "games", "gaming",
]);

/** R1: legal-form words that may remain inside a developer name after suffix stripping. */
const LEGAL_FORM_WORDS: ReadonlySet<string> = new Set([
  "akciova", "spolocnost", "a", "s", "sro", "sl", "private", "pvt", "llp", "ltda", "eirl", "sarl", "kft", "zrt",
  "doo", "d", "o", "jsc", "ooo", "pjsc", "sdn", "bhd", "inc", "ltd", "llc", "limited", "co", "company", "corp",
]);

/** R5: a legal disclaimer naming the brand … */
const LEGAL_DISCLAIMER = wordRegex("not (?:affiliated|associated) with", "u");
/** … in an informational / reseller description. */
const INFORMATIONAL = wordRegex(
  "guides?|educational|informational|independent service|reshipping|forwarding service|ordering service|we place the order",
  "u",
);
/** R7: a licensed firm of the brand's own sector (raw developer name). */
const REGULATED_PUBLISHER: Readonly<Record<string, RegExp>> = (() => {
  const bank = wordRegex("bank|banca|banco|banque|bancorp|credit union|broking|securities|building society", "iu");
  return {
    insurance: wordRegex("(?:insurance|assurance|reinsurance) (?:company|co|corporation|corp)", "iu"),
    banking: bank,
    finance: bank,
  };
})();

/** A generic brand needs at least this many distinct sector terms for context (1 for a distinctive brand). */
export const GENERIC_SECTOR_TERMS_MIN = 3;

/** The sector word appended to a generic brand's search term (lib/app-store-search-terms.ts). */
export const SECTOR_SEARCH_WORD: Readonly<Record<string, string>> = {
  crypto: "crypto", banking: "bank", finance: "finance", fintech: "payments", payments: "payments",
  insurance: "insurance", ecommerce: "shopping", retail: "shopping",
};

/**
 * Brands not eligible for app-store monitoring: the brand name is an
 * infrastructure hostname label or a short common token (curated from the
 * labelled ingest), compared against the compacted brand core.
 */
export const APP_STORE_INELIGIBLE_BRANDS: ReadonlySet<string> = new Set([
  "a2z", "onelink", "pki", "static", "sfx", "ripn", "ntp", "pages", "openx",
  "nic", "reg", "moe", "quickconnect", "skyhigh", "one", "souq",
]);

/** Heuristic half of S0: a brand named after its label on an infrastructure / vanity TLD. */
const INFRA_TLDS: ReadonlySet<string> = new Set([
  "goog", "google", "microsoft", "azure", "ms", "me", "to", "one", "dev",
  "video", "cloud", "page", "link", "ly", "gl",
]);

/** Curated generic brands from the labelled ingest (names many organisations use). */
export const APP_STORE_GENERIC_BRANDS: ReadonlySet<string> = new Set([
  "msc", "nih", "ntt", "office", "opera", "oracle", "php", "progressive", "ross",
  "sap", "sentry", "shell", "sofi", "speedtest", "stanford", "oxford university",
  "small business admin", "revenue", "regions", "nationwide", "adp", "mysql",
  "sushiswap", "steamcommunity", "nature", "subway",
]);

/**
 * Ordinary dictionary words that double as brand names. A single-word brand
 * core, alias or keyword in this list is generic. The live data signal
 * (GENERIC_TOKEN_MIN_DEVELOPERS) catches the rest once a brand has listings;
 * this list covers first scans. Deliberately general vocabulary — not words
 * picked from the labelled sample.
 */
export const COMMON_WORD_BRANDS: ReadonlySet<string> = new Set(`
  target standard citizens national first united general american royal central capital global
  premier pacific atlantic direct express home best prime unity liberty guardian pioneer summit
  frontier heritage horizon evergreen eagle star sun bright smart fresh quick simple metro city
  union community alliance peoples people trust security safe care health life mutual
  apex atlas beacon bridge compass crown delta element elite empire focus fusion genesis
  harmony impact infinity insight legacy matrix momentum nexus nova orbit origin pulse quest
  rise signal spark spectrum sterling stellar strategy titan vector venture vision vista
  wave zenith progress patriot freedom victory value way world zone point plus pro
  open free market shop store mart home depot bank energy power water gas solar
`.split(/\s+/).filter(Boolean));

/** Trailing words a brand name may carry ("OCBC Bank" → "ocbc"), stripped only when the rest is distinctive. */
const BRAND_CORE_TRAILING = /\s(?:bank|uk|energy)$/u;

/** Connector words allowed in a strict developer match. */
const CONNECTOR_WORDS: ReadonlySet<string> = new Set(["of", "the", "and", "de", "do", "da", "del", "la", "el", "y", "et", "und"]);

/**
 * Country / region names: the only non-legal-form qualifiers a strict
 * developer match allows ("Absa Bank Mauritius" is NOT strict: "bank" is not
 * geography).
 */
const GEO_PHRASES: readonly string[] = `
  united states|united kingdom|united arab emirates|south africa|new zealand|hong kong|saudi arabia|
  sri lanka|costa rica|el salvador|south korea|north america|south america|latin america|
  middle east|czech republic|dominican republic|ivory coast|cote d ivoire|papua new guinea|
  usa|us|uk|uae|america|americas|north|south|east|west|europe|asia|africa|oceania|emea|apac|latam|
  afghanistan|albania|algeria|andorra|angola|argentina|armenia|australia|austria|azerbaijan|
  bahamas|bahrain|bangladesh|barbados|belarus|belgium|belize|benin|bhutan|bolivia|bosnia|botswana|
  brazil|brasil|brunei|bulgaria|burundi|cambodia|cameroon|canada|chile|china|colombia|congo|croatia|
  cuba|cyprus|czechia|denmark|ecuador|egypt|eritrea|estonia|eswatini|ethiopia|fiji|finland|france|
  gabon|gambia|germany|deutschland|ghana|greece|guatemala|guyana|haiti|honduras|hungary|iceland|
  india|indonesia|iran|iraq|ireland|israel|italy|italia|jamaica|japan|kazakhstan|kenya|korea|kosovo|
  kuwait|kyrgyzstan|laos|latvia|lebanon|lesotho|liberia|libya|liechtenstein|lithuania|luxembourg|
  macau|macao|madagascar|malawi|malaysia|maldives|mali|malta|mauritania|mauritius|mexico|mexico|
  moldova|monaco|mongolia|montenegro|morocco|mozambique|myanmar|namibia|nepal|netherlands|nicaragua|
  niger|nigeria|norway|oman|pakistan|panama|paraguay|peru|philippines|poland|portugal|qatar|romania|
  russia|rwanda|senegal|serbia|seychelles|singapore|slovakia|slovenia|somalia|spain|espana|sudan|
  suriname|sweden|switzerland|syria|taiwan|tajikistan|tanzania|thailand|togo|tunisia|turkiye|
  turkmenistan|uganda|ukraine|uruguay|uzbekistan|venezuela|vietnam|yemen|zambia|zimbabwe
`.split("|").map((s) => s.trim()).filter(Boolean).sort((a, b) => b.length - a.length);

/** Country-code TLDs used as generic vanity TLDs; not a regional signal. */
const VANITY_CCTLDS: ReadonlySet<string> = new Set(["us", "io", "co", "me", "tv", "ai", "ly", "gg", "fm", "to", "cc", "ws", "la", "sh", "so", "is", "it", "am", "im", "gl", "vc", "nu"]);

/** Legal-form suffixes stripped (repeatedly) from the end of a developer name. */
const COMPANY_SUFFIX = /\s(?:inc|incorporated|corp|corporation|ltd|limited|llc|l l c|co|company|plc|gmbh|ag|sa|s a|s a s|sas|srl|bv|b v|nv|pty|oy|kk|se|pte|tbk|pt|berhad|bhd|sdn|as|ab|spa|ou|gbr|sp z o o|sl|s l|private|pvt|akciova spolocnost|a s|s r o|sro|kft|zrt|doo|d o o|ooo|llp|ltda|sarl|eirl|jsc|pjsc)$/u;

/**
 * Organisation markers: a developer name without any reads as an individual.
 * Tested against the mark-folded name (foldMarks: "União" → "Uniao").
 */
const ORG_MARKER = wordRegex(
  "inc|llc|l\\.l\\.c|ltd|limited|corp|corporation|company|co|gmbh|ag|sa|s\\.a|sas|bv|b\\.v|pty|oy|ou|plc|se|tbk|berhad|sdn|" +
  "sl|s\\.l|pvt|private limited|akciova spolocnost|akciová společnost|a\\.s|s\\.r\\.o|sro|kft|zrt|doo|d\\.o\\.o|ooo|llp|ltda|sarl|eirl|jsc|pjsc|" +
  "association|initiative|union|uniao|federation|society|institute|instituto|associacao|asociacion|organisation|organization|" +
  "university|bank|district|city|group|games|technologies|technology|software|solutions|systems|academy|services|foundation|school|hospital|council|government|authority|credit union|insurance|productions|trading",
  "iu",
);
// "codes" (plural) or a promo / redeem / gift / reward / cheat code; a bare
// "code" is not a lure ("Morse Code"), nor is "coins" without "free".
const LURE_GENRE = wordRegex("codes|(?:promo|redeem|gift|reward|cheat) codes?|free|generator|hack|robux|free coins|gems|giveaway|airdrop|bonus", "u");
const CREDENTIAL_PHRASE = wordRegex("login|log in|logon|sign in|signin|password|passcode|verify|verification|wallet|seed phrase|recovery phrase|private key", "u");
const NOMINATIVE = wordRegex("learn|learning|tutorial|for|wallpapers?|guide|fan|edition|escape|news", "u");
const TRANSACTIONAL = wordRegex("login|wallet|official|support|pay", "u");
const VENDOR_EVENT = wordRegex(
  "events?|conferences?|summits?|symposium|dealers?|dealership|expo|20\\d\\d|festival|institute|convention|awards|fyc|alumni",
  "u",
);
/** Exam / certification prep (S2n). EXAM_CODE runs on the lowercased RAW name ("AZ-900": normalising drops the hyphen). */
const EXAM_CODE = /(?<![\p{L}\p{N}])[a-z]{2,5}-\d{2,4}(?![\p{L}\p{N}])/u;
const EXAM_WORDS = wordRegex("exams?|prep|practice tests?|question bank|quiz|flashcards?|certification|study guide", "u");
/** Companion nouns next to the brand (S2n): the app serves the brand's users, it does not claim to be the brand. */
const COMPANION_NOUNS: ReadonlySet<string> = new Set([
  "remote", "controller", "monitor", "manager", "client", "reader", "viewer", "backup", "tracker", "calculator",
  "converter", "guide", "tips", "community", "owners", "stock", "forecast", "widget", "widgets", "wallpaper",
  "wallpapers", "theme", "themes", "skins", "keyboard", "emulator", "deck", "clash", "maps", "notes", "preview",
]);
/** Words that make a name transactional: never a companion downgrade when the name carries one. */
const NOT_COMPANION = wordRegex(
  "login|log in|sign in|wallet|pay|support|official|account|card|store|rewards?|live|bank|banking|trading|exchange",
  "u",
);
/** How many words either side of the brand a companion noun may sit ("Roku TV Remote"). */
const COMPANION_WINDOW = 2;
const DISCLAIMER = wordRegex("not affiliated with|unofficial|independent (?:app|companion|client)", "u");
const SEED_PHRASE = wordRegex("seed phrase|recovery phrase|secret phrase|mnemonic", "u");
const OFFICIAL_CLAIM = wordRegex("official app|official application|app oficial|aplicativo oficial|aplicacion oficial|application officielle", "u");
/** "<brand> <suffix>" counts as the exact brand name (compared in skeleton form, like the app name). */
const EXACT_NAME_SUFFIXES = ["app", "official", "login", "wallet", "pro", "vip", "store", "shop", "mobile", "online", "plus", "lite"];

/** Words that make a brand_keyword / alias an intent phrase, not a brand name. */
const JUNK_KEYWORD_WORDS: ReadonlySet<string> = new Set([
  "login", "log", "signin", "sign", "password", "account", "support", "customer", "service",
  "help", "download", "app", "official", "verify", "verification", "scam", "phishing", "www", "com",
]);

const EVIDENCE_TEXT_MAX = 200;
/** Second-level labels under a country-code TLD that are registries, not registrants. */
const CC_SECOND_LEVELS: ReadonlySet<string> = new Set(["co", "com", "ac", "gov", "org", "net", "edu", "or", "ne", "go"]);

/** Scripts written without spaces: a token next to them is still a whole word ("PayPal钱包"). */
const NO_SPACE_SCRIPTS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}";

/**
 * Basic Cyrillic / Greek → Latin confusables skeleton ("Рaypal" with a
 * Cyrillic Р reads as "paypal"). Used for RELEVANCE matching only, never
 * for ownership: a developer that matches the brand only through a
 * lookalike letter is never strict, it is an impostor signal.
 */
const CONFUSABLES: Readonly<Record<string, string>> = {
  "а": "a", "е": "e", "ё": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "ѕ": "s", "і": "i",
  "ї": "i", "ј": "j", "ԁ": "d", "ԛ": "q", "ԝ": "w", "һ": "h", "ӏ": "l", "к": "k", "в": "b", "м": "m",
  "н": "h", "т": "t", "ɑ": "a",
  "α": "a", "ο": "o", "ρ": "p", "ν": "v", "ι": "i", "κ": "k", "τ": "t", "υ": "u", "χ": "x", "ε": "e",
};

// ─── Text helpers ───────────────────────────────────────────────

function wordRegex(alternatives: string, flags: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`, flags);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** NFKD fold, then drop combining marks and format characters (zero-width joiners, bidi controls). */
function foldMarks(s: string): string {
  return s.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "");
}

/** NFKD-folded, marks / format chars stripped, lowercase, punctuation → space, single spaces. */
export function normalizeText(s: string): string {
  return foldMarks(s).toLowerCase().replace(/[^\p{L}\p{N}_ ]+/gu, " ").replace(/\s+/gu, " ").trim();
}

/** NFKD-folded, marks / format chars stripped, lowercase letters and digits only. */
export function compactText(s: string): string {
  return foldMarks(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Which digits a brand allows to be read as letters (see digitFoldFor). */
export interface DigitFold {
  /** 1 → l */
  one: boolean;
  /** 0 → o */
  zero: boolean;
}

export const NO_DIGIT_FOLD: DigitFold = { one: false, zero: false };

/** A folded digit may only stand in for a letter of a single-word core of >= 5 characters. */
export const DIGIT_FOLD_MIN_CORE = 5;

/** A split name ("Pay Pal") is only matched for a single-word core this long. */
export const SPLIT_NAME_MIN_CORE = 5;

/**
 * Digit folding allowed for a brand core: only a single word of at least
 * DIGIT_FOLD_MIN_CORE characters ("Ally" vs "A11y" never matches), and not
 * for a digit the core itself contains ("1Password" keeps its 1). A leading
 * letter folds like any other ("0utlook", "1inkedIn"; round 5).
 */
export function digitFoldFor(core: string): DigitFold {
  const c = compactText(core);
  if (core.includes(" ") || c.length < DIGIT_FOLD_MIN_CORE) return NO_DIGIT_FOLD;
  return { one: !c.includes("1"), zero: !c.includes("0") };
}

/**
 * Capital I right after a lowercase letter in the same word reads as l
 * ("PayPaI"). Raw (cased) app / developer names only, relevance only.
 */
export function foldCapitalI(raw: string): string {
  return raw.replace(/(?<=\p{Ll})I/gu, "l");
}

/**
 * Comparison skeleton for RELEVANCE matching only (app / developer name vs
 * brand token), never ownership. Expects normalized (lowercase) input.
 * Cyrillic / Greek lookalikes map onto Latin and "|" onto "l"; lowercase i
 * is never folded (Dell ≠ "Deli"). A digit is read as a letter (1 → l,
 * 0 → o) only when `fold` allows it and it is the only digit in its word
 * ("A11y", "2026" stay as they are).
 */
export function confusableSkeleton(s: string, fold: DigitFold = NO_DIGIT_FOLD): string {
  return s.split(" ").map((word) => {
    const digits = (word.match(/[0-9]/gu) ?? []).length;
    let out = "";
    for (const ch of word) {
      const c = CONFUSABLES[ch] ?? ch;
      if (c === "|") out += "l";
      else if (digits === 1 && c === "1" && fold.one) out += "l";
      else if (digits === 1 && c === "0" && fold.zero) out += "o";
      else out += c;
    }
    return out;
  }).join(" ");
}

const EXACT_NAME_SUFFIXES_SKELETON = EXACT_NAME_SUFFIXES.join("|");

/**
 * Skeleton of a raw (cased) app / developer name for relevance matching:
 * the capital-I-folded form when a brand token matches it (or neither form
 * matches), else the unfolded form — so "PayPaI" reads as PayPal and the
 * genuine "LinkedIn" still reads as LinkedIn.
 */
export function matchingSkeleton(raw: string, tokens: readonly string[], fold: DigitFold = NO_DIGIT_FOLD): string {
  const folded = confusableSkeleton(normalizeText(foldCapitalI(raw)), fold);
  const unfolded = confusableSkeleton(normalizeText(raw), fold);
  if (folded === unfolded || tokens.some((t) => wordIn(t, folded))) return folded;
  return tokens.some((t) => wordIn(t, unfolded)) ? unfolded : folded;
}

/**
 * `needle` occurs in the normalized `haystack` as a whole word: bounded by
 * the string edges, spaces, or characters of a script written without
 * spaces (CJK, Thai).
 */
export function wordIn(needle: string, haystack: string): boolean {
  if (!needle || !haystack) return false;
  const edge = `[^\\s${NO_SPACE_SCRIPTS}]`;
  return new RegExp(`(?<!${edge})${escapeRegex(needle)}(?!${edge})`, "u").test(haystack);
}

/** Developer name with a leading "the" and every trailing legal-form suffix removed (plain form). */
export function stripCompanySuffix(developer: string): string {
  let d = normalizeText(developer).replace(/^the /u, "");
  for (let i = 0; i < 5; i++) {
    const next = d.replace(COMPANY_SUFFIX, "").trim();
    if (next === d) break;
    d = next;
  }
  return d;
}

/**
 * The host of a seller URL (lowercase, no "www."), or null when it is not
 * an http(s) URL or sits on shared hosting (sites.google.com, *.github.io,
 * … — SHARED_HOSTING_DOMAINS): anyone can publish there, so it never
 * speaks for the brand.
 */
export function sellerHost(url: string | null): string | null {
  const m = /^https?:\/\/([^/?#]+)/i.exec(url ?? "");
  if (!m) return null;
  const host = m[1]!.split("@").pop()!.split(":")[0]!.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (!host.includes(".") || isUnderSharedHosting(host)) return null;
  return host;
}

/** Registrable domain of a seller URL ("https://www.absa.co.ug/x" → "absa.co.ug"); null as for sellerHost. */
export function registeredDomain(url: string | null): string | null {
  const host = sellerHost(url);
  if (!host) return null;
  // Country second-level domains ("absa.co.ug", "ocbc.com.mo") the shared
  // list may not carry: without this a seller on any *.co.ug would share
  // the registrable domain "co.ug" with the brand.
  const parts = host.split(".").filter(Boolean);
  if (parts.length >= 3 && CC_SECOND_LEVELS.has(parts[parts.length - 2]!) && parts[parts.length - 1]!.length === 2) {
    return parts.slice(-3).join(".");
  }
  return registrableDomain(host);
}

/** Remove every geography phrase; true when only connectors remain. */
function onlyGeographyAndConnectors(words: string[]): boolean {
  let rest = ` ${words.join(" ")} `;
  for (const g of GEO_PHRASES) rest = rest.split(` ${g} `).join(" ");
  return rest.split(" ").filter(Boolean).every((w) => CONNECTOR_WORDS.has(w));
}


// ─── Brand preparation ──────────────────────────────────────────

/** A single token that is generic by the static lists (data signal handled by the caller). */
function staticGenericToken(token: string): boolean {
  const compact = compactText(token);
  if (compact.length <= 3) return true;
  if (APP_STORE_GENERIC_BRANDS.has(token)) return true;
  return !token.includes(" ") && COMMON_WORD_BRANDS.has(token);
}

/**
 * Brand core + genericness. A trailing "Bank" / "UK" / "Energy" is stripped
 * only when what remains is distinctive ("Absa Bank" → "absa"); otherwise
 * the full name is the core and the brand is generic ("Citizens Bank",
 * "Standard Bank").
 */
export function brandCoreInfo(
  name: string,
  dataGenericTokens: ReadonlySet<string> = new Set(),
): { core: string; generic: boolean } {
  const full = normalizeText(name);
  const isGeneric = (t: string) => staticGenericToken(t) || dataGenericTokens.has(t);
  const stripped = full.replace(BRAND_CORE_TRAILING, "").trim();
  if (stripped !== full) {
    if (stripped && !isGeneric(stripped)) return { core: stripped, generic: false };
    return { core: full, generic: true };
  }
  return { core: full, generic: isGeneric(full) };
}

/** Brand core only (static lists). */
export function brandCore(name: string): string {
  return brandCoreInfo(name).core;
}

export function isGenericBrand(name: string): boolean {
  return brandCoreInfo(name).generic;
}

// ─── Genericness v2 ─────────────────────────────────────────────

let enLexicon: Set<string> | null = null;

/** Decode the front-coded word list once per isolate (src/data/app-store-lexicon-en.ts). */
function englishLexicon(): Set<string> {
  if (enLexicon) return enLexicon;
  const out = new Set<string>();
  let prev = "";
  let i = 0;
  const packed = EN_COMMON_WORDS_PACKED;
  while (i < packed.length) {
    const keep = parseInt(packed[i]!, 36);
    let j = i + 1;
    while (j < packed.length && packed[j]! >= "a" && packed[j]! <= "z") j++;
    prev = prev.slice(0, keep) + packed.slice(i + 1, j);
    out.add(prev);
    i = j;
  }
  enLexicon = out;
  return out;
}

/**
 * An ordinary English word: a lowercase entry of the bundled SCOWL <= 50
 * list, or a plain plural of one ("travelers", "windows"). Proper nouns are
 * not in the list ("jupiter", "nissan").
 */
export function isCommonEnglishWord(word: string): boolean {
  const w = word.toLowerCase();
  if (!/^[a-z]+$/u.test(w)) return false;
  const lx = englishLexicon();
  if (lx.has(w)) return true;
  if (w.length > 3 && w.endsWith("s") && lx.has(w.slice(0, -1))) return true;
  return w.length > 4 && w.endsWith("es") && lx.has(w.slice(0, -2));
}

/** Lexical class of a brand core: one dictionary word, a short token, an all-common-word phrase, or none. */
export function lexicalClass(core: string): "word" | "short" | "phrase" | null {
  const words = core.split(" ").filter(Boolean);
  if (words.length === 0) return null;
  if (words.length === 1) {
    if (isCommonEnglishWord(words[0]!)) return "word";
    return compactText(words[0]!).length <= SHORT_CORE_MAX ? "short" : null;
  }
  return words.every((w) => isCommonEnglishWord(w) || /^\d+$/u.test(w)) ? "phrase" : null;
}

/** Per-brand evidence from its stored listings (loadBrandListingStatsV2 / computeBrandListingStatsV2). */
export interface BrandListingStatsV2 {
  /** Distinct unrelated developers with the core in an aged app name (nominative / lure names excluded). */
  dispersionDevelopers: number;
  /** Distinct primary categories of those listings. */
  dispersionCategories: number;
  /** An owned listing (strict developer) released >= 24 months ago with >= 50K ratings. */
  dominant: boolean;
  /** Any stored listing whose developer strictly matches the brand. */
  ownedListing: boolean;
}

export const EMPTY_LISTING_STATS: BrandListingStatsV2 = Object.freeze({
  dispersionDevelopers: 0, dispersionCategories: 0, dominant: false, ownedListing: false,
});

/**
 * Genericness v2 of a brand: the curated lists and the developer-name data
 * signal (brandCoreInfo), then data dispersion — a dictionary word, a short
 * core or a common phrase needs the weak floor (>= 5 developers, >= 3
 * categories), anything else the strong one (>= 8, >= 5). A dominant brand
 * is never generic: official_apps or an old 50K-rating owned listing beats
 * every signal; a Tranco rank <= 20,000 beats the data / dictionary signals
 * but not the curated generic lists (or a <= 3-character core) — except a
 * dictionary word ranked >= POPULAR_LEXICAL_RANK_MIN with the strong
 * dispersion floor ("popular_lexical", round 6). Generic only raises the
 * evidence bar in classifyAppV2.
 */
export function genericnessV2(
  brand: Pick<AppStoreBrandV2, "name" | "official_apps"> & Partial<Pick<AppStoreBrandV2, "tranco_rank" | "sector">>,
  dataGenericTokens: ReadonlySet<string> = new Set(),
  stats: BrandListingStatsV2 = EMPTY_LISTING_STATS,
): { core: string; generic: boolean; reason: GenericReasonV2 | null; dominant: boolean } {
  const base = brandCoreInfo(brand.name, dataGenericTokens);
  const core = base.core;
  const rank = brand.tranco_rank ?? null;
  // Owned evidence (an allowlisted app, an old 50K-rating own listing)
  // overrides every list; a Tranco rank only cancels the data / dictionary
  // signals below, never the curated generic lists (sentry.io ranks ~95,
  // but "Sentry Insurance", "Site Sentry" are other companies).
  const owned = brand.official_apps.length > 0 || stats.dominant;
  const popular = rank !== null && rank > 0 && rank <= DOMINANT_TRANCO_RANK_MAX;
  if (owned) return { core, generic: false, reason: null, dominant: true };
  if (base.generic) {
    const reason: GenericReasonV2 = compactText(core).length <= 3 ? "short"
      : dataGenericTokens.has(core) ? "developer_names" : "curated";
    if (!(popular && reason === "developer_names")) return { core, generic: true, reason, dominant: false };
  }
  // A popular dictionary word with strong dispersion (many unrelated
  // developers, many categories, impostor-like names excluded by
  // computeBrandListingStatsV2) is still a common word in app names ("Gusto",
  // a food app). It only raises the relevance bar for a NON-exact name
  // (classifyAppV2): the exact-name tier (S3c) and FN1 treat the brand as
  // distinctive, S1e never fires on this reason, the core stays an ownership
  // phrase, and a lure in the name still alerts (S2c). Never in a money /
  // crypto sector (POPULAR_LEXICAL_EXCLUDED_SECTORS).
  const sector = (brand.sector ?? "").trim().toLowerCase();
  if (popular && rank! >= POPULAR_LEXICAL_RANK_MIN && !POPULAR_LEXICAL_EXCLUDED_SECTORS.has(sector) &&
    lexicalClass(core) === "word" &&
    stats.dispersionDevelopers >= DISPERSION_MIN_DEVELOPERS && stats.dispersionCategories >= DISPERSION_MIN_CATEGORIES) {
    return { core, generic: true, reason: "popular_lexical", dominant: false };
  }
  if (popular) return { core, generic: false, reason: null, dominant: true };
  const dominant = false;
  const lx = lexicalClass(core);
  const generic = (reason: GenericReasonV2) => ({ core, generic: true, reason, dominant });
  const weak = stats.dispersionDevelopers >= DISPERSION_MIN_DEVELOPERS_WEAK &&
    stats.dispersionCategories >= DISPERSION_MIN_CATEGORIES_WEAK;
  if (lx === "word" && weak) return generic("lexical");
  if (lx === "short" && weak) return generic("short_dispersion");
  if (lx === "phrase" && weak) return generic("phrase_dispersion");
  if (stats.dispersionDevelopers >= DISPERSION_MIN_DEVELOPERS && stats.dispersionCategories >= DISPERSION_MIN_CATEGORIES) {
    return generic("dispersion");
  }
  return { core, generic: false, reason: null, dominant };
}

/** Whether app-store monitoring makes sense for this brand at all (S0). Shadow only. */
export function isAppStoreEligibleBrand(
  brand: Pick<AppStoreBrandV2, "name" | "canonical_domain"> & Partial<Pick<AppStoreBrandV2, "source" | "sector" | "official_apps">>,
  stats: BrandListingStatsV2 = EMPTY_LISTING_STATS,
): { eligible: boolean; reason: string | null } {
  const core = compactText(brandCore(brand.name));
  if (core.length === 0) return { eligible: false, reason: "empty_brand_name" };
  if (APP_STORE_INELIGIBLE_BRANDS.has(core)) return { eligible: false, reason: "curated_ineligible" };
  const parts = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (parts.length >= 2 && INFRA_TLDS.has(parts[parts.length - 1]!) && compactText(parts[0]!) === core) {
    return { eligible: false, reason: "infrastructure_hostname" };
  }
  // Watchlist hygiene (shadow label only — schedules are not touched): a
  // brand that came in from the Tranco popularity list with nothing that says
  // it is a consumer brand (no sector, no official apps, no listing of its
  // own) is usually an infrastructure / ad-tech hostname.
  if ((brand.source ?? "").toLowerCase() === "tranco" && !(brand.sector ?? "").trim() &&
    (brand.official_apps ?? []).length === 0 && !stats.ownedListing) {
    return { eligible: false, reason: "tranco_unprofiled" };
  }
  return { eligible: true, reason: null };
}

/**
 * Candidate extra phrases from aliases and brand_keywords. A keyword only
 * counts as a multi-word phrase; an alias may be a single word. Intent
 * words and short tokens are dropped. Genericness is applied later.
 */
function keywordCandidates(brand: Pick<AppStoreBrandV2, "aliases" | "brand_keywords">): string[] {
  const out = new Set<string>();
  const consider = (raw: unknown, multiWordOnly: boolean) => {
    if (typeof raw !== "string") return;
    const p = normalizeText(raw);
    if (!p) return;
    const words = p.split(" ");
    if (multiWordOnly && words.length < 2) return;
    if (words.some((w) => JUNK_KEYWORD_WORDS.has(w))) return;
    if (compactText(p).length < 4) return;
    out.add(p);
  };
  for (const a of brand.aliases) consider(a, false);
  for (const k of brand.brand_keywords) consider(k, true);
  return [...out];
}

/** Distinctive extra match phrases (static genericness and the data signal applied). */
export function brandKeywordPhrases(
  brand: Pick<AppStoreBrandV2, "aliases" | "brand_keywords">,
  dataGenericTokens: ReadonlySet<string> = new Set(),
): string[] {
  return keywordCandidates(brand).filter((p) => !staticGenericToken(p) && !dataGenericTokens.has(p));
}

/** Every token the data signal should be measured for (core candidates + keyword candidates). */
export function brandTokenCandidates(brand: AppStoreBrandV2): string[] {
  const full = normalizeText(brand.name);
  const stripped = full.replace(BRAND_CORE_TRAILING, "").trim();
  return [...new Set([full, stripped, ...keywordCandidates(brand)].filter(Boolean))];
}

/** Compute the brand-level data once; reuse it for every listing of the brand. */
export function prepareAppStoreBrandV2(
  brand: AppStoreBrandV2,
  dataGenericTokens: ReadonlySet<string> = new Set(),
  stats: BrandListingStatsV2 = EMPTY_LISTING_STATS,
): PreparedAppStoreBrandV2 {
  const { core, generic, reason, dominant } = genericnessV2(brand, dataGenericTokens, stats);
  const phrases = brandKeywordPhrases(brand, dataGenericTokens);
  const digitFold = digitFoldFor(core);
  const canonical = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "");
  return {
    kind: "prepared",
    brand,
    core,
    generic,
    genericReason: reason,
    dominant,
    tokens: [...new Set([core, ...phrases].filter(Boolean).map((t) => confusableSkeleton(t, digitFold)))],
    digitFold,
    // A "popular_lexical" brand keeps its core: its own company ("Gusto Inc")
    // is still a strict developer match.
    ownershipPhrases: [...new Set([...(generic && reason !== "popular_lexical" ? [] : [core]), ...phrases].filter(Boolean))],
    eligibility: isAppStoreEligibleBrand(brand, stats),
    canonical,
    canonicalRegistered: canonical ? registeredDomain(`https://${canonical}`) : null,
    officialDeveloperIds: new Set(
      brand.official_apps.map((o) => o.developer_id).filter((d): d is string => typeof d === "string" && d.length > 0),
    ),
  };
}

/** One developer of a brand's stored listings (input to the data signal). */
export interface BrandDeveloperV2 {
  developer_id: string | null;
  developer_name: string | null;
  /**
   * A real namesake, not a fresh account: the developer has a listing first
   * seen > 7 days ago that was released >= 18 months ago (an established
   * listing is older still). Only these count toward genericness.
   */
  qualified: boolean;
}

/**
 * M3 data signal: candidate tokens that >= GENERIC_TOKEN_MIN_DEVELOPERS
 * distinct unrelated developers carry as a whole word in their OWN name.
 * Not counted: developers without an aged, >= 18-month-old listing (fresh
 * impostor accounts cannot buy genericness), anchored publishers,
 * developers that strictly match the token (the brand, or something
 * claiming to be it), and nominative / lure-genre developer names
 * ("Skins for Roblox", "Free Robux Studio").
 * Static common words are generic already, so they are skipped.
 */
export function genericTokensFromListings(
  candidates: readonly string[],
  developers: readonly BrandDeveloperV2[],
  anchoredDeveloperIds: ReadonlySet<string> = new Set(),
): Set<string> {
  const out = new Set<string>();
  for (const token of candidates) {
    if (staticGenericToken(token)) continue;
    const t = confusableSkeleton(token);
    const seen = new Set<string>();
    for (const d of developers) {
      if (!d.qualified) continue;
      if (d.developer_id && anchoredDeveloperIds.has(d.developer_id)) continue;
      const name = d.developer_name ?? "";
      const plain = normalizeText(name);
      if (!plain || !wordIn(t, confusableSkeleton(plain))) continue;
      if (NOMINATIVE.test(plain) || LURE_GENRE.test(plain)) continue;
      const stripped = stripCompanySuffix(name);
      if (stripped === token || (wordIn(token, stripped) &&
        onlyGeographyAndConnectors(` ${stripped} `.split(` ${token} `).join(" ").split(" ").filter(Boolean)))) continue;
      seen.add(d.developer_id || plain);
    }
    if (seen.size >= GENERIC_TOKEN_MIN_DEVELOPERS) out.add(token);
  }
  return out;
}

// ─── Classifier ─────────────────────────────────────────────────

function releaseMs(releaseDate: string | null): number | null {
  if (!releaseDate) return null;
  const ms = Date.parse(releaseDate);
  return Number.isFinite(ms) ? ms : null;
}

function monthsAgoUtc(nowMs: number, months: number): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1);
}

/** Established listing: released >= 24 months ago with >= 1,000 ratings. */
export function isEstablishedListing(
  releaseDate: string | null,
  ratingCount: number | null,
  nowMs: number,
): boolean {
  const ms = releaseMs(releaseDate);
  if (ms === null) return false;
  return ms <= monthsAgoUtc(nowMs, ESTABLISHED_MIN_AGE_MONTHS) && (ratingCount ?? 0) >= ESTABLISHED_MIN_RATINGS;
}

function isPreparedBrand(b: AppStoreBrandV2 | PreparedAppStoreBrandV2): b is PreparedAppStoreBrandV2 {
  return "kind" in b && b.kind === "prepared";
}

export function classifyAppV2(
  brandInput: AppStoreBrandV2 | PreparedAppStoreBrandV2,
  listing: AppListingV2,
  ctx: AppClassifyV2Context,
): AppClassificationV2Result {
  const p = isPreparedBrand(brandInput) ? brandInput : prepareAppStoreBrandV2(brandInput);
  const { core } = p;

  // Plain normalized forms for intent-word tests; skeleton forms (lookalike
  // letters folded) for matching names to brand tokens; developer ownership
  // uses the plain stripped form only.
  const fold = p.digitFold;
  const appPlain = normalizeText(listing.app_name ?? "");
  // A capital I after a lowercase letter reads as l ("PayPaI"), but a brand
  // spelled with one ("LinkedIn", "BitInfo") must still match its own name:
  // the name is matched both with and without that fold (round 5).
  let appName = matchingSkeleton(listing.app_name ?? "", p.tokens, fold);
  const description = normalizeText(listing.description ?? "");
  const devRaw = (listing.developer_name ?? "").trim();
  const devMatch = matchingSkeleton(devRaw, p.tokens, fold);
  const coreSkeleton = confusableSkeleton(core, fold);

  // Split name ("Pay Pal", "Pay-Pal"): two adjacent app words that join to
  // exactly the compacted core. Only a single, distinctive word core of >= 5
  // characters, each part >= 2 characters. The joined form is then matched
  // like any app name; a split-only match is capped below.
  let splitOnly = false;
  const coreCompactSkeleton = compactText(coreSkeleton);
  if (!p.generic && !core.includes(" ") && coreCompactSkeleton.length >= SPLIT_NAME_MIN_CORE &&
    !p.tokens.some((t) => wordIn(t, appName))) {
    const words = appName.split(" ");
    for (let i = 0; i + 1 < words.length; i++) {
      const a = words[i]!, b = words[i + 1]!;
      if (a.length >= 2 && b.length >= 2 && a + b === coreCompactSkeleton) {
        appName = [...words.slice(0, i), a + b, ...words.slice(i + 2)].join(" ");
        splitOnly = true;
        break;
      }
    }
  }
  const devStripped = stripCompanySuffix(devRaw);
  const host = sellerHost(listing.seller_url);
  const sellerDomain = registeredDomain(listing.seller_url);

  const appTokens = p.tokens.filter((t) => wordIn(t, appName));
  const devTokens = p.tokens.filter((t) => wordIn(t, devMatch));
  const publisher = listing.developer_id ? ctx.publishers.get(listing.developer_id) ?? null : null;
  const publisherAnchored = (publisher?.anchored ?? false) ||
    (listing.developer_id !== null && p.officialDeveloperIds.has(listing.developer_id));

  // Release age. A missing or unparseable date is NOT new: every tier that
  // needs "new" (S2c aggravation, S3c, S3h, S3u HIGH, S3g) then cannot
  // fire, so absent evidence never raises an alert — the row stays at most
  // suspicious and is left to review. iTunes always sends releaseDate, so a
  // null here means a malformed record, not a new app.
  const relMs = releaseMs(listing.release_date);
  const within90d = relMs !== null && relMs >= ctx.nowMs - CRITICAL_RELEASE_DAYS * 86_400_000;
  const within18m = relMs !== null && relMs >= monthsAgoUtc(ctx.nowMs, HIGH_RELEASE_MONTHS);
  const established = isEstablishedListing(listing.release_date, listing.rating_count, ctx.nowMs);
  const lowUs = (listing.rating_count ?? 0) < LOW_RATING_COUNT;

  const exactName =
    compactText(appName) === compactText(coreSkeleton) ||
    new RegExp(`^${escapeRegex(coreSkeleton)} (?:${EXACT_NAME_SUFFIXES_SKELETON})$`, "u").test(appName);
  const leadingBrand = p.tokens.some((t) => appName.startsWith(`${t} `) || wordIn(t, appName.split(" ")[0] ?? ""));
  const devWords = devRaw.split(/\s+/u).filter(Boolean);
  const individual = devRaw.length > 0 && !ORG_MARKER.test(foldMarks(devRaw)) && devWords.length <= 4;
  const nameLure = LURE_GENRE.test(appPlain) || CREDENTIAL_PHRASE.test(appPlain);
  const descriptionCredential = CREDENTIAL_PHRASE.test(description);
  const brandLed = leadingBrand || exactName;
  // "popular_lexical" raises only the relevance bar of a non-exact name: the
  // exact name (S3c, FN1, the floors) is judged as a distinctive brand.
  const generic = p.generic && !(p.genericReason === "popular_lexical" && exactName);

  // Ratings are from the US storefront only, so a regional listing's low
  // count is not an aggravator. The only regional signal is a real
  // country-code seller domain (the description and name are attacker-
  // controlled text). A ccTLD seller URL is cheap and self-declared — even
  // one on the brand's own label (coinbase.cm) — so it only counts for an
  // anchored or established publisher, at every tier ("Coinbase Free
  // Bitcoin" by a 10-day-old "Coin Holdings Ltd" from coinbase.cm is S2c HIGH).
  const sellerTld = sellerDomain ? sellerDomain.split(".").pop() ?? "" : "";
  const sameLabel = sellerDomain !== null && p.canonicalRegistered !== null &&
    sellerDomain.split(".")[0] === p.canonicalRegistered.split(".")[0];
  const regional = sellerTld.length === 2 && !VANITY_CCTLDS.has(sellerTld) && (publisherAnchored || established);

  // Strict developer match, in PLAIN form (no skeleton): the developer name
  // is an ownership phrase plus only geography / connectors.
  const devStrict = strictDeveloperMatch(p.ownershipPhrases, devStripped);

  // Context for the S3h / generic-S3c gate: the description is about the
  // brand's business, names its domain, or an individual claims to be the
  // official app.
  const sectorKey = (p.brand.sector ?? "").trim().toLowerCase();
  const sectorTerms = (SECTOR_CONTEXT_TERMS[sectorKey] ?? []).filter((t) => wordIn(t, description)).length;
  const categories = listingCategories(listing.categories);
  // The canonical domain as a literal, dot-preserving token ("visit
  // aave.com", "www.lido.fi"); "Lido Fi is …" is the app's own name, not
  // the domain (round 6).
  const canonicalInDescription = p.canonical.length > 0 &&
    new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegex(p.canonical)}(?![\\p{L}\\p{N}_-])`, "u")
      .test(foldMarks(listing.description ?? "").toLowerCase());
  const officialClaim = individual && (OFFICIAL_CLAIM.test(description) || OFFICIAL_CLAIM.test(appPlain));
  const context = sectorTerms >= (generic ? GENERIC_SECTOR_TERMS_MIN : 1) || canonicalInDescription || officialClaim;

  const evidence: AppEvidenceV2 = {
    brand_core: core,
    generic_brand: generic,
    generic_reason: p.genericReason,
    app_tokens: appTokens,
    developer_tokens: devTokens,
    developer_strict: devStrict,
    developer_stripped: devStripped.slice(0, EVIDENCE_TEXT_MAX),
    seller_domain: sellerDomain ? sellerDomain.slice(0, EVIDENCE_TEXT_MAX) : null,
    publisher_listings: publisher?.listings ?? null,
    publisher_anchored: publisherAnchored,
    established_listing: established,
    rating_count: listing.rating_count,
    release_date: listing.release_date ? listing.release_date.slice(0, 40) : null,
    released_within_90d: within90d,
    released_within_18m: within18m,
    low_ratings: lowUs,
    regional,
    exact_name: exactName,
    individual_publisher: individual,
    lure_or_credential: nameLure || descriptionCredential,
    name_lure: nameLure,
    description_credential: descriptionCredential,
    brand_led: brandLed,
    sector_terms: sectorTerms,
    canonical_in_description: canonicalInDescription,
    official_claim: officialClaim,
    context,
    own_label_seller: sameLabel,
    ...(splitOnly ? { split_name: true } : {}),
  };
  const result = (
    classification: AppClassificationV2,
    rule: AppRuleV2,
    severity: AppSeverityV2 = "LOW",
  ): AppClassificationV2Result => ({ classification, severity, rule, evidence });
  /**
   * An alert-tier verdict, capped at suspicious for a regional listing (its
   * low count is US-storefront only) and for an anchored publisher (one with
   * an allowlisted or established listing — not an impostor pattern, but not
   * proof of ownership either).
   */
  const alertTier = (rule: AppRuleV2, severity: "HIGH" | "CRITICAL"): AppClassificationV2Result =>
    regional || publisherAnchored ? result("suspicious", rule, "MEDIUM") : result("impersonation", rule, severity);
  /** A nominative verdict: third_party, or suspicious when the description asks for credentials. */
  const nominative = (rule: AppRuleV2): AppClassificationV2Result =>
    descriptionCredential ? result("suspicious", rule, "MEDIUM") : result("third_party", rule);

  // S0 — brand not eligible. The watchlist-hygiene reason (a Tranco brand
  // with no profile) is the only soft one: it is decided after the rules
  // below, so it never hides an exact-name impostor (see the end).
  const hygieneOnly = !p.eligibility.eligible && p.eligibility.reason === "tranco_unprofiled";
  if (!p.eligibility.eligible && !hygieneOnly) {
    evidence.ineligible_reason = p.eligibility.reason ?? undefined;
    return result("suppressed", "S0");
  }

  const decide = (): AppClassificationV2Result => {
    // ── S1 ownership (never on self-declared evidence alone) ──
    // S1o: the allowlist is staff / customer-entered, so an allowlisted
    // bundle id, app id or developer id is official whatever the names say.
    const storeOfficials = p.brand.official_apps.filter((o) => !o.platform || o.platform === listing.store);
    const bundle = listing.bundle_id?.toLowerCase() ?? null;
    if (storeOfficials.some((o) =>
      (bundle !== null && typeof o.bundle_id === "string" && o.bundle_id.toLowerCase() === bundle) ||
      (typeof o.app_id === "string" && o.app_id === listing.app_id) ||
      (listing.developer_id !== null && typeof o.developer_id === "string" && o.developer_id === listing.developer_id))) {
      return result("official", "S1o");
    }
    const corroborated = publisherAnchored || established;
    if (devStrict && corroborated && (publisher?.listings ?? 0) >= VERIFIED_PUBLISHER_MIN_LISTINGS) {
      return result("legitimate", "S1a");
    }
    // A seller URL is self-declared: it may only add to corroborated
    // evidence, never stand in for it.
    const sellerDevOk = corroborated && (devStrict || (!individual && devRaw.length > 0));
    if (sellerDevOk && sellerDomain && p.canonicalRegistered && sellerDomain === p.canonicalRegistered) {
      return result("legitimate", "S1b");
    }
    if (sellerDevOk && host && ctx.trustedSellerDomains.has(host)) {
      return result("legitimate", "S1d");
    }
    if (devStrict) {
      return corroborated ? result("legitimate", "S1c") : result("suspicious", "S1u", "MEDIUM");
    }
    const devLoose = devTokens.length > 0;
    // Not for "popular_lexical": the brand is popular, so a developer carrying
    // its word ("Prudential Financial" for Prudential) is not a namesake to
    // clear — it goes on to S3e / S3u.
    if (devLoose && generic && p.genericReason !== "popular_lexical") return result("unrelated", "S1e");

    // ── S2 relevance ──
    const coreCompact = compactText(coreSkeleton);
    const hit = appTokens.length > 0 ||
      (!generic && coreCompact.length >= 8 && compactText(appName).includes(coreCompact));
    if (!hit) return result("unrelated", "S2a");

    if (nameLure) {
      // A lure word or credential phrase IN THE NAME aggravates a brand-led
      // listing that is new and low-rated — generic brands included ("Roblox
      // Free Robux Generator", "Citizens Bank Login"). A brand-named
      // developer is S3u's call.
      if (brandLed && !devLoose && within18m && lowUs) {
        return alertTier("S2c", exactName && within90d ? "CRITICAL" : "HIGH");
      }
      // Not brand-led: a lure-genre helper ("Games Codes For Roblox").
      // Brand-led but old / well-rated: on to S3 (and the safety floor).
      if (!brandLed) return result("suspicious", "S2c", "MEDIUM");
    } else {
      // ── Nominative / companion (never with a name lure) ──
      // Nominative words ("for", "learn", "guide", "news" …) are self-declared
      // too: on a new, low-rated listing they downgrade only for a
      // corroborated publisher (as S2n / S2d) — "Tracker for Coinbase" from a
      // fresh account goes on to the S3 tiers.
      const selfDeclaredOk = corroborated || !(within18m && lowUs);
      if (NOMINATIVE.test(appPlain) && !TRANSACTIONAL.test(appPlain) && selfDeclaredOk) return nominative("S2b");
      const cryptoSeed = sectorKey === "crypto" && SEED_PHRASE.test(description);
      if (!exactName && !cryptoSeed) {
        // A companion noun or a disclaimer is self-declared: on a new,
        // low-rated listing it downgrades only for a corroborated publisher
        // (as S2d), or "Coinbase Tracker … unofficial" would escape.
        const kind = nominativeKind(listing.app_name ?? "", appPlain, appName, p.tokens, description, selfDeclaredOk);
        if (kind) {
          evidence.nominative = kind;
          return nominative("S2n");
        }
      }
      // Event / programme app built by an organisation ("Chubb in Barcelona
      // 2026", "Mozilla Festival"). A new, low-rated one also needs a
      // corroborated publisher, or "PayPal Summit 2026" from a fresh
      // "Summit Events LLC" would escape.
      if (!individual && devRaw.length > 0 && !exactName && VENDOR_EVENT.test(appPlain) &&
        (corroborated || !(within18m && lowUs))) {
        return result("third_party", "S2d");
      }
      // A seller on the brand's own label (kroger.com, raymondjames.uk.com)
      // from an organisation: a vendor build or a subsidiary. Never ownership
      // (the seller URL is self-declared), never an alert either.
      // A new, low-rated listing needs a corroborated publisher (the exact
      // name included): "PayPal" by "Pay Holdings Ltd" selling from
      // paypal.xyz, ten days old, must still reach S3c. An established
      // organisation on the brand's label keeps S2o, exact name or not.
      if (sameLabel && !individual && devRaw.length > 0 && (corroborated || !(within18m && lowUs))) {
        return result("suspicious", "S2o", "MEDIUM");
      }
    }

    // ── S3 tiers ──
    if (devLoose) {
      // A clearly different established organisation that carries the brand
      // word: an anchored publisher, or an organisation with an established
      // listing (>= 24 months, >= 1,000 ratings).
      if (publisherAnchored || (!individual && established)) return result("third_party", "S3e");
      return within90d && lowUs ? alertTier("S3u", "HIGH") : result("suspicious", "S3u", "MEDIUM");
    }
    const newLow = within18m && lowUs;
    if (generic) {
      // A generic brand alerts only brand-led, new, low-rated AND in context
      // (>= 3 sector terms, its domain, or an individual's "official" claim).
      if (brandLed && newLow && context) {
        return exactName && within90d ? alertTier("S3c", "CRITICAL") : alertTier("S3h", "HIGH");
      }
      return brandLed && newLow ? result("suspicious", "S3g", "MEDIUM") : result("unrelated", "S3g");
    }
    // A distinctive exact name, new and low-rated, is CRITICAL with or
    // without context.
    if (exactName && within90d && lowUs) return alertTier("S3c", "CRITICAL");
    if (newLow) return brandLed && context ? alertTier("S3h", "HIGH") : result("suspicious", "S3h", "MEDIUM");
    if (individual && lowUs) return result("suspicious", "S3s", "MEDIUM");
    return result("third_party", "S3t");
  };

  const final = applyPrecisionCaps(applyBundleMismatch(applyFloors(decide())));
  // Watchlist hygiene (S0 "tranco_unprofiled") suppresses everything EXCEPT
  // a listing that reaches the exact-name tier (S3c, alerting or capped) or
  // any CRITICAL: an unprofiled brand can still be impersonated outright
  // ("Statista" by IMPERIOPAY LTD).
  if (hygieneOnly) {
    evidence.ineligible_reason = p.eligibility.reason ?? undefined;
    if (final.rule === "S3c" || final.severity === "CRITICAL") {
      evidence.hygiene_override = true;
      return final;
    }
    return result("suppressed", "S0");
  }
  return final;

  function applyFloors(verdict: AppClassificationV2Result): AppClassificationV2Result {
  // Safety floor, for every eligible brand (generic or not, whatever the
  // data signal said): a name-lure listing led by the brand, or an
  // exact-name listing that is new and low-rated from an unanchored
  // developer, is at least suspicious — never unrelated or third_party.
  // Also any brand-led listing that is new and low-rated from an unanchored
  // developer ("<Brand> for Business", "<Brand> Monitor" by a fresh "X Ltd").
  const floor = (nameLure && leadingBrand) ||
    (exactName && within18m && lowUs && !publisherAnchored) ||
    (leadingBrand && within18m && lowUs && !publisherAnchored);
  if (floor && (verdict.classification === "unrelated" || verdict.classification === "third_party")) {
    evidence.safety_floor = true;
    return result("suspicious", verdict.rule, "MEDIUM");
  }
  // A split-name match ("Sun Run" for Sunrun) without a name lure and
  // without the exact name is evidence enough for review only.
  if (splitOnly && !nameLure && !exactName && verdict.classification === "impersonation") {
    return result("suspicious", verdict.rule, "MEDIUM");
  }
  return verdict;
  }

  /**
   * FN1 (round 5): the exact brand name, released within 18 months, low-rated,
   * from an unanchored publisher, whose bundle id names neither the brand
   * nor the app ("NorthernTrust" shipped as com.WTS.WheelmarkTreasureSpoor):
   * a squatted name on a recycled build. Alerts HIGH as S3c (the exact-name
   * tier). Never for a generic brand (it still needs a lure or context),
   * never over an ownership verdict. The R3 category cap runs after it.
   */
  function applyBundleMismatch(verdict: AppClassificationV2Result): AppClassificationV2Result {
    if (verdict.classification === "impersonation" || verdict.classification === "official" ||
      verdict.classification === "legitimate") return verdict;
    // A strictly matching developer (S1u) is held for review instead: an
    // agency-built first app of the brand itself has a vendor bundle id too.
    if (generic || devStrict || !exactName || !within18m || !lowUs || publisherAnchored) return verdict;
    const bundle = compactText(listing.bundle_id ?? "");
    if (!bundle) return verdict;
    const names = [compactText(core), compactText(coreSkeleton), compactText(appPlain)].filter((n) => n.length > 0);
    if (names.some((n) => bundle.includes(n))) return verdict;
    evidence.bundle_mismatch = true;
    return alertTier("S3c", "HIGH");
  }

  /**
   * Round-5 precision caps: an alert-tier verdict that matches one of these
   * patterns of a legitimate namesake, vendor build or reseller is held at
   * suspicious MEDIUM for review (first match wins). Every cap leaves a name
   * lure alerting, except R1, which reads the lure as brand evidence.
   */
  function applyPrecisionCaps(verdict: AppClassificationV2Result): AppClassificationV2Result {
    if (verdict.classification !== "impersonation") return verdict;
    const cap = (kind: PrecisionCapV2, rule: AppRuleV2 = verdict.rule): AppClassificationV2Result => {
      evidence.precision_cap = kind;
      return result("suspicious", rule, "MEDIUM");
    };
    // R1: a brand-named developer (S3u) alerts only when the app name leads
    // with the brand and the listing claims to be it — the exact name, sector
    // context, a name lure, or a developer that is the brand plus generic app
    // words only. "Tesla Stropkov, akciova spolocnost" (an intercom maker) or
    // "Vanguard Protection" (a security company) is a distinct business.
    if (verdict.rule === "S3u") {
      const devTokenWords = new Set(devTokens.flatMap((t) => t.split(" ")));
      // Same skeleton choice as the developer match (matchingSkeleton): the
      // capital-I fold only when it is what makes a brand token match, so
      // the genuine "LinkedIn" is not read as "Linkedln" and left over.
      const residual = stripCompanySuffix(devMatch).split(" ")
        .filter((w) => w && !devTokenWords.has(w) && !LEGAL_FORM_WORDS.has(w));
      const appish = residual.every((w) => APPISH_DEVELOPER_WORDS.has(w));
      if (!(brandLed && (exactName || context || nameLure || appish))) return cap("namesake_developer");
    }
    // R2: a seller on the brand's exact registrable domain from an
    // organisation, not the bare exact name, no lure: a vendor or partner
    // build (S2o). "PayPal" from paypal.xyz is not the brand's domain.
    if (sellerDomain !== null && p.canonicalRegistered !== null && sellerDomain === p.canonicalRegistered &&
      !individual && devRaw.length > 0 && !nameLure && !exactName) {
      return cap("own_domain_seller", "S2o");
    }
    // R3: every store category is implausible for the brand's sector. Never
    // for an exact-name squat: "Coinbase" filed under Games is a squatted
    // name, and the category is the impostor's choice.
    //   - an individual is a squatter unless the seller site is their OWN
    //     (sellerIsDeveloper: the domain label spells the developer name —
    //     "Tuta Hire" at tutahire.com). Any other seller domain, including
    //     one carrying the brand ("John Smith" at coinbase-games.example),
    //     does not lift it;
    //   - an organisation new (<= 90 days) and low-rated is a squatter only
    //     with no seller site at all: one naming a site ("Tuta" by BAYALINK
    //     at tutahire.com, a courier app) is the namesake business R3 exists
    //     for, however new.
    const plausible = SECTOR_PLAUSIBLE_CATEGORIES[sectorKey];
    const exactNameSquat = exactName && (
      (individual && !sellerIsDeveloper(sellerDomain, devStripped, p.tokens)) ||
      (!individual && within90d && lowUs && sellerDomain === null));
    if (plausible && categories.length > 0 && !nameLure && !canonicalInDescription && !exactNameSquat &&
      categories.every((k) => !NEUTRAL_STORE_CATEGORIES.has(k) && !plausible.includes(k))) {
      return cap("category_mismatch");
    }
    // R5: an informational / reseller description with a legal disclaimer.
    if (!nameLure && !exactName && LEGAL_DISCLAIMER.test(description) && INFORMATIONAL.test(description)) {
      return cap("informational_disclaimer");
    }
    // R6: a bridge name ("Zelle to BTC", "Cash 2 Zelle").
    if (!nameLure && !exactName && p.tokens.some((t) => {
      const b = escapeRegex(t);
      return new RegExp(`^(?:${b} (?:to|2) \\S+|\\S+ (?:to|2) ${b})$`, "u").test(appName);
    })) {
      return cap("bridge_name");
    }
    // R7: the publisher is a licensed firm of the brand's own sector.
    const regulated = REGULATED_PUBLISHER[sectorKey];
    if (regulated && !individual && !exactName && !nameLure && regulated.test(devRaw)) {
      return cap("regulated_publisher");
    }
    // R8: an organisation's build under its OWN reverse-DNS namespace
    // ("ai.plnar.ChubbSnap", "com.chalhoub.gap"), on a listing older than 90
    // days: a bundle id of >= 3 parts whose namespace (second part) does not
    // contain the brand, the brand appearing after it as whole words of a
    // segment (camelCase / digit / _ / - split: "ChubbSnap" = chubb + snap,
    // but "chubbhome" is not). Not the exact name, no lure. A fake that
    // claims the brand's namespace ("com.chubb.home") is not capped.
    const rawSegs = (listing.bundle_id ?? "").split(".").filter(Boolean);
    if (!individual && devRaw.length > 0 && !exactName && !nameLure && rawSegs.length >= 3 &&
      relMs !== null && !within90d) {
      const head = rawSegs.slice(0, 2).map((s) => compactText(s));
      const toks = p.tokens.map((t) => compactText(t)).filter((t) => t.length > 0);
      if (head[1]!.length >= 3 && !toks.some((t) => head.some((h) => h.includes(t))) &&
        rawSegs.slice(2).some((seg) => bundleSegmentHasToken(seg, toks))) {
        return cap("vendor_namespace");
      }
    }
    return verdict;
  }
}

/**
 * R8: a brand token (compact form) is a whole word, or a run of whole words,
 * of a bundle segment split at camelCase, digits, "_" and "-"
 * ("ChubbSnap" → chubb snap; "NewBalanceStore" → new balance store).
 */
function bundleSegmentHasToken(seg: string, compactTokens: readonly string[]): boolean {
  const words = seg.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Za-z])(?=\d)|(\d)(?=[A-Za-z])/g, "$1$2 ")
    .split(/[\s_-]+/u).map((w) => w.toLowerCase()).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let run = "";
    for (let j = i; j < words.length; j++) {
      run += words[j];
      if (compactTokens.includes(run)) return true;
    }
  }
  return false;
}

/**
 * The seller's registrable domain is the developer's own site: its first
 * label (letters and digits only) equals the developer name with spaces and
 * punctuation removed ("tutahire" ~ "Tuta Hire"), or — for a label with no
 * brand token in it — one is a prefix of the other with >= 4 characters.
 */
export function sellerIsDeveloper(sellerDomain: string | null, developerStripped: string, brandTokens: readonly string[] = []): boolean {
  if (!sellerDomain) return false;
  const label = compactText(sellerDomain.split(".")[0] ?? "");
  const dev = compactText(developerStripped);
  if (label.length < 4 || dev.length < 4) return false;
  if (label === dev) return true;
  // A label carrying a brand token counts only as an exact spelling of the
  // developer name, never by prefix ("coinbasegames" for "Coinbase Games Studio").
  if (brandTokens.some((t) => { const c = compactText(t); return c.length > 0 && label.includes(c); })) return false;
  return dev.startsWith(label) || label.startsWith(dev);
}

/** Store categories of a listing (array or stored JSON text), strings only. */
function listingCategories(raw: AppListingV2["categories"]): string[] {
  const list: readonly unknown[] = typeof raw === "string" ? parseJsonArray<unknown>(raw) : raw ?? [];
  return list.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim());
}

/**
 * Nominative / companion signal of a non-exact app name (S2n): exam prep,
 * "for <brand>", a companion noun within COMPANION_WINDOW words of the brand
 * (never in a transactional name), or a disclaimer in the description.
 */
function nominativeKind(
  rawName: string,
  appPlain: string,
  appSkeleton: string,
  tokens: readonly string[],
  description: string,
  /** Companion nouns and disclaimers count (an established / corroborated listing). */
  selfDeclaredOk = true,
): AppEvidenceV2["nominative"] | null {
  if (EXAM_CODE.test(foldMarks(rawName).toLowerCase()) || EXAM_WORDS.test(appPlain)) return "exam";
  if (!selfDeclaredOk) return null;
  if (tokens.some((t) => wordIn(`for ${t}`, appSkeleton))) return "for_brand";
  if (!NOT_COMPANION.test(appPlain)) {
    const words = appSkeleton.split(" ");
    for (const t of tokens) {
      const tw = t.split(" ");
      for (let i = 0; i + tw.length <= words.length; i++) {
        if (words.slice(i, i + tw.length).join(" ") !== t) continue;
        const near = [
          ...words.slice(Math.max(0, i - COMPANION_WINDOW), i),
          ...words.slice(i + tw.length, i + tw.length + COMPANION_WINDOW),
        ];
        if (near.some((w) => COMPANION_NOUNS.has(w))) return "companion";
      }
    }
  }
  if (DISCLAIMER.test(description)) return "disclaimer";
  return null;
}

/**
 * Strict developer match (ownership), in PLAIN form (never the skeleton):
 * the stripped developer name is an ownership phrase plus only geography /
 * connector words.
 */
export function strictDeveloperMatch(phrases: readonly string[], devStripped: string): boolean {
  return phrases.some((ph) => {
    if (devStripped === ph) return true;
    if (!wordIn(ph, devStripped)) return false;
    return onlyGeographyAndConnectors(` ${devStripped} `.split(` ${ph} `).join(" ").split(" ").filter(Boolean));
  });
}

// ─── Per-batch context (one grouped query each, bind-capped) ────

/** Brands per grouped statement (+ at most 2 other binds; D1 caps a statement at 100). */
export const V2_BRAND_CHUNK = 90;

/** SQLite datetime() text for an epoch ms. */
function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

const FIELD_SEP = "\u001f";
const ROW_SEP = "\u001e";

/**
 * Publisher evidence per (brand, developer): only listings first seen more
 * than 7 days ago count, so the scan that wrote a row cannot use it to
 * verify its own developer. Anchored = a listing on the brand's allowlist
 * (bundle id / app id / declared developer_id) or an established listing.
 */
export async function loadPublisherEvidence(
  db: Pick<D1Database, "prepare">,
  brands: ReadonlyMap<string, AppStoreBrandV2>,
  nowMs: number,
): Promise<Map<string, Map<string, PublisherEvidenceV2>>> {
  const out = new Map<string, Map<string, PublisherEvidenceV2>>();
  const ids = [...brands.keys()];
  const agedCutoff = sqliteUtc(nowMs - VERIFIED_PUBLISHER_MIN_AGE_DAYS * 86_400_000);
  const establishedCutoff = new Date(monthsAgoUtc(nowMs, ESTABLISHED_MIN_AGE_MONTHS)).toISOString();
  for (let i = 0; i < ids.length; i += V2_BRAND_CHUNK) {
    const chunk = ids.slice(i, i + V2_BRAND_CHUNK);
    const rows = await db.prepare(`
      SELECT brand_id, developer_id, COUNT(*) AS n,
             MAX(CASE WHEN release_date IS NOT NULL AND release_date <= ?
                       AND COALESCE(rating_count, 0) >= ${ESTABLISHED_MIN_RATINGS} THEN 1 ELSE 0 END) AS established,
             GROUP_CONCAT(COALESCE(lower(bundle_id), '') || char(31) || app_id, char(30)) AS ids
      FROM app_store_listings
      WHERE brand_id IN (${chunk.map(() => "?").join(", ")})
        AND developer_id IS NOT NULL AND developer_id <> ''
        AND first_seen <= ?
      GROUP BY brand_id, developer_id
    `).bind(establishedCutoff, ...chunk, agedCutoff)
      .all<{ brand_id: string; developer_id: string; n: number; established: number; ids: string | null }>();
    for (const r of rows.results ?? []) {
      const brand = brands.get(r.brand_id);
      const officials = brand?.official_apps ?? [];
      const allowlisted = officials.some((o) => o.developer_id === r.developer_id) ||
        (r.ids ?? "").split(ROW_SEP).some((pair) => {
          const [b, a] = pair.split(FIELD_SEP);
          return officials.some((o) =>
            (typeof o.bundle_id === "string" && !!b && o.bundle_id.toLowerCase() === b) ||
            (typeof o.app_id === "string" && o.app_id === a));
        });
      let m = out.get(r.brand_id);
      if (!m) out.set(r.brand_id, (m = new Map()));
      m.set(r.developer_id, { listings: Number(r.n), anchored: allowlisted || Number(r.established) === 1 });
    }
  }
  return out;
}

/**
 * Each brand's distinct developers (input to the M3 data signal; app names
 * are not needed), with `qualified` = a listing first seen > 7 days ago and
 * released >= 18 months ago.
 */
export async function loadBrandDevelopers(
  db: Pick<D1Database, "prepare">,
  brandIds: readonly string[],
  nowMs: number,
): Promise<Map<string, BrandDeveloperV2[]>> {
  const out = new Map<string, BrandDeveloperV2[]>();
  const ids = [...new Set(brandIds)];
  const agedCutoff = sqliteUtc(nowMs - VERIFIED_PUBLISHER_MIN_AGE_DAYS * 86_400_000);
  const releasedCutoff = new Date(monthsAgoUtc(nowMs, HIGH_RELEASE_MONTHS)).toISOString();
  for (let i = 0; i < ids.length; i += V2_BRAND_CHUNK) {
    const chunk = ids.slice(i, i + V2_BRAND_CHUNK);
    const rows = await db.prepare(`
      SELECT brand_id, NULLIF(developer_id, '') AS developer_id, MAX(developer_name) AS developer_name,
             MAX(CASE WHEN first_seen <= ? AND release_date IS NOT NULL AND release_date <= ? THEN 1 ELSE 0 END) AS qualified
      FROM app_store_listings
      WHERE brand_id IN (${chunk.map(() => "?").join(", ")})
        AND developer_name IS NOT NULL AND developer_name <> ''
      GROUP BY brand_id, COALESCE(NULLIF(developer_id, ''), developer_name)
    `).bind(agedCutoff, releasedCutoff, ...chunk)
      .all<{ brand_id: string; developer_id: string | null; developer_name: string | null; qualified: number }>();
    for (const r of rows.results ?? []) {
      let list = out.get(r.brand_id);
      if (!list) out.set(r.brand_id, (list = []));
      list.push({ developer_id: r.developer_id, developer_name: r.developer_name, qualified: Number(r.qualified) === 1 });
    }
  }
  return out;
}

/**
 * One stored-listing group of a brand (input to computeBrandListingStatsV2):
 * one developer in one primary category.
 */
export interface BrandListingGroupV2 {
  developer_id: string | null;
  developer_name: string | null;
  /** Primary store category ("" when unknown). */
  category: string;
  /**
   * App names of the group's AGED listings (first seen > 7 days ago),
   * except listings v2 classed impersonation or a human classified (a flood
   * of impostors must not make its own brand generic). A listing v2 rated
   * suspicious or v1 rated impersonation counts only when established
   * (released > 18 months ago, or >= 1,000 ratings): a disputed NEW listing
   * is not evidence that the word is in ordinary use, but neither v1's noise
   * nor v2's own review label may silently remove an old, real namesake.
   */
  aged_app_names: string[];
  /** Highest rating count among its listings released >= 24 months ago (0 if none). */
  old_max_ratings: number;
}

/**
 * Dispersion, dominance and ownership evidence of one brand from its stored
 * listing groups. Dispersion counts distinct developers that are neither
 * anchored nor a strict match, whose aged app names carry the core as a whole
 * word, excluding nominative / companion / lure names; dominance and
 * ownership use the strict developer match against the core even when the
 * core is generic.
 */
export function computeBrandListingStatsV2(
  brand: AppStoreBrandV2,
  groups: readonly BrandListingGroupV2[],
  anchoredDeveloperIds: ReadonlySet<string> = new Set(),
): BrandListingStatsV2 {
  const core = brandCoreInfo(brand.name).core;
  const phrases = [...new Set([core, ...keywordCandidates(brand)].filter(Boolean))];
  const devs = new Set<string>();
  const cats = new Set<string>();
  let dominant = false;
  let ownedListing = false;
  for (const g of groups) {
    const strict = strictDeveloperMatch(phrases, stripCompanySuffix(g.developer_name ?? ""));
    if (strict) {
      ownedListing = true;
      if (g.old_max_ratings >= DOMINANT_MIN_RATINGS) dominant = true;
      continue;
    }
    if (g.developer_id && anchoredDeveloperIds.has(g.developer_id)) continue;
    const named = g.aged_app_names.some((n) => {
      const plain = normalizeText(n);
      if (!wordIn(core, plain)) return false;
      return !NOMINATIVE.test(plain) && !LURE_GENRE.test(plain) && !CREDENTIAL_PHRASE.test(plain) &&
        nominativeKind(n, plain, plain, [core], "") === null;
    });
    if (!named) continue;
    devs.add(g.developer_id || normalizeText(g.developer_name ?? ""));
    if (g.category) cats.add(g.category);
  }
  return { dispersionDevelopers: devs.size, dispersionCategories: cats.size, dominant, ownedListing };
}

/**
 * Per-brand listing groups (one grouped, bind-capped query per 90 brands),
 * reduced to BrandListingStatsV2. Aged = first seen > 7 days ago (a scan
 * cannot make its own brand generic); "old" = released >= 24 months ago.
 */
export async function loadBrandListingStatsV2(
  db: Pick<D1Database, "prepare">,
  brands: ReadonlyMap<string, AppStoreBrandV2>,
  anchoredByBrand: ReadonlyMap<string, ReadonlySet<string>>,
  nowMs: number,
): Promise<Map<string, BrandListingStatsV2>> {
  const groups = new Map<string, BrandListingGroupV2[]>();
  const ids = [...brands.keys()];
  const agedCutoff = sqliteUtc(nowMs - VERIFIED_PUBLISHER_MIN_AGE_DAYS * 86_400_000);
  const oldCutoff = new Date(monthsAgoUtc(nowMs, DOMINANT_MIN_AGE_MONTHS)).toISOString();
  const disputedCutoff = new Date(monthsAgoUtc(nowMs, HIGH_RELEASE_MONTHS)).toISOString();
  for (let i = 0; i < ids.length; i += V2_BRAND_CHUNK) {
    const chunk = ids.slice(i, i + V2_BRAND_CHUNK);
    const rows = await db.prepare(`
      SELECT brand_id, NULLIF(developer_id, '') AS developer_id, MAX(developer_name) AS developer_name,
             COALESCE(CASE WHEN json_valid(categories) THEN json_extract(categories, '$[0]') END, '') AS category,
             GROUP_CONCAT(CASE WHEN first_seen <= ?
                                AND COALESCE(classification_v2, '') <> 'impersonation'
                                AND COALESCE(classified_by, '') <> 'manual'
                                AND (COALESCE(classification_v2, '') <> 'suspicious' AND COALESCE(classification, '') <> 'impersonation'
                                     OR (release_date IS NOT NULL AND release_date <= ?)
                                     OR COALESCE(rating_count, 0) >= ${ESTABLISHED_MIN_RATINGS})
                               THEN app_name END, char(30)) AS aged_app_names,
             MAX(CASE WHEN release_date IS NOT NULL AND release_date <= ? THEN COALESCE(rating_count, 0) ELSE 0 END) AS old_max_ratings
      FROM app_store_listings
      WHERE brand_id IN (${chunk.map(() => "?").join(", ")})
        AND developer_name IS NOT NULL AND developer_name <> ''
      GROUP BY brand_id, COALESCE(NULLIF(developer_id, ''), developer_name), category
    `).bind(agedCutoff, disputedCutoff, oldCutoff, ...chunk)
      .all<{ brand_id: string; developer_id: string | null; developer_name: string | null; category: string | null; aged_app_names: string | null; old_max_ratings: number | null }>();
    for (const r of rows.results ?? []) {
      let list = groups.get(r.brand_id);
      if (!list) groups.set(r.brand_id, (list = []));
      list.push({
        developer_id: r.developer_id,
        developer_name: r.developer_name,
        category: typeof r.category === "string" ? r.category : "",
        aged_app_names: (r.aged_app_names ?? "").split(ROW_SEP).filter(Boolean),
        old_max_ratings: Number(r.old_max_ratings ?? 0),
      });
    }
  }
  const out = new Map<string, BrandListingStatsV2>();
  for (const [id, brand] of brands) {
    out.set(id, computeBrandListingStatsV2(brand, groups.get(id) ?? [], anchoredByBrand.get(id) ?? new Set()));
  }
  return out;
}

/** Everything one batch needs: prepared brands, publisher evidence, trusted seller domains. */
export interface AppStoreV2BatchContext {
  prepared: Map<string, PreparedAppStoreBrandV2>;
  publishers: Map<string, Map<string, PublisherEvidenceV2>>;
  /** brand_id → seller hosts that are a trusted official domain of that brand. */
  trustedSellerDomains: Map<string, Set<string>>;
  nowMs: number;
}

export async function loadAppStoreV2BatchContext(
  db: Pick<D1Database, "prepare">,
  brands: ReadonlyMap<string, AppStoreBrandV2>,
  sellerUrls: readonly (string | null)[],
  nowMs: number,
): Promise<AppStoreV2BatchContext> {
  const ids = [...brands.keys()];
  const publishers = await loadPublisherEvidence(db, brands, nowMs);
  const developers = await loadBrandDevelopers(db, ids, nowMs);
  const anchoredByBrand = new Map<string, Set<string>>();
  for (const id of ids) {
    anchoredByBrand.set(id, new Set([...(publishers.get(id) ?? new Map<string, PublisherEvidenceV2>())]
      .filter(([, e]) => e.anchored).map(([d]) => d)));
  }
  const stats = await loadBrandListingStatsV2(db, brands, anchoredByBrand, nowMs);
  const prepared = new Map<string, PreparedAppStoreBrandV2>();
  for (const [id, brand] of brands) {
    const dataGeneric = genericTokensFromListings(brandTokenCandidates(brand), developers.get(id) ?? [], anchoredByBrand.get(id));
    prepared.set(id, prepareAppStoreBrandV2(brand, dataGeneric, stats.get(id) ?? EMPTY_LISTING_STATS));
  }

  // Seller hosts that are a TRUSTED official domain of the listing's brand:
  // brand_safe_domains (manual / csv_upload) and trusted canonical domains,
  // with the subdomain / wildcard semantics of resolveOfficialDomain (a
  // `*.x` row covers subdomains of x only, never x itself; shared-hosting
  // hosts never reach here, sellerHost drops them).
  const trustedSellerDomains = new Map<string, Set<string>>();
  const hosts = [...new Set(sellerUrls.map(sellerHost).filter((h): h is string => h !== null))];
  if (hosts.length > 0) {
    const rows = (await loadOfficialDomainMatches(db, hosts))
      .filter((r) => Number(r.trusted) === 1 && brands.has(r.brand_id));
    for (const row of rows) {
      for (const h of hosts) {
        if (resolveOfficialDomain(h, [row]).trusted === null) continue;
        let set = trustedSellerDomains.get(row.brand_id);
        if (!set) trustedSellerDomains.set(row.brand_id, (set = new Set()));
        set.add(h);
      }
    }
  }
  return { prepared, publishers, trustedSellerDomains, nowMs };
}

/** Classify one listing with its brand's batch context. */
export function classifyWithBatchContext(
  batch: AppStoreV2BatchContext,
  brandId: string,
  listing: AppListingV2,
): AppClassificationV2Result | null {
  const prepared = batch.prepared.get(brandId);
  if (!prepared) return null;
  return classifyAppV2(prepared, listing, {
    publishers: batch.publishers.get(brandId) ?? new Map(),
    trustedSellerDomains: batch.trustedSellerDomains.get(brandId) ?? new Set(),
    nowMs: batch.nowMs,
  });
}

// ─── Persistence (shadow columns only) ──────────────────────────

/** Prepared UPDATE of the five shadow columns of one listing. Never touches v1 columns. */
export function shadowUpdateStatement(
  db: Pick<D1Database, "prepare">,
  listingId: string,
  v2: AppClassificationV2Result,
): D1PreparedStatement {
  return db.prepare(`
    UPDATE app_store_listings
    SET classification_v2 = ?, severity_v2 = ?, rule_v2 = ?, evidence_v2 = ?,
        classified_v2_at = datetime('now')
    WHERE id = ?
  `).bind(v2.classification, v2.severity, v2.rule, JSON.stringify(v2.evidence), listingId);
}

/** Parse a JSON-array column (brands.aliases / brand_keywords / official_apps); bad JSON → []. */
export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** A brands row (JSON columns as text) → the classifier's brand input. */
export function toAppStoreBrandV2(row: {
  name: string;
  canonical_domain: string | null;
  aliases: string | null;
  brand_keywords: string | null;
  official_apps: string | null;
  sector?: string | null;
  source?: string | null;
  tranco_rank?: number | null;
}): AppStoreBrandV2 {
  return {
    name: row.name,
    canonical_domain: row.canonical_domain,
    aliases: parseJsonArray<string>(row.aliases),
    brand_keywords: parseJsonArray<string>(row.brand_keywords),
    official_apps: parseJsonArray<OfficialAppV2>(row.official_apps),
    sector: row.sector ?? null,
    source: row.source ?? null,
    tranco_rank: row.tranco_rank ?? null,
  };
}
