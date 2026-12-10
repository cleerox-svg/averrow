import type { FeedModule, FeedContext, FeedResult, ThreatRow } from "./types";
import { threatId64 } from "./types";
import { bulkInsertThreats } from "../lib/feedRunner";
import { readCappedText } from "../lib/capped-body";
import {
  hostAndParents, isPathHostedContentHost, isUnderSharedHosting, loadOfficialDomainMatches, normalizeHost,
  type OfficialDomainRow,
} from "../lib/safeDomains";
import { D1_OVERLOAD_RETRY_BASE_MS, withD1Retry } from "../lib/d1-retry";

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
 * Only identifier-shaped parameter names are kept (`keepParamName`), and
 * path segments with an `@` or a long token-shaped value become
 * `[redacted]` (`redactPathSegment`).
 * The host is lowercased (punycode for IDNs, per WHATWG URL) with trailing
 * dots removed.
 *
 * Poisoning guard (`dropBrandOwnedHosts`): anyone can tag
 * `https://acme.com/login` phishing on urlscan. A submission is skipped when
 * its host matches an OWNED row — a TRUSTED official domain (the
 * TRUSTED_* definition alert triage uses) or a CLAIMED brand's
 * canonical_domain / safe domain (an org_brands row, or a monitored_brands
 * row with removed_at NULL added by a STAFF user — never the public
 * monitor's self_service rows), whatever the brand's source or tier. Unclaimed
 * untrusted brands never count (an analyst / public-assess brand's canonical
 * may be the phishing domain; the Tranco catalog holds typosquats). An exact
 * (www-insensitive) match is skipped even on shared hosting; a subdomain
 * match is skipped unless the host is under SHARED_HOSTING_DOMAINS (another
 * tenant / user); a path-hosted content host (PATH_HOSTED_USER_CONTENT_APEXES
 * dropbox.com, bit.ly, typeform.com …; PATH_HOSTED_SHARED_HOSTS
 * drive.google.com, forms.gle, 1drv.ms, onedrive.live.com …) is kept off the
 * root (a path or a query), even on an exact trusted match. Indexed
 * lookup, ≤ 99 binds per statement, retried on transient D1 errors with the
 * overload backoff; it FAILS CLOSED — a lookup that still fails fails the
 * pull (nothing inserted; the 3 h window re-reads next run).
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

/** A query parameter NAME we keep: identifier-shaped, ≤ 33 chars, not a token. */
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,32}$/;
/** Characters of a token-like path segment (base64 / base64url / hex). */
const TOKEN_SEGMENT_RE = /^[A-Za-z0-9_\-+=%]{24,}$/;
export const REDACTED_SEGMENT = "[redacted]";

/** Mixed upper + lower + digit, the shape of a base64 / random token. */
const mixedClasses = (v: string): boolean => /[A-Z]/.test(v) && /[a-z]/.test(v) && /[0-9]/.test(v);

/** Keep a query parameter name? Identifier-shaped and not base64-looking. */
export function keepParamName(name: string): boolean {
  if (!PARAM_NAME_RE.test(name)) return false;
  // A 16+ char name mixing upper / lower / digits is a token used as a key.
  return !(name.length >= 16 && mixedClasses(name));
}

/** Redact a path segment holding an e-mail (`@`) or a long token. */
export function redactPathSegment(seg: string): string {
  if (seg === "") return seg;
  if (seg.includes("@") || /%40/i.test(seg)) return REDACTED_SEGMENT;
  if (TOKEN_SEGMENT_RE.test(seg) && (mixedClasses(seg) || /^[0-9a-f]{24,}$/i.test(seg) || /=$/.test(seg))) {
    return REDACTED_SEGMENT;
  }
  return seg;
}

/**
 * The submitted URL as we store it: http(s) only; userinfo and fragment
 * dropped; query parameters kept by NAME only (empty value), and only names
 * that pass `keepParamName` (others dropped entirely); path segments with an
 * `@` or a long token-shaped value replaced by `[redacted]`; host lowercased
 * without trailing dots. The host is never changed by redaction. Null when
 * unparseable / not http(s). (lib/site-script-watch.ts `redactEvidenceUrl`
 * is the same idea but keeps identity-param values such as `id`, which a
 * phishing link must not.)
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
  u.pathname = u.pathname.split("/").map(redactPathSegment).join("/");
  if (u.search) {
    const names = new URLSearchParams();
    for (const k of u.searchParams.keys()) if (keepParamName(k)) names.append(k, "");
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

/** A brand match for one host: exact (www-insensitive) or a subdomain. */
export interface OwnedMatch { domain: string; exact: boolean }

/**
 * PURE. The OWNED row `host` equals (www-insensitive) or sits under, or null.
 * Exact matches win. A row is owned only when it is TRUSTED (the
 * TRUSTED_SAFE_DOMAIN_SQL / TRUSTED_BRAND_CANONICAL_SQL definition) or its
 * brand is CLAIMED (an org_brands row, or a monitored_brands row with
 * removed_at NULL added by a staff user) — whatever its source or tier. Nothing else counts: an
 * unclaimed analyst / public-assess brand's canonical may be the phishing
 * domain itself, and the Tranco catalog contains typosquats. A `*.` wildcard
 * row covers strict subdomains only.
 */
export function brandOwnedMatch(host: string, rows: readonly OfficialDomainRow[]): OwnedMatch | null {
  const h = normalizeHost(host);
  const parents = hostAndParents(h);
  if (parents.length === 0) return null;
  const bare = h.replace(/^www\./, "");
  let sub: OwnedMatch | null = null;
  for (const r of rows) {
    if (Number(r.trusted) !== 1 && Number(r.brand_claimed ?? 0) !== 1) continue;
    const key = normalizeHost(r.domain);
    if (key.startsWith("*.")) {
      const off = key.slice(2);
      if (off !== h && off !== bare && parents.includes(off)) sub ??= { domain: off, exact: false };
    } else if (key === h || key === bare) {
      return { domain: key, exact: true };
    } else if (parents.includes(key)) {
      sub ??= { domain: key, exact: false };
    }
  }
  return sub;
}

/** Not the root: a path other than "/" or empty, OR a query
 *  (onedrive.live.com/?cid=… is a user's file). Fragment ignored. */
export function isOffRoot(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (u.pathname !== "" && u.pathname !== "/") || u.search !== "";
  } catch {
    return false;
  }
}

/**
 * PURE. Skip this submission as a brand's own page?
 *   - no owned match → keep;
 *   - path-hosted content host (`isPathHostedContentHost`: the
 *     PATH_HOSTED_USER_CONTENT_APEXES dropbox.com, bit.ly, typeform.com …
 *     and the PATH_HOSTED_SHARED_HOSTS drive.google.com, forms.gle, 1drv.ms,
 *     onedrive.live.com …) off the root (`isOffRoot`: a path, or a query) →
 *     keep (a user's file / form / short link) even on an exact trusted
 *     match; its root (`www.dropbox.com/`, `drive.google.com/`) is the
 *     vendor's → skip;
 *   - exact match → skip, even on shared hosting (acme.myshopify.com with a
 *     manual safe domain; www.okta.com, slack.com);
 *   - subdomain match on a shared-hosting host (other.myshopify.com,
 *     sites.google.com under google.com) → keep (another tenant / user);
 *   - other subdomain match → skip.
 */
export function shouldSkipAsBrandOwned(host: string, url: string | null | undefined, rows: readonly OfficialDomainRow[]): boolean {
  const m = brandOwnedMatch(host, rows);
  if (!m) return false;
  if (isPathHostedContentHost(host) && isOffRoot(url)) return false;
  if (m.exact) return true;
  return !isUnderSharedHosting(host);
}

/** Retries of the brand-domain lookup after the first try (overload backoff
 *  3 s / 6 s + jitter — well inside the feed's 120 s pull timeout). */
export const BRAND_LOOKUP_RETRIES = 2;

/**
 * Drop rows that are a brand's own page (`shouldSkipAsBrandOwned`). Every
 * host is looked up: one indexed statement per 33 distinct keys (≤ 99
 * binds), retried on transient D1 errors with the overload backoff. FAILS
 * CLOSED: if the lookup still fails it throws, so the pull fails, the
 * breaker backs off and the 3 h window re-reads the same scans next run —
 * nothing is inserted unchecked.
 */
export async function dropBrandOwnedHosts(
  db: Pick<D1Database, "prepare">,
  rows: ThreatRow[],
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ kept: ThreatRow[]; skipped: number }> {
  const hosts = [...new Set(rows.map((r) => r.malicious_domain).filter((d): d is string => !!d))];
  if (hosts.length === 0) return { kept: rows, skipped: 0 };
  let matches: OfficialDomainRow[];
  try {
    matches = await withD1Retry(() => loadOfficialDomainMatches(db, hosts, { withClaimed: true }), {
      retries: BRAND_LOOKUP_RETRIES,
      overloadBaseMs: D1_OVERLOAD_RETRY_BASE_MS,
      label: "urlscanio brand-domain lookup",
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  } catch (err) {
    throw new Error(
      `urlscan.io: brand-domain lookup failed — pull aborted, nothing inserted: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400),
    );
  }
  const kept = rows.filter((r) => !(r.malicious_domain && shouldSkipAsBrandOwned(r.malicious_domain, r.malicious_url, matches)));
  return { kept, skipped: rows.length - kept.length };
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

    const { kept, skipped: owned } = await dropBrandOwnedHosts(ctx.env.DB, rows);
    const { itemsNew, itemsDuplicate, itemsError } = await bulkInsertThreats(ctx.env.DB, kept);
    const result: FeedResult = { itemsFetched: kept.length, itemsNew, itemsDuplicate, itemsError };
    const notes = [
      warning,
      capGap ? `urlscan.io: page cap hit (${URLSCAN_MAX_PAGES} full pages of ${URLSCAN_PAGE_SIZE}) and the oldest read result is under ${URLSCAN_CAP_GAP_MINUTES} min old — matches since the previous run were not read` : undefined,
      skipped > 0 ? `urlscan.io: ${skipped} result(s) without a usable URL skipped` : undefined,
      owned > 0 ? `urlscan.io: ${owned} submission(s) of a brand's own domain skipped` : undefined,
    ].filter((x): x is string => !!x);
    if (notes.length > 0) result.warning = notes.join("; ");
    return result;
  },
};
