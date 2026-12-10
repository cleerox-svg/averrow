/**
 * Clone beacon — pure helpers, statement builders and caches (the route is
 * handlers/cloneBeaconHit.ts).
 *
 * A customer puts
 *   <style>body{background-image:url(https://averrow.com/r/<token>.gif)}</style>
 * in its login page. A cloned or reverse-proxied copy of the page carries the
 * same rule, so the victim's browser requests the beacon with a Referer (or
 * Origin) naming the CLONE's host. The request handler (later PR) parses the
 * path, looks the token up, classifies the host and, for the first `clone`
 * hit per (org, brand, host), raises an alert.
 *
 * THE SNIPPET MUST BE AN INLINE <style> BLOCK IN THE PAGE'S HTML. For a url()
 * inside an EXTERNAL stylesheet the request's referrer is the stylesheet's
 * URL, not the page's: a clone that hotlinks the customer's original .css
 * would send the customer's own host and read as `official`. Inline CSS uses
 * the document as referrer. The route / UI must instruct customers so.
 *
 * Design notes:
 * - Host matching reuses lib/safeDomains.ts (hostAndParents, normalizeHost,
 *   findHostSuffix, isPathHostedContentHost, resolveOfficialDomain and its
 *   shared-hosting / user-content rules); there is no second domain matcher.
 *   Host validation reuses lib/public-hostname.ts, IP checks lib/url-guard.ts
 *   and lib/ipv6.ts.
 * - `official` = the beacon's OWN brand has a brand_safe_domains row or a
 *   canonical_domain that the host equals or sits under (trusted or not — the
 *   customer's own brand rows are authoritative for its own beacon), read by
 *   a brand-scoped query (loadBrandOfficialRows) rather than the cross-brand
 *   lookup, whose single-brand pick could choose another brand. Path-hosted
 *   user content (sites.google.com, docs.google.com …) is never official, and
 *   a host under shared hosting is official only on an EXACT match.
 * - A failed official lookup yields `unknown`, never `clone`: callers must not
 *   claim a host / raise an alert on `unknown`.
 * - Every IP literal (public or not), localhost and non-public names are
 *   `ignored`: an IP-literal Referer is a dev box, a LAN, or a clone we can't
 *   attribute to a domain — not alert material.
 * - No raw IP is ever stored: visitors are counted as HMAC-SHA-256 digests of
 *   the IPv4 /24 or IPv6 /48 under a per-day key from `deriveSubkey`
 *   (lib/contact-rate.ts; no new secret). With JWT_SECRET unset bucketing
 *   fails closed (no bucket counted).
 * - Abuse bounds: tokens are self-authenticating (random part + HMAC,
 *   verifyBeaconToken), so malformed AND forged tokens never reach KV / D1;
 *   unknown (validly MAC'd) tokens are cached only in the isolate (no KV
 *   write per token); a per-IP-bucket limiter runs before the lookup
 *   (BeaconRequestLimiter); the coalescer caps keys and hosts per beacon in
 *   memory, and clone_beacon_hits stores at most
 *   CLONE_BEACON_HITS_DAILY_HOST_CAP distinct hosts per beacon per UTC day
 *   (the rest fold into `(other)`); new clone hosts are capped per beacon per
 *   UTC day (CLONE_HOST_DAILY_CAP, enforced inside the claim statement), with
 *   a separate budget for corroborated hosts (CLONE_HOST_CORROBORATED_EXTRA)
 *   so a flood of forged hosts can't blind the beacon.
 * - Deleting a brand cascades to clone_beacons only; hits / hosts rows are
 *   left orphaned (acceptable — see migration 0351).
 */

import type { Env } from "../types";
import {
  SHARED_HOSTING_DOMAINS,
  findHostSuffix,
  hostAndParents,
  normalizeHost,
  resolveOfficialDomain,
  type OfficialDomainRow,
} from "./safeDomains";
import { normalizePublicHostname } from "./public-hostname";
import { OWN_WORKERS_DEV_ACCOUNT_HOST, PLATFORM_HOSTS } from "./url-guard";
import { isPublicSuffix } from "./registrable-domain";
import { deriveSubkey, sqliteUtc, subkeyDigest } from "./contact-rate";
import { ipv6PrefixString, parseIpv6Groups } from "./ipv6";
import { timingSafeEqual } from "./internal-secret";

// ─── Tokens and paths ─────────────────────────────────────────────────

/** Random bytes per token: 16 bytes = 128 bits = 22 base64url chars. */
export const BEACON_TOKEN_BYTES = 16;
/** Length of the random part (base64url). */
export const BEACON_TOKEN_RANDOM_CHARS = 22;
/** Length of the MAC part: the first 96 bits of the HMAC, as lowercase hex. */
export const BEACON_TOKEN_MAC_CHARS = 24;
/** Total token length (random part + MAC). */
export const BEACON_TOKEN_LENGTH = BEACON_TOKEN_RANDOM_CHARS + BEACON_TOKEN_MAC_CHARS;
/** Accepted token shape: 22 base64url chars, then 24 lowercase hex chars. */
export const BEACON_TOKEN_RE = /^[A-Za-z0-9_-]{22}[0-9a-f]{24}$/;
const BEACON_PATH_RE = /^\/r\/([A-Za-z0-9_-]{22}[0-9a-f]{24})\.gif$/;
/** deriveSubkey label of the token MAC key (domain-separated from every
 *  other JWT_SECRET-derived key). */
export const BEACON_TOKEN_KEY_LABEL = "averrow:clone-beacon-token:v1";

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** In-isolate cache of derived subkeys, per label, tied to the secret they
 *  were derived from (a rotated secret re-derives). Bounded: a handful of
 *  labels (the token key + one visitor key per UTC day). */
const subkeyCache = new Map<string, { secret: string; subkey: string }>();
const SUBKEY_CACHE_MAX = 8;

/** deriveSubkey with an in-isolate cache (one HMAC per label per isolate). */
export async function cachedSubkey(env: Pick<Env, "JWT_SECRET">, label: string): Promise<string | null> {
  const secret = env.JWT_SECRET ?? "";
  if (!secret) return null;
  const hit = subkeyCache.get(label);
  if (hit && hit.secret === secret) return hit.subkey;
  const subkey = await deriveSubkey(env, label);
  if (!subkey) return null;
  subkeyCache.delete(label);
  if (subkeyCache.size >= SUBKEY_CACHE_MAX) {
    const oldest = subkeyCache.keys().next();
    if (!oldest.done) subkeyCache.delete(oldest.value);
  }
  subkeyCache.set(label, { secret, subkey });
  return subkey;
}

async function beaconTokenMac(subkey: string, randomPart: string): Promise<string> {
  return (await subkeyDigest(subkey, randomPart)).slice(0, BEACON_TOKEN_MAC_CHARS);
}

/**
 * A new SELF-AUTHENTICATING beacon token: 22 base64url chars from
 * crypto.getRandomValues followed by the first 96 bits (24 hex chars) of
 * HMAC-SHA-256(subkey, randomPart), subkey = deriveSubkey(JWT_SECRET,
 * BEACON_TOKEN_KEY_LABEL). The route checks the MAC in memory before any
 * KV / D1 work (verifyBeaconToken), so a forged or guessed token costs no
 * lookup. Throws without JWT_SECRET (fail closed: no token can be minted).
 * The token is public (it sits in the customer's page source): the MAC only
 * keeps random / enumerated tokens off KV and D1, it does not hide anything.
 */
export async function generateBeaconToken(env: Pick<Env, "JWT_SECRET">): Promise<string> {
  const subkey = await cachedSubkey(env, BEACON_TOKEN_KEY_LABEL);
  if (!subkey) throw new Error("generateBeaconToken: JWT_SECRET is not set");
  const bytes = new Uint8Array(BEACON_TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  const randomPart = base64Url(bytes);
  return `${randomPart}${await beaconTokenMac(subkey, randomPart)}`;
}

/**
 * Does `token` carry a valid MAC? In memory only (one HMAC under a cached
 * subkey), constant-time compare of the MAC part. False for a malformed
 * token or without JWT_SECRET. Never throws.
 */
export async function verifyBeaconToken(env: Pick<Env, "JWT_SECRET">, token: string): Promise<boolean> {
  try {
    if (!BEACON_TOKEN_RE.test(token)) return false;
    const subkey = await cachedSubkey(env, BEACON_TOKEN_KEY_LABEL);
    if (!subkey) return false;
    const expected = await beaconTokenMac(subkey, token.slice(0, BEACON_TOKEN_RANDOM_CHARS));
    return timingSafeEqual(token.slice(BEACON_TOKEN_RANDOM_CHARS), expected);
  } catch {
    return false;
  }
}

/** `/r/<token>.gif` → the token, or null for any other path. */
export function parseBeaconPath(pathname: string): string | null {
  const m = BEACON_PATH_RE.exec(pathname);
  return m ? m[1]! : null;
}

// ─── Request host ─────────────────────────────────────────────────────

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const SINGLE_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isIpv4Literal(h: string): boolean {
  return IPV4_RE.test(h) && h.split(".").every((o) => Number(o) <= 255);
}

/** Normalise a URL hostname: IP literals kept (IPv6 without brackets),
 *  single-label / `.localhost` names kept, everything else must be a valid
 *  public hostname (`www.` dropped). '' when unusable. */
function normalizeRequestHostname(hostname: string, stripWww = true): string {
  let h = hostname.toLowerCase().replace(/\.+$/, "");
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
    return parseIpv6Groups(h) ? h : "";
  }
  if (IPV4_RE.test(h)) return isIpv4Literal(h) ? h : "";
  if (SINGLE_LABEL_RE.test(h)) return h;
  if (h.endsWith(".localhost")) return "localhost";
  return normalizePublicHostname(h, { stripWww }) ?? "";
}

function hostFromUrlHeader(value: string | null, stripWww = true): string {
  if (!value || value === "null" || value.length > 4096) return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  return normalizeRequestHostname(url.hostname, stripWww);
}

/**
 * The host of the page that loaded the beacon: the Referer's host, else the
 * Origin's (some referrer policies strip the Referer but a CORS-mode fetch
 * still sends Origin). Lowercased, no port, no trailing dot, no leading
 * `www.`; IPv6 literals without brackets. '' when neither header names a
 * usable http(s) host (→ kind `no_referrer`).
 */
export function extractRequestHost(request: Pick<Request, "headers">): string {
  return hostFromUrlHeader(request.headers.get("Referer")) || hostFromUrlHeader(request.headers.get("Origin"));
}

/**
 * extractRequestHost's host (`host`: matching, claims, dedupe, counters) and
 * the same header's host as the browser sent it (`displayHost`: lowercased,
 * validated, port / trailing dot dropped, but a leading `www.` KEPT) — the
 * capture URL and the alert text use the latter, so a clone served only on
 * `www.` is rendered and named as visitors saw it. Both '' when unusable.
 */
export function extractRequestHosts(request: Pick<Request, "headers">): { host: string; displayHost: string } {
  for (const name of ["Referer", "Origin"]) {
    const value = request.headers.get(name);
    const host = hostFromUrlHeader(value);
    if (host) return { host, displayHost: hostFromUrlHeader(value, false) || host };
  }
  return { host: "", displayHost: "" };
}

// ─── Browser check ────────────────────────────────────────────────────

/** Sec-Fetch-Dest values a stylesheet-driven image load produces. */
const BEACON_FETCH_DESTS = new Set(["image", "style"]);

/** HTTP libraries / CLI tools, and KNOWN crawler tokens (a bare `bot` would
 *  reject phone UAs such as Cubot). Headless browsers are NOT listed: a
 *  headless render of a clone (e.g. a URL scanner) is still a page render
 *  with the clone's Referer. */
const NON_BROWSER_UA_RE = new RegExp(
  [
    "curl/", "wget/", "python", "aiohttp", "httpx", "go-http-client", "java/", "okhttp", "libwww", "perl/",
    "ruby", "php/", "httpclient", "axios/", "node-fetch", "undici", "postmanruntime", "insomnia/", "powershell",
    "scrapy", "googlebot", "google-inspectiontool", "adsbot-google", "mediapartners-google", "bingbot", "bingpreview",
    "yandexbot", "yandeximages", "baiduspider", "duckduckbot", "slurp", "applebot", "ahrefsbot", "semrushbot",
    "mj12bot", "dotbot", "petalbot", "bytespider", "gptbot", "chatgpt-user", "claudebot", "ccbot", "amazonbot",
    "facebookexternalhit", "facebookbot", "twitterbot", "slackbot", "discordbot", "telegrambot", "linkedinbot",
    "whatsapp/", "pinterestbot", "seznambot", "sogou", "exabot", "spider", "crawler",
  ].map((t) => t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|"),
  "i",
);

/**
 * True when the request looks like a real browser loading the beacon as a
 * subresource of a page.
 *
 * Decision: Sec-Fetch-Dest is REQUIRED (`image`, or `style` for an `@import`
 * variant). Every current engine sends it (Chrome 80+, Firefox 90+, Safari
 * 16.4+); accepting its absence would admit every scripted client that only
 * fakes a User-Agent, for the sake of browsers older than early 2023. The
 * User-Agent must be a `Mozilla/5.0` engine string (AppleWebKit or Gecko)
 * and must not name an HTTP library or a known crawler. This filters noise;
 * it is not a security boundary (every header can be forged).
 */
export function isLikelyBrowserImageFetch(request: Pick<Request, "headers">): boolean {
  const dest = (request.headers.get("Sec-Fetch-Dest") ?? "").trim().toLowerCase();
  if (!BEACON_FETCH_DESTS.has(dest)) return false;
  const ua = request.headers.get("User-Agent") ?? "";
  if (ua.length === 0 || ua.length > 1024) return false;
  if (!ua.startsWith("Mozilla/5.0")) return false;
  if (!/AppleWebKit\/|Gecko\//.test(ua)) return false;
  return !NON_BROWSER_UA_RE.test(ua);
}

// ─── Classification ───────────────────────────────────────────────────

export type BeaconHitKind =
  | "clone"
  | "official"
  | "allowlisted"
  | "benign_proxy"
  | "no_referrer"
  /** IP literal, localhost or non-public name. */
  | "ignored"
  /** Official-domain lookup failed: not judged. NEVER claim / alert on it. */
  | "unknown";

/**
 * Hosts that legitimately render a copy of someone else's page (translation
 * proxies, caches, archives) and our own hosts: the platform's domains and
 * our Workers account subdomain (`cleerox.workers.dev` — every
 * `*.cleerox.workers.dev` Worker). Each entry also covers its subdomains.
 */
export const BENIGN_PROXY_HOSTS: ReadonlySet<string> = new Set([
  "translate.goog",
  "webcache.googleusercontent.com",
  "web.archive.org",
  "archive.ph",
  "archive.today",
  "archive.is",
  "cc.bingj.com",
  ...PLATFORM_HOSTS,
  OWN_WORKERS_DEV_ACCOUNT_HOST,
]);

/** Canonical stored form of an already-extracted host: IP literals are only
 *  lowercased (normalizeHost would read an IPv6 last group as a port),
 *  everything else goes through normalizeHost minus a leading `www.`. */
function canonicalHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (parseIpv6Groups(h)) return h;
  return normalizeHost(h).replace(/^www\./, "");
}

/** Is `host` an IP literal (any range), localhost, a single-label name or a
 *  `.local` / `.internal` name? Those are classified `ignored`. */
export function isIgnoredHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (isIpv4Literal(h) || parseIpv6Groups(h)) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (SINGLE_LABEL_RE.test(h)) return true;
  return h.endsWith(".local") || h.endsWith(".internal");
}

/** Max allowlist entries read from `clone_beacons.allowed_hosts_json`. */
export const MAX_ALLOWED_HOSTS = 50;

/**
 * Parse `allowed_hosts_json` into hosts normalised with
 * normalizePublicHostname (punycode A-labels, so IDN entries match the
 * browser's punycode Referer; no `*.` / `www.` prefix). Junk entries are
 * dropped; never throws.
 */
export function parseAllowedHosts(json: string | null | undefined): string[] {
  if (!json) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const h = normalizePublicHostname(v.trim().replace(/^\*\./, ""), { stripWww: true });
    if (h) out.add(h);
    if (out.size >= MAX_ALLOWED_HOSTS) break;
  }
  return [...out];
}

/**
 * Is `host` allowed by `entries`? Exact match always; a subdomain match only
 * when the entry is not itself a shared-hosting suffix (`vercel.app`,
 * `github.io`) or a public suffix (`co.uk`), so one entry can't allowlist
 * every clone on a free host.
 */
export function hostMatchesAllowlist(host: string, entries: readonly string[]): boolean {
  const h = canonicalHost(host);
  if (!h) return false;
  for (const e of entries) {
    if (h === e) return true;
    if (!h.endsWith(`.${e}`)) continue;
    if (findHostSuffix(e, SHARED_HOSTING_DOMAINS) === e) continue;
    if (isPublicSuffix(e)) continue;
    return true;
  }
  return false;
}

/** One brand_safe_domains / canonical_domain row of the beacon's brand. */
export interface BrandOfficialRow {
  domain: string;
  source: "safe_domain" | "canonical_domain";
}

/**
 * Keys per loadBrandOfficialRows statement. Each key binds three times (plain,
 * `*.` wildcard, canonical) plus two brand ids, so 32 keys = 98 binds, under
 * D1's 100-bind cap. (OFFICIAL_DOMAIN_KEYS_PER_QUERY is sized for a
 * different statement shape: 33 here would be 101 binds and throw for a host
 * with 34+ labels, turning a deep-subdomain clone into `unknown`.)
 */
export const BRAND_OFFICIAL_KEYS_PER_QUERY = 32;

/**
 * Every brand_safe_domains row (plain or `*.` wildcard) and the canonical
 * domain of `brandId` that `host` equals or sits under. One statement for a
 * normal host. Reads only (a read session is fine). Throws on a D1 error —
 * the caller then classifies with `officialRows: null` (→ `unknown`).
 */
export async function loadBrandOfficialRows(
  db: Pick<D1Database, "prepare">,
  brandId: string,
  host: string,
): Promise<BrandOfficialRow[]> {
  const keys = hostAndParents(host);
  const out: BrandOfficialRow[] = [];
  for (let i = 0; i < keys.length; i += BRAND_OFFICIAL_KEYS_PER_QUERY) {
    const chunk = keys.slice(i, i + BRAND_OFFICIAL_KEYS_PER_QUERY);
    const safeKeys = [...chunk, ...chunk.map((k) => `*.${k}`)];
    const ph = (n: number) => Array.from({ length: n }, () => "?").join(",");
    const res = await db.prepare(
      `SELECT s.domain AS domain, 'safe_domain' AS source
         FROM brand_safe_domains s
        WHERE s.brand_id = ? AND s.domain IN (${ph(safeKeys.length)})
       UNION ALL
       SELECT b.canonical_domain AS domain, 'canonical_domain' AS source
         FROM brands b
        WHERE b.id = ? AND b.canonical_domain IN (${ph(chunk.length)})`,
    ).bind(brandId, ...safeKeys, brandId, ...chunk).all<BrandOfficialRow>();
    out.push(...(res.results ?? []));
  }
  return out;
}

/**
 * PURE. Does `host` belong to the brand whose rows these are? Delegates to
 * resolveOfficialDomain with every row treated as trusted (they are all the
 * beacon's own brand), which keeps its rules: exact match always (`www.`
 * ignored); subdomain only when the host is not user content and the key is
 * not under shared hosting. A path-hosted content host (sites.google.com …)
 * is official only on an exact match with one of the brand's own rows, which
 * matters only for a brand that IS such a host; resolveOfficialDomain already
 * refuses subdomain matches for user content.
 */
export function isBrandOfficialHost(host: string, brandId: string, rows: readonly BrandOfficialRow[]): boolean {
  const asTrusted: OfficialDomainRow[] = rows.map((r) => ({
    domain: r.domain, brand_id: brandId, brand_name: null, source: r.source, trusted: 1,
  }));
  return resolveOfficialDomain(host, asTrusted).trusted !== null;
}

/**
 * PURE. The kind decided WITHOUT the official-domain lookup, or null when the
 * lookup is needed. Lets the route skip D1 for no-referrer, IP, allowlisted
 * and benign-proxy hits.
 */
export function preclassifyBeaconHit(host: string, allowedHosts: readonly string[]): BeaconHitKind | null {
  const h = host ? canonicalHost(host) : "";
  if (!h) return "no_referrer";
  if (isIgnoredHost(h)) return "ignored";
  if (hostMatchesAllowlist(h, allowedHosts)) return "allowlisted";
  if (findHostSuffix(h, BENIGN_PROXY_HOSTS) !== null) return "benign_proxy";
  return null;
}

export interface ClassifyBeaconHitInput {
  /** extractRequestHost's result ('' = none). */
  host: string;
  /** The beacon's brand. */
  brandId: string;
  /** loadBrandOfficialRows(db, brandId, host), or null when the lookup failed
   *  or was skipped — the result is then `unknown` (never `clone`). */
  officialRows: readonly BrandOfficialRow[] | null;
  /** parseAllowedHosts(beacon.allowed_hosts_json). */
  allowedHosts: readonly string[];
}

/**
 * Classify one beacon hit. PURE. Order:
 *   no_referrer   no usable host
 *   ignored       IP literal (any range), localhost, non-public name
 *   allowlisted   the beacon's allowlist (incl. subdomains)
 *   benign_proxy  BENIGN_PROXY_HOSTS or a subdomain of one
 *   unknown       officialRows is null (lookup failed) — never claim on this
 *   official      the beacon's own brand rows match (isBrandOfficialHost)
 *   clone         everything else
 */
export function classifyBeaconHit(input: ClassifyBeaconHitInput): BeaconHitKind {
  const pre = preclassifyBeaconHit(input.host, input.allowedHosts);
  if (pre) return pre;
  if (input.officialRows === null) return "unknown";
  return isBrandOfficialHost(canonicalHost(input.host), input.brandId, input.officialRows) ? "official" : "clone";
}

// ─── Statements ───────────────────────────────────────────────────────

/** Ceiling on clone_beacon_hits.visitor_buckets (an approximate distinct count). */
export const VISITOR_BUCKET_CAP = 1000;

/** Retention for clone_beacon_hits. */
export const CLONE_BEACON_HITS_RETENTION_DAYS = 180;

const CLONE_BEACON_HITS_ON_CONFLICT = `ON CONFLICT(beacon_id, host, day, kind) DO UPDATE SET
    hits = hits + excluded.hits,
    first_seen = MIN(first_seen, excluded.first_seen),
    last_seen = MAX(last_seen, excluded.last_seen),
    visitor_buckets = MIN(?, visitor_buckets + excluded.visitor_buckets)`;

/** Plain upsert — used only for the reserved host values
 *  (HITS_HOST_CAP_EXEMPT), which never count against the host cap. */
export const CLONE_BEACON_HITS_UPSERT_SQL = `INSERT INTO clone_beacon_hits
    (beacon_id, host, day, kind, hits, first_seen, last_seen, visitor_buckets)
  VALUES (?, ?, ?, ?, ?, ?, ?, MIN(?, ?))
  ${CLONE_BEACON_HITS_ON_CONFLICT}`;

/** Distinct hosts one beacon may store per UTC day in clone_beacon_hits;
 *  the hits of any further host are folded into one `(other)` row per kind
 *  (abuse bound: the token is public, so anyone can send any Referer). */
export const CLONE_BEACON_HITS_DAILY_HOST_CAP = 200;
/** Host a hit is folded into past the daily distinct-host cap. */
export const CLONE_BEACON_OTHER_HOST = "(other)";
/** Reserved host values (no Referer, non-public, the fold row): never capped. */
const HITS_HOST_CAP_EXEMPT: ReadonlySet<string> = new Set(["", "(non-public)", CLONE_BEACON_OTHER_HOST]);

/**
 * Capped upsert: the host is stored as itself when (beacon, day) already
 * has a row for it (PK seek: beacon_id, host, day) or holds fewer than
 * CLONE_BEACON_HITS_DAILY_HOST_CAP distinct hosts (bounded count: a
 * DISTINCT walk of idx_clone_beacon_hits_beacon_day_host stopping at the
 * cap — at most cap × 7 kinds index entries), else as `(other)`. One
 * statement, so the decision and the write can't be split by a concurrent
 * writer of the same isolate's batch. `WHERE 1` is SQLite's required
 * disambiguator for INSERT … SELECT … ON CONFLICT.
 */
export const CLONE_BEACON_HITS_CAPPED_UPSERT_SQL = `INSERT INTO clone_beacon_hits
    (beacon_id, host, day, kind, hits, first_seen, last_seen, visitor_buckets)
  SELECT ?,
         CASE WHEN EXISTS (SELECT 1 FROM clone_beacon_hits WHERE beacon_id = ? AND host = ? AND day = ?)
                OR (SELECT COUNT(*) FROM (SELECT DISTINCT host FROM clone_beacon_hits
                                           WHERE beacon_id = ? AND day = ? LIMIT ?)) < ?
              THEN ? ELSE '${CLONE_BEACON_OTHER_HOST}' END,
         ?, ?, ?, ?, ?, MIN(?, ?)
   WHERE 1
  ${CLONE_BEACON_HITS_ON_CONFLICT}`;

export interface CloneBeaconHitsDelta {
  beaconId: string;
  host: string;
  /** `YYYY-MM-DD` UTC. */
  day: string;
  kind: BeaconHitKind;
  hits: number;
  /** `YYYY-MM-DD HH:MM:SS` UTC. */
  firstSeen: string;
  lastSeen: string;
  /** NEW distinct visitor buckets in this delta. */
  visitorBuckets: number;
  /** The beacon's owner, carried through the coalescer so a flush can act
   *  on any key it writes (not bound by the upsert). */
  owner?: CloneBeaconOwner;
}

/** What a flush needs to know about a key's beacon. */
export interface CloneBeaconOwner {
  orgId: number;
  brandId: string;
  label: string | null;
}

/** Add a coalesced delta to its daily row. visitor_buckets sums deltas up
 *  to VISITOR_BUCKET_CAP — an upper bound (the same visitor seen by two
 *  isolates, or after the coalescer forgot a key, counts twice). A host past
 *  the beacon's daily distinct-host cap is folded into `(other)`
 *  (CLONE_BEACON_HITS_CAPPED_UPSERT_SQL); reserved hosts use the plain upsert. */
export function cloneBeaconHitsUpsertStmt(
  db: Pick<D1Database, "prepare">,
  d: CloneBeaconHitsDelta,
  hostCap: number = CLONE_BEACON_HITS_DAILY_HOST_CAP,
): D1PreparedStatement {
  if (HITS_HOST_CAP_EXEMPT.has(d.host)) {
    return db.prepare(CLONE_BEACON_HITS_UPSERT_SQL).bind(
      d.beaconId, d.host, d.day, d.kind, d.hits, d.firstSeen, d.lastSeen,
      d.visitorBuckets, VISITOR_BUCKET_CAP, VISITOR_BUCKET_CAP,
    );
  }
  return db.prepare(CLONE_BEACON_HITS_CAPPED_UPSERT_SQL).bind(
    d.beaconId,
    d.beaconId, d.host, d.day, d.beaconId, d.day, hostCap, hostCap, d.host,
    d.day, d.kind, d.hits, d.firstSeen, d.lastSeen,
    d.visitorBuckets, VISITOR_BUCKET_CAP, VISITOR_BUCKET_CAP,
  );
}

/** New clone hosts one beacon may claim per UTC day (abuse bound). */
export const CLONE_HOST_DAILY_CAP = 20;
/** Extra claims per beacon per UTC day for CORROBORATED hosts only (seen by
 *  ≥ CORROBORATION_MIN_BUCKETS distinct visitor buckets today), so flooding
 *  the cap with forged hosts can't blind the beacon to a real clone. */
export const CLONE_HOST_CORROBORATED_EXTRA = 20;
/** Distinct visitor buckets that corroborate a host. */
export const CORROBORATION_MIN_BUCKETS = 2;

/** `[YYYY-MM-DD 00:00:00, next day 00:00:00)` for a `YYYY-MM-DD` day. */
export function utcDayBounds(day: string): { start: string; end: string } {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(ms)) throw new Error(`invalid day: ${day}`);
  return { start: sqliteUtc(ms), end: sqliteUtc(ms + 86_400_000) };
}

/** Bounded count (stops at the cap) of the hosts a beacon claimed in a day. */
const CLONE_HOSTS_DAY_COUNT_SUBQUERY = `(SELECT COUNT(*) FROM (
    SELECT 1 FROM clone_beacon_hosts
     WHERE beacon_id = ? AND first_seen >= ? AND first_seen < ? LIMIT ?))`;

export const CLONE_BEACON_HOST_CLAIM_SQL = `INSERT INTO clone_beacon_hosts
    (org_id, brand_id, host, beacon_id, first_seen, display_host)
  SELECT ?, ?, ?, ?, ?, ?
   WHERE ${CLONE_HOSTS_DAY_COUNT_SUBQUERY} < ?
  ON CONFLICT(org_id, brand_id, host) DO NOTHING`;

/** The corroborated claim: the same insert against the larger budget
 *  (cap + CLONE_HOST_CORROBORATED_EXTRA), only when today's clone hits row
 *  for (beacon, host) shows ≥ CORROBORATION_MIN_BUCKETS visitor buckets
 *  (PK seek). Count, corroboration and insert are one statement. */
export const CLONE_BEACON_HOST_CORROBORATED_CLAIM_SQL = `INSERT INTO clone_beacon_hosts
    (org_id, brand_id, host, beacon_id, first_seen, display_host)
  SELECT ?, ?, ?, ?, ?, ?
   WHERE ${CLONE_HOSTS_DAY_COUNT_SUBQUERY} < ?
     AND EXISTS (SELECT 1 FROM clone_beacon_hits
                  WHERE beacon_id = ? AND host = ? AND day = ? AND kind = 'clone' AND visitor_buckets >= ?)
  ON CONFLICT(org_id, brand_id, host) DO NOTHING`;

/**
 * Claim the first clone sighting of `host` for (org, brand). The caller that
 * sees `meta.changes === 1` owns the alert / threat for this host. 0 changes
 * = already claimed OR the beacon reached its per-UTC-day new-host cap (the
 * count and insert are one statement, so concurrent claims can't overshoot).
 * Only ever call this for kind `clone` — never `unknown`.
 */
export function cloneBeaconHostClaimStmt(
  db: Pick<D1Database, "prepare">,
  c: {
    orgId: number; brandId: string; host: string; beaconId: string; firstSeen: string;
    /** As the visitor's browser sent it (`www.` kept); default `host`. */
    displayHost?: string;
    dailyCap?: number;
    /** Use the corroborated budget (see CLONE_BEACON_HOST_CORROBORATED_CLAIM_SQL). */
    corroborated?: boolean;
  },
): D1PreparedStatement {
  const base = c.dailyCap ?? CLONE_HOST_DAILY_CAP;
  const day = c.firstSeen.slice(0, 10);
  const { start, end } = utcDayBounds(day);
  const head = [c.orgId, c.brandId, c.host, c.beaconId, c.firstSeen, c.displayHost ?? c.host];
  if (!c.corroborated) {
    return db.prepare(CLONE_BEACON_HOST_CLAIM_SQL).bind(...head, c.beaconId, start, end, base, base);
  }
  const cap = base + CLONE_HOST_CORROBORATED_EXTRA;
  return db.prepare(CLONE_BEACON_HOST_CORROBORATED_CLAIM_SQL).bind(
    ...head, c.beaconId, start, end, cap, cap,
    c.beaconId, c.host, day, CORROBORATION_MIN_BUCKETS,
  );
}

/** Today's clone visitor buckets for (beacon, host) — PK seek. */
export const CLONE_HOST_DAY_BUCKETS_SQL =
  `SELECT visitor_buckets FROM clone_beacon_hits WHERE beacon_id = ? AND host = ? AND day = ? AND kind = 'clone'`;

/** Is `host` corroborated for `beaconId` on `day` (≥ CORROBORATION_MIN_BUCKETS
 *  distinct visitor buckets in its flushed clone row)? One PK read. */
export async function cloneHostCorroborated(
  db: Pick<D1Database, "prepare">,
  beaconId: string,
  host: string,
  day: string,
): Promise<boolean> {
  const row = await db.prepare(CLONE_HOST_DAY_BUCKETS_SQL).bind(beaconId, host, day).first<{ visitor_buckets: number }>();
  return Number(row?.visitor_buckets ?? 0) >= CORROBORATION_MIN_BUCKETS;
}

export const CLONE_HOSTS_DAY_COUNT_SQL = `SELECT ${CLONE_HOSTS_DAY_COUNT_SUBQUERY} AS n`;

const capReachedMemo = new Map<string, true>();
const CAP_MEMO_MAX = 5000;

/**
 * Pre-check before claiming: has `beaconId` already claimed `cap` new hosts
 * on `day`? A "reached" answer is remembered in the isolate for the rest of
 * that day (the count only grows within a day), so a beacon at its cap costs
 * one bounded D1 read per isolate per day; "not reached" is not cached. The
 * claim statement enforces the cap again atomically.
 */
export async function cloneHostDailyCapReached(
  db: Pick<D1Database, "prepare">,
  beaconId: string,
  day: string,
  cap = CLONE_HOST_DAILY_CAP,
): Promise<boolean> {
  const key = `${beaconId}|${day}|${cap}`;
  if (capReachedMemo.has(key)) return true;
  const { start, end } = utcDayBounds(day);
  const row = await db.prepare(CLONE_HOSTS_DAY_COUNT_SQL).bind(beaconId, start, end, cap).first<{ n: number }>();
  const reached = Number(row?.n ?? 0) >= cap;
  if (reached) {
    if (capReachedMemo.size >= CAP_MEMO_MAX) capReachedMemo.clear();
    capReachedMemo.set(key, true);
  }
  return reached;
}

export const CLONE_BEACON_HITS_PURGE_SQL = `DELETE FROM clone_beacon_hits WHERE rowid IN (
  SELECT rowid FROM clone_beacon_hits WHERE day < ? LIMIT ?
)`;

export const CLONE_BEACON_HITS_PURGE_MAX_BATCHES = 5;

/** `YYYY-MM-DD` of the first day kept: rows with `day <` it are expired. */
export function cloneBeaconHitsCutoffDay(nowIso: string): string {
  const ms = Date.parse(nowIso);
  if (!Number.isFinite(ms)) throw new Error(`invalid nowIso: ${nowIso}`);
  return new Date(ms - CLONE_BEACON_HITS_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
}

export function cloneBeaconHitsPurgeStmt(db: Pick<D1Database, "prepare">, cutoffDay: string, batch: number): D1PreparedStatement {
  return db.prepare(CLONE_BEACON_HITS_PURGE_SQL).bind(cutoffDay, batch);
}

/**
 * Delete clone_beacon_hits rows older than 180 days, `batch` rows per
 * statement, at most CLONE_BEACON_HITS_PURGE_MAX_BATCHES statements per
 * call; a backlog continues on the next call. Writes go through `db` (pass the
 * primary DB handle, never a read session). Throws on a D1 error.
 */
export async function purgeExpiredCloneBeaconHits(
  db: Pick<D1Database, "prepare">,
  nowIso: string,
  batch: number,
): Promise<{ deleted: number; batches: number; more: boolean }> {
  const size = Math.max(1, Math.min(5000, Math.floor(batch)));
  const cutoff = cloneBeaconHitsCutoffDay(nowIso);
  let deleted = 0;
  let batches = 0;
  while (batches < CLONE_BEACON_HITS_PURGE_MAX_BATCHES) {
    const r = await cloneBeaconHitsPurgeStmt(db, cutoff, size).run();
    batches++;
    const n = Number(r.meta?.changes ?? 0);
    deleted += n;
    if (n < size) return { deleted, batches, more: false };
  }
  return { deleted, batches, more: true };
}

/** Rows per DELETE for Navigator's hour-0 clone_beacon_hits sweep. */
export const CLONE_BEACON_HITS_PURGE_BATCH = 1000;

export interface CloneBeaconHitsRetentionResult {
  deleted: number;
  batches: number;
  more_remaining: boolean;
  error: string | null;
}

/**
 * Navigator's hour-0 clone_beacon_hits retention (next to the contact-rate
 * purge): one indexed seek on idx_clone_beacon_hits_day when nothing is due,
 * at most CLONE_BEACON_HITS_PURGE_MAX_BATCHES bounded DELETEs otherwise; a
 * backlog continues on the next hour-0 tick. Writes through `db` (the
 * primary). Never throws.
 */
export async function runCloneBeaconHitsRetention(
  db: Pick<D1Database, "prepare">,
  nowIso: string,
  batch: number = CLONE_BEACON_HITS_PURGE_BATCH,
): Promise<CloneBeaconHitsRetentionResult> {
  try {
    const r = await purgeExpiredCloneBeaconHits(db, nowIso, batch);
    return { deleted: r.deleted, batches: r.batches, more_remaining: r.more, error: null };
  } catch (err) {
    return { deleted: 0, batches: 0, more_remaining: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── In-isolate coalescing ────────────────────────────────────────────

/** Minimum gap between two flushes of one key. */
export const COALESCE_FLUSH_INTERVAL_MS = 60_000;
/** Keys held per isolate; a new key past it is rejected. */
export const COALESCE_MAX_KEYS = 2000;
/** Distinct hosts held in memory per beacon; a new host past it is rejected. */
export const COALESCE_MAX_HOSTS_PER_BEACON = 100;
/** Bucket digests remembered per key (bounds memory). */
export const COALESCE_MAX_BUCKETS_PER_KEY = 200;
/** A key with nothing pending and no flush for this long is forgotten. */
export const COALESCE_IDLE_FORGET_MS = 10 * 60_000;

interface CoalesceEntry {
  beaconId: string;
  host: string;
  day: string;
  kind: BeaconHitKind;
  hits: number;
  firstSeenMs: number;
  lastSeenMs: number;
  /** Buckets seen this day by this isolate (bounded). */
  seenBuckets: Set<string>;
  /** Buckets new since the last flush. */
  newBuckets: number;
  /** -Infinity = never flushed → due at once. */
  lastFlushMs: number;
  owner?: CloneBeaconOwner;
}

export interface CoalesceHit {
  beaconId: string;
  host: string;
  /** `YYYY-MM-DD` UTC. */
  day: string;
  kind: BeaconHitKind;
  /** visitorBucketHash result, or null when unknown. */
  bucket: string | null;
  /** Carried onto the key's deltas (CloneBeaconHitsDelta.owner). */
  owner?: CloneBeaconOwner;
}

export interface CoalesceAddResult {
  /** false = rejected by a cap (key count or hosts per beacon); not counted. */
  accepted: boolean;
  /** The key is due for a flush (drain). */
  due: boolean;
}

/**
 * Accumulates hits per (beacon, host, day, kind) so a busy clone costs one
 * D1 upsert per key per minute per isolate, not one per hit. PURE: the clock
 * is injected. A key that was never flushed is due immediately (the first
 * hit of a key reaches D1 without waiting). Memory is hard-capped: past
 * `maxKeys` keys, or `maxHostsPerBeacon` distinct hosts for one beacon, a
 * hit on a NEW key is rejected (`accepted: false`) rather than admitted.
 */
export class CloneBeaconHitCoalescer {
  private readonly entries = new Map<string, CoalesceEntry>();
  /** beaconId → host → number of entries (day / kind) holding it. */
  private readonly beaconHosts = new Map<string, Map<string, number>>();
  private readonly maxKeys: number;
  private readonly maxHostsPerBeacon: number;

  constructor(opts: { maxKeys?: number; maxHostsPerBeacon?: number } = {}) {
    this.maxKeys = opts.maxKeys ?? COALESCE_MAX_KEYS;
    this.maxHostsPerBeacon = opts.maxHostsPerBeacon ?? COALESCE_MAX_HOSTS_PER_BEACON;
  }

  static keyOf(h: Pick<CoalesceHit, "beaconId" | "host" | "day" | "kind">): string {
    return `${h.beaconId}|${h.host}|${h.day}|${h.kind}`;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Distinct hosts currently held for `beaconId`. */
  hostCount(beaconId: string): number {
    return this.beaconHosts.get(beaconId)?.size ?? 0;
  }

  private remove(key: string, e: CoalesceEntry): void {
    this.entries.delete(key);
    const hosts = this.beaconHosts.get(e.beaconId);
    if (!hosts) return;
    const n = (hosts.get(e.host) ?? 1) - 1;
    if (n > 0) hosts.set(e.host, n);
    else hosts.delete(e.host);
    if (hosts.size === 0) this.beaconHosts.delete(e.beaconId);
  }

  /** Record one hit. */
  add(hit: CoalesceHit, nowMs: number): CoalesceAddResult {
    const key = CloneBeaconHitCoalescer.keyOf(hit);
    let e = this.entries.get(key);
    if (!e) {
      if (this.entries.size >= this.maxKeys) return { accepted: false, due: false };
      const hosts = this.beaconHosts.get(hit.beaconId) ?? new Map<string, number>();
      if (!hosts.has(hit.host) && hosts.size >= this.maxHostsPerBeacon) return { accepted: false, due: false };
      hosts.set(hit.host, (hosts.get(hit.host) ?? 0) + 1);
      this.beaconHosts.set(hit.beaconId, hosts);
      e = {
        beaconId: hit.beaconId, host: hit.host, day: hit.day, kind: hit.kind,
        hits: 0, firstSeenMs: nowMs, lastSeenMs: nowMs,
        seenBuckets: new Set(), newBuckets: 0, lastFlushMs: Number.NEGATIVE_INFINITY,
        owner: hit.owner,
      };
      this.entries.set(key, e);
    }
    if (e.hits === 0) e.firstSeenMs = nowMs;
    e.hits++;
    e.lastSeenMs = Math.max(e.lastSeenMs, nowMs);
    if (hit.bucket && !e.seenBuckets.has(hit.bucket) && e.seenBuckets.size < COALESCE_MAX_BUCKETS_PER_KEY) {
      e.seenBuckets.add(hit.bucket);
      e.newBuckets++;
    }
    return { accepted: true, due: nowMs - e.lastFlushMs >= COALESCE_FLUSH_INTERVAL_MS };
  }

  /**
   * Take the pending deltas of EVERY key due at `nowMs` (not only the key of
   * the current hit: a burst's tail on a key that then goes quiet is written
   * by the next hit to any key in the isolate), resetting their counters;
   * idle keys are forgotten. `max` bounds the deltas taken per call (the
   * rest stay pending, due, for the next call). With `force`, every key with
   * pending hits is drained AND evicted (memory released), and empty keys
   * are evicted too.
   */
  drain(nowMs: number, opts: { force?: boolean; max?: number } = {}): CloneBeaconHitsDelta[] {
    const out: CloneBeaconHitsDelta[] = [];
    const max = opts.max ?? Number.POSITIVE_INFINITY;
    // Deleting the current entry while iterating a Map is safe in JS.
    for (const [key, e] of this.entries) {
      if (e.hits > 0 && (opts.force || nowMs - e.lastFlushMs >= COALESCE_FLUSH_INTERVAL_MS)) {
        if (out.length >= max) continue;
        out.push({
          beaconId: e.beaconId, host: e.host, day: e.day, kind: e.kind, hits: e.hits,
          firstSeen: sqliteUtc(e.firstSeenMs), lastSeen: sqliteUtc(e.lastSeenMs), visitorBuckets: e.newBuckets,
          ...(e.owner ? { owner: e.owner } : {}),
        });
        e.hits = 0;
        e.newBuckets = 0;
        e.lastFlushMs = nowMs;
        if (opts.force) this.remove(key, e);
      } else if (
        e.hits === 0 &&
        (opts.force || nowMs - Math.max(e.lastFlushMs, e.lastSeenMs) >= COALESCE_IDLE_FORGET_MS)
      ) {
        this.remove(key, e);
      }
    }
    return out;
  }
}

// ─── Per-IP-bucket request limiter ────────────────────────────────────

export const BEACON_LIMIT_CAPACITY = 60;
export const BEACON_LIMIT_REFILL_PER_MIN = 60;
export const BEACON_LIMIT_MAX_ENTRIES = 10_000;

/**
 * In-isolate token bucket per client IP bucket (/24 or /48, never the full
 * IP; unparseable addresses share one bucket). Run it BEFORE the token
 * lookup so a flood of random tokens from one network is cut off without
 * KV or D1. No storage; clock injected. Past `maxEntries` the oldest bucket
 * is evicted (a fresh bucket starts full — a bound on memory, not a
 * guarantee across isolates).
 */
export class BeaconRequestLimiter {
  private readonly buckets = new Map<string, { tokens: number; atMs: number }>();
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly maxEntries: number;

  constructor(opts: { capacity?: number; refillPerMinute?: number; maxEntries?: number } = {}) {
    this.capacity = opts.capacity ?? BEACON_LIMIT_CAPACITY;
    this.refillPerMs = (opts.refillPerMinute ?? BEACON_LIMIT_REFILL_PER_MIN) / 60_000;
    this.maxEntries = opts.maxEntries ?? BEACON_LIMIT_MAX_ENTRIES;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Spend one token for `ip`; false = over the limit (answer without work). */
  allow(ip: string, nowMs: number): boolean {
    const key = visitorBucketPrefix(ip) ?? "unparseable";
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next();
        if (!oldest.done) this.buckets.delete(oldest.value);
      }
      b = { tokens: this.capacity, atMs: nowMs };
    } else {
      this.buckets.delete(key); // re-insert: Map order = least recently used first
      b.tokens = Math.min(this.capacity, b.tokens + Math.max(0, nowMs - b.atMs) * this.refillPerMs);
      b.atMs = nowMs;
    }
    this.buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

// ─── Visitor buckets ──────────────────────────────────────────────────

/** IPv4 → `a.b.c.0/24`; IPv6 → its /48 (`x:y:z::/48`, IPv4-mapped → the
 *  IPv4 /24); null when unparseable. */
export function visitorBucketPrefix(ip: string): string | null {
  const raw = ip.trim().toLowerCase();
  if (IPV4_RE.test(raw)) {
    if (!isIpv4Literal(raw)) return null;
    const o = raw.split(".");
    return `${Number(o[0])}.${Number(o[1])}.${Number(o[2])}.0/24`;
  }
  const groups = parseIpv6Groups(raw);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.0/24`;
  }
  return ipv6PrefixString(raw, 3);
}

/**
 * Salted visitor bucket digest (32 hex chars) for `ip` on `day`, or null when
 * the IP is unparseable OR JWT_SECRET is unset (fail closed: the bucket is
 * not counted). HMAC-SHA-256 of the /24 or /48 under a per-day subkey from
 * `deriveSubkey`, so digests can't be linked across days or reversed to an
 * address. Never stored per visitor — only counted.
 */
export async function visitorBucketHash(
  env: Pick<Env, "JWT_SECRET">,
  ip: string,
  day: string,
): Promise<string | null> {
  const prefix = visitorBucketPrefix(ip);
  if (!prefix) return null;
  const subkey = await cachedSubkey(env, `averrow:clone-beacon:visitor:v1:${day}`);
  if (!subkey) return null;
  return (await subkeyDigest(subkey, prefix)).slice(0, 32);
}

// ─── Beacon lookup (KV + in-isolate cache) ────────────────────────────

export interface CloneBeaconRecord {
  id: string;
  org_id: number;
  brand_id: string;
  allowed_hosts: string[];
  /** clone_beacons.label (≤ 100 chars), cached with the record. */
  label: string | null;
}

/** Max label length carried in the record / alert details. */
export const BEACON_LABEL_MAX = 100;

interface CloneBeaconRow {
  id: string;
  org_id: number;
  brand_id: string;
  label: string | null;
  allowed_hosts_json: string | null;
  revoked_at: string | null;
}

function clipLabel(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v.slice(0, BEACON_LABEL_MAX) : null;
}

/** KV TTL of a live beacon's cached record. */
export const BEACON_CACHE_POSITIVE_TTL_S = 300;
/** In-isolate memo TTL for a live beacon. */
export const BEACON_MEMO_TTL_MS = 60_000;
/** In-isolate memo TTL for an unknown / revoked token (never written to KV). */
export const BEACON_NEGATIVE_MEMO_TTL_MS = 600_000;
export const BEACON_MEMO_MAX_ENTRIES = 5000;
/** Invalidation marker TTL: outlives any positive entry written before it. */
export const BEACON_INVALIDATION_TTL_S = 600;
/** KV allows one write per key per second; never write a key twice inside this. */
const KV_SAME_KEY_WRITE_GAP_MS = 1_100;

export const CLONE_BEACON_LOOKUP_SQL =
  `SELECT id, org_id, brand_id, label, allowed_hosts_json, revoked_at FROM clone_beacons WHERE id = ?`;

export function cloneBeaconKvKey(token: string): string {
  return `clone_beacon:v1:${token}`;
}

/** Invalidation marker: the epoch ms of the last create / revoke / edit. */
export function cloneBeaconInvalidationKvKey(token: string): string {
  return `clone_beacon:v1:inv:${token}`;
}

interface MemoEntry<T> {
  value: T;
  expiresAt: number;
}
const positiveMemo = new Map<string, MemoEntry<CloneBeaconRecord>>();
// Separate map so a flood of random tokens can't evict live beacons.
const negativeMemo = new Map<string, MemoEntry<null>>();
const inflight = new Map<string, Promise<CloneBeaconRecord | null>>();
const lastKvWriteMs = new Map<string, number>();

/** Test hook: forget the in-isolate state. */
export function resetCloneBeaconLookupCache(): void {
  positiveMemo.clear();
  negativeMemo.clear();
  inflight.clear();
  lastKvWriteMs.clear();
  capReachedMemo.clear();
  subkeyCache.clear();
}

function boundedSet<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  if (map.size >= BEACON_MEMO_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

function parseCachedPositive(raw: string | null): { value: CloneBeaconRecord; readAt: number } | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { b?: Partial<CloneBeaconRecord> | null; readAt?: unknown };
    const b = v?.b;
    if (!b || typeof v.readAt !== "number") return null;
    if (typeof b.id !== "string" || typeof b.org_id !== "number" || typeof b.brand_id !== "string" || !Array.isArray(b.allowed_hosts)) {
      return null;
    }
    return {
      value: {
        id: b.id, org_id: b.org_id, brand_id: b.brand_id,
        allowed_hosts: b.allowed_hosts.filter((h): h is string => typeof h === "string"),
        label: clipLabel(b.label),
      },
      readAt: v.readAt,
    };
  } catch {
    return null;
  }
}

export interface CloneBeaconLookupDeps {
  kv: KVNamespace;
  /**
   * Pass the PRIMARY database binding, not a read session: a lagging replica could
   * return a row from before a revocation with a readAt after the
   * invalidation marker, re-caching a revoked beacon for up to 5 minutes.
   */
  db: Pick<D1Database, "prepare">;
  /** Injected clock (tests). */
  nowMs?: () => number;
}

/**
 * Resolve a token to its live beacon, or null (unknown, revoked or a
 * malformed token — the latter never touches KV or D1).
 *
 * Cache layers: in-isolate memo (60 s live / 10 min unknown-or-revoked), then
 * KV `clone_beacon:v1:<token>` for LIVE beacons only (5 min) — an unknown
 * token is never written to KV, so random tokens cost no KV writes — then one
 * D1 read. Concurrent misses in one isolate share a single read, and one
 * isolate never writes the same KV key twice within 1.1 s.
 *
 * Revocation race: every positive KV entry carries `readAt` (when its D1
 * read STARTED); `invalidateCloneBeaconCache` writes a marker holding the
 * invalidation time. A positive entry older than the marker is ignored, so a
 * lookup whose D1 read raced a revoke can still write its stale entry but no
 * reader will trust it. Remaining staleness: another isolate's memo (≤ 60 s).
 *
 * KV errors fall through to D1 / are ignored; a D1 error propagates (nothing
 * is cached).
 */
export async function lookupCloneBeacon(deps: CloneBeaconLookupDeps, token: string): Promise<CloneBeaconRecord | null> {
  if (!BEACON_TOKEN_RE.test(token)) return null;
  const now = deps.nowMs ?? Date.now;
  const t0 = now();
  const pos = positiveMemo.get(token);
  if (pos && pos.expiresAt > t0) return pos.value;
  const neg = negativeMemo.get(token);
  if (neg && neg.expiresAt > t0) return null;
  const pending = inflight.get(token);
  if (pending) return pending;

  const p = (async (): Promise<CloneBeaconRecord | null> => {
    const key = cloneBeaconKvKey(token);
    try {
      const [raw, marker] = await Promise.all([deps.kv.get(key), deps.kv.get(cloneBeaconInvalidationKvKey(token))]);
      const cached = parseCachedPositive(raw);
      const invalidatedAt = marker === null ? null : Number(marker);
      if (cached && (invalidatedAt === null || !Number.isFinite(invalidatedAt) || cached.readAt > invalidatedAt)) {
        boundedSet(positiveMemo, token, { value: cached.value, expiresAt: now() + BEACON_MEMO_TTL_MS });
        return cached.value;
      }
    } catch {
      // KV unavailable: fall through to D1.
    }

    const readAt = now();
    const row = await deps.db.prepare(CLONE_BEACON_LOOKUP_SQL).bind(token).first<CloneBeaconRow>();
    const t = now();
    if (!row || row.revoked_at) {
      positiveMemo.delete(token);
      boundedSet(negativeMemo, token, { value: null, expiresAt: t + BEACON_NEGATIVE_MEMO_TTL_MS });
      return null;
    }
    const value: CloneBeaconRecord = {
      id: row.id, org_id: Number(row.org_id), brand_id: row.brand_id, allowed_hosts: parseAllowedHosts(row.allowed_hosts_json),
      label: clipLabel(row.label),
    };
    negativeMemo.delete(token);
    boundedSet(positiveMemo, token, { value, expiresAt: t + BEACON_MEMO_TTL_MS });
    const last = lastKvWriteMs.get(key);
    if (last === undefined || t - last >= KV_SAME_KEY_WRITE_GAP_MS) {
      boundedSet(lastKvWriteMs, key, t);
      try {
        await deps.kv.put(key, JSON.stringify({ b: value, readAt }), { expirationTtl: BEACON_CACHE_POSITIVE_TTL_S });
      } catch {
        // Best effort: the memo still shields this isolate.
      }
    }
    return value;
  })();
  inflight.set(token, p);
  try {
    return await p;
  } finally {
    inflight.delete(token);
  }
}

/**
 * Invalidate a token after create / revoke / allowlist edit: drops this
 * isolate's memo, deletes the KV entry and writes the invalidation marker
 * (10 min) so any positive entry read before now — including one a racing
 * lookup writes after this call — is ignored. Returns false when a KV write
 * failed (D1 stays the source of truth; staleness is then bounded by the
 * 5-min positive TTL). Other isolates' memos may serve the old value: a
 * live record ≤ 60 s, an unknown-token answer ≤ 10 min (tokens are random
 * and server-generated, so one is not normally looked up before it exists).
 */
export async function invalidateCloneBeaconCache(
  kv: KVNamespace,
  token: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  positiveMemo.delete(token);
  negativeMemo.delete(token);
  try {
    await Promise.all([
      kv.put(cloneBeaconInvalidationKvKey(token), String(nowMs), { expirationTtl: BEACON_INVALIDATION_TTL_S }),
      kv.delete(cloneBeaconKvKey(token)),
    ]);
    return true;
  } catch {
    return false;
  }
}
