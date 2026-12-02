import type { ThreatRow } from "../feeds/types";
import { threatId } from "../feeds/types";
import { GenericBrandSet, isGenericBrandName } from "./brandDetect";

/**
 * NRD brand-keyword matcher (nrd_hagezi feed): finds COMBOSQUATS, i.e. new
 * domains that put a monitored brand's keyword in a label next to lure words
 * (`paypal-secure-login.com`, `coinbasevalidate.com`, `micros0ft-support.net`,
 * `att-login.com`). Exact dnstwist-style typosquats are not this module's
 * job: nrd_domains + lib/lookalike-nrd-matcher.ts claim those precisely.
 *
 * Why it is not a substring scan any more (2026-10-06). The old matcher
 * flagged any domain CONTAINING a brand-name needle. On the full Hagezi day
 * (~443K NRDs × 817 monitored brands) that was 43,010 threats in one run,
 * nearly all dictionary noise: "line" in `006zhiboonline.com.cn`, "one" in
 * `101graystone.com`, "nic" in `...clinic.com`, "intel" in `intelligence`.
 * Measured numbers are in docs/THREAT_FEEDS.md (NRD section).
 *
 * ── Keywords (buildBrandKeywords) ──
 * Brands are ordered by id (the deterministic tie-break, below). Per brand,
 * up to three keywords, deduped:
 *   * the display name with non-alphanumerics removed (`standardchartered`),
 *   * the display name's words hyphen-joined when it has ≥2 words of ≥2
 *     chars (`standard-chartered`), so the hyphenated spelling matches too,
 *   * the canonical domain's registrable label (`zellepay` from zellepay.com),
 *     only when the canonical has no subdomain/path (`tv.apple.com` would
 *     yield the PARENT brand's label) AND that label is distinctive.
 * Keywords under 3 chars (hyphens ignored) and NEVER_KEYWORDS (infrastructure
 * words that are themselves lure vocabulary: www, mail, cloud, web, ...) are
 * dropped.
 *
 * ── Classification (isGenericKeyword) ──
 * GENERIC = ≤4 chars, or in GENERIC_KEYWORDS (a compact curated stop-list of
 * dictionary/common words that are monitored brand names today: line, live,
 * booking, apple, amazon, office, revenue, ...), or itself a STRONG/WEAK
 * vocabulary word. Everything else is DISTINCTIVE. No embedded dictionary:
 * the stop-list only has to cover words that are, or are likely to become, a
 * monitored brand's keyword, and the runtime demotion below catches the rest.
 *
 * ── Needles (keywordNeedles) ──
 *   * DISTINCTIVE keyword: the keyword + every single-character homoglyph
 *     variant (l↔1/i, o→0, i↔1/l, a→4/@, e→3, s→5/$), all distinctive.
 *   * GENERIC keyword: the keyword itself, generic. If it is ≥5 chars, ALSO
 *     its digit/symbol-only variants (o→0, l/i→1, a→4/@, e→3, s→5/$ — no
 *     l↔i letter swap) as DISTINCTIVE needles: a dictionary word with a digit
 *     swapped in (`amaz0n`, `app1e`, `0utlook`, `dr0pbox`) is itself the
 *     impersonation signal — but only in a lure context: the variant
 *     qualifies when the GENERIC rule holds, OR when everything else in the
 *     registrable part is VARIANT_CONTEXT/STRONG words and digits
 *     (`amaz0n-login.com`, `0utlook-webmail.com`, `dr0pbox-share.com`), OR
 *     when it stands alone (`amaz0n.com`) and the keyword is ≥6 chars.
 *     `sh3ll-scripts.com`, `un1tyapp.com`, `thr3e-media.com`, `metr0.io`
 *     (5 chars, bare) do not. It must also not touch another digit
 *     (`merak123.world` is not `meraki`).
 *
 * ── Matching (per domain) ──
 * The domain's registrable part (public suffix dropped: last label, or last
 * two for `co.uk`-style ccSLDs) is split into SEGMENTS on '-' and '.'. A
 * needle occurrence counts only if the rest of its segment(s) decomposes
 * entirely into vocabulary words and digit runs — i.e. the keyword is a
 * delimited token or is concatenated with lure/glue words, never embedded
 * inside an arbitrary word:
 *   * DISTINCTIVE needle: the rest of its segment ∈ (STRONG ∪ WEAK ∪ digits)*.
 *     `paypal.to`, `coinbase66.com`, `mygoogle.me`, `coinbasevalidate.com`,
 *     `docsharepoint.top`, `amaz0n-login.com` match; `canvashouse.uk`,
 *     `betonline.com` (T Online), `bahiahondastatepark.com` do not.
 *   * GENERIC needle: the rest of its segment ∈ (STRONG ∪ GLUE ∪ digits)*,
 *     AND a STRONG word is present — in that segment, or in the next
 *     segment on either side, provided that segment is made only of
 *     STRONG/GLUE words and digits. Skipped when looking for that segment
 *     (URL-mimicry and the brand's own product names only): `com` right of
 *     the keyword (`att.com-login`), `www` left of it (`www-att-login`), and
 *     the keyword's PRODUCT_GLUE (`apple-id-verify`, `amazon-prime-login`).
 *     Nothing else is transparent — not digits, not other glue:
 *     `unity-id-support`, `metro-prime-security`, `frontier-2024-update`,
 *     `metro-www-alerts` do not match. `att-login.com`, `dhlpayment.net`,
 *     `myamazon-account.com`, `appleid-verify.com` match; `line-store.com`,
 *     `onlineline.hair`, `frontier-era-security.com` do not.
 * STRONG = phishing/parcel-scam action words (login, verify, secure, wallet,
 * refund, billing, support, tracking, parcel, redelivery, shipment, ...).
 * Words that are ALSO ordinary business vocabulary for dictionary brands
 * (delivery, customs, limited — `subway-delivery.com`, `att-customs.com`,
 * `three-limited.com`) are WEAK instead: they still count next to a
 * distinctive keyword (`coinbase-limited.com`) but never satisfy the generic
 * rule. WEAK = neutral glue allowed next to a distinctive needle (my,
 * official, app, web, doc, share, ...). GLUE = the few WEAK words that may
 * also sit inside a GENERIC keyword's own segment (my, id, pay, prime, www,
 * com) — never enough on their own.
 *
 * ── Winner (deterministic, order-independent of D1) ──
 * Among qualifying occurrences of all brands: the LONGEST needle wins
 * (`amazonaws-login` → Amazonaws, not Amazon), ties go to the LOWEST brand
 * index — brands are sorted by id, so the lowest brand id. A brand never
 * matches its own canonical domain (another brand may). One row per distinct
 * domain; in-list repeats are in-payload duplicates; same ThreatRow fields.
 *
 * ── Runtime demotion (the measured hit-rate rule) ──
 * A BRAND that has produced `demoteAfter` (default NRD_KEYWORD_DEMOTE_AFTER =
 * 100) rows in ONE run through distinctive needles has all its keyword texts
 * demoted for the rest of that run: every needle of those texts (the keyword
 * and its homoglyph variants, for every brand sharing the text) is then
 * matched under the GENERIC rule, i.e. still matches, but only with a STRONG
 * word. Reported by `demotedKeywords()` (logged as
 * `nrd_hagezi_keywords_demoted` — add them to GENERIC_KEYWORDS). The busiest
 * brand on a measured day had ~30 rows, so this only fires on an
 * unanticipated dictionary word (a new brand called "Home"), capping its
 * distinctive-path flood at 100 rows per brand per run. Deterministic for
 * an IDENTICAL diff only: domains are processed in byte-sorted order, so a
 * retry against the same snapshot and list demotes at the same domain; a
 * run whose new-domain set differs (a different snapshot, or the per-run
 * cap deferring a tail) can demote at a different domain.
 *
 * Cost: needle lookups are a Map probe per (position × distinct needle
 * length), independent of brand count; the segment decomposition only runs
 * for domains with a raw needle hit and is O(length × vocabulary word
 * lengths). ~2 s per 443K domains.
 */

/** Phishing / parcel-scam action words: what makes a GENERIC keyword count. */
export const STRONG_WORDS: ReadonlySet<string> = new Set([
  "login", "logon", "signin", "signon", "secure", "security", "verify", "verification", "verified",
  "account", "accounts", "acct", "auth", "authenticate", "authentication", "password", "passwd",
  "unlock", "unlocked", "recovery", "recover", "reset", "confirm", "confirmation", "validate",
  "validation", "suspended", "suspend", "locked", "kyc", "sso", "mfa", "2fa", "otp",
  // Identity-provider lures (docs/IDP_IMPERSONATION_PLAN_2026-10.md T5):
  // Scattered Spider / 0ktapus register <brand>-okta / -vpn / -servicedesk.
  "okta", "vpn", "servicedesk",
  "wallet", "refund", "refunds", "billing", "invoice", "payment", "payments", "helpdesk", "support",
  "customerservice", "airdrop", "claim", "update", "updates", "alert", "alerts", "notice",
  "notification", "restore",
  // parcel smishing lures that are scam-specific. "delivery"/"customs" are
  // WEAK (food/telco brands' own vocabulary: subway-delivery, att-customs);
  // "toll"/"package" are left out (TollBit, software packages).
  "tracking", "parcel", "parcels", "redelivery", "redeliver", "shipment",
]);

/** Glue that may also sit inside a GENERIC keyword's own segment (`appleid`, `myamazon`, `amazonpay`). */
export const GLUE_WORDS: ReadonlySet<string> = new Set(["my", "id", "pay", "prime", "www", "com"]);

/**
 * A generic keyword's own product names: segments that are transparent when
 * looking for the STRONG segment (`apple-id-verify`, `amazon-prime-login`).
 * Deliberately brand-specific — generic glue is NOT transparent
 * (`unity-id-support`, `metro-prime-security`).
 */
export const PRODUCT_GLUE: Readonly<Record<string, ReadonlySet<string>>> = {
  apple: new Set(["id", "pay"]),
  amazon: new Set(["prime", "pay"]),
};

/**
 * Own-property lookup into PRODUCT_GLUE. A plain index would resolve a
 * keyword like `constructor` to Object.prototype and throw in the adjacency
 * walk, failing every retry of the run.
 */
export function productGlueFor(keyword: string): ReadonlySet<string> | undefined {
  return Object.hasOwn(PRODUCT_GLUE, keyword) ? PRODUCT_GLUE[keyword] : undefined;
}

/** Neutral glue words: allowed next to a DISTINCTIVE needle, never sufficient for a generic one. */
export const WEAK_WORDS: ReadonlySet<string> = new Set([
  ...GLUE_WORDS,
  "the", "get", "go", "official", "online", "web", "mobile", "app", "apps",
  "access", "connect", "portal", "center", "centre", "team", "desk", "help", "service", "services",
  "customer", "care", "bank", "banking", "card", "cards", "mail", "webmail", "inbox", "store",
  "shop", "info", "doc", "docs", "document", "documents", "drive", "file", "files", "share", "office",
  "cloud", "delivery", "customs", "limited",
]);

/**
 * Context in which a GENERIC keyword's digit variant counts without the
 * generic rule: STRONG ∪ these. WEAK minus the ordinary-business words that
 * make a stylised dictionary word read as a product/company name
 * (`un1tyapp`, `m3tro-store`, `0ne-online`).
 */
export const VARIANT_CONTEXT_WORDS: ReadonlySet<string> = new Set([
  ...GLUE_WORDS,
  "official", "access", "connect", "portal", "help", "service", "services", "customer", "care",
  "bank", "banking", "card", "cards", "mail", "webmail", "inbox", "doc", "docs", "document",
  "documents", "drive", "file", "files", "share", "office", "cloud",
]);

/**
 * Dictionary / common words that are (or were) monitored-brand keywords:
 * matched only as GENERIC. Every entry is ≥5 chars (≤4 is generic by length).
 * Chosen by measuring each keyword's token hits on a real 443K-domain NRD day
 * and reading them: a brand stays distinctive when its hits read as brand
 * abuse (`coinbase66`, `tesla-hr.careers`), and lands here when they read as
 * unrelated businesses (`riviera-booking.org`, `azure-boutique.co`,
 * `revenue-bench.com`). Compare hyphen-stripped.
 */
export const GENERIC_KEYWORDS: ReadonlySet<string> = new Set([
  // everyday English words
  "intel", "office", "windows", "workers", "forms", "pages", "static", "archive", "example", "apple", "amazon",
  "opera", "domain", "shell", "subway", "nature", "medium", "current", "discover", "progressive",
  "compound", "optimism", "frontier", "metro", "chime", "lemonade", "travelers", "nationwide",
  "rainbow", "jupiter", "three", "prudential", "humana", "crave", "hinge", "coles", "telegraph",
  "weather", "speedtest", "android", "apache", "launchpad", "issuu", "slate", "quora", "curve",
  "oracle", "merkle", "springer", "indeed", "globo", "dropbox", "discord", "twitch", "booking",
  "blockchain", "revenue", "sushi", "lumen", "regions", "huntington", "anthem", "europa", "zurich",
  "celsius", "clarity", "meraki", "marcus", "hermes", "sentry", "fidelity", "vanguard", "gusto",
  "wiley", "chevron", "dominos", "chipotle", "slack", "stripe", "outlook", "azure", "docker", "unity",
  // multi-word names that are generic phrases
  "livevideo", "nameservices", "inneractive", "standardbank", "citizensbank", "firstnationalbank",
  "nationalgrid", "generalmotors", "newbalance", "sunlife", "bestwestern", "justeat", "wholefoods",
]);

/**
 * Never a keyword: infrastructure words that are lure vocabulary themselves
 * (a "mail"/"cloud" brand can't be told apart from `secure-mail-login.com`)
 * or that identify no brand at all.
 */
const NEVER_KEYWORDS: ReadonlySet<string> = new Set([
  "www", "com", "net", "org", "http", "https", "mail", "email", "webmail", "online", "web", "app",
  "cloud", "dns", "cdn", "static", "pages", "workers", "forms", "domain", "example", "archive", "media",
]);

/** Second-level labels that, under a 2-letter ccTLD, are part of the public suffix (`co.uk`). */
const CC_SECOND_LEVEL: ReadonlySet<string> = new Set([
  "co", "com", "gov", "ac", "org", "net", "govt", "gc", "edu", "or", "ne",
]);

/** Homoglyph substitutions for DISTINCTIVE keywords. */
const HOMOGLYPHS: Record<string, string[]> = {
  l: ["1", "i"],
  o: ["0"],
  i: ["1", "l"],
  a: ["4", "@"],
  e: ["3"],
  s: ["5", "$"],
};

/** Digit/symbol-only substitutions (no letter swaps) for ≥5-char GENERIC keywords. */
const DIGIT_HOMOGLYPHS: Record<string, string[]> = {
  l: ["1"],
  o: ["0"],
  i: ["1"],
  a: ["4", "@"],
  e: ["3"],
  s: ["5", "$"],
};

/** Brand → its keywords matched as generic for the rest of the run after this many distinctive-path rows. */
export const NRD_KEYWORD_DEMOTE_AFTER = 100;

/** A generic keyword's digit variant may stand alone (`amaz0n.com`) only from this length (`metr0.io` may not). */
const VARIANT_BARE_MIN_LEN = 6;

/** Shortest keyword (hyphens ignored) that can match at all. */
const MIN_KEYWORD_LEN = 3;

/** Keywords of this length or shorter are generic. */
const GENERIC_MAX_LEN = 4;

export interface BrandKeywordSpec {
  /** Lowercase [a-z0-9-], no leading/trailing hyphen. */
  keyword: string;
  generic: boolean;
}

export interface BrandMatchEntry {
  id: string;
  /** Lowercased canonical domain — never matched for this brand. */
  domain: string;
  keywords: BrandKeywordSpec[];
  /** Set for a generic-word brand: matched only via creditGenericBrand. */
  genericName?: string;
}

export function isGenericKeyword(keyword: string): boolean {
  const flat = keyword.replace(/-/g, "");
  return flat.length <= GENERIC_MAX_LEN || GENERIC_KEYWORDS.has(flat)
    || STRONG_WORDS.has(flat) || WEAK_WORDS.has(flat);
}

/**
 * Labels of `domain` left of its public suffix (approximation: the last
 * label, or the last two for `<2-letter-sld-word>.<cc>` such as co.uk /
 * com.au / gov.uk). `paypal.com` → ["paypal"], `x.co.uk` → ["x"],
 * `a.b.com` → ["a", "b"].
 */
export function registrableLabels(domain: string): string[] {
  const labels = domain.split("/")[0]!.split(".").filter((l) => l !== "");
  const n = labels.length;
  if (n >= 3 && CC_SECOND_LEVEL.has(labels[n - 2]!) && labels[n - 1]!.length === 2) return labels.slice(0, -2);
  return labels.slice(0, -1);
}

function foldName(name: string): string {
  return name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/['’]/g, "");
}

/**
 * Keywords for one brand (see module header). Exported for tests.
 */
export function brandKeywords(name: string, canonicalDomain: string): BrandKeywordSpec[] {
  // Generic-word brand ("Mail" mail.ru, "Login" login.gov, "Line" line.me
  // — lib/brandDetect.ts isGenericBrandName): NO keywords. It is matched by
  // the shared predicate instead (BrandMatcher's generic pass →
  // brandDetect.creditGenericBrand), the same one the brand-link cleanup
  // re-validates with. 2026-10-12: the generic needle "login"/"site"
  // credited login.gov / site.com with every <lure>-login / <x>-site NRD.
  if (isGenericBrandName(name)) return [];
  const folded = foldName(name);
  const candidates: Array<{ keyword: string; fromName: boolean }> = [];
  candidates.push({ keyword: folded.replace(/[^a-z0-9]/g, ""), fromName: true });
  const words = folded.split(/[^a-z0-9]+/).filter((w) => w !== "");
  if (words.length > 1 && words.every((w) => w.length >= 2)) {
    candidates.push({ keyword: words.join("-"), fromName: true });
  }
  const canonical = canonicalDomain.trim().toLowerCase();
  if (!canonical.includes("/")) {
    const core = registrableLabels(canonical);
    if (core.length === 1) {
      const label = core[0]!.replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "");
      candidates.push({ keyword: label, fromName: false });
    }
  }

  const out: BrandKeywordSpec[] = [];
  for (const { keyword, fromName } of candidates) {
    const flat = keyword.replace(/-/g, "");
    if (flat.length < MIN_KEYWORD_LEN || NEVER_KEYWORDS.has(flat)) continue;
    const generic = isGenericKeyword(keyword);
    // A domain-derived keyword adds value only when distinctive (zellepay
    // for "Zelle"): a generic canonical label (cat.com, key.com, revenue.ie)
    // would just reintroduce dictionary noise under a misleading brand.
    if (generic && !fromName) continue;
    if (out.some((k) => k.keyword === keyword)) continue;
    out.push({ keyword, generic });
  }
  return out;
}

/**
 * Brand rows (as loaded from D1) → matcher input: sorted by id (so the
 * lowest-id tie-break never depends on D1 row order), deduped by id (a brand
 * monitored by several tenants appears once per monitored_brands row).
 * Brands with no usable keyword are dropped.
 */
export function buildBrandKeywords(
  rows: Array<{ id: string; name: string; canonical_domain: string }>,
): BrandMatchEntry[] {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seen = new Set<string>();
  const out: BrandMatchEntry[] = [];
  for (const r of sorted) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const domain = (r.canonical_domain ?? "").toLowerCase();
    if (isGenericBrandName(r.name)) {
      if (domain.includes(".")) out.push({ id: r.id, domain, keywords: [], genericName: r.name });
      continue;
    }
    const keywords = brandKeywords(r.name ?? "", r.canonical_domain ?? "");
    if (keywords.length === 0) continue;
    out.push({ id: r.id, domain, keywords });
  }
  return out;
}

function substitutions(keyword: string, table: Record<string, string[]>): string[] {
  const out: string[] = [];
  for (let i = 0; i < keyword.length; i++) {
    for (const sub of table[keyword[i]!] ?? []) out.push(keyword.slice(0, i) + sub + keyword.slice(i + 1));
  }
  return out;
}

/**
 * Every needle a keyword is matched by, with the rule each one uses
 * (module header, "Needles"). Exported for tests.
 */
export interface KeywordNeedle {
  needle: string;
  /** Matched under the GENERIC rule (else DISTINCTIVE). */
  generic: boolean;
  /** Digit/symbol variant of a generic keyword: must not touch another digit. */
  digitVariant: boolean;
}

export function keywordNeedles(spec: BrandKeywordSpec): KeywordNeedle[] {
  if (!spec.generic) {
    return [spec.keyword, ...substitutions(spec.keyword, HOMOGLYPHS)]
      .map((needle) => ({ needle, generic: false, digitVariant: false }));
  }
  const out: KeywordNeedle[] = [{ needle: spec.keyword, generic: true, digitVariant: false }];
  if (spec.keyword.replace(/-/g, "").length > GENERIC_MAX_LEN) {
    for (const needle of substitutions(spec.keyword, DIGIT_HOMOGLYPHS)) {
      out.push({ needle, generic: false, digitVariant: true });
    }
  }
  return out;
}

// ─── Segment decomposition ──────────────────────────────────────────

const DISTINCTIVE_VOCAB: ReadonlySet<string> = new Set([...STRONG_WORDS, ...WEAK_WORDS]);
const GENERIC_VOCAB: ReadonlySet<string> = new Set([...STRONG_WORDS, ...GLUE_WORDS]);
const VARIANT_VOCAB: ReadonlySet<string> = new Set([...STRONG_WORDS, ...VARIANT_CONTEXT_WORDS]);
const lengthsOf = (s: ReadonlySet<string>) => [...new Set([...s].map((w) => w.length))].sort((a, b) => a - b);
const DISTINCTIVE_LENGTHS = lengthsOf(DISTINCTIVE_VOCAB);
const GENERIC_LENGTHS = lengthsOf(GENERIC_VOCAB);
const VARIANT_LENGTHS = lengthsOf(VARIANT_VOCAB);

/** Bit flags per prefix/suffix position. */
const DECOMPOSES = 1;
const HAS_STRONG = 2;
/** At least one vocabulary word (not only digits) was consumed. */
const HAS_WORD = 4;

interface Decomposition {
  /** pre[j]: flags for seg[0, j). */
  pre: Uint8Array;
  /** suf[j]: flags for seg[j, len). */
  suf: Uint8Array;
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** core[i-1] or core[j] is a digit. */
function touchesDigit(core: string, i: number, j: number): boolean {
  return (i > 0 && isDigit(core.charCodeAt(i - 1))) || (j < core.length && isDigit(core.charCodeAt(j)));
}

/**
 * Which prefixes/suffixes of `seg` are a concatenation of `vocab` words and
 * digit runs, and whether that concatenation contains a STRONG word.
 */
function decompose(seg: string, vocab: ReadonlySet<string>, lengths: number[]): Decomposition {
  const n = seg.length;
  const pre = new Uint8Array(n + 1);
  const suf = new Uint8Array(n + 1);
  pre[0] = DECOMPOSES;
  for (let j = 1; j <= n; j++) {
    let f = 0;
    if (isDigit(seg.charCodeAt(j - 1)) && pre[j - 1]! & DECOMPOSES) f |= pre[j - 1]!;
    for (const L of lengths) {
      if (L > j) break;
      const p = pre[j - L]!;
      if (!(p & DECOMPOSES)) continue;
      const w = seg.substring(j - L, j);
      if (!vocab.has(w)) continue;
      f |= DECOMPOSES | HAS_WORD | (p & HAS_STRONG) | (STRONG_WORDS.has(w) ? HAS_STRONG : 0);
    }
    pre[j] = f;
  }
  suf[n] = DECOMPOSES;
  for (let j = n - 1; j >= 0; j--) {
    let f = 0;
    if (isDigit(seg.charCodeAt(j)) && suf[j + 1]! & DECOMPOSES) f |= suf[j + 1]!;
    for (const L of lengths) {
      if (j + L > n) break;
      const s = suf[j + L]!;
      if (!(s & DECOMPOSES)) continue;
      const w = seg.substring(j, j + L);
      if (!vocab.has(w)) continue;
      f |= DECOMPOSES | HAS_WORD | (s & HAS_STRONG) | (STRONG_WORDS.has(w) ? HAS_STRONG : 0);
    }
    suf[j] = f;
  }
  return { pre, suf };
}

/** One domain's registrable part, split into '-'/'.'-delimited segments; decompositions computed lazily. */
class SegmentedDomain {
  readonly starts: number[] = [];
  readonly ends: number[] = [];
  /** Segment index of each character position (delimiters: -1). */
  readonly segOf: Int16Array;
  private readonly distinctive: Array<Decomposition | undefined> = [];
  private readonly generic: Array<Decomposition | undefined> = [];
  private readonly variant: Array<Decomposition | undefined> = [];

  constructor(readonly core: string) {
    this.segOf = new Int16Array(core.length);
    let start = 0;
    for (let i = 0; i <= core.length; i++) {
      const c = i < core.length ? core[i] : ".";
      if (c === "-" || c === ".") {
        if (i > start) {
          const s = this.starts.length;
          this.starts.push(start);
          this.ends.push(i);
          for (let k = start; k < i; k++) this.segOf[k] = s;
        }
        if (i < core.length) this.segOf[i] = -1;
        start = i + 1;
      }
    }
  }

  get count(): number {
    return this.starts.length;
  }

  seg(s: number): string {
    return this.core.substring(this.starts[s]!, this.ends[s]!);
  }

  /** Decomposition over STRONG ∪ WEAK (distinctive needles). */
  distinctiveOf(s: number): Decomposition {
    return (this.distinctive[s] ??= decompose(this.seg(s), DISTINCTIVE_VOCAB, DISTINCTIVE_LENGTHS));
  }

  /** Decomposition over STRONG ∪ GLUE (generic needles). */
  genericOf(s: number): Decomposition {
    return (this.generic[s] ??= decompose(this.seg(s), GENERIC_VOCAB, GENERIC_LENGTHS));
  }

  /** Decomposition over STRONG ∪ VARIANT_CONTEXT (generic keywords' digit variants). */
  variantOf(s: number): Decomposition {
    return (this.variant[s] ??= decompose(this.seg(s), VARIANT_VOCAB, VARIANT_LENGTHS));
  }

  /** Flags of segment `s` as a whole over STRONG ∪ GLUE ∪ digits. */
  wholeGeneric(s: number): number {
    return this.genericOf(s).pre[this.ends[s]! - this.starts[s]!]!;
  }

  /** Flags of segment `s` as a whole over STRONG ∪ VARIANT_CONTEXT ∪ digits. */
  wholeVariant(s: number): number {
    return this.variantOf(s).pre[this.ends[s]! - this.starts[s]!]!;
  }

  /**
   * Walking from segment `from` in direction `step`: skip `com` (rightward
   * only — `brand.com-login`), `www` (leftward only — `www-brand-login`) and
   * the keyword's own PRODUCT_GLUE; true when the next segment is made only
   * of STRONG/GLUE words and digits and contains a STRONG word.
   */
  strongBeyond(from: number, step: 1 | -1, product: ReadonlySet<string> | undefined): boolean {
    for (let t = from + step; t >= 0 && t < this.count; t += step) {
      const text = this.seg(t);
      if ((step === 1 && text === "com") || (step === -1 && text === "www") || product?.has(text)) continue;
      const f = this.wholeGeneric(t);
      return (f & DECOMPOSES) !== 0 && (f & HAS_STRONG) !== 0;
    }
    return false;
  }
}

// ─── Matcher ────────────────────────────────────────────────────────

interface NeedleEntry {
  bi: number;
  /** Index into the matcher's keyword-needle table. */
  kw: number;
}

export interface BrandMatcherOptions {
  /** Override NRD_KEYWORD_DEMOTE_AFTER (tests). */
  demoteAfter?: number;
}

/**
 * Needle-indexed matcher. Holds per-run state (brand demotion), so the feed
 * builds one per run and calls `collect` once per flush.
 */
export class BrandMatcher {
  private readonly index = new Map<string, NeedleEntry[]>();
  private readonly lengths: number[];
  /** Per needle group: the keyword TEXT it belongs to (demotion key) and its initial rule. */
  private readonly kwText: string[] = [];
  private readonly kwGeneric: boolean[] = [];
  private readonly kwDigitVariant: boolean[] = [];
  private readonly kwProduct: Array<ReadonlySet<string> | undefined> = [];
  private readonly kwFlatLen: number[] = [];
  private readonly demoteAfter: number;
  /** Distinctive-path rows this run, per brand index. */
  private readonly rowsByBrand = new Map<number, number>();
  private readonly demotedTexts = new Set<string>();
  private readonly demoted: string[] = [];
  private readonly generic: GenericBrandSet;

  constructor(private readonly brands: BrandMatchEntry[], opts: BrandMatcherOptions = {}) {
    this.demoteAfter = opts.demoteAfter ?? NRD_KEYWORD_DEMOTE_AFTER;
    const ids = new Set(brands.map((b) => b.id));
    // Generic brands in id order (brands are sorted); never their own domain.
    this.generic = new GenericBrandSet(
      brands.filter((b) => b.genericName !== undefined)
        .map((b) => ({ id: b.id, name: b.genericName ?? null, canonical_domain: b.domain })),
      (id) => ids.has(id), { excludeOwnDomain: true });
    const lengths = new Set<number>();
    brands.forEach((b, bi) => {
      for (const k of b.keywords) {
        const flat = k.keyword.replace(/-/g, "");
        if (flat.length < MIN_KEYWORD_LEN || k.keyword.startsWith("-") || k.keyword.endsWith("-")) continue;
        // One table slot per (keyword, rule): a generic keyword's digit
        // variants get their own distinctive slot under the same text.
        const slots = new Map<boolean, number>();
        for (const { needle, generic, digitVariant } of keywordNeedles(k)) {
          let kw = slots.get(generic);
          if (kw === undefined) {
            kw = this.kwText.length;
            this.kwText.push(k.keyword);
            this.kwGeneric.push(generic);
            this.kwDigitVariant.push(digitVariant);
            this.kwProduct.push(productGlueFor(k.keyword));
            this.kwFlatLen.push(flat.length);
            slots.set(generic, kw);
          }
          let list = this.index.get(needle);
          if (!list) { list = []; this.index.set(needle, list); }
          // Brands are visited in ascending order, so lists stay sorted by bi.
          if (!list.some((e) => e.bi === bi && e.kw === kw)) list.push({ bi, kw });
          lengths.add(needle.length);
        }
      }
    });
    this.lengths = [...lengths].sort((a, b) => a - b);
  }

  get empty(): boolean {
    return this.index.size === 0 && this.generic.size === 0;
  }

  /**
   * Generic-word brands (lowest id first): the shared predicate
   * brandDetect.creditGenericBrand — the brand itself for a full-canonical
   * lookalike (or, lure-gated LINE / Free, the bare word beside a credential
   * lure), else a vendor-product brand's parent (Live → Microsoft) when the
   * parent is among the loaded brands. Tried only when no keyword matched.
   */
  private genericHit(domain: string): string | null {
    return this.generic.credit(domain)?.brandId ?? null;
  }

  /** Keyword texts demoted to generic this run, in demotion order. */
  demotedKeywords(): string[] {
    return [...this.demoted];
  }

  private isGeneric(kw: number): boolean {
    return this.kwGeneric[kw]! || this.demotedTexts.has(this.kwText[kw]!);
  }

  /** Winning brand + needle slot for `domain`, or null (module header, "Winner"). */
  best(domain: string): { bi: number; kw: number } | null {
    const core = registrableLabels(domain).join(".");
    if (core === "") return null;

    let segmented: SegmentedDomain | null = null;
    let bestLen = 0;
    let bestBi = Number.MAX_SAFE_INTEGER;
    let bestKw = -1;
    // Ascending lengths: a longer qualifying needle always beats a shorter one.
    for (const len of this.lengths) {
      if (len > core.length) break;
      for (let i = 0; i + len <= core.length; i++) {
        const list = this.index.get(core.substring(i, i + len));
        if (!list) continue;
        for (const e of list) {
          if (len === bestLen && e.bi >= bestBi) break; // sorted by bi: no better entry left
          if (this.brands[e.bi]!.domain === domain) continue;
          if (this.kwDigitVariant[e.kw] && touchesDigit(core, i, i + len)) continue;
          segmented ??= new SegmentedDomain(core);
          if (this.qualifies(segmented, i, i + len, e.kw)) {
            bestLen = len;
            bestBi = e.bi;
            bestKw = e.kw;
            break;
          }
        }
      }
    }
    return bestKw < 0 ? null : { bi: bestBi, kw: bestKw };
  }

  /** Occurrence core[i, j) of needle slot `kw` qualifies (module header, "Matching"). */
  private qualifies(d: SegmentedDomain, i: number, j: number, kw: number): boolean {
    const si = d.segOf[i]!;
    const sj = d.segOf[j - 1]!;
    if (si < 0 || sj < 0) return false; // needle starts/ends on a delimiter
    if (this.isGeneric(kw)) return this.genericRule(d, i, j, si, sj, kw);
    if (!this.kwDigitVariant[kw]) {
      const pi = i - d.starts[si]!;
      const pj = j - d.starts[sj]!;
      return (d.distinctiveOf(si).pre[pi]! & DECOMPOSES) !== 0 && (d.distinctiveOf(sj).suf[pj]! & DECOMPOSES) !== 0;
    }
    // Digit variant of a GENERIC keyword: generic rule, or a whole-core lure context.
    return this.genericRule(d, i, j, si, sj, kw) || this.variantContext(d, i, j, si, sj, kw);
  }

  private genericRule(d: SegmentedDomain, i: number, j: number, si: number, sj: number, kw: number): boolean {
    const l = d.genericOf(si).pre[i - d.starts[si]!]!;
    const r = d.genericOf(sj).suf[j - d.starts[sj]!]!;
    if (!(l & DECOMPOSES) || !(r & DECOMPOSES)) return false;
    if ((l & HAS_STRONG) !== 0 || (r & HAS_STRONG) !== 0) return true;
    const product = this.kwProduct[kw];
    return d.strongBeyond(si, -1, product) || d.strongBeyond(sj, 1, product);
  }

  /** Everything outside the occurrence is STRONG/VARIANT_CONTEXT words + digits; bare only for ≥6-char keywords. */
  private variantContext(d: SegmentedDomain, i: number, j: number, si: number, sj: number, kw: number): boolean {
    const l = d.variantOf(si).pre[i - d.starts[si]!]!;
    const r = d.variantOf(sj).suf[j - d.starts[sj]!]!;
    if (!(l & DECOMPOSES) || !(r & DECOMPOSES)) return false;
    let words = (l | r) & HAS_WORD;
    for (let t = 0; t < d.count; t++) {
      if (t >= si && t <= sj) continue;
      const f = d.wholeVariant(t);
      if (!(f & DECOMPOSES)) return false;
      words |= f & HAS_WORD;
    }
    return words !== 0 || this.kwFlatLen[kw]! >= VARIANT_BARE_MIN_LEN;
  }

  /**
   * Match one domain without producing a row (the CT monitor,
   * durableObjects/CertStreamMonitor.ts via lib/ct-brand-matcher.ts):
   * the winning brand id and the keyword text (or, for a generic-word brand,
   * its name), or null. Counts toward the per-brand demotion like `collect`.
   */
  match(domain: string): { brandId: string; keyword: string } | null {
    const hit = this.best(domain);
    if (hit) {
      if (!this.kwGeneric[hit.kw]) this.countDistinctiveRow(hit.bi);
      return { brandId: this.brands[hit.bi]!.id, keyword: this.kwText[hit.kw]! };
    }
    const g = this.generic.credit(domain);
    if (!g) return null;
    const via = this.brands.find((b) => b.id === g.via);
    return { brandId: g.brandId, keyword: (via?.genericName ?? g.brandId).toLowerCase() };
  }

  collect(domains: string[], matched: Set<string>): { rows: ThreatRow[]; inPayloadDuplicates: number } {
    const rows: ThreatRow[] = [];
    let inPayloadDuplicates = 0;
    for (const domain of domains) {
      const hit = this.best(domain);
      const brandId = hit ? this.brands[hit.bi]!.id : this.genericHit(domain);
      if (!brandId) continue;
      if (matched.has(domain)) { inPayloadDuplicates++; continue; }
      matched.add(domain);
      if (hit && !this.kwGeneric[hit.kw]) this.countDistinctiveRow(hit.bi);
      rows.push({
        id: threatId("nrd_hagezi", "domain", domain),
        source_feed: "nrd_hagezi",
        threat_type: "typosquatting",
        malicious_url: null,
        malicious_domain: domain,
        target_brand_id: brandId,
        ioc_value: domain,
        severity: "medium",
        confidence_score: 60,
      });
    }
    return { rows, inPayloadDuplicates };
  }

  /**
   * Per-BRAND distinctive-path row count (so a brand with three keyword
   * spellings is still capped at `demoteAfter`). At the threshold every
   * keyword text of the brand is demoted — for every brand sharing that
   * text, so a duplicate brand row can't pick up the overflow.
   */
  private countDistinctiveRow(bi: number): void {
    const n = (this.rowsByBrand.get(bi) ?? 0) + 1;
    this.rowsByBrand.set(bi, n);
    if (n !== this.demoteAfter) return;
    for (const k of this.brands[bi]!.keywords) {
      if (this.demotedTexts.has(k.keyword)) continue;
      this.demotedTexts.add(k.keyword);
      this.demoted.push(k.keyword);
    }
  }
}

/**
 * Pure domain × brand match pass — no I/O. One row per distinct matched
 * domain (winner per the module header: longest needle, then lowest brand
 * index); a brand's own canonical domain never matches that brand; a domain
 * repeated in the list counts as an in-payload duplicate. Pass `matched` to
 * carry the seen-set across chunks (demotion state does NOT carry across
 * calls — the feed uses one BrandMatcher per run).
 */
export function collectBrandMatchRows(
  domains: string[],
  brands: BrandMatchEntry[],
  matched: Set<string> = new Set<string>(),
  opts: BrandMatcherOptions = {},
): { rows: ThreatRow[]; inPayloadDuplicates: number } {
  return new BrandMatcher(brands, opts).collect(domains, matched);
}
