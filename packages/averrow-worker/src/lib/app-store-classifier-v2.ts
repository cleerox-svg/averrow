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
 *   S0   brand not eligible for app-store monitoring            → suppressed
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
 *   S2a  no whole-word brand token in the app name             → unrelated
 *   S2c  lure word or credential phrase: with a distinctive brand and a new,
 *        low-rated listing it AGGRAVATES (HIGH / CRITICAL); otherwise
 *        (old, well-rated or generic brand)                     → suspicious
 *   S2b  nominative / fan / tutorial reference                 → third_party
 *   S2d  vendor-built event / conference / dealer app by an ESTABLISHED or
 *        anchored organisation, brand not the leading word     → third_party
 *   S3e  brand word in the developer name of an anchored publisher or of
 *        an organisation with an established listing (not strict, so not
 *        ownership; not an impostor pattern either)            → third_party
 *   S3u  brand word in an unverified developer name: released <= 90 days
 *        + low ratings → impersonation HIGH, else               → suspicious
 *   S3g  generic brand: exact name + new + low ratings → suspicious, else
 *                                                               → unrelated
 *   S3c  exact brand name + released <= 90 days + low ratings  → CRITICAL
 *   S3h  brand token + released <= 18 months + low ratings     → HIGH
 *   S3s  brand token + individual publisher + low ratings      → suspicious
 *   S3t  brand token, an organisation, not new                 → third_party
 *
 * A generic brand can never reach an impersonation tier. A regional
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
 * Matching: names are NFKD-folded with marks and format characters
 * stripped; brand tokens are matched in a skeleton form (Cyrillic / Greek
 * lookalikes; a capital I after a lowercase letter reads as l; a single
 * digit in a word reads as l / o only for single-word cores of >= 5
 * characters; lowercase i is never folded), next to CJK / Thai characters
 * too, and as a split name ("Pay Pal": two adjacent words joining to a
 * distinctive single-word core of >= 5 characters; a split-only match
 * without a lure word or the exact name is capped at suspicious).
 * Ownership (strict developer match) never uses the skeleton.
 */

import { registrableDomain } from "./domain-utils";
import { isUnderSharedHosting, loadOfficialDomainMatches, resolveOfficialDomain } from "./safeDomains";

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
  | "S2a" | "S2b" | "S2c" | "S2d"
  | "S3e" | "S3u" | "S3g" | "S3c" | "S3h" | "S3s" | "S3t";

export const APP_RULES_V2: readonly AppRuleV2[] = [
  "S0", "S1o", "S1a", "S1b", "S1d", "S1c", "S1u", "S1e",
  "S2a", "S2b", "S2c", "S2d",
  "S3e", "S3u", "S3g", "S3c", "S3h", "S3s", "S3t",
];

/** Classifications that would raise an `app_store_impersonation` alert. */
export const APP_V2_ALERT_CLASSIFICATIONS: readonly AppClassificationV2[] = ["impersonation"];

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
  lure_or_credential: boolean;
  ineligible_reason?: string;
  /** The safety floor raised an unrelated / third_party verdict to suspicious. */
  safety_floor?: boolean;
  /** The brand was matched only as two adjacent words ("Pay Pal"). */
  split_name?: boolean;
}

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
const COMPANY_SUFFIX = /\s(?:inc|incorporated|corp|corporation|ltd|limited|llc|l l c|co|company|plc|gmbh|ag|sa|s a|s a s|sas|srl|bv|b v|nv|pty|oy|kk|se|pte|tbk|pt|berhad|bhd|as|ab|spa|ou|gbr|sp z o o)$/u;

/** Organisation markers: a developer name without any reads as an individual. */
const ORG_MARKER = wordRegex(
  "inc|llc|l\\.l\\.c|ltd|limited|corp|corporation|company|co|gmbh|ag|sa|s\\.a|sas|bv|b\\.v|pty|oy|ou|plc|se|tbk|berhad|association|university|bank|district|city|group|games|technologies|technology|software|solutions|systems|academy|services|foundation|school|hospital|council|government|authority|credit union|insurance|productions|trading",
  "iu",
);
const LURE_GENRE = wordRegex("codes?|free|generator|hack|robux|coins?|gems|giveaway|airdrop|bonus", "u");
const CREDENTIAL_PHRASE = wordRegex("login|log in|logon|sign in|signin|password|passcode|verify|verification|wallet|seed phrase|recovery phrase|private key", "u");
const NOMINATIVE = wordRegex("learn|learning|tutorial|for|wallpapers?|guide|fan|edition|escape|news", "u");
const TRANSACTIONAL = wordRegex("login|wallet|official|support|pay", "u");
const VENDOR_EVENT = wordRegex("events?|conferences?|summits?|symposium|dealers?|dealership|expo", "u");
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
 * for a class the core itself starts with ("1Password").
 */
export function digitFoldFor(core: string): DigitFold {
  const c = compactText(core);
  if (core.includes(" ") || c.length < DIGIT_FOLD_MIN_CORE) return NO_DIGIT_FOLD;
  return { one: !/^[l1]/u.test(c), zero: !/^[o0]/u.test(c) };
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

/** Whether app-store monitoring makes sense for this brand at all (S0). Shadow only. */
export function isAppStoreEligibleBrand(
  brand: Pick<AppStoreBrandV2, "name" | "canonical_domain">,
): { eligible: boolean; reason: string | null } {
  const core = compactText(brandCore(brand.name));
  if (core.length === 0) return { eligible: false, reason: "empty_brand_name" };
  if (APP_STORE_INELIGIBLE_BRANDS.has(core)) return { eligible: false, reason: "curated_ineligible" };
  const parts = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (parts.length >= 2 && INFRA_TLDS.has(parts[parts.length - 1]!) && compactText(parts[0]!) === core) {
    return { eligible: false, reason: "infrastructure_hostname" };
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
): PreparedAppStoreBrandV2 {
  const { core, generic } = brandCoreInfo(brand.name, dataGenericTokens);
  const phrases = brandKeywordPhrases(brand, dataGenericTokens);
  const digitFold = digitFoldFor(core);
  const canonical = (brand.canonical_domain ?? "").toLowerCase().replace(/\.$/, "");
  return {
    kind: "prepared",
    brand,
    core,
    generic,
    tokens: [...new Set([core, ...phrases].filter(Boolean).map((t) => confusableSkeleton(t, digitFold)))],
    digitFold,
    ownershipPhrases: [...new Set([...(generic ? [] : [core]), ...phrases].filter(Boolean))],
    eligibility: isAppStoreEligibleBrand(brand),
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
  const { core, generic } = p;

  // Plain normalized forms for intent-word tests; skeleton forms (lookalike
  // letters folded) for matching names to brand tokens; developer ownership
  // uses the plain stripped form only.
  const fold = p.digitFold;
  const appPlain = normalizeText(listing.app_name ?? "");
  let appName = confusableSkeleton(normalizeText(foldCapitalI(listing.app_name ?? "")), fold);
  const description = normalizeText(listing.description ?? "");
  const devRaw = (listing.developer_name ?? "").trim();
  const devMatch = confusableSkeleton(normalizeText(foldCapitalI(devRaw)), fold);
  const coreSkeleton = confusableSkeleton(core, fold);

  // Split name ("Pay Pal", "Pay-Pal"): two adjacent app words that join to
  // exactly the compacted core. Only a single, distinctive word core of >= 5
  // characters, each part >= 2 characters. The joined form is then matched
  // like any app name; a split-only match is capped below.
  let splitOnly = false;
  const coreCompactSkeleton = compactText(coreSkeleton);
  if (!generic && !core.includes(" ") && coreCompactSkeleton.length >= SPLIT_NAME_MIN_CORE &&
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
  const individual = devRaw.length > 0 && !ORG_MARKER.test(devRaw) && devWords.length <= 4;
  const lureOrCredential = LURE_GENRE.test(appPlain) || CREDENTIAL_PHRASE.test(appPlain) || CREDENTIAL_PHRASE.test(description);

  // Ratings are from the US storefront only, so a regional listing's low
  // count is not an aggravator. The only regional signal is a real
  // country-code seller domain (the description and name are attacker-
  // controlled text), and it never shields an unanchored individual using
  // the exact brand name.
  // A ccTLD is cheap, so it only counts when the seller's registrable label
  // is the brand's own (absa.co.ug for absa.co.za) or the publisher is
  // corroborated.
  const sellerTld = sellerDomain ? sellerDomain.split(".").pop() ?? "" : "";
  const sameLabel = sellerDomain !== null && p.canonicalRegistered !== null &&
    sellerDomain.split(".")[0] === p.canonicalRegistered.split(".")[0];
  const regional = sellerTld.length === 2 && !VANITY_CCTLDS.has(sellerTld) &&
    (sameLabel || publisherAnchored || established) &&
    !(individual && exactName && !publisherAnchored);

  // Strict developer match, in PLAIN form (no skeleton): the developer name
  // is an ownership phrase plus only geography / connectors.
  const devStrict = p.ownershipPhrases.some((ph) => {
    if (devStripped === ph) return true;
    if (!wordIn(ph, devStripped)) return false;
    return onlyGeographyAndConnectors(` ${devStripped} `.split(` ${ph} `).join(" ").split(" ").filter(Boolean));
  });

  const evidence: AppEvidenceV2 = {
    brand_core: core,
    generic_brand: generic,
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
    lure_or_credential: lureOrCredential,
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

  // S0 — brand not eligible.
  if (!p.eligibility.eligible) {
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
    if (devLoose && generic) return result("unrelated", "S1e");

    // ── S2 relevance ──
    const coreCompact = compactText(coreSkeleton);
    const hit = appTokens.length > 0 ||
      (!generic && coreCompact.length >= 8 && compactText(appName).includes(coreCompact));
    if (!hit) return result("unrelated", "S2a");

    if (lureOrCredential) {
      // A lure word or credential phrase AGGRAVATES a distinctive brand on a
      // new, low-rated listing (a brand-named developer is S3u's call).
      if (!generic && !devLoose && within18m && lowUs) {
        return alertTier("S2c", exactName && within90d ? "CRITICAL" : "HIGH");
      }
      // Otherwise it reads as a lure-genre helper ("codes for Roblox") — but
      // an exact-name or leading-brand listing is never downgraded here; it
      // goes on to the S3 tiers (and the safety floor below).
      if (!exactName && !leadingBrand) return result("suspicious", "S2c", "MEDIUM");
    }
    if (NOMINATIVE.test(appPlain) && !TRANSACTIONAL.test(appPlain) && !lureOrCredential) {
      return result("third_party", "S2b");
    }
    // Vendor-built event / dealer app: only an established or anchored
    // organisation, and never with the brand as the leading word.
    if (!individual && devRaw.length > 0 && corroborated && !leadingBrand && VENDOR_EVENT.test(appPlain)) {
      return result("third_party", "S2d");
    }

    // ── S3 tiers ──
    if (devLoose) {
      // A clearly different established organisation that carries the brand
      // word: an anchored publisher, or an organisation with an established
      // listing (>= 24 months, >= 1,000 ratings).
      if (publisherAnchored || (!individual && established)) return result("third_party", "S3e");
      return within90d && lowUs ? alertTier("S3u", "HIGH") : result("suspicious", "S3u", "MEDIUM");
    }
    if (generic) {
      return exactName && within18m && lowUs
        ? result("suspicious", "S3g", "MEDIUM")
        : result("unrelated", "S3g");
    }
    if (exactName && within90d && lowUs) return alertTier("S3c", "CRITICAL");
    if (within18m && lowUs) return alertTier("S3h", "HIGH");
    if (individual && lowUs) return result("suspicious", "S3s", "MEDIUM");
    return result("third_party", "S3t");
  };

  const verdict = decide();
  // Safety floor, for every eligible brand (generic or not, whatever the
  // data signal said): a lure / credential listing led by the brand, or an
  // exact-name listing that is new and low-rated from an unanchored
  // developer, is at least suspicious — never unrelated or third_party.
  // Also any brand-led listing that is new and low-rated from an unanchored
  // developer ("<Brand> for Business", "<Brand> News" by a fresh "X Ltd").
  const floor = (lureOrCredential && leadingBrand) ||
    (exactName && within18m && lowUs && !publisherAnchored) ||
    (leadingBrand && within18m && lowUs && !publisherAnchored);
  if (floor && (verdict.classification === "unrelated" || verdict.classification === "third_party")) {
    evidence.safety_floor = true;
    return result("suspicious", verdict.rule, "MEDIUM");
  }
  // A split-name match ("Sun Run" for Sunrun) without a lure / credential
  // word and without the exact name is evidence enough for review only.
  if (splitOnly && !lureOrCredential && !exactName && verdict.classification === "impersonation") {
    return result("suspicious", verdict.rule, "MEDIUM");
  }
  return verdict;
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
  const prepared = new Map<string, PreparedAppStoreBrandV2>();
  for (const [id, brand] of brands) {
    const anchored = new Set([...(publishers.get(id) ?? new Map<string, PublisherEvidenceV2>())]
      .filter(([, e]) => e.anchored).map(([d]) => d));
    const dataGeneric = genericTokensFromListings(brandTokenCandidates(brand), developers.get(id) ?? [], anchored);
    prepared.set(id, prepareAppStoreBrandV2(brand, dataGeneric));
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
}): AppStoreBrandV2 {
  return {
    name: row.name,
    canonical_domain: row.canonical_domain,
    aliases: parseJsonArray<string>(row.aliases),
    brand_keywords: parseJsonArray<string>(row.brand_keywords),
    official_apps: parseJsonArray<OfficialAppV2>(row.official_apps),
  };
}
