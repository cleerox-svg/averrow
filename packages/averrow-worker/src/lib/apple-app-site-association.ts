/**
 * Apple App Site Association (AASA) lookup — domain-controlled proof that an
 * iOS app belongs to a brand (official-app auto-fill, appsec M-A, 2026-12-02).
 *
 * A listing's seller URL is publisher-declared and never verified by Apple,
 * so it is only defence in depth. The AASA file is served BY the domain: an
 * app whose bundle id appears in it ("<TEAMID>.<bundle id>") is one the
 * domain owner vouches for (universal links / shared web credentials /
 * Handoff). Auto-fill requires it.
 *
 * Fetch rules:
 *   - https only, to the brand's trusted canonical host itself, at
 *     /.well-known/apple-app-site-association, then /apple-app-site-association
 *     (first success wins);
 *   - exactly ONE redirect hop is allowed, and only canonical -> www.
 *     (2026-12-02: many brands redirect the apex to www): a 301/302/303/307/
 *     308 whose Location is https, on host exactly `www.<canonical>`, with
 *     no userinfo, no port, no query and one of the two AASA paths
 *     (`aasaRedirectTarget`). Any other Location is refused
 *     (`redirect_refused`); a redirect from the www host is never followed
 *     (`redirect_second_hop`). The result's `url` is the URL that served the
 *     file, `redirectedFrom` the canonical URL that pointed to it;
 *   - every host (the www target too) passes the page-fetch SSRF guard
 *     (static block list + every DoH-resolved IP validated,
 *     lib/page-fetch.ts) before connecting;
 *   - 5 s per request, 256 KB body cap, JSON only;
 *   - only a DEFINITIVE result is cached in KV: a parsed file (24 h) or "no
 *     file" (every URL, or its allowed www target, answered 404 / 410; 6 h). A network error, timeout,
 *     unresolvable host, SSRF block or any other status is not cached, so a
 *     transient failure is retried next run. A cached value whose shape does
 *     not validate is ignored (refetched);
 *   - an appID counts only with a 10-character Apple team id
 *     (`^[A-Z0-9]{10}$`) before the bundle id.
 */

import { assertResolvedHostSafe, defaultResolve, type FetchDeps } from "./page-fetch";
import { normalizeHost } from "./safeDomains";

export const AASA_TIMEOUT_MS = 5_000;
export const AASA_MAX_BYTES = 256 * 1024;
export const AASA_TTL_OK_S = 24 * 3600;
export const AASA_TTL_FAIL_S = 6 * 3600;
const CACHE_PREFIX = "aasa:v1:";
/** Cap on appIDs kept from one file (a large file is still one brand). */
const MAX_APP_IDS = 2_000;

export type AasaResult =
  | { ok: true; appIds: string[]; url: string; redirectedFrom?: string }
  | { ok: false; reason: string };

/** The two AASA paths Apple reads. */
export const AASA_PATHS = ["/.well-known/apple-app-site-association", "/apple-app-site-association"] as const;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export interface AasaDeps extends FetchDeps {
  cache?: KvLike | null;
}

/** Every app identifier string the AASA document lists. Pure; ignores unknown shapes. */
export function aasaAppIds(doc: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim() && out.length < MAX_APP_IDS) out.push(v.trim());
  };
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  if (!doc || typeof doc !== "object") return out;
  const d = doc as Record<string, unknown>;
  const applinks = d.applinks as Record<string, unknown> | undefined;
  if (applinks && typeof applinks === "object") {
    for (const det of arr(applinks.details)) {
      if (!det || typeof det !== "object") continue;
      const o = det as Record<string, unknown>;
      push(o.appID);
      for (const id of arr(o.appIDs)) push(id);
    }
  }
  for (const section of ["webcredentials", "activitycontinuation"]) {
    const s = d[section] as Record<string, unknown> | undefined;
    if (s && typeof s === "object") for (const id of arr(s.apps)) push(id);
  }
  return out;
}

const TEAM_ID = /^[A-Z0-9]{10}$/u;

/**
 * The appID ("<TEAMID>.<bundle id>") that names `bundleId` (case-insensitive
 * bundle compare), or null. The team id — everything before the first dot —
 * must be an Apple team id (10 upper-case letters / digits).
 */
export function matchAasaAppId(appIds: readonly string[], bundleId: string | null | undefined): string | null {
  const want = (bundleId ?? "").trim().toLowerCase();
  if (!want) return null;
  for (const id of appIds) {
    const dot = id.indexOf(".");
    if (dot <= 0 || !TEAM_ID.test(id.slice(0, dot))) continue;
    if (id.slice(dot + 1).toLowerCase() === want) return id;
  }
  return null;
}

/** A cached value as lookupAasa writes it, or null when its shape is off. */
export function parseCachedAasa(raw: string): AasaResult | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.ok === true && typeof o.url === "string" && Array.isArray(o.appIds) && o.appIds.every((x) => typeof x === "string")) {
    if (o.redirectedFrom !== undefined && typeof o.redirectedFrom !== "string") return null;
    const r: AasaResult = { ok: true, url: o.url, appIds: o.appIds as string[] };
    if (typeof o.redirectedFrom === "string") r.redirectedFrom = o.redirectedFrom;
    return r;
  }
  if (o.ok === false && typeof o.reason === "string") return { ok: false, reason: o.reason };
  return null;
}

/** A failure that is a real answer ("this domain has no AASA file"), safe to cache. */
function definitiveFailure(reasons: readonly string[]): boolean {
  return reasons.length > 0
    && reasons.every((r) => r === "http_404" || r === "http_410" || r === "www_http_404" || r === "www_http_410");
}

/** Read a body under a hard byte cap (rejects past it). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > max) {
      try { await reader.cancel(); } catch { /* closed */ }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  return new TextDecoder().decode(bytes);
}

/**
 * The allowed redirect target for an AASA request to the canonical host, or
 * null. Only `https://www.<canonicalHost>` + one of the two AASA paths, no
 * userinfo, no port, no query (a fragment is dropped). Pure.
 */
export function aasaRedirectTarget(fromUrl: string, location: string | null, canonicalHost: string): string | null {
  if (!location || !canonicalHost) return null;
  let u: URL;
  try {
    u = new URL(location.trim(), fromUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "" || u.port !== "") return null;
  if (u.hostname !== `www.${canonicalHost}`) return null;
  if (!(AASA_PATHS as readonly string[]).includes(u.pathname)) return null;
  if (u.search !== "") return null;
  return `https://${u.hostname}${u.pathname}`;
}

/** One fetch: a parsed file, or a failure carrying a 3xx's Location (null when not a redirect). */
type FetchStep = AasaResult | { ok: false; reason: string; redirect: string | null };

async function cancelBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* already closed */ }
}

/** One SSRF-guarded GET (redirect: manual). A 3xx returns its Location for the caller to judge. */
async function fetchStep(url: string, deps: FetchDeps, dns: Map<string, string[]>, reasonPrefix: string): Promise<FetchStep> {
  const u = new URL(url);
  const safe = await assertResolvedHostSafe(u.hostname, deps, dns);
  if (!safe.ok) return { ok: false, reason: `${reasonPrefix}blocked: ${safe.reason}`, redirect: null };
  let res: Response;
  try {
    res = await deps.fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(AASA_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    } as RequestInit);
  } catch {
    return { ok: false, reason: `${reasonPrefix}fetch_error`, redirect: null };
  }
  if (res.status !== 200) {
    const redirect = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") ?? "" : null;
    await cancelBody(res);
    return { ok: false, reason: `${reasonPrefix}http_${res.status}`, redirect };
  }
  let text: string | null;
  try {
    text = await readCapped(res, AASA_MAX_BYTES);
  } catch {
    return { ok: false, reason: `${reasonPrefix}read_error`, redirect: null };
  }
  if (text === null) return { ok: false, reason: `${reasonPrefix}oversize`, redirect: null };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${reasonPrefix}not_json`, redirect: null };
  }
  return { ok: true, appIds: aasaAppIds(doc), url };
}

/**
 * Fetch one canonical AASA URL, following at most ONE redirect hop to an
 * AASA path on `www.<canonical>`. The target passes the SSRF guard before it
 * is fetched; a redirect from it is never followed.
 */
async function fetchOne(url: string, canonicalHost: string, deps: FetchDeps, dns: Map<string, string[]>): Promise<AasaResult> {
  const first = await fetchStep(url, deps, dns, "");
  if (first.ok) return first;
  if (!("redirect" in first) || first.redirect === null) return { ok: false, reason: first.reason };
  const target = aasaRedirectTarget(url, first.redirect, canonicalHost);
  if (!target) return { ok: false, reason: "redirect_refused" };
  const second = await fetchStep(target, deps, dns, "www_");
  if (second.ok) return { ok: true, appIds: second.appIds, url: second.url, redirectedFrom: url };
  if ("redirect" in second && second.redirect !== null) return { ok: false, reason: "redirect_second_hop" };
  return { ok: false, reason: second.reason };
}

/** The AASA URLs tried for a canonical domain, in order (https only). */
export function aasaUrls(canonical: string): string[] {
  const host = normalizeHost(canonical).replace(/^www\./u, "");
  if (!host || !host.includes(".") || !/^[a-z0-9.-]+$/u.test(host)) return [];
  return AASA_PATHS.map((p) => `https://${host}${p}`);
}

/**
 * The brand canonical domain's AASA appIDs. Definitive results are KV-cached
 * (24 h file / 6 h no file); transient failures are not. Never throws.
 */
export async function lookupAasa(canonical: string, deps: AasaDeps): Promise<AasaResult> {
  const urls = aasaUrls(canonical);
  if (urls.length === 0) return { ok: false, reason: "bad_canonical" };
  const canonicalHost = new URL(urls[0]!).hostname;
  const key = `${CACHE_PREFIX}${canonicalHost}`;
  if (deps.cache) {
    try {
      const hit = await deps.cache.get(key);
      const cached = hit ? parseCachedAasa(hit) : null;
      if (cached) return cached;
    } catch { /* cache miss */ }
  }
  const dns = new Map<string, string[]>();
  let result: AasaResult = { ok: false, reason: "not_found" };
  const reasons: string[] = [];
  for (const url of urls) {
    const r = await fetchOne(url, canonicalHost, deps, dns);
    if (r.ok) { result = r; break; }
    reasons.push(r.reason);
  }
  if (!result.ok) result = { ok: false, reason: reasons.join(",") || "not_found" };
  if (deps.cache && (result.ok || definitiveFailure(reasons))) {
    try {
      await deps.cache.put(key, JSON.stringify(result), { expirationTtl: result.ok ? AASA_TTL_OK_S : AASA_TTL_FAIL_S });
    } catch { /* best effort */ }
  }
  return result;
}

/** Real dependencies: global fetch, DoH resolver, the worker's KV cache. */
export function defaultAasaDeps(cache: KvLike | null | undefined): AasaDeps {
  return {
    fetchImpl: (url, init) => fetch(url, init),
    resolve: defaultResolve,
    cache: cache ?? null,
  };
}
