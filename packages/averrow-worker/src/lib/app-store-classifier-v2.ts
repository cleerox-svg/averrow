/**
 * App-store real-vs-fake classifier, version 2 (SHADOW ONLY).
 *
 * Built from the threat-intel analysis of the first live iOS ingest
 * (2026-12-01, 148 hand-labelled rows, test/fixtures/app-store-v2-labelled.ts).
 * v1 (`classifyApp`, scanners/app-store-monitor.ts) had 3.2% precision on
 * alerted rows: it treated the brand appearing in the DEVELOPER name as
 * impersonation, matched raw 3+ character substrings, and used the
 * canonical domain label and junk `brand_keywords` as match tokens.
 *
 * This module is pure: no D1, no clock (the caller passes `nowMs`), no
 * network. The one piece of cross-row context it needs, how many listings
 * each developer has published for the brand (rule S1a), is passed in as a
 * map built by `loadVerifiedPublisherCounts` (one grouped query per batch).
 *
 * v2 only writes the `*_v2` shadow columns on app_store_listings (migration
 * 0342). v1 still drives classification, alerts, triage and Sparrow.
 *
 * Rules, first match wins (codes are stable; they are stored in
 * app_store_listings.rule_v2 and reported by the shadow report):
 *
 *   S0   brand not eligible for app-store monitoring (infrastructure /
 *        acronym brands whose name is a common token)         → suppressed
 *   S1o  bundle id / app id on the brand's official_apps     → official
 *   S1a  verified publisher: the developer_id has >= 3 listings for this
 *        brand AND a brand token is a whole word of the developer name
 *                                                             → official
 *   S1b  seller_url on the brand's canonical registered domain → legitimate
 *   S1c  developer name is the brand (plus only legal suffixes and
 *        neutral qualifiers: "Absa Bank Mauritius Limited")    → legitimate
 *   S1d  seller_url registered label equals the canonical label on another
 *        TLD (distinctive brands only)                        → legitimate
 *   S1e  generic brand whose word appears in the developer name: a
 *        different entity with the same word ("Sentry Credit Union")
 *                                                             → unrelated
 *   S2a  no whole-word brand token in the app name            → unrelated
 *   S2c  lure-genre nominative ("codes for Roblox")            → suspicious
 *   S2b  nominative / fan / tutorial reference                → third_party
 *   S3u  distinctive brand in an unverified developer name: new + low
 *        ratings → impersonation HIGH, else                   → suspicious
 *   S3g  generic brand: exact name + new + low ratings → suspicious, else
 *                                                             → unrelated
 *   S3c  exact brand name + new + low ratings      → impersonation CRITICAL
 *   S3h  brand token + new + low ratings              → impersonation HIGH
 *   S3s  brand token + individual publisher + low ratings     → suspicious
 *   S3t  brand token, an established unrelated organisation  → third_party
 *
 * A generic brand (common word / <= 3 letters) can never reach an
 * impersonation tier: its best outcome is `suspicious`.
 */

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
  | "S0" | "S1o" | "S1a" | "S1b" | "S1c" | "S1d" | "S1e"
  | "S2a" | "S2b" | "S2c"
  | "S3u" | "S3g" | "S3c" | "S3h" | "S3s" | "S3t";

export const APP_RULES_V2: readonly AppRuleV2[] = [
  "S0", "S1o", "S1a", "S1b", "S1c", "S1d", "S1e",
  "S2a", "S2b", "S2c",
  "S3u", "S3g", "S3c", "S3h", "S3s", "S3t",
];

/** Classifications that would raise an `app_store_impersonation` alert. */
export const APP_V2_ALERT_CLASSIFICATIONS: readonly AppClassificationV2[] = ["impersonation"];

export interface OfficialAppV2 {
  platform?: string;
  app_id?: string;
  bundle_id?: string;
}

export interface AppStoreBrandV2 {
  name: string;
  canonical_domain: string | null;
  aliases: string[];
  brand_keywords: string[];
  official_apps: OfficialAppV2[];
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
}

export interface AppClassifyV2Context {
  /** developer_id → listing count for THIS brand (only ids with >= 3 need be present). */
  publisherListingCounts: ReadonlyMap<string, number>;
  /** "Now" for the release-age test, ms since epoch. */
  nowMs: number;
}

export interface AppEvidenceV2 {
  brand_core: string;
  generic_brand: boolean;
  /** Whole-word brand tokens found in the app name. */
  app_tokens: string[];
  /** Whole-word brand tokens found in the developer name. */
  developer_tokens: string[];
  developer_stripped: string;
  seller_domain: string | null;
  publisher_listings: number | null;
  rating_count: number | null;
  release_date: string | null;
  new_release: boolean;
  low_ratings: boolean;
  exact_name: boolean;
  individual_publisher: boolean;
  /** S0 only: why the brand is not eligible. */
  ineligible_reason?: string;
}

export interface AppClassificationV2Result {
  classification: AppClassificationV2;
  severity: AppSeverityV2;
  rule: AppRuleV2;
  evidence: AppEvidenceV2;
}

// ─── Tunables (data, not logic) ─────────────────────────────────

/** A listing released within this many months (from the 1st of the cut-off month) is "new". */
export const NEW_RELEASE_MONTHS = 18;
/** Fewer ratings than this is "low". */
export const LOW_RATING_COUNT = 50;
/** S1a: a developer needs at least this many listings for the brand. */
export const VERIFIED_PUBLISHER_MIN_LISTINGS = 3;

/**
 * Brands not eligible for app-store monitoring: the brand name is an
 * infrastructure hostname label or a short common token, so every app
 * search returns unrelated apps (a2z.com is Amazon infrastructure, reg.ru's
 * "Reg" matches every "Regional ..." app). Compared against the compacted
 * brand core (lowercase, letters and digits only).
 */
export const APP_STORE_INELIGIBLE_BRANDS: ReadonlySet<string> = new Set([
  "a2z", "onelink", "pki", "static", "sfx", "ripn", "ntp", "pages", "openx",
  "nic", "reg", "moe", "quickconnect", "skyhigh", "one", "souq",
]);

/**
 * Heuristic half of S0: a brand whose name is just its domain label on an
 * infrastructure / vanity TLD (pki.goog, static.microsoft, onelink.me) is a
 * service hostname the catalog picked up, not a consumer brand.
 */
const INFRA_TLDS: ReadonlySet<string> = new Set([
  "goog", "google", "microsoft", "azure", "ms", "me", "to", "one", "dev",
  "video", "cloud", "page", "link", "ly", "gl",
]);

/**
 * Generic brands: the brand word is a common word or a name many unrelated
 * organisations legitimately use. Their best possible outcome is
 * `suspicious`. Any brand core of <= 3 letters is generic as well.
 */
export const APP_STORE_GENERIC_BRANDS: ReadonlySet<string> = new Set([
  "msc", "nih", "ntt", "office", "opera", "oracle", "php", "progressive", "ross",
  "sap", "sentry", "shell", "sofi", "speedtest", "stanford", "oxford university",
  "small business admin", "revenue", "regions", "nationwide", "adp", "mysql",
  "sushiswap", "steamcommunity", "nature", "subway",
]);

/** Trailing words dropped from a brand name to get its core ("OCBC Bank" → "ocbc"). */
const BRAND_CORE_TRAILING = /\s(?:bank|uk|energy)$/u;

/** Neutral words allowed beside the brand in a developer name for S1c. */
const QUALIFIER_WORDS: ReadonlySet<string> = new Set(`
  bank banco banque financial finance services group holdings holding international global data energy healthineers mobile digital
  america north south usa us uk brasil brazil mauritius namibia macau malaysia indonesia uganda india japan europe asia motor motors
  do de da del electronics coffee capital corporation software technology technologies information systems mutual insurance retail stores university of the
`.split(/\s+/).filter(Boolean));

/** Legal-form suffixes stripped (repeatedly) from the end of a developer name. */
const COMPANY_SUFFIX = /\s(?:inc|incorporated|corp|corporation|ltd|limited|llc|l l c|co|company|plc|gmbh|ag|sa|s a|s a s|sas|srl|bv|b v|nv|pty|oy|kk|se|pte|tbk|pt|berhad|bhd|as|ab|spa|ou|gbr|sp z o o)$/u;

/** Organisation markers: a developer name without any reads as an individual. */
const ORG_MARKER = wordRegex(
  "inc|llc|l\\.l\\.c|ltd|limited|corp|corporation|company|co|gmbh|ag|sa|s\\.a|sas|bv|b\\.v|pty|oy|ou|plc|se|tbk|berhad|association|university|bank|district|city|group|studio|studios|games|labs|technologies|technology|software|solutions|systems|academy|apps|media|services|foundation|school|hospital|council|government|authority|credit union|insurance|productions|trading",
  "iu",
);
const LURE_GENRE = wordRegex("codes?|free|generator|hack|robux|coins?|gems", "u");
const NOMINATIVE = wordRegex("learn|learning|tutorial|for|wallpapers?|guide|fan|edition|escape|news", "u");
const TRANSACTIONAL = wordRegex("login|wallet|official|support|pay", "u");
const EXACT_NAME_SUFFIXES = "app|official|login|wallet|pro|vip|store|shop|mobile|online|plus|lite";

/** Words that make a brand_keyword / alias an intent phrase, not a brand name. */
const JUNK_KEYWORD_WORDS: ReadonlySet<string> = new Set([
  "login", "log", "signin", "sign", "password", "account", "support", "customer", "service",
  "help", "download", "app", "official", "verify", "verification", "scam", "phishing", "www", "com",
]);

/** Free-text evidence fields are capped so evidence_v2 stays small. */
const EVIDENCE_TEXT_MAX = 200;

const SECOND_LEVEL_SLDS: ReadonlySet<string> = new Set(["co", "com", "ac", "gov", "org", "net"]);

// ─── Text helpers ───────────────────────────────────────────────

function wordRegex(alternatives: string, flags: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`, flags);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Lowercase, punctuation → space, single spaces. */
export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}_ ]+/gu, " ").replace(/\s+/gu, " ").trim();
}

/** Lowercase letters and digits only. */
export function compactText(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** The brand name without trailing "Bank" / "UK" / "Energy". */
export function brandCore(name: string): string {
  return normalizeText(name).replace(BRAND_CORE_TRAILING, "").trim();
}

/** Developer name with a leading "the" and every trailing legal-form suffix removed. */
export function stripCompanySuffix(developer: string): string {
  let d = normalizeText(developer).replace(/^the /u, "");
  for (let i = 0; i < 5; i++) {
    const next = d.replace(COMPANY_SUFFIX, "").trim();
    if (next === d) break;
    d = next;
  }
  return d;
}

/** `needle` is a whole word (or word sequence) of the normalized `haystack`. */
export function wordIn(needle: string, haystack: string): boolean {
  if (!needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

/** Registered domain of a URL ("https://www.absa.co.ug/x" → "absa.co.ug"). */
export function registeredDomain(url: string | null): string | null {
  const m = /^https?:\/\/([^/?#]+)/i.exec(url ?? "");
  if (!m) return null;
  const host = m[1]!.toLowerCase().split("@").pop()!.split(":")[0]!.replace(/\.$/, "");
  const parts = host.split(".").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length >= 3 && SECOND_LEVEL_SLDS.has(parts[parts.length - 2]!) && parts[parts.length - 1]!.length === 2) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function domainLabel(domain: string): string {
  return domain.split(".")[0] ?? "";
}

export function isGenericBrand(name: string): boolean {
  const core = brandCore(name);
  return APP_STORE_GENERIC_BRANDS.has(core) || compactText(core).length <= 3;
}

/**
 * Whether app-store monitoring makes sense for this brand at all (rule S0).
 * Shadow only for now: nothing disables schedules on it.
 */
export function isAppStoreEligibleBrand(
  brand: Pick<AppStoreBrandV2, "name" | "canonical_domain">,
): { eligible: boolean; reason: string | null } {
  const core = compactText(brandCore(brand.name));
  if (core.length === 0) return { eligible: false, reason: "empty_brand_name" };
  if (APP_STORE_INELIGIBLE_BRANDS.has(core)) return { eligible: false, reason: "curated_ineligible" };
  const domain = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "");
  const parts = domain.split(".").filter(Boolean);
  if (parts.length >= 2) {
    const tld = parts[parts.length - 1]!;
    if (INFRA_TLDS.has(tld) && compactText(parts[0]!) === core) {
      return { eligible: false, reason: "infrastructure_hostname" };
    }
  }
  return { eligible: true, reason: null };
}

/**
 * Distinctive extra match phrases from aliases and brand_keywords. The
 * keyword list is full of junk (single common words, "X login" intent
 * phrases), so a keyword only counts as a multi-word phrase; an alias may be
 * a single word. Intent words, generic words and short tokens are dropped.
 */
export function brandKeywordPhrases(brand: Pick<AppStoreBrandV2, "aliases" | "brand_keywords">): string[] {
  const out = new Set<string>();
  const consider = (raw: unknown, multiWordOnly: boolean) => {
    if (typeof raw !== "string") return;
    const p = normalizeText(raw);
    if (!p) return;
    const words = p.split(" ");
    if (multiWordOnly && words.length < 2) return;
    if (words.some((w) => JUNK_KEYWORD_WORDS.has(w))) return;
    if (compactText(p).length < 4) return;
    if (words.length === 1 && APP_STORE_GENERIC_BRANDS.has(p)) return;
    out.add(p);
  };
  for (const a of brand.aliases) consider(a, false);
  for (const k of brand.brand_keywords) consider(k, true);
  return [...out];
}

function isNewRelease(releaseDate: string | null, nowMs: number): boolean {
  if (!releaseDate) return false;
  const ms = Date.parse(releaseDate);
  if (!Number.isFinite(ms)) return false;
  const now = new Date(nowMs);
  const cutoff = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - NEW_RELEASE_MONTHS, 1);
  return ms >= cutoff;
}

// ─── Classifier ─────────────────────────────────────────────────

export function classifyAppV2(
  brand: AppStoreBrandV2,
  listing: AppListingV2,
  ctx: AppClassifyV2Context,
): AppClassificationV2Result {
  const core = brandCore(brand.name);
  const generic = isGenericBrand(brand.name);
  const keywordPhrases = brandKeywordPhrases(brand);
  const allTokens = [...new Set([core, ...keywordPhrases].filter(Boolean))];
  const ownershipPhrases = [...new Set([...(generic ? [] : [core]), ...keywordPhrases].filter(Boolean))];

  const appName = normalizeText(listing.app_name ?? "");
  const devRaw = (listing.developer_name ?? "").trim();
  const devNorm = normalizeText(devRaw);
  const devStripped = stripCompanySuffix(devRaw);
  const sellerDomain = registeredDomain(listing.seller_url);
  const canonical = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "");
  const canonicalRegistered = canonical ? registeredDomain(`https://${canonical}`) : null;

  const appTokens = allTokens.filter((t) => wordIn(t, appName));
  const devTokens = allTokens.filter((t) => wordIn(t, devNorm));
  const publisherListings = listing.developer_id
    ? ctx.publisherListingCounts.get(listing.developer_id) ?? null
    : null;
  const ratingCount = listing.rating_count;
  const newRelease = isNewRelease(listing.release_date, ctx.nowMs);
  const lowRatings = (ratingCount ?? 0) < LOW_RATING_COUNT;
  const exactName =
    compactText(listing.app_name ?? "") === compactText(core) ||
    new RegExp(`^${escapeRegex(core)} (?:${EXACT_NAME_SUFFIXES})$`, "u").test(appName);
  const devWords = devRaw.split(/\s+/u).filter(Boolean);
  const individual = devRaw.length > 0 && !ORG_MARKER.test(devRaw) && devWords.length <= 4;

  const evidence: AppEvidenceV2 = {
    brand_core: core,
    generic_brand: generic,
    app_tokens: appTokens,
    developer_tokens: devTokens,
    developer_stripped: devStripped.slice(0, EVIDENCE_TEXT_MAX),
    seller_domain: sellerDomain ? sellerDomain.slice(0, EVIDENCE_TEXT_MAX) : null,
    publisher_listings: publisherListings,
    rating_count: ratingCount,
    release_date: listing.release_date ? listing.release_date.slice(0, 40) : null,
    new_release: newRelease,
    low_ratings: lowRatings,
    exact_name: exactName,
    individual_publisher: individual,
  };
  const result = (
    classification: AppClassificationV2,
    rule: AppRuleV2,
    severity: AppSeverityV2 = "LOW",
  ): AppClassificationV2Result => ({ classification, severity, rule, evidence });

  // S0 — brand not eligible.
  const eligibility = isAppStoreEligibleBrand(brand);
  if (!eligibility.eligible) {
    evidence.ineligible_reason = eligibility.reason ?? undefined;
    return result("suppressed", "S0");
  }

  // ── S1 ownership ──
  const storeOfficials = brand.official_apps.filter((o) => !o.platform || o.platform === listing.store);
  const bundle = listing.bundle_id?.toLowerCase() ?? null;
  if (storeOfficials.some((o) =>
    (bundle !== null && typeof o.bundle_id === "string" && o.bundle_id.toLowerCase() === bundle) ||
    (typeof o.app_id === "string" && o.app_id === listing.app_id))) {
    return result("official", "S1o");
  }
  if (
    publisherListings !== null &&
    publisherListings >= VERIFIED_PUBLISHER_MIN_LISTINGS &&
    devTokens.length > 0
  ) {
    return result("official", "S1a");
  }
  if (sellerDomain && canonicalRegistered && sellerDomain === canonicalRegistered) {
    return result("legitimate", "S1b");
  }
  const devStrict = ownershipPhrases.some((p) => {
    if (devStripped === p) return true;
    if (!wordIn(p, devStripped)) return false;
    const rest = ` ${devStripped} `.split(` ${p} `).join(" ").split(" ").filter(Boolean);
    return rest.every((w) => QUALIFIER_WORDS.has(w));
  });
  if (devStrict) return result("legitimate", "S1c");
  if (sellerDomain && !generic && canonical && domainLabel(sellerDomain) === domainLabel(canonical)) {
    return result("legitimate", "S1d");
  }
  const devLoose = devTokens.length > 0;
  if (devLoose && generic) return result("unrelated", "S1e");

  // ── S2 relevance ──
  const coreCompact = compactText(core);
  const hit = appTokens.length > 0 ||
    (!generic && coreCompact.length >= 8 && compactText(listing.app_name ?? "").includes(coreCompact));
  if (!hit) return result("unrelated", "S2a");
  if (LURE_GENRE.test(appName)) return result("suspicious", "S2c", "MEDIUM");
  if (NOMINATIVE.test(appName) && !TRANSACTIONAL.test(appName)) return result("third_party", "S2b");

  // ── S3 tiers ──
  if (devLoose) {
    return newRelease && lowRatings
      ? result("impersonation", "S3u", "HIGH")
      : result("suspicious", "S3u", "MEDIUM");
  }
  if (generic) {
    return exactName && newRelease && lowRatings
      ? result("suspicious", "S3g", "MEDIUM")
      : result("unrelated", "S3g");
  }
  if (exactName && newRelease && lowRatings) return result("impersonation", "S3c", "CRITICAL");
  if (newRelease && lowRatings) return result("impersonation", "S3h", "HIGH");
  if (individual && lowRatings) return result("suspicious", "S3s", "MEDIUM");
  return result("third_party", "S3t");
}

// ─── Cross-row context: verified publishers (S1a) ───────────────

/** Brands per grouped statement (one bind each; D1 caps a statement at 100 binds). */
export const PUBLISHER_COUNT_BRAND_CHUNK = 90;

/**
 * brand_id → (developer_id → listing count) for developers with at least
 * VERIFIED_PUBLISHER_MIN_LISTINGS listings of that brand. One grouped,
 * prepared statement per 90 brands, read through idx_app_store_listings_brand.
 */
export async function loadVerifiedPublisherCounts(
  db: Pick<D1Database, "prepare">,
  brandIds: readonly string[],
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  const unique = [...new Set(brandIds)];
  for (let i = 0; i < unique.length; i += PUBLISHER_COUNT_BRAND_CHUNK) {
    const chunk = unique.slice(i, i + PUBLISHER_COUNT_BRAND_CHUNK);
    const rows = await db.prepare(`
      SELECT brand_id, developer_id, COUNT(*) AS n
      FROM app_store_listings
      WHERE brand_id IN (${chunk.map(() => "?").join(", ")})
        AND developer_id IS NOT NULL AND developer_id <> ''
      GROUP BY brand_id, developer_id
      HAVING COUNT(*) >= ${VERIFIED_PUBLISHER_MIN_LISTINGS}
    `).bind(...chunk).all<{ brand_id: string; developer_id: string; n: number }>();
    for (const r of rows.results ?? []) {
      let m = out.get(r.brand_id);
      if (!m) {
        m = new Map();
        out.set(r.brand_id, m);
      }
      m.set(r.developer_id, Number(r.n));
    }
  }
  return out;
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
  `).bind(
    v2.classification,
    v2.severity,
    v2.rule,
    JSON.stringify(v2.evidence),
    listingId,
  );
}

/** Parse the JSON-array brand columns the way the scanner does. */
export function parseJsonStringArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
