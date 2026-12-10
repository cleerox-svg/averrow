import type { FeedModule, FeedContext, FeedResult, ThreatRow } from "./types";
import { threatId64 } from "./types";
import { bulkInsertThreats } from "../lib/feedRunner";
import { readCappedText } from "../lib/capped-body";
import {
  hostAndParents, isUserContentHost, loadOfficialDomainMatches, normalizeHost, type OfficialDomainRow,
} from "../lib/safeDomains";

/**
 * urlscan.io public search feed — verdict-free (restored 2026-12-10).
 *
 * https://urlscan.io — every URL submitted to the public scanner becomes a
 * `result` with page metadata (IP / ASN / domain) and the submitter's tags.
 *
 * History: the feed used to search urlscan's own verdict fields
 * (`verdicts.overall.malicious`, then `verdicts.urlscan.score:>=70`). Our
 * plan refuses searching ANY `verdicts.*` field (HTTP 403 "'…' is not a
 * documented search field or is not available on your plan"), so the feed
 * never had a successful pull and was deleted on 2026-12-01 (migration 0341).
 *
 * The query now matches public scans whose SUBMITTER tagged them phishing or
 * malicious (`task.tags`) in a recent window. Verified 2026-12-10 against the
 * live search API without a key: HTTP 200, ~430 matches/hour, while a
 * `verdicts.urlscan.score` query answers 403. Tags are community labels
 * (researchers' automated submitters such as `@ecarlesi`), not a urlscan
 * verdict, so rows land at the module's old no-verdict fallback — severity
 * medium, confidence 60 — and go through the normal triage / enrichment
 * path. No per-scan verdict lookup: `/api/v1/result/<uuid>/` answers 403
 * ("You're not logged in!") without a key, and the tags are the signal.
 *
 * Paging: the search returns ≤ 100 results per page without a key (its
 * `has_more` reads false even when `total` is larger), so the module follows
 * `search_after` (the last result's `sort` key, newest first) while pages
 * come back full, up to URLSCAN_MAX_PAGES. THE CAP IS EXPECTED TO BIND: at
 * ~430 matches/hour the 3 h window holds ~1,300, and 5 pages read the newest
 * ~500 (≈ 70 min). The window is wider than the cap on purpose — after a
 * missed or failed run the next one still reaches back. A full last page is
 * reported only when its OLDEST result is newer than URLSCAN_CAP_GAP_MINUTES
 * (70 min): then the newest 500 did not reach back to the previous hourly
 * run and matches were really lost (an unparseable time warns too). Dedup is
 * the deterministic per-feed id (`threatId64`) + INSERT OR IGNORE, so the
 * overlap costs no writes. Raising the cap was not worth it: each page is
 * one more ~100-row official-domain lookup + insert batch for rows the next
 * run mostly re-reads.
 *
 * What is stored — the SUBMITTED URL, never the landing page. Phishing kits
 * redirect scanners to the real site (www.microsoft.com), and anyone can
 * submit and tag any URL. So `malicious_url` / `malicious_domain` come from
 * `task.url` only; `page.ip` / `page.asn` / `page.country` describe the
 * FINAL page and are kept only when `page.domain` is the submitted host
 * (case-insensitive, leading `www.` and trailing dots ignored), else null. A
 * different landing domain is recorded only as context in
 * `ioc_value.landing_domain`.
 *
 * The submitted URL is SANITIZED before it is stored (malicious_url,
 * ioc_value.url, and the dedup id): userinfo and fragment dropped, query
 * parameter NAMES kept with empty values (`?email=victim@x` → `?email=`) —
 * a submitted phishing link often carries the victim's address or a token.
 * The host is lowercased (punycode for IDNs, per WHATWG URL) with trailing
 * dots removed.
 *
 * Poisoning guard: anyone can tag `https://acme.com/login` phishing on
 * urlscan. A submission whose host EQUALS or is a SUBDOMAIN of any brand's
 * `canonical_domain` or any `brand_safe_domains` entry — trusted or not, any
 * tier — is skipped (`dropBrandOwnedHosts`), EXCEPT (a) when the host is
 * user content (`isUserContentHost`: shared hosting such as github.io and
 * sites.google.com, path-hosted content such as docs.google.com,
 * dropbox.com, bit.ly — the page there is a user's, not the vendor's) and
 * (b) rows of brands whose source is untrusted (`ai_attributed` /
 * `public_assess` / `self_service`, whose canonical_domain may itself be the
 * phishing domain) unless the row is also trusted. Indexed lookup, ≤ 99 binds
 * per statement; fails open (nothing skipped, pull warning) on error.
 * Rows are never auto-enqueued for page capture (NO_AUTO_CAPTURE_FEEDS,
 * lib/page-capture.ts): urlscan already holds the screenshot.
 *
 * Failure handling: any non-2xx on the search THROWS, so the pull is
 * recorded `failed` and the circuit breaker backs off. A 401/403 names the
 * plan restriction in the error text. Non-JSON or a body with no `results`
 * array on the FIRST page also throws; a later page failing keeps the rows
 * already collected and adds a pull warning. An empty window is an empty
 * success.
 *
 * `URLSCAN_API_KEY` (optional Worker secret) is sent as `API-Key` when set.
 */
export const URLSCAN_API = "https://urlscan.io/api/v1/search/";
/** Public-submitter tags only — never a `verdicts.*` field (plan-restricted). */
export const URLSCAN_QUERY = "task.tags:(phishing OR malicious) AND date:>now-3h";
export const URLSCAN_PAGE_SIZE = 100;
export const URLSCAN_MAX_PAGES = 5;
/** Warn on a hit cap only when the last page's oldest result is newer than this. */
export const URLSCAN_CAP_GAP_MINUTES = 70;
export const URLSCAN_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The old module's no-verdict fallback. Tags are not a urlscan verdict. */
export const URLSCAN_SEVERITY = "medium" as const;
export const URLSCAN_CONFIDENCE = 60;
const PAGE_TIMEOUT_MS = 15_000;
const MAX_URL_LENGTH = 2_048;

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const ASN_RE = /^(?:AS)?(\d{1,10})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNTRY_RE = /^[A-Z]{2}$/;

interface UrlscanResult {
  task?: { url?: unknown; uuid?: unknown; tags?: unknown; time?: unknown };
  page?: { url?: unknown; domain?: unknown; ip?: unknown; asn?: unknown; country?: unknown };
  _id?: unknown;
  sort?: unknown;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/**
 * Submitter tags → our threat_type. Phishing is the default (the query only
 * matches phishing / malicious tags).
 */
export function pickThreatType(tags: unknown): ThreatRow["threat_type"] {
  if (!Array.isArray(tags)) return "phishing";
  const t = tags.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
  if (t.some((x) => x.includes("malware"))) return "malware_distribution";
  if (t.some((x) => x.includes("credential") || x === "fake-login" || x === "aitm")) return "credential_harvesting";
  if (t.some((x) => x.includes("phish"))) return "phishing";
  if (t.some((x) => x.includes("impersonat") || x.startsWith("brand"))) return "impersonation";
  return "phishing";
}

const bareHost = (h: string): string => h.trim().toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");

/**
 * The submitted URL as we store it: http(s) only; userinfo and fragment
 * dropped; every query parameter kept by NAME with an empty value; host
 * lowercased without trailing dots. Null when unparseable / not http(s).
 * (lib/site-script-watch.ts `redactEvidenceUrl` is the same idea but keeps
 * identity-param values such as `id`, which a phishing link must not.)
 */
export function sanitizeSubmittedUrl(raw: string): { url: string; host: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return null;
  u.hostname = host;
  u.username = "";
  u.password = "";
  u.hash = "";
  if (u.search) {
    const names = new URLSearchParams();
    for (const k of u.searchParams.keys()) names.append(k, "");
    u.search = names.toString();
  }
  return { url: u.href, host };
}

/** Map one search result to a threat row (without id); null when unusable. */
export function parseUrlscanResult(r: unknown): Omit<ThreatRow, "id"> | null {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return null;
  const rec = r as UrlscanResult;
  // The SUBMITTED URL only — never page.url (the landing page after redirects).
  const raw = str(rec.task?.url);
  if (!raw || raw.length > MAX_URL_LENGTH || !/^https?:\/\//i.test(raw)) return null;
  const clean = sanitizeSubmittedUrl(raw);
  if (!clean || clean.url.length > MAX_URL_LENGTH) return null;
  const { url, host: domain } = clean;
  if (!domain.includes(".") || /\s/.test(domain)) return null;

  // page.* describes the final page: trust it only when it is the same host.
  const landing = str(rec.page?.domain)?.toLowerCase() ?? null;
  const samePage = landing !== null && bareHost(landing) === bareHost(domain);
  const ip = samePage ? str(rec.page?.ip) : null;
  const asnMatch = samePage ? str(rec.page?.asn)?.match(ASN_RE) ?? null : null;
  const country = samePage ? str(rec.page?.country)?.toUpperCase() ?? null : null;
  const uuid = str(rec.task?.uuid) ?? str(rec._id);
  const scanId = uuid && UUID_RE.test(uuid) ? uuid.toLowerCase() : null;
  // ioc_value: the submitted URL, the scan id + screenshot (derived from a
  // validated uuid, never echoed) and — context only — a landing domain that
  // differs from the submitted one.
  const iocValue = JSON.stringify({
    url,
    urlscan_id: scanId,
    screenshot: scanId ? `https://urlscan.io/screenshots/${scanId}.png` : null,
    landing_domain: landing !== null && !samePage && /^[a-z0-9.-]{1,253}$/.test(landing) ? landing : null,
  });
  return {
    source_feed: "urlscanio",
    threat_type: pickThreatType(rec.task?.tags),
    malicious_url: url,
    malicious_domain: domain,
    ip_address: ip && IPV4_RE.test(ip) ? ip : null,
    asn: asnMatch ? `AS${asnMatch[1]}` : null,
    country_code: country && COUNTRY_RE.test(country) ? country : null,
    ioc_value: iocValue,
    severity: URLSCAN_SEVERITY,
    confidence_score: URLSCAN_CONFIDENCE,
    status: "active",
  };
}

/**
 * PURE. Is `host` a brand's own host per the rows the lookup returned —
 * equal to, or a subdomain of, a canonical_domain / safe-domain key (a `*.`
 * wildcard row covers strict subdomains only)? A row counts when it is
 * trusted, or its brand's source is not untrusted. Callers exclude
 * user-content hosts first.
 */
export function isBrandOwnedHost(host: string, rows: readonly OfficialDomainRow[]): boolean {
  const h = normalizeHost(host);
  const parents = hostAndParents(h);
  if (parents.length === 0) return false;
  const bare = h.replace(/^www\./, "");
  for (const r of rows) {
    if (Number(r.trusted) !== 1 && Number(r.brand_untrusted ?? 0) === 1) continue;
    const key = normalizeHost(r.domain);
    if (key.startsWith("*.")) {
      const off = key.slice(2);
      if (off !== h && off !== bare && parents.includes(off)) return true;
    } else if (parents.includes(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Drop rows whose submitted host is a brand's own host (`isBrandOwnedHost`)
 * and not user content (`isUserContentHost`). One indexed lookup per 33
 * distinct keys (≤ 99 binds). Fails open: a lookup error keeps every row and
 * is returned for the pull warning.
 */
export async function dropBrandOwnedHosts(
  db: Pick<D1Database, "prepare">,
  rows: ThreatRow[],
): Promise<{ kept: ThreatRow[]; skipped: number; lookupError: string | null }> {
  const hosts = [...new Set(
    rows.map((r) => r.malicious_domain).filter((d): d is string => !!d && !isUserContentHost(d)),
  )];
  if (hosts.length === 0) return { kept: rows, skipped: 0, lookupError: null };
  let matches: OfficialDomainRow[];
  try {
    matches = await loadOfficialDomainMatches(db, hosts);
  } catch (err) {
    return { kept: rows, skipped: 0, lookupError: err instanceof Error ? err.message : String(err) };
  }
  const owned = new Set(hosts.filter((h) => isBrandOwnedHost(h, matches)));
  const kept = rows.filter((r) => !(r.malicious_domain && owned.has(r.malicious_domain)));
  return { kept, skipped: rows.length - kept.length, lookupError: null };
}

/** Epoch ms of the OLDEST `task.time` in a page (results are newest first), or null. */
function oldestTimeMs(results: unknown[]): number | null {
  let oldest: number | null = null;
  for (const r of results) {
    const t = (r as UrlscanResult | null)?.task?.time;
    const ms = typeof t === "string" ? Date.parse(t) : NaN;
    if (Number.isFinite(ms) && (oldest === null || ms < oldest)) oldest = ms;
  }
  return oldest;
}

/** The `search_after` cursor of a page's last result, or null. */
function cursorOf(results: unknown[]): string | null {
  const last = results[results.length - 1] as UrlscanResult | undefined;
  const sort = last?.sort;
  if (!Array.isArray(sort) || sort.length === 0) return null;
  if (!sort.every((v) => typeof v === "string" || typeof v === "number")) return null;
  return sort.map(String).join(",");
}

/** Build the search URL for one page. */
export function buildSearchUrl(base: string, searchAfter: string | null): string {
  const params = new URLSearchParams({ q: URLSCAN_QUERY, size: String(URLSCAN_PAGE_SIZE) });
  if (searchAfter) params.set("search_after", searchAfter);
  return base + (base.includes("?") ? "&" : "?") + params.toString();
}

async function fetchPage(url: string, headers: Record<string, string>): Promise<unknown[]> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  if (!res.ok) {
    // Surface urlscan's body: a 403 is a per-query rejection (plan-restricted
    // field / visibility), not an outage. Bounded for feed_status.last_error.
    let detail = "";
    try {
      detail = ((await readCappedText(res, 4096)) ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    } catch {
      // body unreadable — status only
    }
    const plan = res.status === 401 || res.status === 403
      ? " — search refused by the urlscan.io plan / auth (plan restriction)"
      : "";
    throw new Error(`urlscan.io HTTP ${res.status}${plan}${detail ? `: ${detail}` : ""}`);
  }
  const text = await readCappedText(res, URLSCAN_MAX_BODY_BYTES);
  if (text === null) throw new Error(`urlscan.io: body larger than ${URLSCAN_MAX_BODY_BYTES} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("urlscan.io: response is not JSON");
  }
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new Error("urlscan.io: response has no results array");
  return results;
}

export const urlscanio: FeedModule = {
  async ingest(ctx: FeedContext): Promise<FeedResult> {
    const base = ctx.feedUrl?.trim() || URLSCAN_API;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "Averrow-ThreatIntel/1.0",
    };
    const apiKey = (ctx.env as unknown as { URLSCAN_API_KEY?: string }).URLSCAN_API_KEY;
    if (apiKey) headers["API-Key"] = apiKey;

    const seen = new Set<string>();
    const rows: ThreatRow[] = [];
    let skipped = 0;
    let warning: string | undefined;
    let cursor: string | null = null;
    let capGap = false;

    for (let page = 0; page < URLSCAN_MAX_PAGES; page++) {
      let results: unknown[];
      try {
        results = await fetchPage(buildSearchUrl(base, cursor), headers);
      } catch (err) {
        // The first page decides the pull; a later page keeps what we have.
        if (page === 0) throw err;
        warning = `urlscan.io: stopped at page ${page + 1}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
        break;
      }
      for (const r of results) {
        const row = parseUrlscanResult(r);
        if (!row) { skipped++; continue; }
        const url = row.malicious_url as string;
        if (seen.has(url)) continue;
        seen.add(url);
        rows.push({ ...row, id: await threatId64("urlscanio", "url", url) });
      }
      if (results.length < URLSCAN_PAGE_SIZE) break;
      if (page === URLSCAN_MAX_PAGES - 1) {
        // Expected to bind; warn only when the newest 500 did not reach back
        // URLSCAN_CAP_GAP_MINUTES (or the times are unreadable).
        const oldest = oldestTimeMs(results);
        capGap = oldest === null || Date.now() - oldest < URLSCAN_CAP_GAP_MINUTES * 60_000;
        break;
      }
      cursor = cursorOf(results);
      if (!cursor) break;
    }

    const { kept, skipped: owned, lookupError } = await dropBrandOwnedHosts(ctx.env.DB, rows);
    const { itemsNew, itemsDuplicate, itemsError } = await bulkInsertThreats(ctx.env.DB, kept);
    const result: FeedResult = { itemsFetched: kept.length, itemsNew, itemsDuplicate, itemsError };
    const notes = [
      warning,
      capGap ? `urlscan.io: page cap hit (${URLSCAN_MAX_PAGES} full pages of ${URLSCAN_PAGE_SIZE}) and the oldest read result is under ${URLSCAN_CAP_GAP_MINUTES} min old — matches since the previous run were not read` : undefined,
      skipped > 0 ? `urlscan.io: ${skipped} result(s) without a usable URL skipped` : undefined,
      owned > 0 ? `urlscan.io: ${owned} submission(s) of a brand's own domain skipped` : undefined,
      lookupError ? `urlscan.io: brand-domain lookup failed, nothing skipped: ${lookupError.slice(0, 200)}` : undefined,
    ].filter((x): x is string => !!x);
    if (notes.length > 0) result.warning = notes.join("; ");
    return result;
  },
};
